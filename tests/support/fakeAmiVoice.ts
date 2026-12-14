import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { AddressInfo } from "node:net";

/**
 * Fake AmiVoice realtime WSS for tests / the runnable example (plan 1.2).
 * Speaks the realtime protocol: acks `s` / `e`, and replays a canned interim
 * (`U`) after the first audio frame, plus a final (`A`) on `e`. No APPKEY check
 * (it just acks), so it stands in for AmiVoice without credentials.
 */

export interface FakeAmiVoiceOptions {
  /** Interim text emitted (as `U`) after the first audio frame. */
  interimText?: string;
  /** Final text emitted (as `A`) on `e`, before the `e` ack. */
  finalText?: string;
  /** When set, the start command is rejected: `s <reason>`. */
  rejectStart?: string;
  /** Delay (ms) before `e` is answered — a flush that takes a moment, like the real one. */
  endAckDelayMs?: number;
  /**
   * Script the upstream: called for every text command (`s …`, `e`) before
   * the default handling; return `true` to replace it. Use `conn.send` /
   * `conn.close` to answer — an error response, a failed `A`, a time limit.
   */
  onCommand?(conn: FakeAmiVoiceConnection, text: string): boolean | void;
  /** Called for every binary audio frame, after it was counted. */
  onAudio?(conn: FakeAmiVoiceConnection): void;
}

/** One upstream connection the fake accepted, in arrival order. */
export interface FakeAmiVoiceConnection {
  /** False once the socket closed (from either side). */
  open: boolean;
  /** Binary `p` audio frames received. */
  audioFrames: number;
  /** Of those, the frames that arrived AFTER the `e` command (SPEC §18: there must be none). */
  audioFramesAfterEnd: number;
  /** The `s` command this connection received, once it did. */
  startCommand?: string;
  /** Send a text frame to the client (an event or a response). */
  send(text: string): void;
  /** Close this connection from the AmiVoice side. */
  close(): void;
}

export interface FakeAmiVoiceHandle {
  url: string;
  connectionCount(): number;
  /** Every connection so far — a session the Core forgot but never closed stays `open`. */
  connections(): FakeAmiVoiceConnection[];
  /** Terminate every open upstream socket — an unsolicited mid-session drop (SPEC §10.1). */
  dropAll(): void;
  close(): Promise<void>;
}

export function startFakeAmiVoice(opts: FakeAmiVoiceOptions = {}): Promise<FakeAmiVoiceHandle> {
  const interimText = opts.interimText ?? "こん";
  const finalText = opts.finalText ?? "こんにちは";
  const conns: FakeAmiVoiceConnection[] = [];

  const wss = new WebSocketServer({ port: 0 });

  wss.on("connection", (sock: WsSocket) => {
    const conn: FakeAmiVoiceConnection = {
      open: true,
      audioFrames: 0,
      audioFramesAfterEnd: 0,
      send: (text) => { if (conn.open) sock.send(text); },
      close: () => sock.close(),
    };
    conns.push(conn);
    sock.on("close", () => { conn.open = false; });
    let sawAudio = false;
    let sawEnd = false;
    sock.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        conn.audioFrames++;
        if (sawEnd) conn.audioFramesAfterEnd++;
        opts.onAudio?.(conn);
        if (opts.onCommand) return; // a scripted upstream sends its own events
        // 'p' audio frame (first byte 0x70). Emit one interim on the first frame.
        if (!sawAudio) {
          sawAudio = true;
          sock.send(`U ${JSON.stringify({ text: interimText, results: [{ tokens: [] }] })}`);
        }
        return;
      }
      const text = data.toString();
      if (text[0] === "s") conn.startCommand = text;
      if (text[0] === "e") sawEnd = true;
      if (opts.onCommand?.(conn, text) === true) return;
      switch (text[0]) {
        case "s":
          sock.send(opts.rejectStart ? `s ${opts.rejectStart}` : "s");
          break;
        case "e": {
          const answer = (): void => {
            if (!conn.open) return;
            sock.send(`A ${JSON.stringify({ text: finalText, results: [{ text: finalText, confidence: 0.95, tokens: [] }] })}`);
            sock.send("e");
          };
          if (opts.endAckDelayMs) setTimeout(answer, opts.endAckDelayMs);
          else answer();
          break;
        }
        // 'p' as text is never sent by the provider; ignore anything else.
      }
    });
  });

  return new Promise<FakeAmiVoiceHandle>((resolve) => {
    wss.on("listening", () => {
      const { port } = wss.address() as AddressInfo;
      resolve({
        url: `ws://127.0.0.1:${port}/`,
        connectionCount: () => conns.length,
        connections: () => conns,
        dropAll: () => { for (const client of wss.clients) client.terminate(); },
        close: () => new Promise<void>((r) => wss.close(() => r())),
      });
    });
  });
}
