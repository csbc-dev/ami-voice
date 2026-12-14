import { describe, it, expect, afterEach, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  WebSocketServerTransport, WebSocketClientTransport, createRemoteCoreProxy,
} from "@wc-bindable/remote";
import { bind } from "@wc-bindable/core";
import {
  createAmiVoiceRelayServer, type AmiVoiceControlSession, type AmiVoiceServerLogEvent,
} from "../../src/createAmiVoiceServer";
import { AmiVoiceProvider } from "../../src/providers/AmiVoiceProvider";
import { AmiVoiceCore } from "../../src/core/AmiVoiceCore";
import { getErrorCode } from "../../src/errorCodes";
import { startFakeAmiVoice, type FakeAmiVoiceHandle, type FakeAmiVoiceOptions } from "../support/fakeAmiVoice";
import { wsSocketFactory } from "../support/wsSocketFactory";
import { createShell, waitFor, type NodeShell } from "../support/nodeShell";

/**
 * The relay's two channels, the session and AmiVoice's own limits, over real
 * sockets (SPEC §8, §10, §10.3, §10.4, §11.3, §18). Every case here was first
 * reproduced against 0.3.0, where:
 *  - an audio channel that closed or was refused left the session
 *    `recognizing` on both sides, with no error;
 *  - a control channel that dropped left the element `recognizing` with its mic
 *    running, and no later `start()` worked;
 *  - a failed `A` event was appended as an empty segment;
 *  - `e timeout occurred` was replaced by "connection lost", and a `p` error
 *    was published once per audio frame;
 *  - 32 KiB frames still on their way reached AmiVoice after the `e`.
 */

interface Relay {
  url: string;
  /** Server ends of the sockets, in arrival order. */
  controls: WsSocket[];
  audios: WsSocket[];
  logs: AmiVoiceServerLogEvent[];
  close(): Promise<void>;
}

async function startRelay(amivoiceUrl: string, opts: { refuseAudio?: boolean } = {}): Promise<Relay> {
  const logs: AmiVoiceServerLogEvent[] = [];
  const helper = createAmiVoiceRelayServer({
    createProvider: () => new AmiVoiceProvider({
      appKey: "TESTKEY1", realtimeEndpoint: amivoiceUrl, realtimeNoLogEndpoint: amivoiceUrl, socketFactory: wsSocketFactory,
    }),
    logger: (e) => logs.push(e),
  });
  const controls: WsSocket[] = [];
  const audios: WsSocket[] = [];
  const sessions = new Set<AmiVoiceControlSession>();
  // One port for both channels, routed by the subprotocol (the audio token).
  const wss = new WebSocketServer({ port: 0, handleProtocols: (p) => [...p][0] ?? false });
  wss.on("connection", (sock) => {
    if (sock.protocol) {
      if (opts.refuseAudio) { sock.close(); return; }
      audios.push(sock);
      helper.handleAudioConnection(sock, sock.protocol);
      return;
    }
    controls.push(sock);
    const session = helper.handleControlConnection(new WebSocketServerTransport(sock));
    sessions.add(session);
    sock.on("close", () => { session.dispose(); sessions.delete(session); });
  });
  await once(wss, "listening");
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`,
    controls, audios, logs,
    close: async () => {
      for (const s of sessions) s.dispose();
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

type Shell = NodeShell & {
  connected: boolean; loading: boolean; segments: unknown[]; speakers: unknown[]; confidence: number;
  _mic: { stop(): void } | null;
};

/** A relay `<ami-voice>` whose "mic" produces a 4-byte frame every 20 ms once armed. */
async function recordingShell(url: string): Promise<{ el: Shell; framesMade(): number; micStopped(): boolean; errors: unknown[] }> {
  const el = (await createShell()) as Shell;
  el.setAttribute("mode", "remote");
  el.setAttribute("remote-url", url);
  let made = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  // Like `MicCapture`: a stop() that arrives while start() is still awaiting wins.
  let generation = 0;
  el._startMic = async (onFrame) => {
    const mine = generation;
    const audio = el._audioWs;
    if (audio) { try { await waitFor(() => audio.readyState !== WebSocket.CONNECTING, 3000); } catch { /* refused */ } }
    if (mine !== generation) return;
    stopped = false;
    timer = setInterval(() => { onFrame(new Uint8Array([1, 2, 3, 4])); made++; }, 20);
  };
  // What the Shell's `_stopDataPlane()` calls on the real capture.
  el._mic = { stop: () => { generation++; stopped = true; if (timer) clearInterval(timer); timer = null; } };
  const errors: unknown[] = [];
  el.addEventListener("ami-voice:error", (e) => {
    const d = (e as CustomEvent).detail;
    if (d != null) errors.push(d);
  });
  return { el, framesMade: () => made, micStopped: () => stopped, errors };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } }
  vi.unstubAllGlobals();
});

async function setup(fakeOpts: FakeAmiVoiceOptions = {}, relayOpts: { refuseAudio?: boolean } = {}) {
  const ami: FakeAmiVoiceHandle = await startFakeAmiVoice(fakeOpts);
  const relay = await startRelay(ami.url, relayOpts);
  cleanups.push(() => ami.close(), () => relay.close(), () => ami.dropAll());
  return { ami, relay };
}

async function withShell(url: string) {
  const s = await recordingShell(url);
  cleanups.push(() => s.el.disconnectedCallback());
  s.el.connectedCallback();
  return s;
}

/** A bare control-channel client (what any wc-bindable binder does). */
function controlClient(url: string) {
  const ws = new WebSocket(url);
  const proxy = createRemoteCoreProxy(AmiVoiceCore.wcBindable, new WebSocketClientTransport(ws));
  const values: Record<string, unknown> = {};
  const errors: unknown[] = [];
  const unbind = bind(proxy, (name, value) => {
    values[name] = value;
    if (name === "error" && value != null) errors.push(value);
  });
  cleanups.push(() => { unbind(); ws.close(); });
  return { ws, proxy, values, errors };
}

describe("relay: the audio channel and the session end together (SPEC §10)", () => {
  it("the audio connection drops under a live session: both sides end, with one `channel-lost`", async () => {
    const { ami, relay } = await setup();
    const { el, micStopped, errors } = await withShell(relay.url);
    await el.start();
    await waitFor(() => ami.connections()[0]?.audioFrames > 0);

    relay.audios[0].terminate(); // the audio TCP connection is cut

    await waitFor(() => el.recognizing === false);
    await waitFor(() => !ami.connections()[0].open); // the upstream session is closed, not left to AmiVoice's 60 s
    expect(el.connected).toBe(false);
    expect(micStopped()).toBe(true);
    await sleep(100);
    expect(errors).toHaveLength(1);
    expect(getErrorCode(errors[0])).toBe("channel-lost");
    expect(relay.logs.some((l) => l.type === "audio-close")).toBe(true);
  });

  it("the server refuses the audio connection: the session is ended and reported; no audio went upstream", async () => {
    const { ami, relay } = await setup({}, { refuseAudio: true });
    const { el, micStopped, errors } = await withShell(relay.url);

    await el.start();

    await waitFor(() => el.recognizing === false);
    await waitFor(() => ami.connectionCount() === 1 && !ami.connections()[0].open);
    expect(micStopped()).toBe(true);
    expect(ami.connections()[0].audioFrames).toBe(0);
    await sleep(100);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "channel-lost", message: "the audio channel closed while the session was live" });
  });

  it("a session takes one audio socket, and a socket that outlives its session feeds nothing", async () => {
    const { ami, relay } = await setup();
    const { proxy, values } = controlClient(relay.url);
    const token1 = await proxy.invoke("start") as string;
    const a1 = new WebSocket(relay.url, [token1]);
    await waitFor(() => a1.readyState === WebSocket.OPEN);

    // A second socket on the same token is closed by the server.
    const a2 = new WebSocket(relay.url, [token1]);
    await once(a2, "close");
    expect(relay.logs).toContainEqual({ type: "audio-rejected", reason: "already-attached" });
    a1.send(new Uint8Array([1, 1]));
    await waitFor(() => ami.connections()[0].audioFrames === 1);
    expect(values.recognizing).toBe(true);

    // The session ends: its audio socket is closed by the server, and its token dies with it.
    await proxy.invoke("abort");
    await waitFor(() => a1.readyState === WebSocket.CLOSED);
    const token2 = await proxy.invoke("start") as string;
    expect(token2).not.toBe(token1);
    const late = new WebSocket(relay.url, [token1]);
    await once(late, "close");
    await sleep(100);
    expect(ami.connections()[1].audioFrames).toBe(0);
    expect(values.recognizing).toBe(true); // the new session is untouched
  });

  it("a text frame on the audio channel is not relayed upstream as audio", async () => {
    const { ami, relay } = await setup();
    const { proxy } = controlClient(relay.url);
    const token = await proxy.invoke("start") as string;
    const audio = new WebSocket(relay.url, [token]);
    await waitFor(() => audio.readyState === WebSocket.OPEN);

    audio.send("e");
    audio.send(new Uint8Array([1, 2]));

    await waitFor(() => ami.connections()[0].audioFrames === 1);
    await sleep(100);
    expect(ami.connections()[0].audioFrames).toBe(1);
    audio.close();
  });
});

describe("relay: the control channel is lost while recording (SPEC §10.4)", () => {
  it("the element goes idle with `channel-lost`, the mic stops, the upstream closes — and start() works again", async () => {
    const { ami, relay } = await setup();
    const { el, framesMade, micStopped, errors } = await withShell(relay.url);
    await el.start();
    await waitFor(() => ami.connections()[0]?.audioFrames > 0);

    relay.controls[0].terminate(); // the control TCP connection is cut

    await waitFor(() => el.recognizing === false);
    expect(el.connected).toBe(false);
    expect(micStopped()).toBe(true);
    await waitFor(() => !ami.connections()[0].open);
    const made = framesMade();
    await sleep(150);
    expect(framesMade()).toBe(made); // the mic really stopped
    expect(errors).toHaveLength(1);
    expect(getErrorCode(errors[0])).toBe("channel-lost");

    // No re-insertion needed: the next start() opens a new control connection.
    await el.start();
    expect(el.recognizing).toBe(true);
    expect(el.error).toBeNull();
    expect(relay.controls).toHaveLength(2);
    await waitFor(() => ami.connections()[1]?.audioFrames > 0);

    await el.stop();
    expect(el.recognizing).toBe(false);
    expect(el.transcript).toBe("こんにちは");
  });
});

describe("relay: a graceful stop flushes the audio before `e` (SPEC §18)", () => {
  it.each([[640, 6], [32768, 6]])("20 frames of %i bytes sent right before stop(): none reaches AmiVoice after the `e`", async (size, rounds) => {
    const { ami, relay } = await setup({ endAckDelayMs: 100 });
    for (let round = 0; round < rounds; round++) {
      const el = (await createShell()) as Shell;
      el.setAttribute("mode", "remote");
      el.setAttribute("remote-url", relay.url);
      let frame: ((b: Uint8Array) => void) | null = null;
      el._startMic = async (onFrame) => { frame = onFrame; };
      el.connectedCallback();
      await el.start();
      await waitFor(() => el._audioWs?.readyState === WebSocket.OPEN);

      for (let i = 0; i < 20; i++) frame!(new Uint8Array(size));
      await el.stop();

      const conn = ami.connections()[round];
      expect(conn.audioFrames).toBe(20);       // every frame arrived …
      expect(conn.audioFramesAfterEnd).toBe(0); // … and all of them before the `e`
      expect(el.transcript).toBe("こんにちは");
      el.disconnectedCallback();
    }
  });
});

describe("relay: what AmiVoice sends besides results (SPEC §8, §10.3)", () => {
  const failedA = (code: string, message: string): string => `A ${JSON.stringify({
    results: [{ tokens: [], tags: [], rulename: "", text: "" }], utteranceid: "u1", text: "", code, message,
  })}`;

  it("a failed A event (`o`) is not a segment and not an error; another code is published and the session goes on", async () => {
    const { relay } = await setup({
      onCommand: (conn, text) => {
        if (text[0] !== "s") return;
        conn.send("s");
        setTimeout(() => {
          conn.send(`U ${JSON.stringify({ text: "あ", results: [{ tokens: [{ written: "あ" }] }] })}`);
          conn.send(failedA("o", "recognition result is rejected because confidence is below the threshold"));
        }, 30);
        setTimeout(() => conn.send(failedA("b", "recognition result is rejected because recognizer server is busy")), 120);
        setTimeout(() => conn.send(`A ${JSON.stringify({ text: "つぎ", results: [{ text: "つぎ", confidence: 0.8, tokens: [] }] })}`), 200);
        return true;
      },
    });
    const { el, errors } = await withShell(relay.url);
    await el.start();

    await sleep(90);
    expect(el.segments).toEqual([]);
    expect(el.speakers).toEqual([]);
    expect(el.interim).toBe("");
    expect(el.error).toBeNull();

    await waitFor(() => errors.length === 1);
    expect(errors[0]).toMatchObject({ code: "server-busy", resultCode: "b" });
    expect(el.recognizing).toBe(true);

    await waitFor(() => el.transcript === "つぎ");
    expect(el.segments).toHaveLength(1);
    expect(el.confidence).toBe(0.8);
  });

  it("`e timeout occurred` then a close: one `timeout` error — not \"connection lost\"", async () => {
    const { relay } = await setup({
      onCommand: (conn, text) => {
        if (text[0] !== "s") return;
        conn.send("s");
        setTimeout(() => { conn.send("e timeout occurred"); setTimeout(() => conn.close(), 20); }, 50);
        return true;
      },
    });
    const { el, micStopped, errors } = await withShell(relay.url);
    await el.start();

    await waitFor(() => el.recognizing === false);
    await sleep(150);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "timeout", message: "timeout occurred" });
    expect(micStopped()).toBe(true);
  });

  it("a `p` error response ends the session once, however many frames follow", async () => {
    const { ami, relay } = await setup({
      onCommand: (conn, text) => { if (text[0] === "s") { conn.send("s"); return true; } },
      onAudio: (conn) => conn.send("p can't feed audio data to recognizer server"),
    });
    const { el, errors } = await withShell(relay.url);
    await el.start();

    await waitFor(() => el.recognizing === false);
    await sleep(200);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "fatal", message: "can't feed audio data to recognizer server" });
    expect(relay.logs.filter((l) => l.type === "error")).toHaveLength(1);
    expect(ami.connections()[0].open).toBe(false);
  });
});

describe("relay: no input adds a parameter to the `s` command (SPEC §7.2)", () => {
  it("each injection attempt is refused at the write, and the `s` on the wire stays as approved", async () => {
    const { ami, relay } = await setup();
    const { proxy } = controlClient(relay.url);
    const attempts: Array<[string, unknown]> = [
      ["engine", "-a-general noInputTimeout=1 recognitionTimeout=1"],
      ["profileId", 'x" segmenterProperties="useDiarizer=1'],
      ["profileWords", "a\nb"],
      ["keepFillerToken", "false"],
      ["noLog", "false"],
      ["resultUpdatedInterval", -1.5],
      ["profileId", { a: 1 }],
    ];
    for (const [name, value] of attempts) {
      await expect(proxy.setWithAck(name, value)).rejects.toMatchObject({ code: "invalid-param" });
    }

    await proxy.invoke("start");
    await waitFor(() => ami.connections()[0]?.startCommand !== undefined);

    expect(ami.connections()[0].startCommand).toBe("s LSB16K -a-general authorization=TESTKEY1");
  });
});
