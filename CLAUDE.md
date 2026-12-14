# CLAUDE.md

This repository (`@csbc-dev/ami-voice`) is intended to become a re-packaged member of the `csbc-dev/arch` architecture family. The design target is a declarative **speech-recognition component for the AmiVoice cloud API** (アドバンスト・メディアの音声認識 API), built on top of `wc-bindable-protocol` and shaped by the same CSBC rules used in the neighboring `ai-agent`, `auth0`, and `s3-uploader` packages.

Both transports — the default two-channel **relay path** and the opt-in **browser-direct path** — **are implemented and green** (`npm run build` clean; 610 unit + 35 Node integration + 15 real-browser Playwright tests), and **Phase 3 hardening is done** (deployment security profile, structured logging, coverage gate, and the SPEC §10.1 upstream-drop policy all shipped). What remains is only the **real-AmiVoice smoke run** (gated on `AMIVOICE_APPKEY`) and the **user-driven release** (version bump + manual `npm publish`); auto-reconnect and telephony-codec expansion stay deferred enhancements — see *Implementation status* at the end of this document, the sequenced [docs/implementation-plan.md](docs/implementation-plan.md), and the consolidated remaining-work brief [docs/implementation-brief.md](docs/implementation-brief.md). This document serves two purposes:

1. capture the architectural intent and the contract the implementation holds to, and
2. define the boundaries that the remaining implementation work must follow.

---

## 1. Overview of wc-bindable-protocol

A framework-agnostic, minimal protocol that lets any class extending `EventTarget` declare its reactive properties. Reactivity systems — React, Vue, Angular, Svelte, Solid, Preact, Lit, Alpine, Marko, Mithril, Qwik, Riot, Stencil, VanJS, plus the non-framework reactivity libraries MobX, RxJS, and TC39 Signals — can then bind to arbitrary components without framework-specific glue code. (The upstream `@wc-bindable/*` family ships **20 lockstep packages at v0.14.0**: `core`, `remote`, the `composite` composition profile, and 17 adapters; `1.0.0-rc.2` is on the `next` dist-tag. This package targets `@wc-bindable/core` / `@wc-bindable/remote` at `^0.14.0` — see [.claude/skills/release/SKILL.md](.claude/skills/release/SKILL.md). Since 0.10, `@wc-bindable/remote` enforces a strict `JsonValue` gate in both directions: every bindable property value the Core exposes — including `error` — must be a plain JSON value (no `Error` instances, no `undefined` members, no `NaN`, and since 0.13 no string with an unpaired surrogate), and inputs/arguments sent from the browser likewise.)

### Core idea

- The component author declares **what** is bindable.
- The framework consumer decides **how** to bind it.
- Neither side needs to know about the other.

### How to declare

Just write a schema in the `static wcBindable` field.

```javascript
class MyFetchCore extends EventTarget {
  static wcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      { name: "value", event: "my-fetch:value-changed" },
      { name: "loading", event: "my-fetch:loading-changed" },
    ],
    inputs: [{ name: "url" }, { name: "method" }],
    commands: [{ name: "fetch", async: true }, { name: "abort" }],
  };
}
```

| Field | Required | Role |
|---|---|---|
| `properties` | Yes | Properties that announce state changes via `CustomEvent` (output) |
| `inputs` | No | Configurable properties (input; declaration only, no automatic sync) |
| `commands` | No | Invokable methods (for remote proxies and tooling) |

### How binding works

An adapter only needs to:

1. Read `target.constructor.wcBindable`
2. Verify `protocol === "wc-bindable" && version === 1`
3. For each `property`, read `target[name]` immediately to deliver the initial value, then subscribe to `event`

`bind()` is at most around 20 lines. Framework adapters fit in a few dozen lines.

### Out of scope (deliberately)

- Automatic two-way sync
- Form integration
- SSR / hydration
- Runtime schema validation beyond what a package performs for its own inputs

### Why `EventTarget`

Requiring `EventTarget` rather than `HTMLElement` lets the same protocol work in non-browser runtimes such as Node.js / Deno / Cloudflare Workers. `HTMLElement` is a subclass of `EventTarget`, so Web Components are automatically compatible.

Reference: [wc-bindable-protocol/SPEC.md](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC.md)

---

## 2. Overview of the Core/Shell Bindable Component (CSBC) architecture

Built on top of wc-bindable-protocol, CSBC structurally eliminates framework lock-in by moving business logic, especially async work, out of the framework layer and into the Web Component side.

### The problem it solves

The real migration cost in frontend systems is not templates but async logic coupled to framework lifecycle APIs such as `useEffect`, `onMounted`, and `onMount`. Templates can usually be rewritten mechanically. Async orchestration cannot.

### Three-layer structure

1. **Headless Web Component layer** - encapsulates async work (HTTP, WebSocket, media capture, timers, retries, state transitions) and state (`value`, `loading`, `error`, etc.).
2. **Protocol layer (wc-bindable-protocol)** - exposes the state through `static wcBindable` and `CustomEvent`.
3. **Framework layer** - binds to the protocol and renders state. No domain async logic belongs here.

### Core / Shell separation

The headless layer is split into two parts. The invariant is not that the Shell must always be thin. The invariant is where decisions live.

- **Core (`EventTarget`) - owns decisions**
  Business logic, policy, request shaping, timeout and retry rules, authorization-sensitive behavior, state transitions, event emission. If kept DOM-free, it is portable to Node.js / Deno / Workers.
- **Shell (`HTMLElement`) - owns only undelegatable execution**
  DOM lifecycle, framework-facing attributes and properties, local trigger wiring, browser-only work, transport setup.

The enabling pattern is **target injection**: the Core constructor accepts an arbitrary `EventTarget` and dispatches all events to it. When the Shell passes `this`, Core events fire directly from the DOM element with no re-dispatch layer.

### Four canonical cases

| Case | Core location | Shell role | Examples |
|---|---|---|---|
| A | Browser | Thin wrapper around a browser-bound Core | `auth0-gate` (local) |
| B1 | Server | Command-mediating thin Shell | `ai-agent` (remote), `lambda` |
| B2 | Server | Observation-only thin Shell | `feature-flags` |
| C | Server | Shell that runs a browser-only data plane | `s3-uploader`, `passkey-auth`, `stripe-checkout` |

Case C is **not** a deviation from CSBC principles. It is a **first-class case**. It arises whenever there is a data plane that can only run in the browser (direct upload, WebRTC, WebUSB, the `File System Access API`, **microphone capture via `getUserMedia` / `AudioWorklet`**, anything dependent on a user gesture, etc.). A "fat" Shell is fine **as long as decisions still live in the Core**.

> Invariant:
> **The Core owns every decision. The Shell only does what cannot be delegated.**

### Three boundaries it crosses

| Boundary | Crossing actor | Mechanism |
|---|---|---|
| Runtime boundary | Core (`EventTarget`) | DOM-free code running in Node.js / Deno / Workers |
| Framework boundary | Shell (`HTMLElement`) | Attribute mapping + `ref` binding |
| Network boundary | `@wc-bindable/remote` | Proxy `EventTarget` + JSON wire protocol |

`@wc-bindable/remote` is a pair of `RemoteShellProxy` (server side) and `RemoteCoreProxy` (client side). It pushes the Core fully onto the server while keeping the client-side `bind()` unchanged. WebSocket is the default transport; anything that satisfies the minimal `ClientTransport` / `ServerTransport` interfaces (MessagePort / BroadcastChannel / WebTransport / …) can be swapped in.

Reference: [csbc-dev/arch](https://github.com/csbc-dev/arch/blob/main/README.md)

---

## 3. Target package shape for `@csbc-dev/ami-voice`

This section describes the intended implementation target for the repository.

> **Design decision log.** The architectural choices summarized below are recorded one-by-one as ADRs under [docs/adr/](docs/adr/) (index: [docs/README.md](docs/README.md)). When this section and an ADR disagree, the ADR is authoritative for the *decision* and this section must be brought back in sync. Key records: CSBC classification ([ADR 0001](docs/adr/0001-csbc-case-classification.md)), APPKEY residency & remote-first default ([ADR 0002](docs/adr/0002-appkey-residency-and-remote-first.md)), real-time audio transport ([ADR 0003](docs/adr/0003-realtime-audio-transport.md)), bindable surface ([ADR 0004](docs/adr/0004-bindable-surface.md)), audio capture & codec ownership ([ADR 0005](docs/adr/0005-audio-capture-and-codec-ownership.md)), dual-mode transport — relay default + browser-direct opt-in ([ADR 0006](docs/adr/0006-transport-baseline-after-one-time-appkey.md)), and the derived `speakers` speaker view ([ADR 0007](docs/adr/0007-diarization-speaker-view.md)).
>
> **Spec, plan & open questions.** The normative contract (bindable surface, two-channel transport, AmiVoice protocol, security/error/cancellation invariants) lives in [SPEC.md](SPEC.md). The sequenced delivery plan (phases, ordered tasks, critical path, decision gates) lives in [docs/implementation-plan.md](docs/implementation-plan.md). The unresolved decisions and stub boundaries live in [docs/implementation-notes.md](docs/implementation-notes.md) (Q1–Q14). The remaining work consolidated into one actionable brief lives in [docs/implementation-brief.md](docs/implementation-brief.md). Roles: ADR = *why*, SPEC = *what*, implementation-plan = *when/in what order*, implementation-notes = open *how*, implementation-brief = the remaining-work build sheet.

### What AmiVoice is

[AmiVoice API](https://acp.amivoice.com/) is Advanced Media's Japanese cloud speech-recognition service. It exposes two surfaces this package cares about:

- **Real-time recognition (WebSocket).** A streaming interface (`wss://acp-api.amivoice.com/v1/`, plus a no-logging variant `wss://acp-api.amivoice.com/v1/nolog/` — the trailing slash is load-bearing; dropping it silently re-enables logging) that accepts live audio frames and pushes back interim and finalized recognition results as the speaker talks. The wire protocol is a small command/event grammar:
  - client → server: `s <audio_format> <grammar_file_names> <key>=<value> … authorization=<APPKEY>` (start; e.g. `s 16K -a-general resultUpdatedInterval=1000 authorization=…`), `p` + raw audio bytes (binary frames), `e` (end of audio). The server acks each as `s` / `p` / `e` (or `<cmd> <error>` on failure).
  - server → client events: `S` (speech-segment start, + ms timestamp), `E` (speech-segment end, + ms timestamp), `C` (recognition started), `U` (interim/updating result), `A` (fixed/accepted result), `G` (server info). The `A` payload is the full result JSON (`text`, `confidence`, `starttime`, `endtime`, `tags`, `utteranceid`, and `tokens[]` of `written` / `spoken` / `confidence` / `starttime` / `endtime`); the `U` payload is a lighter hypothesis (`text` + `tokens`, **no** segment-level `confidence`).
- **File recognition (HTTP).** A synchronous endpoint (`POST https://acp-api.amivoice.com/v1/recognize`) for short audio, and an asynchronous job endpoint for long files: **v2 (recommended)** `POST https://acp-api-async.amivoice.com/v2/recognitions` to enqueue (returns a `sessionid`), then `GET .../v2/recognitions/{sessionid}` with `Authorization: Bearer <APPKEY>` to poll (`queued` → `started` → `processing` → `completed` / `error`); a legacy **v1** lives at `/v1/recognitions`. HTTP-form params: `u` = APPKEY, `d` = engine config string (`grammarFileNames`, `loggingOptOut`, `contentId`, …), `a` = audio file, `c` = codec.

Authentication for every surface is an **APPKEY** (passed as `authorization=<APPKEY>` in the real-time `s` command, and as the `Authorization` field in the HTTP forms). **The APPKEY is a credential and must never reach the browser.**

### Where AmiVoice fits in CSBC

`@csbc-dev/ami-voice` **straddles Case C and Case B1**, depending on mode — analogous to how `@csbc-dev/auth0` straddles A and B1.

- **Real-time mode → Case C.** The microphone **data plane is browser-pinned**: `getUserMedia` requires a user gesture, and capture/downsampling/PCM framing run in an `AudioWorklet`. That part can only live in the browser. The **decisions** — engine/grammar selection, profile-word registration, codec policy, connection lifecycle, and result normalization — and the **APPKEY** live in `AmiVoiceCore` (the Core, an `EventTarget`) on the server. `<ami-voice>` (the Shell, an `HTMLElement`) captures and frames mic audio and surfaces recognition state locally through wc-bindable-protocol.

  > **Honest tradeoff vs. `s3-uploader`.** In `s3-uploader`, bytes go browser → S3 directly and never traverse the control channel, so server cost is `O(connections × signing_rate)`. AmiVoice real-time is different: because the APPKEY must stay server-side and AmiVoice's real-time endpoint authenticates with the raw APPKEY in the `s` command, **the default safe design relays audio frames through the server** (browser → server → AmiVoice WSS). Crucially, the `@wc-bindable/remote` wire is **JSON-only (`JsonValue`)**, so binary audio cannot ride it — the relay is **two channels**: a JSON control channel (`@wc-bindable/remote`: state + `start`/`stop`/`abort` commands + `engine`/`codec` inputs) and a **separate binary WebSocket** for the audio bytes, correlated by a session id. Server cost therefore scales with audio volume, not just connection count. A direct-from-browser variant (mic in browser, server only mints a credential) is only viable if a short-lived / one-time APPKEY mechanism is available; do not connect the browser straight to AmiVoice with the permanent APPKEY. (That one-time-APPKEY mechanism is now **confirmed**, so browser-direct is a planned **opt-in** mode while the relay stays the default — [ADR 0006](docs/adr/0006-transport-baseline-after-one-time-appkey.md).) Full rationale: [ADR 0003](docs/adr/0003-realtime-audio-transport.md).

- **File mode → Case B1.** File recognition is control-plane work. The Core performs the HTTP recognition (v1 always uses the async v2 `recognitions` enqueue + poll path; a sync `recognize` / size-threshold selection remains open — Q8) with the APPKEY and normalizes the result; the Shell only issues `recognize(file)` commands and binds the result state. There is no browser-only data plane here beyond handing the Core a `File` / `Blob`.

> Invariant for this package:
> **The Core owns every recognition decision and holds the APPKEY. The Shell owns only the microphone data plane and DOM wiring.**

### Package intent

`@csbc-dev/ami-voice` should be a declarative speech-recognition component. It is not a visual widget. It is an I/O node that connects framework code to live recognition state.

The intended default mode is **remote-first** for credential safety:

- Browser code talks to an authoritative parent tag, `<ami-voice>`.
- The Shell proxies through `@wc-bindable/remote`.
- The server-side Core holds the APPKEY, talks to AmiVoice (WSS for real-time, HTTP for file mode), and emits bindable state transitions.

### Intended bindable surface

Single source of truth lives in the parent tag and the Core.

Parent tag, `<ami-voice>`:

| Kind | Names |
|---|---|
| properties | `recognizing`, `connected`, `transcript`, `interim`, `segments`, `speakers`, `confidence`, `level`, `loading`, `error`, `mode` |
| inputs | `engine` / `grammarFileNames`, `codec`, `profileId`, `profileWords`, `keepFillerToken`, `resultUpdatedInterval`, `segmenterProperties`, `noLog` |
| commands | `start` (async), `stop`, `abort` / `reset` |

> `remoteUrl` is a **deployment attribute** (`remote-url`), not a wcBindable input — like `mode` / `transport`, it configures the element rather than binding recognition state, and is intentionally absent from `CORE_INPUT_NAMES` / the `static wcBindable` inputs.

Property notes:

- `transcript` is the accumulated **finalized** text (from `A` events); `interim` is the current in-progress hypothesis (from `U` events). Keep these two separate — UIs typically render finalized text solid and interim text greyed.
- `segments` is the structured history (text + confidence + token timings) so consumers do not have to re-parse `transcript`.
- `speakers` is the derived, **final-only** speaker view (one labeled turn per finalized segment; from token `label` with diarization, `""` otherwise) so consumers don't re-walk tokens for "who said what" ([ADR 0007](docs/adr/0007-diarization-speaker-view.md)). `segments[].tokens[].label` stays the source of truth.
- `level` is a browser-computed input-level value for a mic meter. It is the one property that originates in the Shell's data plane rather than the Core; treat it as Shell-projected UI state, not a recognition decision.

Optional child projection tags (e.g. an `<ami-voice-segments>` that renders only finalized segments, or an `<ami-voice-meter>` for the input level) may be added later, but they must be **projection-only**: inputs and commands stay parent-owned.

### Responsibility split

- **Core responsibilities**
  - Hold the APPKEY; never expose it on the wire to the browser.
  - Validate recognition inputs (engine/grammar, codec, profile words).
  - Open and own the AmiVoice connection (WSS for real-time, HTTP for file mode) and its lifecycle.
  - Drive the real-time command protocol (`s` / `p` / `e`) and parse `S` / `E` / `C` / `U` / `A` events.
  - Normalize AmiVoice errors into a stable package-level error shape.
  - Emit all bindable state transitions (`recognizing`, `transcript`, `interim`, `segments`, `speakers`, `confidence`, `connected`, `error`).

- **Shell responsibilities**
  - Own DOM lifecycle, attribute/property mapping, and trigger wiring.
  - Run the browser-only mic data plane: `getUserMedia`, `AudioWorklet` capture, downsample to the configured codec, frame audio, and stream it to the Core.
  - Project `level` for UI meters.
  - Keep recognition authority, APPKEY, and transport choice out of the Shell.

### Source layout (as implemented)

```text
src/
|- index.ts                 ← browser barrel (default export)
|- server.ts                ← Node-safe barrel (no HTMLElement-backed code)
|- bootstrapAmiVoice.ts     ← one-shot setup that registers <ami-voice>
|- registerComponents.ts    ← customElements.define wiring
|- config.ts                ← config store read at element-connect time
|- processEnv.ts            ← reads AMIVOICE_REMOTE_CORE_URL / AMIVOICE_APPKEY from env
|- types.ts                 ← IAmiVoiceProvider, recognition options, normalized result types
|- raiseError.ts            ← consistent error-dispatch helper for the Shell
|- normaliseError.ts        ← error shaping (applies redact.ts): toSerializedError = the Core's JSON-safe published `error`; normaliseError = Shell-side errors; toError = direct-mode rejection + the Core's server-side `originalError` (always an Error)
|- redact.ts                ← redactSecrets: redacts the provider's APPKEY / service password by value (registerKnownSecret, internal, not exported) plus the authorization= / Bearer / u= / spw= / JSON-member patterns, before logging / crossing to the browser; choke-point used by normaliseError + server logger; also exported from /server. redactErrorInPlace: the deep in-place redaction behind toError (not exported)
|- errorCodes.ts            ← AmiVoice result-code → normalized AmiVoiceErrorCode union (+ retryable); `timeout` / `channel-lost` are also raised by the package itself
|- inputValidation.ts       ← an input must stay ONE `s` / `d` parameter and have its type (checkRecognitionOptions); used by the Core's setters and again by the request builders
|- speakerView.ts           ← derived final-only speaker view (toSpeakerSegment; ADR 0007)
|- wellFormed.ts            ← toWellFormed: unpaired surrogate → U+FFFD for the strings the Core publishes (remote ≥ 0.13 refuses them as JsonValue)
|- createAmiVoiceServer.ts  ← relay + direct server helper (control, binary audio, session table; transport:"direct" mint route; injectable Logger)
|- core/
|  \- AmiVoiceCore.ts       ← Core (EventTarget). Owns recognition decisions + state; relay opens upstream, direct mints (transport option)
|- components/
|  |- AmiVoice.ts           ← <ami-voice> Shell (HTMLElement). local / relay / direct mode resolution
|  |- remoteConnection.ts   ← browser-side control-URL validation + binary audio channel open
|  |- realtimeSocket.ts     ← browser-direct: DirectBrowserProvider + openDirectRealtimeSession (ADR 0006)
|  \- micCapture.ts         ← getUserMedia + AudioWorklet data plane
|- audio/
|  |- pcmEncoder.ts         ← downsample + PCM (LSB16K) framing; createLSB16KEncoder keeps the resampling position across frames
|  |- flowControl.ts        ← level-throttle rate limiter + audio back-pressure guard
|  \- worklet.ts            ← AudioWorklet processor source
|- protocol/
|  |- wnnProtocol.ts        ← s/p/e command builder + S/E/C/U/A/G event parser
|  \- realtimeSession.ts    ← shared RealtimeSocket + runRealtimeSession loop (relay + direct)
|- providers/
|  \- AmiVoiceProvider.ts   ← default IAmiVoiceProvider; holds the APPKEY, owns the AmiVoice WSS/HTTP I/O + one-time-APPKEY mint + prepareDirectSession; reads AMIVOICE_APPKEY
\- auto/
   |- auto.js               ← side-effect entry: bootstrapAmiVoice() with defaults
   \- remoteEnv.js          ← side-effect entry: enables remote mode, reads URL from env
```

### Intended public entry points

Mirror the family convention (see `s3-uploader`): a browser-targeted default barrel plus a Node-safe `/server` barrel and side-effect `/auto` entries.

| subpath | environment | exports (intended) |
|---|---|---|
| `@csbc-dev/ami-voice` | browser | `bootstrapAmiVoice`, `WcsAmiVoice`, `AmiVoiceCore`, `AmiVoiceProvider`, types |
| `@csbc-dev/ami-voice/server` | Node | `AmiVoiceCore`, `AmiVoiceProvider`, recognition helpers, types — **no `HTMLElement`-based code** |
| `@csbc-dev/ami-voice/auto` | browser (side-effect) | calls `bootstrapAmiVoice()` so `<ami-voice>` registers on import |
| `@csbc-dev/ami-voice/auto/remoteEnv` | browser (side-effect) | enables remote mode and reads the WS URL from `AMIVOICE_REMOTE_CORE_URL` |

When adding server-safe helpers, mirror the export in both `src/index.ts` and `src/server.ts`. Browser-only helpers (anything touching `getUserMedia`, `AudioWorklet`, `HTMLElement`) are exported **only** from `src/index.ts`.

### Conventions to follow (shared with the family)

- **Class name vs. tag name.** Default tag is `<ami-voice>`; the exported class is `WcsAmiVoice`. The `Wcs` prefix is the package-wide class namespace shared across `@wc-bindable/*`. Grep tag names in templates, class names in JS/TS.
- **Event-name suffix.** Every observable property dispatches `ami-voice:<name>-changed` (including booleans like `recognizing-changed`). The one exception is `error`, which dispatches as `ami-voice:error` (no suffix) because it is a signal, not a state transition. Do not "improve" this locally — every binder in the ecosystem depends on it.
- **APPKEY discipline.** The APPKEY lives only in the Core / provider and is read from the environment (`AMIVOICE_APPKEY`). It must never appear in `wcBindable` inputs, never cross the wire to the browser, and never be logged.
- **Start ordering is deliberate.** `<ami-voice>`.`start()` waits for the Shell's own unanswered `stop` / `start` calls (`_inFlight`) before sending `start`. The Core refuses `start` while `recognizing` / `loading`, including during a graceful stop's drain, and does not queue it. Do not "simplify" this by sending immediately or by queueing in the Core (SPEC §10.2). The Core's session callbacks are bound to their session generation (`_handlers(generation)`), and `stop()` only tears down its own session: a closed session's late `onclose` must never touch the next one (SPEC §10). Lifecycle tests need an upstream whose `close()` reports asynchronously (`fakeUpstream`), not `recordingProvider`.
- **One thing at a time.** A Core runs a realtime session or a file job, never both (`_starting`, `_fileJob`; SPEC §19). `recognizeFile()` on a busy Core publishes `cancelled` and resolves `[]`; `start()` during a file job resolves `null` with no error; `stop()` does not touch a file job; `abort()` / `reset()` cancel it through the `AbortSignal` handed to the provider. Do not let the two overlap "for convenience": a recording's `stop()` used to drop the job's result with no error, and the first of two jobs to finish cleared `loading` for both. Pinned by `__tests__/amiVoiceCoreExclusive.test.ts`.
- **Relay: the audio is flushed before `e`, and a session is flushed once.** The `stop` command and the audio travel on different sockets, so `AmiVoiceCore.stop()` awaits the helper's `audioDrained` (the helper closes the session's audio socket and waits for the close, at most `audioDrainTimeoutMs`; on timeout the socket is detached) before the session's `stop()`. The audio socket's close (`endAudio`) and the `stop` command both end the session; whichever comes second joins the flush in progress (`_stopping`, keyed by the session generation). Do not send `e` at once (14 of 20 frames of 32 KiB arrived after it), and do not drop the join (the session's `stop()` would run twice). Pinned by `__tests__/serverHelperAudioChannel.test.ts`, `__tests__/amiVoiceCoreExclusive.test.ts` and `tests/integration/channels.e2e.test.ts` (SPEC §18).
- **The audio socket belongs to its session.** One per token (`already-attached`), none for a session that is being stopped (`session-ending`); the helper closes it when the session ends, and a socket that outlives its session feeds nothing (`conn.audio !== socket`). Its close under a live session ends the session through `endAudio`, with `channel-lost` unless the close code is 1000, 1005 or absent. Text frames (`isBinary === false`) and empty frames are dropped (SPEC §10, §11.3).
- **Channel loss is the Shell's to notice, and nothing reconnects by itself.** `_controlLost` stops the data plane, clears the bound session state (relay) or aborts the in-page session (direct), publishes `channel-lost` only when a session or a start was cut, and drops the connection; the next `start()` reconnects and replays the cached inputs. While a direct mint is in flight (`_minting`) the provider callback throws the `channel-lost` error and the in-page Core publishes it: `_controlLost` must not publish a second one. `_dataPlaneFailed` covers a lost audio socket and a failed capture: stop capture, a graceful `stop`, and the element's own error only if the server published none by then. Do not add automatic reconnection without an ADR (SPEC §10.4, §22). Pinned by the control-loss / audio-loss blocks of `__tests__/remoteWireShell.test.ts` and, in a real Chromium, `tests/browser/channels.browser.spec.ts`.
- **An error the Shell raised survives the Core's `null`** (`_shellError`). In relay the bound `error` has two writers, and the initial `sync` carries the Core's `error: null`, which used to wipe a codec refusal raised right after insertion. Only a newer error, the element's next accepted `start()`, or `reset()` replaces it (SPEC §17).
- **Inputs are checked twice and never echoed.** `src/inputValidation.ts` runs in the Core's setters and again in `buildStartCommand` / the provider's `d` builder: a value must stay ONE parameter and have its type. Messages name the input and the problem, never the value. Do not coerce (`"false"` is not `false`), and do not relax the `"` rule: AmiVoice defines no escape for a quote inside a quoted `s` value. The element's `start()` waits for its input acks and refuses while an input stands refused (SPEC §7.2).
- **A failed `A` is not a segment, and an error response ends the session once.** An `A` with a result code clears `interim`, appends nothing, and publishes every code but `o`; the session goes on. After the start, `p <error>` and an unsolicited `s` / `e <error>` go through `failSession`; an `e <error>` that answers the loop's own `e` is published and settles the stop. A response text holding `timeout occurred` becomes `timeout`. Pinned by `__tests__/realtimeSessionResponses.test.ts`. **None of this has been run against the real AmiVoice** (SPEC §8, §10.3).
- **The encoder is stateful.** `createLSB16KEncoder` / `createDownsampler` carry the resampling position across capture frames; rounding each 128-sample frame on its own sent 16 125 samples a second from a 48 kHz context. `MicCapture` checks the rate once at start and reports a capture failure once (`fail`: a frame that cannot be encoded, the track's `ended`, the context leaving `running`). Do not go back to the one-shot `encodeLSB16K` per frame (SPEC §13).
- **HTTP limits.** `requestTimeoutMs` (20 s) stays below `@wc-bindable/remote`'s 30 s call limit on purpose: a stalled one-time APPKEY issuance then reaches the browser as its own error, not as a lost control channel. The job's overall deadline aborts the request in flight, and a signal that is already aborted sends no request (SPEC §10.3, §19).
- **No server stack or cause on the wire, but both in the log.** Upstream wc-bindable-protocol#38 is fixed (remote ≥ 0.11 omits `stack` / `cause` from `throw` envelopes by default), and the helper still needs `withoutThrowInternals`: the envelope is the only place it sees a failed call, so its shell opts in (`includeStack: true, includeCause: true`) and the wrapper logs the redacted originals (`onThrow`), then sends the browser a copy without `stack` / `cause` and with its strings redacted (`forTheBrowser`). The opt-in and the wrapper go together: never opt in on an unwrapped transport, and do not drop the opt-in (the log loses the stack and cause; `serverHelperGuards.test.ts` / the `server stack traces stay on the server` block of `remoteWireCore.test.ts` pin both sides). Do not move this into `toError` / the Core: in-process and local-mode errors keep their stack (SPEC §17).
- **`engine` / `codec` reset on `""`** as well as on `null` / `undefined`, because they are positional `s` tokens (SPEC §7.2). Other inputs store `""` as given. Don't widen this to booleans: `noLog=""` is ambiguous.
- **The Core re-shapes the direct-session result** (`toDirectSessionInfo`) to exactly `{ endpoint, sCommand }`. A malformed result rejects with `invalid-param`, naming only the field and its type (or that it holds an unpaired surrogate). Never echo values: `sCommand` carries the one-time APPKEY. Never `toWellFormed` them either: that would alter the credential.
- **Every string the Core publishes is made well-formed** (`toWellFormed`: an unpaired surrogate → U+FFFD) — segment / token strings in `normalizeSegment` / `toSegment` / `toInterim`, `interim`, and `toSerializedError`'s fields; the direct-session result is rejected instead, not repaired (above). Remote ≥ 0.13 refuses such a string as a `JsonValue`, so one in `segments` would drop every later update until `reset()` (SPEC §8, §17). Keep the helper: `String.prototype.toWellFormed` is ES2024 (past the ES2020 lib), and a lookbehind regex is a parse error in older Safari, where the in-page Core runs. Pinned by `__tests__/wellFormed.test.ts` and the unpaired-surrogate case in `remoteWireCore.test.ts`.
- **`AmiVoiceCore.originalError` is server-only; never declare it in `wcBindable`.** It is the `toError`-shaped exception behind the published `error`: the same instance for an `Error`, with the APPKEY redacted **in place** from `message`, `stack`, the whole `cause` chain and extra fields (`redactErrorInPlace`, iterative; plain data holding the APPKEY is replaced by a redacted copy, never edited). If the APPKEY sits where it cannot be overwritten (a frozen cause, a read-only or getter-only field), `toError` fails closed and rebuilds the error like a frozen Error. Do not "simplify" this to a copy (breaks identity) or to recursion (a stack overflow swallowed by the getter catch fails open). It is assigned in `_setError` before `ami-voice:error` is dispatched, and is `null` exactly when `error` is.
  - Declaring it would push the server stack / cause to every client via `sync` / `update` (SPEC §14, §17).
  - It covers only published failures. Rejections (direct mint, any remote `throw`) go to the helper's `logger`.
  - Pinned by `AmiVoiceCore.originalError — …` in `__tests__/remoteWireCore.test.ts`. Same name and meaning as `S3Core.originalError`.
- **`redactSecrets` is `/server`-only.** It is exported from `src/server.ts` for applications' own logs, and deliberately NOT mirrored in `src/index.ts`. This is an exception to the rule that server-safe helpers are exported from both entries. Pinned by `__tests__/serverEntry.test.ts` and `tests/integration/packageExports.test.ts`.
- **Redaction is value-first, patterns second.**
  - Keep the registrations in the `AmiVoiceProvider` constructor and in `createAmiVoiceRelayServer` (from env). Do not apply `redactSecrets` to the outgoing requests themselves (the `s` command, forms, headers).
  - Keep `registerKnownSecret` unexported (pinned by `serverEntry.test.ts` / `packageExports.test.ts`). Do not register the one-time APPKEY per session: the registry would grow without bound.
  - Keep the `authorization=<redacted>` output as is, for compatibility. The pattern false positives (`bearer token`, `?u=`) are intended; do not narrow the patterns without a value-based fallback.
  - Values shorter than 8 characters, or overlapping the placeholder, are not registered, for idempotence (SPEC §14).
  - `forTheBrowser` also redacts the strings that reach the browser, not only strips `stack` / `cause`.
- **A throwing socket `send` never escapes `onopen`.** `runRealtimeSession` sends the APPKEY-bearing `s` command from `socket.onopen`, inside the socket's own event dispatch. A `send` that throws there fails the handshake like an `s` rejection: reject with the thrown value as is, clear the connect timer, `closeQuietly()`. Do not wrap or redact it in the loop: the Core's `toError` is the choke-point, and the value becomes `originalError` (the same instance). Do not let it propagate either: it would reach `uncaughtException` / the browser's global `error` unredacted. Pinned by `__tests__/realtimeSendRedaction.test.ts` and the "a send of the `s` command that throws" block in `__tests__/realtimeSession.test.ts` (SPEC §17).
- **No socket or session throw escapes the realtime loop, the Core or the server helper after the handshake either.** `feedAudio` runs from the relay audio channel's `message` listener and from the mic's frame callback; `abort()` runs from the element's `disconnectedCallback` and from the helper's `dispose()` (the integrator's control-socket `close` listener). In relay, a throw in either is the server process's `uncaughtException`.
  - A `p` send that throws ends the session once (`failSession`): `onError` with the value as is, then `onClose` without waiting for the socket's close, then `closeQuietly()`. `closeReported` / `released` turn the close it triggers, later frames and events, and `stop()` / `abort()` into no-ops.
  - Every close the loop makes is `closeQuietly()`: from an event, a timer, `feedAudio`, the graceful stop's `finish()`, and `abort()`. So `stop()` always settles and `abort()` always returns.
  - An `open` after the handshake settled sends nothing (no `s`, so no APPKEY) and closes the socket again.
  - `AmiVoiceCore.abort()` runs `_teardownSession()` in a `finally`, and `reset()` clears in a `finally`, so a custom session whose `abort()` throws is torn down all the same. The throw stays the caller's: the remote `abort` / `reset` command rejects with it (stripped by `withoutThrowInternals`), and it is not published to `error`. `dispose()` catches and logs it (`logThrown`). Do not swallow it in `abort()`: `remoteWireCore.test.ts` / `providerHttpRedaction.test.ts` pin the rejection.
  - `AmiVoiceCore.feedAudio` contains a custom session's throw: `_setError` (value as is), then `_teardownSession()`, then the session's `abort()` quietly, in that order, so whatever the abort reports finds inert callbacks. Nothing happens if the generation moved during the call (the session ended itself). The release of a session whose handshake was cancelled (`start()`) is quiet too.
  - The helper's audio-listener `try/catch` is a last line of defence: it logs once per audio connection and publishes nothing. Do not make it publish (a second `error`) or decide anything about the session.
  - Do not "simplify" `failSession` to wait for the socket's `onclose`: a custom socket may never report it, and a platform one would report it as a second, `upstream` error. Pinned by the last four `runRealtimeSession — …` blocks of `__tests__/realtimeSession.test.ts`, `AmiVoiceCore: a custom session that throws` in `__tests__/amiVoiceCore.test.ts`, the last block of `__tests__/serverHelperLogging.test.ts`, and `__tests__/realtimeSocketGuards.test.ts` (SPEC §14.6, §17, §18).
- **The server helper never lets the integrator's logger or transport take the process down.**
  - Every helper log record goes through `log`, which swallows the integrator's logger throw (that record is lost, nothing else). Its call sites include the Core's dispatch (`onCoreError`) and `handleControlConnection` / `handleAudioConnection`. Never call `options.logger` directly, and never report a logger throw through `logThrown` (it would call the logger again).
  - `dispose()` runs `shell.dispose()` then `core.abort()`, each in its own `try` → `logThrown`. The shell's own close-time dispose is guarded in `withoutThrowInternals`'s `onClose`: it runs inside the transport's socket `close` dispatch, ahead of the integrator's `close` listener. Keep that guard.
  - An integrator's own `ami-voice:*` listener that throws is NOT contained: Node's `EventTarget` reports it (and an async listener's rejection) as `uncaughtException` after `dispatchEvent` returns. Do not "fix" this by overriding `addEventListener`; README / SPEC §14 tell integrators to catch inside the listener. Pinned by `__tests__/serverHelperGuards.test.ts`; change the docs with it.
  - Tests of the server Core's event dispatch need `// @vitest-environment node`: in the unit suite, happy-dom's `EventTarget` replaces Node's and rethrows a listener's throw from `dispatchEvent`.
- **Configure once, before connect.** `bootstrapAmiVoice()` / `setConfig()` runs once before any element is connected. Re-configuring after connect leaves already-connected elements on cached settings — undefined behavior.
- **Clean teardown on disconnect.** On `disconnectedCallback`, stop the `AudioWorklet`, release the `MediaStream` tracks, close both channels, and abort the Core session (an abort-equivalent teardown — no graceful `e` flush; SPEC §18). Leaking a live mic or an open WSS after the element is gone is a bug. The abort completes even when the upstream socket's `close()` throws.

### Implementation constraints

- Keep the Core transport-agnostic behind an abstraction such as `IAmiVoiceProvider` rather than hard-coding one AmiVoice client path everywhere.
- Keep browser code free of the APPKEY and any AmiVoice secret.
- Treat real-time protocol framing (`s`/`p`/`e`), event parsing (`S`/`E`/`C`/`U`/`A`), result normalization, and error taxonomy as Core concerns.
- If `abort()` cannot stop an in-flight provider call at the transport layer, define it as cancellation of local result delivery plus mic teardown, and make that limitation explicit in the README.
- Prefer one Core instance per addressable recognition surface, not a global dispatcher.

### Implementation status

**Phases 1, 2, and the Phase 3 hardening are implemented end to end and green** — `npm run build` is clean and tests pass (**610 unit + 35 Node integration + 15 real-browser Playwright**), with a coverage gate (`npm run test:coverage`) over the portable logic layer. Implemented and tested: the bindable surface and Core state machine ([src/core/AmiVoiceCore.ts](src/core/AmiVoiceCore.ts)), the `s`/`p`/`e` builder + `S`/`E`/`C`/`U`/`A`/`G` parser ([src/protocol/wnnProtocol.ts](src/protocol/wnnProtocol.ts)), the shared realtime session loop ([src/protocol/realtimeSession.ts](src/protocol/realtimeSession.ts)), the PCM/`LSB16K` encoder ([src/audio/pcmEncoder.ts](src/audio/pcmEncoder.ts)), the Shell with local/relay/direct modes ([src/components/AmiVoice.ts](src/components/AmiVoice.ts)), the browser-direct path ([src/components/realtimeSocket.ts](src/components/realtimeSocket.ts)), the provider realtime WSS loop + `recognizeFile` (async v2) + one-time-APPKEY mint + `prepareDirectSession` ([src/providers/AmiVoiceProvider.ts](src/providers/AmiVoiceProvider.ts)), error-code normalization ([src/errorCodes.ts](src/errorCodes.ts)), the derived speaker view ([src/speakerView.ts](src/speakerView.ts)), and the relay + direct server helper with injectable structured logging, which logs the server `stack` and `cause` of every remote `throw` reply and strips them from what the browser gets ([src/createAmiVoiceServer.ts](src/createAmiVoiceServer.ts); `withoutThrowInternals` over a shell that opts in to `includeStack` / `includeCause`). A runnable example ([examples/relayServer.mjs](examples/relayServer.mjs)) and a user-facing README are in place; both transports are proven end to end in Node ([tests/integration/](tests/integration/)) and a real browser ([tests/browser/](tests/browser/)).

**Browser-direct (`transport="direct"`, [ADR 0006](docs/adr/0006-transport-baseline-after-one-time-appkey.md))** is done: the server mints a one-time, IP-restricted APPKEY + approved `s` over the control channel; the browser opens the AmiVoice WSS itself and streams audio direct, reusing the relay path's `runRealtimeSession` loop and result normalization (no parallel paths). The permanent APPKEY never leaves the server and the bindable surface is byte-identical (a contract test guards that `transport` never reaches it).

**Phase 3 hardening is done:** upstream-drop policy (unsolicited close → `error` + `connected=false`, finalized `transcript` preserved, explicit restart — SPEC §10.1), the derived final-only `speakers` view ([ADR 0007](docs/adr/0007-diarization-speaker-view.md), resolving Q6), Shell codec rejection (a `codec` the v1 data plane cannot encode is refused on `start()`, not silently downgraded — SPEC §13; telephony codecs 8K/MULAW/ALAW remain out of scope per Q9), the deployment security profile (SPEC §14 + the example's `authenticatePeer`/`authorize` seam), injectable structured logging on the server helper, and the coverage gate.

**Session and channel hardening (2026-12, after 0.3.0)** is done: failed utterances and AmiVoice error responses (SPEC §8, §10.3), the channels and the session ending together with `channel-lost` (§10, §10.4, §11.3), the audio flushed before `e` (§18), a recording and a file job never at once plus the HTTP limits (§19), input validation (§7.2), and the exact-rate stream encoder with single-shot capture failures (§13). These change observable behaviour (new error codes `timeout` / `channel-lost`, refused calls that used to be accepted), so the release that carries them is a minor bump at least. The channel and capture failures are exercised in a real Chromium; **nothing in this group has been run against the real AmiVoice** — its error responses and time limits are implemented from the AmiVoice documentation and a scripted fake.

What is **not** done yet: a **real-AmiVoice smoke run** (paid APPKEY, gated behind `AMIVOICE_APPKEY`) and the **user-driven release** (version bump + `npm publish`, performed manually). The sequenced view is in [docs/implementation-plan.md](docs/implementation-plan.md), the remaining work consolidated into one brief is in [docs/implementation-brief.md](docs/implementation-brief.md), and the resolved/remaining tuning decisions are in [docs/implementation-notes.md](docs/implementation-notes.md); the normative status table is [SPEC.md § 23](SPEC.md). The release skill in `.claude/skills/release/SKILL.md` gates on a publishable, non-`file:`-dependency manifest.
