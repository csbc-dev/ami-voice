import { createLSB16KEncoder, frameLevel } from "../audio/pcmEncoder.js";
import { PCM_WORKLET_NAME, pcmWorkletSource } from "../audio/worklet.js";
import { raiseError } from "../raiseError.js";

export interface MicCaptureHandlers {
  /** One already-framed `LSB16K` PCM chunk ready to stream. */
  onFrame(bytes: Uint8Array): void;
  /** RMS input level for a mic meter. */
  onLevel(level: number): void;
  /**
   * The capture failed AFTER it started: a frame that could not be encoded,
   * the microphone track ending (the device was removed, the permission was
   * revoked), the audio context leaving `running`. Reported once; the capture
   * delivers nothing afterwards, and the Shell ends the session (SPEC §13).
   * A failure while starting rejects `start()` instead.
   */
  onError(err: unknown): void;
}

/**
 * Browser-only microphone data plane (docs/adr/0001 Case C, docs/adr/0005).
 * `getUserMedia` → `AudioContext` → `AudioWorklet` → downsample/PCM-encode.
 * The encoded frames go to `onFrame`; the Shell relays them on the binary
 * audio channel (remote) or into `AmiVoiceCore.feedAudio` (local).
 */
export class MicCapture {
  private _stream: MediaStream | null = null;
  private _ctx: AudioContext | null = null;
  private _node: AudioWorkletNode | null = null;
  private _source: MediaStreamAudioSourceNode | null = null;
  /**
   * Bumped by every `stop()`. `start()` captures the current value and re-checks
   * it after each `await`, so a `stop()` that races an in-flight `start()` WINS:
   * `getUserMedia` (or `addModule`) is past its guard once it resolves, but the
   * generation mismatch lets `start()` release the freshly obtained device
   * instead of arming a live mic the Shell already tore down (latent edge a).
   */
  private _generation = 0;

  async start(handlers: MicCaptureHandlers): Promise<void> {
    if (this._ctx) return;
    const mediaDevices = globalThis.navigator?.mediaDevices;
    if (!mediaDevices?.getUserMedia) {
      raiseError("getUserMedia is unavailable; mic capture requires a secure browser context");
    }
    const generation = this._generation;

    const stream = await mediaDevices.getUserMedia({ audio: true });
    // A `stop()` interleaved with the pending `getUserMedia` already ran (it
    // bumped `_generation` and nulled the fields). Release this just-granted
    // device and bail rather than build a live capture graph with no session.
    if (generation !== this._generation) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this._stream = stream;

    const ctx = new AudioContext();
    this._ctx = ctx;
    // The encoder carries the resampling position across frames (SPEC §13). It
    // refuses an input rate below 16 kHz here, once, before anything streams:
    // checked per frame, a low-rate context raised one error per 128-sample
    // frame (hundreds a second) while the session and the mic stayed up.
    let encode: (frame: Float32Array) => Uint8Array;
    try {
      encode = createLSB16KEncoder(ctx.sampleRate);
    } catch (err) {
      this.stop();
      throw err;
    }
    // A context created outside a user gesture starts `suspended` and delivers
    // no frames; ask once (not awaited: without a gesture it may never settle).
    if (ctx.state === "suspended") void ctx.resume?.().catch(() => { /* stays suspended */ });

    const blobUrl = URL.createObjectURL(
      new Blob([pcmWorkletSource], { type: "application/javascript" }),
    );
    try {
      await ctx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    // A `stop()` during `addModule` likewise wins: tear down what we built here.
    if (generation !== this._generation) {
      this._stream?.getTracks().forEach((track) => track.stop());
      // A racing stop() may already have closed THIS ctx (it targets the same
      // field), so close() can reject with InvalidStateError on an already-closed
      // context — swallow it rather than leak an unhandled rejection.
      void ctx.close().catch(() => { /* already closing */ });
      this._stream = null;
      this._ctx = null;
      return;
    }

    const node = new AudioWorkletNode(ctx, PCM_WORKLET_NAME);
    this._node = node;
    // One report per capture, and nothing after it: the Shell tears the capture
    // down in response, but a frame already queued must not raise it again.
    let failed = false;
    const fail = (err: unknown): void => {
      if (failed || generation !== this._generation) return;
      failed = true;
      handlers.onError(err);
    };
    node.port.onmessage = (event: MessageEvent): void => {
      if (failed) return;
      try {
        const frame = event.data as Float32Array;
        handlers.onLevel(frameLevel(frame));
        const bytes = encode(frame);
        if (bytes.length > 0) handlers.onFrame(bytes);
      } catch (err) {
        fail(err);
      }
    };
    // The capture can end without this class stopping it: the device is
    // unplugged or the permission revoked (the track's `ended`), or the context
    // is suspended / interrupted / closed by the platform. No frame follows, so
    // the session would sit `recognizing` with a silent mic until AmiVoice's 60 s
    // without data. `stop()` detaches both listeners before it ends the track
    // and closes the context itself.
    for (const track of stream.getAudioTracks?.() ?? []) {
      track.onended = () => fail(new Error("the microphone track ended (the device was removed or its permission revoked)"));
    }
    let wasRunning = ctx.state === "running";
    ctx.onstatechange = () => {
      if (ctx.state === "running") { wasRunning = true; return; }
      if (wasRunning) fail(new Error(`the audio context stopped running (${ctx.state})`));
    };

    const source = ctx.createMediaStreamSource(stream);
    this._source = source;
    // Source → worklet only. We deliberately do NOT connect to destination,
    // so the mic is not played back through the speakers.
    source.connect(node);
  }

  stop(): void {
    // Win any in-flight start(): a start() awaiting getUserMedia/addModule will
    // see this bumped generation after its await and release the device.
    this._generation++;
    if (this._node) {
      this._node.port.onmessage = null;
      this._node.disconnect();
    }
    this._source?.disconnect();
    if (this._ctx) this._ctx.onstatechange = null;
    this._stream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    void this._ctx?.close().catch(() => { /* already closing */ });
    this._node = null;
    this._source = null;
    this._stream = null;
    this._ctx = null;
  }
}
