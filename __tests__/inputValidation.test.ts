import { describe, it, expect, vi } from "vitest";
import { createRemoteCoreProxy, RemoteShellProxy } from "@wc-bindable/remote";
import { AmiVoiceCore } from "../src/core/AmiVoiceCore";
import { AmiVoiceProvider } from "../src/providers/AmiVoiceProvider";
import { AmiVoiceError } from "../src/errorCodes";
import { buildStartCommand } from "../src/protocol/wnnProtocol";
import {
  checkToken, checkText, checkFlag, checkInterval, checkRecognitionOptions,
} from "../src/inputValidation";
import type { IAmiVoiceProvider, RecognitionOptions } from "../src/types";
import { memoryTransportPair } from "./support/memoryTransport";

/**
 * SPEC §7.2: the eight inputs are client-writable and are written into the
 * realtime `s` command and the HTTP `d` parameter. AmiVoice documents no
 * escape for a double quote inside a quoted value, and the single space
 * separates the parameters, so an unchecked value could ADD parameters:
 *
 *   engine    = "-a-general noInputTimeout=1 recognitionTimeout=1"
 *   profileId = 'x" segmenterProperties="useDiarizer=1'
 *
 * and a wrong type was used as it came (`noLog = "false"` selected the no-log
 * endpoint, `profileId = {}` sent `[object Object]`). The Core now refuses such
 * a value when it is written; the builders refuse it again.
 */

const provider = (): IAmiVoiceProvider => ({
  openRealtimeSession: async () => ({ feedAudio() {}, async stop() {}, abort() {} }),
  recognizeFile: async () => [],
});

function invalidParam(fn: () => unknown): AmiVoiceError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AmiVoiceError);
    expect((e as AmiVoiceError).code).toBe("invalid-param");
    return e as AmiVoiceError;
  }
  throw new Error("expected the value to be refused");
}

describe("input validators", () => {
  it("checkToken: a non-empty string with no whitespace, `=`, quote or control character", () => {
    expect(checkToken("engine", "-a-general")).toBe("-a-general");
    expect(checkToken("engine", "-a-general-input")).toBe("-a-general-input");
    for (const bad of ["", "a b", "a\tb", "a\nb", "a=b", 'a"b', "a　b", "a\u0000b", 7, null, undefined, {}, ["a"]]) {
      invalidParam(() => checkToken("engine", bad));
    }
  });

  it("checkText: a string with no double quote or control character (spaces and `=` are fine)", () => {
    expect(checkText("profileWords", "AMI あみ|AmiVoice あみぼいす")).toBe("AMI あみ|AmiVoice あみぼいす");
    expect(checkText("segmenterProperties", "useDiarizer=1 diarizerAlpha=1e-20")).toBe("useDiarizer=1 diarizerAlpha=1e-20");
    expect(checkText("profileId", "")).toBe("");
    for (const bad of ['x" y="1', "a\nb", "a\rb", "a\tb", "a\u007fb", 7, true, {}, [], null, undefined]) {
      invalidParam(() => checkText("profileId", bad));
    }
  });

  it("checkFlag: a boolean, never a string", () => {
    expect(checkFlag("noLog", true)).toBe(true);
    expect(checkFlag("noLog", false)).toBe(false);
    for (const bad of ["false", "true", 0, 1, "", null, undefined, {}]) invalidParam(() => checkFlag("noLog", bad));
  });

  it("checkInterval: a non-negative integer of milliseconds", () => {
    expect(checkInterval("resultUpdatedInterval", 0)).toBe(0);
    expect(checkInterval("resultUpdatedInterval", 1000)).toBe(1000);
    for (const bad of [-1, -1.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, "100", null, undefined]) {
      invalidParam(() => checkInterval("resultUpdatedInterval", bad));
    }
  });

  it("an error names the input and the problem, never the value", () => {
    const err = invalidParam(() => checkText("profileId", 'SECRETVALUE" x="1'));
    expect(err.message).toBe("invalid profileId: holds a double quote");
    expect(invalidParam(() => checkToken("engine", "SECRET VALUE")).message).not.toMatch(/SECRET/);
    expect(invalidParam(() => checkText("profileId", { a: 1 })).message).toBe("invalid profileId: expected a string, got object");
    expect(invalidParam(() => checkText("profileId", ["a"])).message).toMatch(/got an array$/);
  });

  it("checkRecognitionOptions: absent optional members pass; a present one follows its rule", () => {
    expect(() => checkRecognitionOptions({ engine: "-a-general", codec: "LSB16K" })).not.toThrow();
    expect(() => checkRecognitionOptions({
      engine: "-a-general", codec: "LSB16K", profileId: "p", profileWords: "a b", keepFillerToken: true,
      resultUpdatedInterval: 100, segmenterProperties: "useDiarizer=1", noLog: false,
    })).not.toThrow();
    invalidParam(() => checkRecognitionOptions({ engine: "a b", codec: "LSB16K" }));
    invalidParam(() => checkRecognitionOptions({ engine: "-a-general", codec: "" }));
    invalidParam(() => checkRecognitionOptions({ engine: "-a-general", codec: "LSB16K", noLog: "false" as never }));
    invalidParam(() => checkRecognitionOptions({ engine: "-a-general", codec: "LSB16K", profileId: 'a"b' }));
  });
});

describe("AmiVoiceCore inputs are checked when written", () => {
  it("a refused write throws `invalid-param` and keeps the previous value", () => {
    const core = new AmiVoiceCore(provider());
    core.engine = "-a-medical";
    core.profileId = "p1";
    core.noLog = true;
    core.resultUpdatedInterval = 200;

    invalidParam(() => { core.engine = "-a-general noInputTimeout=1 recognitionTimeout=1"; });
    invalidParam(() => { core.codec = "LSB16K x=1"; });
    invalidParam(() => { core.profileId = 'x" segmenterProperties="useDiarizer=1'; });
    invalidParam(() => { core.profileWords = "a\nb"; });
    invalidParam(() => { core.segmenterProperties = { useDiarizer: 1 } as never; });
    invalidParam(() => { core.noLog = "false" as never; });
    invalidParam(() => { core.keepFillerToken = "false" as never; });
    invalidParam(() => { core.resultUpdatedInterval = -1.5; });

    expect(core.engine).toBe("-a-medical");
    expect(core.codec).toBe("LSB16K");
    expect(core.profileId).toBe("p1");
    expect(core.profileWords).toBe("");
    expect(core.segmenterProperties).toBe("");
    expect(core.noLog).toBe(true);
    expect(core.keepFillerToken).toBe(false);
    expect(core.resultUpdatedInterval).toBe(200);
    // A refused write is the setter's throw — not something published to `error`.
    expect(core.error).toBeNull();
  });

  it("`null` / `undefined` still reset every input, and `\"\"` resets engine / codec", () => {
    const core = new AmiVoiceCore(provider());
    core.engine = "-a-medical"; core.codec = "MSB16K"; core.profileId = "p"; core.profileWords = "w";
    core.keepFillerToken = true; core.resultUpdatedInterval = 5; core.segmenterProperties = "s"; core.noLog = true;

    core.engine = null; core.codec = undefined; core.profileId = null; core.profileWords = undefined;
    core.keepFillerToken = null; core.resultUpdatedInterval = undefined; core.segmenterProperties = null; core.noLog = undefined;

    expect([core.engine, core.codec, core.profileId, core.profileWords]).toEqual(["-a-general", "LSB16K", "", ""]);
    expect([core.keepFillerToken, core.resultUpdatedInterval, core.segmenterProperties, core.noLog]).toEqual([false, 0, "", false]);
    core.engine = "-a-medical"; core.engine = "";
    core.codec = "MSB16K"; core.codec = "";
    expect([core.engine, core.codec]).toEqual(["-a-general", "LSB16K"]);
  });

  it("over the control channel the refusal is the `setWithAck` rejection, with the code", async () => {
    const pair = memoryTransportPair();
    const core = new AmiVoiceCore(provider());
    new RemoteShellProxy(core, pair.server);
    const proxy = createRemoteCoreProxy(AmiVoiceCore.wcBindable, pair.client);

    await expect(proxy.setWithAck("profileId", 'x" segmenterProperties="useDiarizer=1'))
      .rejects.toMatchObject({ name: "AmiVoiceError", code: "invalid-param", message: "invalid profileId: holds a double quote" });
    await expect(proxy.setWithAck("noLog", "false")).rejects.toMatchObject({ code: "invalid-param" });
    await expect(proxy.setWithAck("profileId", { a: 1 })).rejects.toMatchObject({ code: "invalid-param" });
    await expect(proxy.setWithAck("resultUpdatedInterval", -1.5)).rejects.toMatchObject({ code: "invalid-param" });
    expect(core.profileId).toBe("");
    expect(core.noLog).toBe(false);

    await proxy.setWithAck("profileId", "p1");
    expect(core.profileId).toBe("p1");
  });
});

describe("the request builders refuse what the Core would have refused", () => {
  const base: RecognitionOptions = { engine: "-a-general", codec: "LSB16K" };

  it("buildStartCommand: no value adds a parameter of its own", () => {
    invalidParam(() => buildStartCommand({ ...base, engine: "-a-general noInputTimeout=1" }, "KEY"));
    invalidParam(() => buildStartCommand({ ...base, profileId: 'x" segmenterProperties="useDiarizer=1' }, "KEY"));
    invalidParam(() => buildStartCommand({ ...base, profileWords: "a\nb" }, "KEY"));
    invalidParam(() => buildStartCommand({ ...base, keepFillerToken: "false" as never }, "KEY"));
    invalidParam(() => buildStartCommand({ ...base, resultUpdatedInterval: -1.5 }, "KEY"));
    // The refusal does not quote the command (it would carry the APPKEY).
    expect(invalidParam(() => buildStartCommand({ ...base, codec: "A B" }, "SECRETKEY")).message).not.toMatch(/SECRETKEY/);
  });

  it("buildStartCommand: valid values are written as before, spaces quoted", () => {
    expect(buildStartCommand({
      ...base, profileId: "p1", profileWords: "AMI あみ", keepFillerToken: true,
      resultUpdatedInterval: 1000, segmenterProperties: "useDiarizer=1",
    }, "KEY")).toBe(
      's LSB16K -a-general profileId=p1 profileWords="AMI あみ" keepFillerToken=1 resultUpdatedInterval=1000 segmenterProperties="useDiarizer=1" authorization=KEY',
    );
  });

  /** The `d` parameter the provider posts for a file job. */
  async function dParamFor(options: RecognitionOptions): Promise<string> {
    let d = "";
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        d = String((init.body as FormData).get("d"));
        return { ok: true, status: 200, json: async () => ({ sessionid: "J" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({ status: "completed", segments: [] }), text: async () => "" };
    }) as unknown as typeof fetch;
    await new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock, pollIntervalMs: 0 })
      .recognizeFile(new Uint8Array([1]), options);
    return d;
  }

  it("the HTTP `d` parameter: the bare engine alone, else URL-encoded <key>=<value> pairs", async () => {
    expect(await dParamFor(base)).toBe("-a-general");
    expect(await dParamFor({ ...base, profileId: "p1" })).toBe("grammarFileNames=-a-general profileId=p1");
    expect(await dParamFor({ ...base, noLog: true })).toBe("grammarFileNames=-a-general loggingOptOut=True");
    // A value cannot add a pair: the space and the `=` are encoded.
    expect(await dParamFor({ ...base, profileId: "x loggingOptOut=False", noLog: true }))
      .toBe("grammarFileNames=-a-general profileId=x%20loggingOptOut%3DFalse loggingOptOut=True");
  });

  it("the HTTP path refuses an invalid option before any request is made", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const p = new AmiVoiceProvider({ appKey: "KEY", fetch: fetchMock });
    await expect(p.recognizeFile(new Uint8Array([1]), { ...base, engine: "-a-general x=1" }))
      .rejects.toMatchObject({ code: "invalid-param" });
    await expect(p.recognizeFile(new Uint8Array([1]), { ...base, noLog: "false" as never }))
      .rejects.toMatchObject({ code: "invalid-param" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
