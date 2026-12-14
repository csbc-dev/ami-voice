# AmiVoice Component SPEC

This document defines the design contract for the `@csbc-dev/ami-voice` package. The AmiVoice transport is implemented and tested — the realtime WSS loop (relay + browser-direct) and the async-v2 HTTP file path both run in `AmiVoiceProvider` (see the status table in §23); what remains is the real-AmiVoice smoke run and the user-driven release. This SPEC is the normative "what"; the **why** lives in [docs/adr/](docs/adr/); the open **how** decisions live in [docs/implementation-notes.md](docs/implementation-notes.md).

The package target is a declarative speech-recognition component built with CSBC and `wc-bindable-protocol`, wrapping Advanced Media's **AmiVoice** cloud recognition API. It is **remote-first**: recognition authority and the APPKEY stay in a privileged server runtime, while the browser custom element exposes bindable state and runs the microphone data plane.

Requirements language (MUST / SHOULD / MAY) follows [BCP 14](https://www.rfc-editor.org/info/bcp14).

## 1. Scope

This SPEC covers:

- the public component model (`<ami-voice>`)
- the bindable state / input / command contract
- the recognition result model (interim vs finalized)
- the realtime and file recognition modes
- the two-channel transport contract (JSON control + binary audio)
- the upstream AmiVoice protocol the Core speaks
- security, error, and cancellation invariants

This SPEC does not cover:

- exact file layout or build tooling (see [CLAUDE.md](CLAUDE.md))
- the packaging / release workflow (see [.claude/skills/release/SKILL.md](.claude/skills/release/SKILL.md))
- AmiVoice account provisioning or billing
- unresolved implementation decisions (see [docs/implementation-notes.md](docs/implementation-notes.md))

## 2. Problem statement

Real-time speech recognition couples two things that pull in opposite directions: the **microphone data plane**, which can only run in the browser (`getUserMedia` needs a user gesture; capture runs on the audio thread), and the **APPKEY credential**, which must never reach the browser. AmiVoice's realtime endpoint authenticates with the raw APPKEY embedded in its start command, so a naïve browser-direct integration leaks the credential to every client.

The package resolves this by keeping recognition authority and the APPKEY server-side (the Core) while the browser owns only mic capture (the Shell), relaying audio to the server.

## 3. Quality priorities

In priority order:

1. **Credential safety** — the APPKEY never reaches the browser, by construction.
2. **Stable public contract** — the bindable surface is transport-independent: it is identical for the relay and the direct transport (§11.4).
3. **Correct interim/final semantics** — consumers can render in-progress vs accepted text correctly.
4. **Low first-implementation risk** — one realtime transport path that works end to end.
5. **Bandwidth efficiency** — not a goal of the default transport (the relay sends audio through the server). The opt-in direct transport (§11.4) trades Core authority for it.

## 4. Architectural model

The package is CSBC, straddling two canonical cases ([ADR 0001](docs/adr/0001-csbc-case-classification.md)):

- **Realtime recognition → Case C.** Browser-pinned mic data plane; server-side Core owns decisions and the APPKEY.
- **File recognition → Case B1.** Control-plane HTTP work owned entirely by the Core.

> **Invariant.** The Core owns every recognition decision and holds the APPKEY. The Shell owns only the microphone data plane and DOM wiring.

## 5. Component model

The package exposes **one authority-bearing custom element, `<ami-voice>`** (default tag; class `WcsAmiVoice`). All inputs and commands live on it. Optional child tags MAY be added later but MUST be projection-only (render a slice of parent state; declare no inputs or commands) ([ADR 0004](docs/adr/0004-bindable-surface.md)).

## 6. Source of truth

The `AmiVoiceCore` (an `EventTarget`) is the single source of truth for recognition state. In remote mode it runs on the server behind a `@wc-bindable/remote` proxy; in local (dev-only) mode it runs in the page via target injection. The Shell never holds recognition authority — it forwards Core state and adds only Shell-projected UI state.

## 7. Public contract — bindable surface

The element declares a `static wcBindable` (protocol `"wc-bindable"`, version `1`). Event naming is `ami-voice:<name>-changed`, except `error`, which is the unsuffixed signal `ami-voice:error`.

### 7.1 Properties (observable outputs)

| Property | Type | Origin | Meaning |
|---|---|---|---|
| `recognizing` | `boolean` | Core | A realtime session is active. |
| `connected` | `boolean` | Core | Core ↔ AmiVoice upstream connection is open. |
| `transcript` | `string` | Core | Accumulated **finalized** text (from `A` events). |
| `interim` | `string` | Core | Current in-progress hypothesis (from `U` events). |
| `segments` | `RecognitionSegment[]` | Core | Structured finalized history. |
| `speakers` | `SpeakerSegment[]` | Core | Speaker-labeled finalized turns, derived from `segments`. **Final-only** (updates on `A`, never `U`) ([ADR 0007](docs/adr/0007-diarization-speaker-view.md)). |
| `confidence` | `number` | Core | Latest finalized-segment confidence. **Final-only** (updates on `A`, never `U`). |
| `loading` | `boolean` | Core | A start / file request is in flight. |
| `error` | `SerializedError \| Error \| null` | Core/Shell | Last error (signal). Core-published errors are a plain JSON-safe `{ name, message, code?, resultCode?, retryable? }` in every mode; an error the Shell raises itself (codec rejection, mic or capture failure, a lost channel, a refused start, a rejected control-channel call) is an `Error` (§17). |
| `level` | `number` | **Shell** | Mic input level for a meter (data-plane projection, not a Core decision). |
| `mode` | `"local" \| "remote"` | Shell | Active mode. |

`transcript` and `interim` MUST remain separate properties; they MUST NOT be merged. `confidence` MUST NOT be updated from a `U` payload.

Details the table leaves open:

- `transcript` is the finalized texts concatenated in order, with no separator. A consumer that needs one builds its text from `segments`.
- `confidence` is `0` until the first finalized segment (and again after `reset()`).
- `interim` belongs to its session: it is cleared by a finalized result, by a failed utterance (§8) and when the session ends for any reason (§10), so it is never visible in the next session.
- `level` keeps its last value when capture stops; it is not reset to `0`.
- `mode` is `"remote"` for the relay and the direct transport alike (`transport` is not on the bindable surface — §11.4).
- In relay mode a property is the control channel's latest update. Right after a synchronous `reset()` / `abort()` the getters still return the previous values until the server's update arrives: bind the events instead of reading back.

### 7.2 Inputs

Inputs are Core policy, forwarded by the Shell. An input MUST be applied before a `start()` that depends on it. All eight count: each changes what is sent to AmiVoice (`noLog` decides whether AmiVoice keeps the audio). Over the remote channel a binder writes them with `await setWithAck()`. The element does it itself: its `start()` waits for the input writes the server has not acknowledged yet, and while the latest write of any input was REFUSED by the Core (below) it refuses to start — an `invalid-param` `error` naming the input, no session — until that input is written again. (The Core keeps the previous value of a refused input, so the session would otherwise run on that value, and the Core's `start` would clear the refusal from `error`.)

| Input | Type | AmiVoice mapping |
|---|---|---|
| `engine` | `string` | `grammar_file_names` (e.g. `-a-general`) |
| `codec` | `string` | `audio_format` (e.g. `LSB16K`) |
| `profileId` | `string` | `profileId` |
| `profileWords` | `string` | `profileWords` |
| `keepFillerToken` | `boolean` | `keepFillerToken` |
| `resultUpdatedInterval` | `number` | `resultUpdatedInterval` (ms). `0`, the default, omits the parameter and leaves AmiVoice's own default in force; AmiVoice's `resultUpdatedInterval=0` (no interim events) cannot be requested through this input. |
| `segmenterProperties` | `string` | `segmenterProperties` |
| `noLog` | `boolean` | selects the `/nolog/` endpoint |

**Validation.** The inputs are client-writable, and each one is written into the `s` command (§12) or the file path's `d` parameter (§19). In `s` a space separates the parameters and a value holding a space is written in double quotes; AmiVoice defines no escape for a double quote inside it. A value could therefore add parameters of its own (`engine = "-a-general noInputTimeout=1"`, `profileId = 'x" segmenterProperties="useDiarizer=1'`), which an operator who authorizes `engine` against an allow-list would not see. The Core MUST refuse a value that cannot be written as exactly one parameter, and MUST refuse a value of the wrong type instead of coercing it:

| Input | Accepted |
|---|---|
| `engine`, `codec` | a non-empty string with no whitespace, `=`, `"` or control character (after the resets below) |
| `profileId`, `profileWords`, `segmenterProperties` | a string with no `"` and no control character (U+0000–U+001F, U+007F). Spaces and `=` are part of real values and are quoted by the builder |
| `keepFillerToken`, `noLog` | a boolean (`"false"` is refused, not read as true) |
| `resultUpdatedInterval` | a non-negative integer |

A refused write throws an `AmiVoiceError` (`invalid-param`) whose message names the input and the problem, never the value, and the input keeps its previous value. Over the control channel that is the `setWithAck` rejection; the element publishes it to `error`. The request builders (`buildStartCommand`, the `d` parameter) apply the same check again, so a custom Core or a direct caller of the provider cannot build such a request either. The Core does not check a value against what AmiVoice accepts (an unknown engine, an `audio_format` AmiVoice does not know): AmiVoice answers that. Which engines / profiles a peer may use remains the operator's decision (§14, checklist 2); this check only guarantees that an approved value stays one parameter.

**Reset (`null` / `undefined`).** Assigning `null` — or, in-process, `undefined` — to any input MUST reset it to its default rather than store the value: `engine` → `-a-general`, `codec` → `LSB16K`, `profileId` / `profileWords` / `segmenterProperties` → `""` (omitted from `s`), `keepFillerToken` / `noLog` → `false`, `resultUpdatedInterval` → `0` (omitted from `s`). `undefined` and non-finite numbers are not `JsonValue`s and cannot cross the control channel (`@wc-bindable/remote` ≥ 0.10 rejects them), so the element forwards `undefined` (e.g. React 19 removing a prop) and `NaN` / `±Infinity` as `null`. (wc-bindable SPEC-extensions § Producer guidance for inputs, P1/P2.)

**Reset (`""`).** An empty string MUST likewise reset `engine` and `codec` to their defaults. They are the positional `grammar_file_names` / `audio_format` tokens of `s` (§12), where an empty value is never valid — stored, it would build `s  -a-general …` or `s LSB16K  authorization=…`. The element forwards `""` as given (an `engine=""` / `codec=""` attribute, or the property set to `""`), and the Core applies the reset. Every other input keeps `""` as written: for `profileId` / `profileWords` / `segmenterProperties` it already is the default, and for the boolean / number inputs it is not part of their type (it is falsy, so it adds nothing to `s`).

**Attributes.** `engine`, `codec` and `profile-id` are written when the attribute is set; removing the attribute does not reset the input (assign `null` to the property for that). `no-log` is a boolean attribute and follows its presence. The element decides whether it can encode `codec` from its own copy of the input, case-insensitively (§13); the Core writes the value into `s` as given. `mode`, `transport` and `remote-url` are deployment settings read when the element connects: changing them on a connected element is not supported (re-insert it).

**Before connect.** Inputs MAY be set before the element connects — as initial attributes (`engine`, `codec`, `profile-id`, `no-log`) or as properties of a not-yet-connected element. The element caches them and MUST apply them to the Core it connects to, in every mode: replayed with `setWithAck` over the control channel (relay / direct — the server Core) and assigned to the in-page Core when that Core is created (local / direct). The same holds for a re-connected element's fresh Core. A `null` / `undefined` reset made before connect is not replayed: a fresh Core already holds the default. (A `""` is replayed like any value; the Core resets `engine` / `codec` on it.)

### 7.3 Commands (element surface)

| Command | Async | Meaning |
|---|---|---|
| `start` | yes | Begin a realtime session; establishes a session id and starts mic capture. |
| `stop` | yes | **Graceful**: stop capture, flush (`e`), await the trailing final result, settle. |
| `abort` | no | **Immediate**: drop the AmiVoice session, audio channel, and mic; no final result. |
| `reset` | no | `abort()` then clear `transcript` / `interim` / `segments` / `speakers` / `confidence` / `error`. |

The element's `start()` resolves to nothing: the session id is internal to the element. It needs a connected element (§10.2). A second `start()` while the element's own data plane is live is ignored without an error; a `start` the Core refuses because it is still busy is reported (§17). `stop()` with no session does nothing.

`recognizeFile` (Case B1) is a **Core** command, not an element command. The element command surface is realtime-focused; file recognition is reached through the Core / a server entry. `stop` and `abort` are load-bearing because cancellation over `@wc-bindable/remote` is producer-side — `AckOptions.signal` / `timeoutMs` settle only the caller's Promise and send no upstream cancellation ([ADR 0003 §5](docs/adr/0003-realtime-audio-transport.md), [ADR 0004](docs/adr/0004-bindable-surface.md)).

## 8. Recognition result model

The Core normalizes AmiVoice payloads; raw wire JSON is never exposed as public state.

- **`RecognitionToken`**: `{ written, spoken, confidence, starttime, endtime, label?, language? }`. `label` only with speaker diarization; `language` only on multilingual engines.
- **`RecognitionSegment`** (finalized, from `A`): `{ text, confidence, starttime, endtime, tokens, utteranceid? }`.
- **`InterimResult`** (from `U`): `{ text, tokens }` — **no** segment-level `confidence` (AmiVoice does not send one on `U`).
- **`SpeakerSegment`** (derived, final-only — [ADR 0007](docs/adr/0007-diarization-speaker-view.md)): `{ label, text, starttime, endtime, confidence }`. One per finalized segment, in order, exposed as the `speakers` property. `label` is the segment's speaker id (the first token carrying a non-empty `label`, with `segmenterProperties="useDiarizer=1"`), or `""` when not diarized — consumers treat `""` as a single/unknown speaker and MAY group `speakers` by `label` for a per-speaker transcript. `segments[].tokens[].label` remains the source of truth; `speakers` is a convenience projection.

On a finalized result the Core MUST: append the segment to `segments`, append its derived turn to `speakers`, append its text to `transcript`, set `confidence` to the segment's confidence, and clear `interim`.

**A failed utterance is not a result.** AmiVoice reports an utterance it could not recognize as an `A` event whose result `code` is not empty and whose `text` is empty. The Core MUST NOT append it to `segments` / `speakers` / `transcript` and MUST NOT change `confidence`; it clears `interim`, since the utterance is over. Code `o` (rejected below the confidence threshold) is not reported: AmiVoice also returns it when no speech could be detected, so it follows any stretch of noise. Every other code is published to `error` with its normalized code (§17) and AmiVoice's message. The session continues either way, and the next utterance is recognized normally.

**Malformed events.** A payload that is not valid JSON is read as an empty one: a malformed `U` clears `interim`, and a malformed `A` appends an empty segment (AmiVoice is not known to send either). `G` and events of an unknown type are ignored. Of `results`, only the first entry is read.

The Core MUST re-normalize every finalized segment it accepts — including one a custom `IAmiVoiceProvider` hands over — to exactly the model above: non-finite numbers become `0`, non-strings `""`, an unpaired surrogate in a string becomes U+FFFD, optional members (`utteranceid`, token `label` / `language`) are omitted unless they are strings, and unknown keys are dropped. `segments` / `speakers` cross the control channel as strict `JsonValue`s; a single `undefined` member or `NaN` would make `@wc-bindable/remote` ≥ 0.10 drop every later `segments` update, and so would an unpaired surrogate (`"\uD800"`) since 0.13. The `interim` text is made well-formed the same way.

## 9. Recognition modes

- **Realtime (Case C).** Microphone → two-channel relay → AmiVoice WSS → interim/final results. The element's primary mode.
- **File (Case B1).** A `File` / `Blob` recognized over HTTP. The Core POSTs to the async endpoint (v2 recommended) and polls; results append to `segments` / `transcript`. No browser data plane beyond handing the Core the blob.

## 10. Realtime session lifecycle

1. The consumer (optionally) sets inputs (`engine`, `codec`, …) via `setWithAck`.
2. `start()` opens the control session. The Core opens the AmiVoice WSS, sends the `s` command (APPKEY injected), and on success sets `connected` then `recognizing`. `start()` **establishes/returns a session id**.
3. The Shell opens the **binary audio channel**, authenticates it to the session id, and begins streaming captured PCM frames.
4. The server routes audio frames into the AmiVoice session as `p` frames. Interim (`U`) and finalized (`A`) results flow back over the **control channel** as bindable state.
5. `stop()` flushes (`e`), awaits the trailing final result, and tears down both channels. `abort()` tears down immediately.

The Core MUST publish failures to `error` rather than rejecting `start()` (consumers bind state, not wrap calls in try/catch). On disconnect of either channel the Core MUST tear down the AmiVoice session and the paired channel.

**The channels and the session end together (relay).**

- *The audio channel closes under a live session.* No more audio can arrive, so the server ends the session as a graceful stop does: `e`, the trailing final result kept (`AmiVoiceCore.endAudio`). A normal close (WebSocket close code 1000 or 1005, or a socket that reports no code) is the end of the audio and publishes nothing. Any other close publishes `error` with code `channel-lost` first. The element treats a close or error of its audio socket that it did not cause as the same failure: it stops capture and sends `stop`, and publishes `channel-lost` itself only if the server has published no error by the time that `stop` is answered. The failure is reported once.
- *The session ends* — stop, abort, reset, an upstream drop, a failure: the server closes the session's audio socket; the element closes its end and stops capture.
- *The control connection is disposed* (`AmiVoiceControlSession.dispose()`, which the integrator calls from the control socket's `close`): the Core is aborted and the audio socket closed. The element's side of a lost control channel is §10.4.

**What the lifecycle does not do.** The upstream session is opened before the microphone is requested (step 2 precedes step 3), so a permission prompt left unanswered runs against AmiVoice's limit for a session that receives no data (§10.3); in direct mode the one-time APPKEY is used at once after it is minted. Frames captured before the audio channel is open, and frames captured while more than 1 MiB waits unsent on it, are dropped without an error (back-pressure, implementation-notes Q10).

A session the Core has left — stopped, aborted, reset, or closed — MUST NOT affect any later session: whatever it still delivers (a late result or error, and in particular its socket's close, which a platform WebSocket reports only after `abort()` / the graceful stop's `close()` returned) MUST be ignored, and a graceful `stop()` that settles after its session was aborted MUST NOT tear down or publish an error against a session started meanwhile. (Otherwise `abort(); start()` over real sockets loses the new handshake, or drops the new live session while its upstream socket stays open.)

### 10.1 Upstream drop / reconnection (v1)

AmiVoice's realtime endpoint has **no resume**: if the upstream WSS drops mid-stream, the in-flight utterance is lost. The v1 recovery policy is **explicit restart** (implementation-notes Q3):

- On an upstream close the Core did **not** initiate (i.e. not a `stop()`/`abort()`/disconnect teardown), the Core MUST publish an `error` (normalized `code: "upstream"`, in the JSON-safe shape of §17 so it reaches the browser in relay mode) and set `connected = false` (and `recognizing = false`). It MUST require the consumer to call `start()` again to resume — it MUST NOT auto-reconnect in v1.
- Already-**finalized** state MUST be preserved across the drop: `transcript`, `segments`, `speakers` and `confidence` MUST NOT be cleared by the teardown. `interim` is in-flight and MUST be cleared (as at every session end, §7.1). A subsequent `start()` continues appending to the existing `transcript`.
- A teardown the Core initiated (`stop()` graceful close, `abort()`, or a lost-`e`-ack fallback settle — §18) MUST NOT be surfaced as an `error`.

Auto-reconnect (re-opening the upstream and re-sending `s` while keeping the browser session) is a deferred enhancement; if added it MUST still never silently drop finalized `transcript`.

### 10.2 Start ordering (Shell)

`start()` MAY be called as soon as the element is connected — before the control channel has opened or delivered its initial `sync` (the README quick start does this) — and immediately after `stop()` / `abort()` / `reset()` of a previous session, without awaiting it (a "start over" button, toggling during a recording). Such a `start()` begins a **new** session.

**A connected element.** `start()` on an element that is not connected to a document — never inserted, or removed — MUST be refused: it publishes an `error` (`cancelled`) and opens nothing. The element's teardown runs from `disconnectedCallback`, and the listener that stops capture when the session ends is added on connect, so a session started on an unconnected element kept its microphone after the session ended.

**Inputs first.** `start()` waits for the element's unacknowledged input writes, and refuses while one was rejected (§7.2).

**The Shell waits for its own calls.** The Core refuses a `start` while it is `recognizing` or `loading` (§17) and does not queue one: a graceful `stop()` keeps it `recognizing` until the trailing final result / `e` ack (§18), and a start cancelled during its handshake keeps it `loading` until that handshake settles. In every mode the Shell therefore MUST NOT send `start` (`invoke("start")`, or the in-page Core's `start()`) while a `stop` or `start` it sent earlier is still unanswered; it waits for those to settle first (`abort` / `reset` take effect synchronously in the Core and are not waited for). A `stop()` / `abort()` / `reset()` / DOM disconnection during that wait cancels the start: nothing is sent and no mic is armed. The Shell's "already active" notice (§17) is thus reserved for a Core that is still busy after the wait — a session this element did not end. Sequencing its own commands is the Shell's job (like `setWithAck` before a dependent `start()`, §7.2); whether a session may start stays the Core's decision.

**Stale state.** The control channel is ordered and the Core emits `recognizing=true` before `start()` returns the session id (step 2 above), so the client-side state at `invoke("start")`'s reply reflects the server **after** that start, while state received before the reply may **predate** it: the initial `sync` snapshot (`recognizing=false`), or the previous session's `recognizing=false`. In relay mode the Shell therefore:

- MUST NOT treat a `recognizing=false` received while its start waits or its `invoke("start")` is pending as the end of that start's session (no part of the data plane runs before the reply);
- at the reply, MUST arm the data plane (audio channel + mic) only when the session id is non-empty, the bound `recognizing` is `true`, and the start was not cancelled meanwhile; a session id it will not use MUST be released with `abort`;
- when the start is cancelled while pending (`stop()` / `abort()` / `reset()` / DOM disconnection), MUST NOT arm the mic and MUST NOT send an extra `abort` (it could hit a newer start's session): the cancelling command, sent after `start` on the ordered channel — or the control channel's close, which the server answers by disposing the Core (§10) — tears the session down. The cancelled start's own rejection (e.g. the proxy's disposal) is not surfaced as `error`.

In local / direct mode the in-page Core's state is never stale once its `start()` resolves (the previous session's `recognizing=false` can still arrive while the new start waits — it does not end the new start), and the Shell arms the mic only if the Core is `recognizing` at that point (a failed start publishes `error` and leaves `recognizing=false` — §17).

Invariant: no start path leaves a server session running with no data plane attached, or a microphone armed with no session; and a `start()` issued right behind `stop()` / `abort()` / `reset()` is neither refused nor lost.

### 10.3 Time limits and AmiVoice error responses

Every wait has a limit:

| Wait | Limit | When it passes |
|---|---|---|
| Upstream connect + `s` ack | 10 s (`connectTimeoutMs`) | the start fails: `error` code `upstream` |
| `e` ack of a graceful stop | 5 s (`stopTimeoutMs`) | the stop settles, no error (§18) |
| Relay: the audio socket's close before `e` | 1 s (`audioDrainTimeoutMs`) | the stop goes on (§18) |
| A control-channel call; the initial `sync` | 30 s each (the `@wc-bindable/remote` defaults) | the control channel counts as lost (§10.4) |
| One-time APPKEY issuance; each poll of a file job | 20 s (`requestTimeoutMs`) | `error` code `upstream` |
| The enqueue of a file job (it carries the audio) | 300 s (`uploadTimeoutMs`) | `error` code `upstream` |
| A whole file job | 30 min (`pollTimeoutMs`) | `error` code `fatal`; the request in flight is aborted |

`requestTimeoutMs` is below the 30 s of a control-channel call on purpose: a stalled one-time APPKEY issuance then reaches the browser as its own error, not as a lost channel.

The package does not time a live session. AmiVoice does: it ends a realtime session that receives no data for 60 s, one with no speech for 600 s, and any session after 24 h, and reports each as an error response (`e timeout occurred`, `p can't feed audio data to recognizer server`, `… session timeout occurred`).

**An error response ends the session, once.** After the session started, a `p <error>` (AmiVoice answers a `p` only on failure), or an `s <error>` / `e <error>` that does not answer the loop's own `e`, MUST end the session. The response's text is published once to `error` — code `timeout` when it names a time limit (`timeout occurred`), `fatal` otherwise. The session ends as on an upstream close (§10.1: finalized state kept, explicit restart), the loop closes the socket, and neither the close that follows nor any later response is reported. (Left running, every later audio frame drew the same response — one `error` and one log record per frame — and the close replaced the cause with `upstream`.) An `e <error>` that answers the loop's own `e` is published and settles the stop (§18).

### 10.4 Control-channel loss (Shell)

The control channel can fail on its own: its socket closes, a call or the initial `sync` gets no answer within the `@wc-bindable/remote` limit (§10.3), or the peer breaks the wire protocol. On the server the integrator disposes the control session, which aborts the Core (§10). The element MUST notice the loss as well, because the server can no longer tell it anything:

- It stops capture and closes the audio channel.
- Relay: the bound `recognizing`, `connected` and `loading` become `false` and `interim` empties, each with its event. The finalized `transcript` / `segments` / `speakers` / `confidence` stay on display.
- Direct: the in-page session is aborted. The control channel is the server's only hold on a session that AmiVoice would otherwise keep for up to 24 h.
- If a session or a `start()` was cut, it publishes `error` with code `channel-lost`. An idle element publishes nothing.
- It drops the connection. Recovery is **explicit restart**, as in §10.1: the next `start()` opens a new control connection and replays the cached inputs (§7.2). There is no automatic reconnection.

In relay mode a new connection is a new server Core, whose result history starts empty: a consumer that wants to keep the text of the lost session copies it before it restarts. Until then `stop()` / `abort()` do nothing, and `reset()` clears what the element still displays.

A call the Core *refuses* (a remote `throw`, a rejected input) is not a channel failure: the connection stays, and the refusal is the `error`.

## 11. Transport contract

The relay is **two channels** because the `@wc-bindable/remote` wire is JSON-only and cannot carry binary audio ([ADR 0003](docs/adr/0003-realtime-audio-transport.md)).

### 11.1 Control channel (JSON)

`@wc-bindable/remote` over WebSocket. Carries `JsonValue`-shaped traffic only: state observation, the `start`/`stop`/`abort`/`reset` commands (`invoke`), and the inputs (`set`/`setWithAck`). It is the bindable surface's transport and MUST NOT carry audio bytes.

### 11.2 Binary audio channel

A separate WebSocket (`binaryType = "arraybuffer"`) carrying already-framed `audio_format` bytes (default `LSB16K`), browser → server only. It carries no protocol semantics — it is a byte pipe the server feeds into the AmiVoice session. Audio MUST NOT be base64-encoded onto the control channel.

### 11.3 Session correlation

The two channels MUST be correlated by the session id established on `invoke("start")`. The audio channel MUST authenticate to the same logical session (the token is carried in `Sec-WebSocket-Protocol`, not the query string), and the server MUST reject audio frames that do not map to a live session owned by the same authenticated peer.

- **One audio socket per session.** A second connection presenting the same token MUST be rejected (closed); it used to be attached as well, and both streams were mixed into the session.
- **The audio socket belongs to its session**, not to the control connection. When the session ends the server closes it, and a socket that outlives its session feeds nothing — in particular not the next session of the same control connection. A session that is being stopped takes no new audio socket.
- **Audio bytes only.** A text frame and an empty frame are dropped. The server does not check that a frame holds a whole number of samples.

### 11.4 Transport modes (relay default + direct opt-in)

The realtime transport has two modes, selected by deployment config (`transport` option / `transport="relay" | "direct"` attribute), default `"relay"` ([ADR 0006](docs/adr/0006-transport-baseline-after-one-time-appkey.md)). `transport` is deployment configuration; it MUST NOT be a wcBindable property/input/command, and the recognition surface (§7) is identical across modes.

- **Relay (default, v1).** §11.1–§11.3 above. Audio traverses the server; server cost `O(audio volume)`; Core holds the permanent APPKEY and owns `s`/event handling (strongest authority).
- **Direct (opt-in).** On `start()` the server mints a **one-time APPKEY** (`POST https://acp-api.amivoice.com/issue_service_authorization`; short `epi`, optional `ipa`) plus the approved `s`-params, and returns both over the control channel. The browser opens the AmiVoice WSS directly, sends the approved `s`, and streams audio directly. Audio bypasses the server (`O(connections)`); the permanent APPKEY never leaves the server; only a short-lived, IP-restricted token does. Core *decision* authority is **advisory** in this mode — the browser sends `s` and parses events, so a deployment that must enforce engine/grammar/profile server-side MUST validate the mint request rather than trust the client. Implemented via the server helper's `transport: "direct"` mode (mint route, `ipa` bound to the peer where known, degrading to a shorter `epi` with no `ipa` behind NAT/proxy) and the browser's `DirectBrowserProvider`, both sharing the relay path's `runRealtimeSession` loop and result normalization (no parallel paths). The mint's `start` reply MUST be exactly `{ endpoint, sCommand }`, both non-empty strings: the Core re-shapes the provider's `prepareDirectSession` result to those two fields (extra keys — including non-`JsonValue`s — are dropped and never reach the browser) and rejects the mint with an `invalid-param` error naming the bad field and its type (never its value — `sCommand` holds the one-time APPKEY) when either is missing, not a string, empty, or holds an unpaired surrogate (not a `JsonValue` for `@wc-bindable/remote` ≥ 0.13; it is not replaced, since that would alter the credential).

## 12. Upstream AmiVoice protocol (server side)

The Core (or its provider) speaks AmiVoice's realtime ("Wnn") protocol. This is server-side only; it is never exposed to the browser.

- **Endpoints**: `wss://acp-api.amivoice.com/v1/` (logging) / `wss://acp-api.amivoice.com/v1/nolog/` (no logging). The trailing slash is significant.
- **Client → server**: `s <audio_format> <grammar_file_names> <key>=<value> … authorization=<APPKEY>` (start) · `p` + raw audio bytes · `e` (end). AmiVoice answers `s` and `e` — the bare letter on success, `<cmd> <error text>` on failure. A `p` is answered only on failure (`p <error text>`); the loop accepts a bare `p` as well. A value holding a space is written in double quotes, and a double quote inside a value cannot be escaped (§7.2).
- **Server → client events**: `S` (speech-segment start, +ms) · `E` (speech-segment end, +ms) · `C` (recognition started) · `U` (interim JSON) · `A` (final JSON; a non-empty `code` marks a failed utterance — §8) · `G` (server info).
- **File mode**: sync `POST https://acp-api.amivoice.com/v1/recognize`; async **v2 (recommended)** `POST https://acp-api-async.amivoice.com/v2/recognitions` (returns `sessionid`), poll `GET …/v2/recognitions/{sessionid}` with `Authorization: Bearer <APPKEY>` (`queued`→`started`→`processing`→`completed`/`error`); legacy v1 at `/v1/recognitions`.

The command builder (`buildStartCommand`) and event parser (`parseEvent`) are implemented and tested in `src/protocol/wnnProtocol.ts`.

## 13. Audio format / codec contract

The streaming `audio_format` (the `codec` input) is a **Core decision** ([ADR 0005](docs/adr/0005-audio-capture-and-codec-ownership.md)). The Shell encodes to whatever the Core declared and MUST NOT independently choose a format. The default is `LSB16K` (16 kHz, 16-bit signed PCM, little-endian). AmiVoice itself accepts the headerless identifiers `LSB8K…LSB48K` / `MSB8K…MSB48K`, `MULAW`, `ALAW` (case-insensitive); **ADPCM is not supported** for the realtime `audio_format`. The streamed bytes MUST match the format declared to AmiVoice in `s`. Capture, downsampling, PCM framing, and `level` computation are Shell-owned; upsampling is refused.

**Exact rate.** `LSB16K` is 16 000 samples a second over the whole stream, not per chunk: the encoder carries its resampling position from one capture frame to the next (`createLSB16KEncoder` / `createDownsampler`). Rounding each 128-sample frame on its own sent 16 125 samples a second from a 48 kHz context (15 849 from 44.1 kHz, 15 750 from 96 kHz), and AmiVoice's `starttime` / `endtime` drifted by the same share. A capture rate below 16 kHz is refused once, when capture starts: `start()` fails with that error and the session it opened is rolled back.

**Capture failures.** A capture that fails after it started — a frame that cannot be encoded, the microphone track ending (the device was removed, the permission revoked), the `AudioContext` leaving `running` after it ran — MUST be reported once and MUST end the session: the element stops capture, publishes the failure to `error`, and stops the session gracefully (the trailing final result is kept). A context that starts `suspended` is asked to resume. One that never starts running delivers no frames, and the session then ends on AmiVoice's 60 s limit (§10.3).

**v1 Shell encoder scope.** The browser data plane physically produces only **`LSB16K`** in v1 (implementation-notes Q9); `8K` / `MULAW` / `ALAW` await a telephony requirement. Because the Shell is what emits the bytes, it MUST **reject** a `codec` it cannot encode — `start()` publishes an `error` (normalized `unsupported-format`) and does not open a session — rather than silently stream `LSB16K` under a different `audio_format` label (which would desync the bytes from the `s` declaration). When telephony codecs are added, the Shell's encodable set (`canEncodeCodec`) widens accordingly; the rejection rule stays.

## 14. Security invariants

1. **APPKEY residency.** The APPKEY lives only in the Core / provider (read from `AMIVOICE_APPKEY`). It MUST NOT appear in `wcBindable` inputs, in any attribute, in client bundles, or in logs ([ADR 0002](docs/adr/0002-appkey-residency-and-remote-first.md)).
2. **Remote-first default.** The supported production deployment runs the Core server-side. Local (in-page Core) mode is dev-only and MUST NOT carry a production APPKEY.
3. **Auth before the shell.** `@wc-bindable/remote` is a protocol layer, not a security boundary. Peer authentication and per-command authorization MUST be enforced before any control message reaches the shell handler, and before any audio frame is accepted.
4. **Channel correlation is a trust boundary.** The audio channel MUST be bound to an authenticated session; a peer MUST NOT attach audio to another peer's session id.
5. **Browser-direct is conditional.** The direct transport (§11.4) uses only a short-lived / one-time credential, never the permanent APPKEY.
6. **The `s` command goes only to the handshake in progress.** The realtime loop sends `s` (which carries the APPKEY — the one-time APPKEY in direct mode) from the socket's `open`. An `open` reported after that handshake already settled — its connect deadline fired, or the socket errored or closed first — comes from a socket the loop has abandoned (its `close()` did not take, e.g. a custom `socketFactory`'s no-op close): the loop MUST NOT send it `s`, and closes it again (quietly). The failed start's published `error` stands.

### Deployment security profile (operator checklist)

`createAmiVoiceRelayServer` provides the relay/mint plumbing but is **not** a security boundary by itself (invariant 3). A production deployment MUST add, in front of it:

1. **Authenticate the peer before the shell.** Authenticate the control WebSocket (session cookie, bearer token in the handshake, mTLS, …) **before** calling `handleControlConnection`. `@wc-bindable/remote` carries no auth; an unauthenticated control peer is an unauthenticated Core. **Check `Origin` too** when the credential is ambient (a cookie): browsers do not apply the same-origin policy to WebSocket handshakes, so another site's page can open both sockets with the user's cookie. Compare the handshake's `Origin` with an allow-list before accepting the control and the audio WebSocket.
2. **Authorize per command/tenant.** If different peers may use different engines/grammars/profiles or have quotas, enforce that policy before/around the shell — the bindable `inputs` are client-writable, so authorization cannot live in the browser. The Core guarantees that each input stays one parameter (§7.2), so comparing an input with an allow-list is enough; the place to enforce it is a wrapper around the provider (`createProvider`), which sees the options of every session.
3. **Bind the audio channel to the authenticated session.** Pass the audio session token via `Sec-WebSocket-Protocol` (never a query string — §11.3); `handleAudioConnection` rejects tokens with no live session, but the operator MUST ensure the audio peer is the same authenticated principal as the control peer (a token is a bearer — treat it as one).
4. **Rate-limit and bound resources.** Cap control-message rate and the `JsonValue` payload sizes a peer can send (oversized `profileWords` / `segmenterProperties`, message floods), and cap concurrent sessions per principal. Audio back-pressure is handled Shell-side (the element drops frames while more than 1 MiB waits unsent — §10, implementation-notes Q10) but the server SHOULD bound per-connection audio throughput too. `@wc-bindable/remote` ≥ 0.13 bounds the control channel on its own: a shell answers more than 1 024 unanswered calls with a `throw`, refuses values nested deeper than 256 levels, the bundled `WebSocketServerTransport` drops inbound frames over 1 MiB and closes a control socket once 16 MiB wait unsent to a peer that does not read (`maxBufferedBytes`); that close ends the session like any other (§10). Raise them through the transport / shell options only on purpose; leave the server socket's `binaryType` at its default, since the transport refuses a payload that is neither text nor bytes.
5. **Direct mode mint.** In `transport: "direct"`, pass the peer address so the one-time APPKEY is `ipa`-restricted; validate the mint request against the authorized policy (Core authority is advisory in direct mode — §11.4). The address MUST be the one the browser reaches AmiVoice from. Behind a reverse proxy the socket's remote address is the proxy's: pass the client address the proxy reports (`X-Forwarded-For` or the like, only from a proxy you trust), or pass none — the helper then mints without `ipa` and with the shorter expiry. (How AmiVoice answers a mismatched `ipa` has not been verified against the real service.)
6. **Observe.** Wire the injectable `logger` (Phase 3.5) to your log pipeline for connection open/close, audio sockets that were rejected (`audio-rejected`: `unknown-session` / `already-attached` / `session-ending`) or closed under a live session (`audio-close`, with `clean`), and errors — those the Core publishes and those sent to the browser as a remote `throw` (the latter with the server `stack` and `cause` the browser does not get, §17). The log records never contain the APPKEY (messages, stacks and causes are redacted), the audio token, or wire payloads — keep it that way if you wrap them (`redactSecrets`, below). A published error's record is only its `code` + `message`; the exception itself is `AmiVoiceCore.originalError` (below). A `logger` that throws loses that record and nothing else: the helper MUST NOT let the throw past any of its call sites — its socket callbacks, the Core's event dispatch (on Node a listener's throw is the process's `uncaughtException`), `handleControlConnection` / `handleAudioConnection` / `dispose()` — and carries on (the session is returned, a rejected audio socket is closed, the reply is sent, the teardown completes). The logger's own throw is not reported anywhere: the logger is the only sink.

The runnable [examples/relayServer.mjs](examples/relayServer.mjs) marks each of these as an `authenticatePeer` / `authorize` seam.

**Original exception vs. log record.** The two server-side views of a failure have different jobs: the `logger` record is the routine, structured, redacted line for a log pipeline; `AmiVoiceCore.originalError` is the exception instance, for in-process code that needs its class, `stack` or `cause` (an error tracker, debugging). Same name and meaning as `S3Core.originalError` in `@csbc-dev/s3-uploader`.

- `originalError` (`Error | null`) is the value behind the Core's published `error`: what the Core caught, passed through `toError` — the same instance for an `Error`; for a frozen `Error` (or one holding the APPKEY where it cannot be overwritten — below), a plain `{ message, … }` object or a bare string, a new `Error` keeping `name` / `message` / `code` / `resultCode` / `retryable`; `Error("unserializable error value")` for a value that cannot be read. It is set before `ami-voice:error` is dispatched, so a listener on the Core (e.g. on `AmiVoiceControlSession.core`) reads the instance belonging to that event, and it is `null` exactly when `error` is `null`.
- **APPKEY.** It is redacted from the whole instance, so an integrator can hand `originalError` to a tracker or a log as it is (invariant 1). `toError` applies `redactSecrets` (below) to `message`, `stack`, every `cause` in the chain — an `Error` at any depth, a string, plain data — and the extra fields: the instance's own properties (`code`, a custom `diag`, `AggregateError.errors`, …) and the `Error`s, plain objects and arrays under them, each visited once (cycles terminate).
  - **In place.** `Error`s are edited, as `toError` does for `message` / `stack`, so `originalError` stays the same instance with its class, `stack` and chain. Plain data holding the APPKEY is the exception: it is replaced on its owner by a redacted copy, never edited, because it may be the provider's own state that the error only points at.
  - **Fail closed.** When the APPKEY sits where it cannot be overwritten (a frozen `cause`, a read-only or getter-only field) or the walk fails (a throwing proxy), `originalError` is a new `Error` built like the frozen case — redacted `name` / `message` / `stack` / `code` / `resultCode` / `retryable`, without `cause` or other fields. It never carries a secret `redactSecrets` recognizes unredacted, and redacting never throws: a getter that throws reads as nothing to redact.
  - **Limits.** Class instances other than `Error` (sockets, responses, `Headers`, `FormData`, `Map`s) and symbol-keyed properties are not walked. A string is recognized by the rules of `redactSecrets` (below): a registered value in any form, or a labelled form. A custom provider whose APPKEY is not registered — it is not, and does not construct, an `AmiVoiceProvider`, and does not read `AMIVOICE_APPKEY` under the server helper — MUST NOT put the APPKEY into an error other than in a labelled form, nor inside such objects.
  - The same redaction applies to the `Error` a direct-mode mint failure rejects with (§11.4), which is also built by `toError`.
- It MUST NOT be declared in `wcBindable`. `RemoteShellProxy` reads, forwards and accepts only declared names, so it never reaches a `sync` / `update` / `throw` and is refused as a command or input; declaring it would push the server `stack` and `cause` to every client (§17).
- It covers only the failures the Core publishes on `error`. A command that rejects instead — a direct-mode mint failure (§11.4), any other remote `throw` — leaves it untouched; the `logger`'s `error` record (with `stack` / `cause`) is where those appear.
- **A listener's throw is the integrator's to catch.** A listener the integrator adds on the Core (`ami-voice:error`, or any `ami-voice:*` event) runs inside the Core's dispatch. On Node, `EventTarget` reports a listener's throw — and an `async` listener's rejection — as the process's `uncaughtException` after the dispatch (Node exits by default); `dispatchEvent` returns normally, so the Core and the helper never see the throw and cannot contain it. The Core's state, the helper's log record and the browser's update are unaffected. The integrator MUST catch inside the listener and SHOULD NOT rely on a `process.on("uncaughtException")` handler instead (Node does not support resuming after it). The package does not wrap listeners (an `addEventListener` override would change `EventTarget` semantics for every binder).

**`redactSecrets` for the application's own logs.** `@csbc-dev/ami-voice/server` exports `redactSecrets(text)`, the rule the package applies at every redaction point — `toError` (so `originalError` and a direct-mode rejection), the published `error`, the remote `throw` reply, the `logger`'s records. The APPKEY reaches strings in more than the `s` command's form: the async v2 poll sends it as `Authorization: Bearer <APPKEY>`, the async enqueue and the one-time APPKEY issuance as the form field `u=<APPKEY>` (URL-encoded for the issuance, whose `spw=` carries the service password instead when one is configured), and an HTTP failure can quote any of them — a fetch error holding its request, an async job's JSON reply quoted into the message. `redactSecrets` applies, in order:

1. **Known values.** Every `AmiVoiceProvider` registers its APPKEY and service password when it is constructed, and `createAmiVoiceRelayServer` registers `AMIVOICE_APPKEY` / `AMIVOICE_SERVICE_PASSWORD` from the environment. A registered value becomes `<redacted>` wherever it occurs — as it is, URL-encoded (`encodeURIComponent` and `application/x-www-form-urlencoded`, either escape case) or JSON-escaped — whatever label surrounds it, or none (an echoed bare key, a header map's value, a multipart field). The registry is internal (not exported), process-wide and permanent (a rotated key stays a secret). A value shorter than 8 characters, or one overlapping the `<redacted>` placeholder, is not registered.
2. **Labelled forms**, for credentials the process does not hold by value (a custom provider's key, a one-time APPKEY). All case-insensitive:
   - `authorization=<token>` → `authorization=<redacted>` — the realtime `s` command; the token runs to the next whitespace. The output is unchanged from earlier releases.
   - `Bearer <token>` → `Bearer <redacted>` — the `Authorization` header, or its value alone; the token is an RFC 6750 b64token (`%` allowed).
   - `u=<value>` / `spw=<value>` → `u=<redacted>` — a form or query field: at the start of the text or after a character that cannot continue a field name (`&`, `?`, whitespace, a quote, …; not `menu=` / `x.u=`), the value running to the next `&`, `#`, whitespace, quote or bracket.
   - A JSON member `"u"` / `"spw"` / `"authorization"`, also escaped inside a JSON string → `"u":"<redacted>"`.

An already redacted string is returned unchanged.

- **Trade-off.** The labelled forms prefer over-redaction to a leak: the word after `bearer` is redacted even when it is not a credential (`bearer token` → `bearer <redacted>`), and so is an unrelated `u=` field (`?u=alice`). They do not catch an unregistered credential without its label — a bare key, a header map's or form object's value read on its own (`{ u: "…" }`), a multipart field (`name="u"`), a value containing a terminating character; only a registered value is caught there.
- **Limits.** A one-time APPKEY is not registered (one per session would grow the registry without bound); it is short-lived and reaches the browser by design, and its `authorization=` form is covered. Registration is per copy of the package: a second copy loaded in the same process (a duplicated install) has its own registry.

Strings an application logs itself that may hold an `s` command, a request, or their echo (its provider's diagnostics, a wrapped logger's lines) SHOULD go through it. It is not exported from the browser entry: the permanent APPKEY, and the logs that must not show it, are server-side.

## 15. Core responsibilities

- Hold the APPKEY; never expose it on the wire.
- Validate and own recognition inputs (engine/codec/profile policy); refuse a value that cannot be written as one parameter (§7.2).
- Run one thing at a time: a realtime session or a file job (§19).
- End the session when its audio channel ends (relay, §10), and on an AmiVoice error response (§10.3).
- Open and own the AmiVoice connection and its lifecycle; drive `s`/`p`/`e`; parse `S`/`E`/`C`/`U`/`A`/`G`.
- Normalize results into the public model; never expose raw wire JSON.
- Normalize errors into the stable `error` shape.
- Emit every bindable state transition.
- Accept relayed audio via `feedAudio()` (not a wcBindable command).

## 16. Shell responsibilities

- Own DOM lifecycle, attribute/property mapping, and command wiring.
- Run the mic data plane (`getUserMedia` → `AudioWorklet` → downsample → PCM frame) and stream frames on the binary channel (remote) or into `feedAudio()` (local).
- Project `level` and `mode`.
- Forward inputs/commands to the active bind target, including inputs set before connect (§7.2); never hold recognition authority, the APPKEY, or transport choice.
- Arm the data plane only for a session that is live at `start()`'s reply, never on control-channel state that predates it (§10.2).
- Send `start` only once its own earlier `stop` / `start` calls have settled, so a `start()` right behind `stop()` / `abort()` / `reset()` opens a new session instead of being refused (§10.2); and only once its input writes are acknowledged (§7.2).
- Notice the loss of either channel and a failure of the capture, end its own side, and report it once (§10, §10.4, §13).
- On `disconnectedCallback`: stop capture, release `MediaStream` tracks, close both channels, dispose the proxy, abort the Core.

## 17. Error contract

- Recognition / provider failures (start, session I/O, file recognition) **publish to `error` and clear `loading`** — they MUST NOT reject the command Promise. Consumers bind `error`. In relay mode a failed `start()` resolves `null` only after the `error` (and `recognizing` / `loading` = `false`) updates were emitted; the Shell MUST keep that server-published cause rather than replace it with its own "already active" notice (which is reserved for a server that is still `recognizing` / `loading` after the Shell waited for its own pending `stop` / `start` — §10.2).
- **A socket that throws while sending `s`.** The realtime loop (`runRealtimeSession`, every mode) sends the `s` command — which ends in `authorization=<APPKEY>`, the one-time APPKEY in direct mode — from the socket's `onopen`, i.e. inside the socket's own event dispatch. If the `RealtimeSocket`'s `send` (a custom `socketFactory`, or the platform `WebSocket` behind the default adapter) throws there, the exception MUST NOT escape that handler (it would reach the platform's uncaught-exception reporting — Node's `uncaughtException`, a browser's global `error` event, the console, an error tracker — unredacted, past §14). It fails the start like an `s` rejection: the thrown value, as it is, is the start's failure — published through `toError` (§14: `message`, `stack`, `cause` chain redacted) with `loading` / `recognizing` / `connected` = `false` — and the loop closes the socket, since no close follows a failed send.
- **A socket that throws while sending audio.** The loop sends each `p` frame from `feedAudio`, which the relay helper calls from the binary audio channel's message listener (the server's WebSocket dispatch) and the Shell from the mic's frame callback (local / direct). If that `send` throws, the exception MUST NOT escape `feedAudio`: in relay it would reach the server process's uncaught-exception handling (Node exits — a denial of service any custom `socketFactory` failure could trigger), unredacted. The first failure ends the session instead: the thrown value, as it is, is published once to `error` through `toError` (§14), the session ends as on an upstream close (`recognizing` / `connected` = `false`, finalized state kept as in §10.1, the relay audio token reaped, the Shell's mic stopped) without a second `upstream` error for the close it causes and without waiting for a close the socket may never report, and the loop closes the socket quietly. Later frames of that session are dropped unsent, whatever the socket still delivers is ignored, and a `stop()` / `abort()` afterwards settles at once and publishes nothing.
- **A custom session that throws from `feedAudio`.** A custom provider's `IRealtimeSession` (`createProvider`; not the shared loop) may throw from `feedAudio` itself. `AmiVoiceCore.feedAudio` MUST NOT let that escape either, and ends the session with the same observable outcome as the loop's failed audio send: the thrown value, as it is, is published once to `error` through `toError` (§14) and becomes `originalError`; the session ends as on an upstream close (as above, without a second error); the Core lets go of the session with its `abort()`, whose own throw is ignored. Later frames are not fed to it, whatever it still delivers is ignored, and a `stop()` / `abort()` afterwards does not reach it and publishes nothing. A session that already ended itself inside `feedAudio` (its own `onClose`) before throwing has reported its end: the throw is dropped. The relay helper's audio-channel listener additionally catches whatever might still escape `feedAudio` (by the rule above, nothing does): it logs it through its `logger`, redacted, once per audio connection, drops the frame and publishes nothing — a failure is never reported twice.
- AmiVoice rejections carry a single-character result `code` (`-` auth, `+` unsupported format, `%` audio too large, `$` client-audio timeout, `o` below-threshold, `b` server busy, `x` grammar not loaded, `c` cancelled, `?` fatal server error, `t`/`s`/`e` a timeout in the recognition process, `!`/`>`/`<`/`#` recognizer connect/send/receive/parse (upstream) failures, `^` invalid parameter). The Core SHOULD normalize these into a closed `AmiVoiceErrorCode` union while preserving the raw `message`; the client-error subset (`>`, `o`, `+`, `-`, `%`) is non-retryable. In a realtime session the code arrives on a failed `A` event (§8).
- **Codes the package raises itself** (no AmiVoice result code; `resultCode` is `""`):
  - `timeout` — also an AmiVoice time limit reported as an error response (§10.3). (`t` / `s` / `e` map to it too.)
  - `channel-lost` — the control or the audio channel closed while a session was live (§10, §10.4).
  - `cancelled` (shared with `c`) — a call the package refuses because of its own state: `recognizeFile()` while the Core is busy (§19), the element's `start()` while the Core is still busy with someone else's session (§10.2), `start()` on an unconnected element (§10.2).
  - `invalid-param` (shared with `^`) — a refused input value, and the element's `start()` while an input stands refused (§7.2).
  - `upstream` (shared with `!`) — a connect or HTTP time limit of the package (§10.3).
- **What clears `error`.** A `start()` or a `recognizeFile()` the Core accepts, and `reset()`. Nothing else does — not `stop()`, `abort()`, nor the end of a session.
- **Errors the Shell raises.** A codec the element cannot encode (§13), a microphone or capture failure, a lost channel, a refused start, a control-channel call the Core rejected: the element publishes these itself. In relay mode the bound `error` therefore has two writers, the server Core and the element, and the control channel's initial `sync` carries the Core's `error: null`. A `null` from the Core MUST NOT replace an error the element raised (it used to: a codec refusal raised right after insertion was wiped by the `sync` a moment later). Such an error is replaced by the next error from either side, and cleared by the element's next `start()` that passes its own checks, or by `reset()`.
- **Wire shape.** The Core's `error` (its getter AND the `ami-voice:error` detail it emits) MUST be a plain JSON-safe `SerializedError` — `{ name, message, code?, resultCode?, retryable? }`, absent keys omitted (never `undefined`), no `stack`, `message` redacted (§14), an unpaired surrogate in any of its strings replaced by U+FFFD — in every mode. `@wc-bindable/remote` ≥ 0.10 validates property values as strict `JsonValue`s and drops anything else (an `Error` instance is dropped from `update` and reported as a `sync` `getterFailures` entry; since 0.13 a string with an unpaired surrogate is not a `JsonValue` either), so an `Error` here would never reach the browser. Because the shape is identical locally and over the wire, `getErrorCode(error)` returns the normalized `code` in every mode. The exception it was projected from stays server-side as the undeclared `AmiVoiceCore.originalError` (§14).
- **Direct-mode mint failures** reject `invoke("start")` (§11.4) and therefore cross as a `@wc-bindable/remote` `throw` envelope. The Core MUST reject with an `Error` instance (a non-`Error` throw is canonicalized to `NonErrorThrow` with an unusable `message`); the envelope carries `name`, `message` and `code` (`resultCode` / `retryable` do not cross). The browser's in-page Core then publishes it in the wire shape above.
- **No server stack or cause on the wire.** A server-side stack trace or error cause MUST NOT reach the browser. Since 0.11, `@wc-bindable/remote`'s shell leaves `stack` and `cause` out of the `throw` envelopes it sends unless it is constructed with `includeStack` / `includeCause` ([wc-bindable-protocol#38](https://github.com/wc-bindable-protocol/wc-bindable-protocol/issues/38), fixed). `createAmiVoiceRelayServer` sets both on its own shell, whose transport is an in-process wrapper, so that it can log the original stack and cause (redacted) through its `logger` (§14); the wrapper removes `stack` and the whole `cause` chain from every `throw` before it reaches the integrator's transport — whichever command (or input) failed, relay or direct — keeping `name` / `message` / `code` (each passed through `redactSecrets`, §14, for a command that throws past `toError`). The cause is dropped, not only its stacks, because it carries server internals (internal addresses such as `connect ECONNREFUSED <ip>:<port>`, downstream payloads, a custom provider's diagnostics) that the Core does not redact — it redacts only the APPKEY (§14); the upstream Security note likewise says producers SHOULD redact `cause` by default on an untrusted boundary. The thrown error itself is left intact: an in-process caller of the Core, and the in-page Core of local mode (no server helper), keep the full stack for debugging. An integrator that wraps the Core in its own `RemoteShellProxy` instead of the helper MUST apply the same rule: leave `includeStack` / `includeCause` at their default (`false`), or strip both before the wire as the helper does. A bare shell does not redact the `message` of a command that throws past `toError`; the helper does.
- Precondition violations that are programmer errors (e.g. a missing APPKEY server-side) MAY throw synchronously in the provider.

## 18. Cancellation contract

- `stop()` is graceful: stop capture, send `e`, then **keep consuming `A` / `U` events until the `e` ack arrives** (the `e` response is AmiVoice's end-of-results signal), then settle. The wait MUST be bounded by a fallback timeout (~5 s, configurable) in case the ack is lost; on timeout, settle and keep accumulated state — never error (see [implementation-notes.md Q4](docs/implementation-notes.md)).
- **Relay: the audio is flushed before `e`.** The `stop` command and the audio travel on different sockets, with no ordering between them, so audio sent before the stop can still be on its way when the command arrives (measured over loopback: 14 of 20 frames of 32 KiB reached AmiVoice after the `e`; none with frames of 640 bytes). The server therefore MUST NOT send `e` until the session's audio socket has closed — everything sent before a close is delivered before it — and closes that socket itself when the `stop` arrives. The wait is bounded (`audioDrainTimeoutMs`, 1 s): a socket that has not closed by then is detached, and nothing it delivers later is fed. The element closes its audio socket before it sends `stop`.
- A session is flushed once. The audio channel's close and the `stop` command both end the session (§10); whichever arrives second joins the flush in progress.
- `stop()` ends a realtime session or cancels a `start()` in progress. It does not touch a file job; `abort()` / `reset()` cancel one (§19).
- A graceful `stop()` MUST settle even when the socket's `close()` throws, whichever of the `e` ack, the socket's close or the fallback timeout settles it: the throw MUST NOT escape that event or timer (an uncaught exception), and the stop resolves as usual, so the Core leaves `recognizing` and accepts the next `start` (§10.2).
- `abort()` is immediate: drop the AmiVoice session, the audio channel, and the mic with no trailing result. Results, errors, or a close the dropped session delivers afterwards are ignored (§10).
- `abort()` MUST complete even when the socket's `close()` throws: the realtime loop closes the socket quietly there too, and lets go of it whether or not it ever reports its close. It is reached from the Core's `abort()` / `reset()`, the element's `disconnectedCallback`, and the server helper's `dispose()` — which the integrator calls from the control socket's `close` listener, where a throw is the server process's uncaught exception. The Core's teardown (`recognizing` / `connected` = `false`, the session's callbacks inert, the relay audio token reaped; for `reset()`, the cleared results) MUST run whatever the session's `abort()` does. A custom provider's session whose `abort()` throws is torn down all the same: the throw then belongs to the call — the `abort` / `reset` command rejects with it (stripped as in §17), and it is not published to `error` — and `dispose()` logs it through its `logger` instead of throwing.
- The server helper's `dispose()` MUST NOT throw, and runs both of its steps, in order, whichever throws: the shell's dispose (which calls the integrator's control transport `dispose()`) and then the Core's `abort()`. A throw from either is logged through the `logger` (redacted, as in §14) and the next step still runs, so a transport that fails to dispose never leaves the upstream AmiVoice session open. The shell also disposes itself when the transport reports its close, from inside the transport's socket `close` dispatch, ahead of the integrator's own `close` listener: a throw there is logged the same way, so that listener — the one calling `dispose()` — still runs.
- Until a graceful `stop()` settles the Core is still `recognizing` and refuses a new `start` (§17); the Shell holds a `start()` issued meanwhile until the stop settles (§10.2).
- DOM disconnection triggers teardown equivalent to `abort()`.
- Client-side `AckOptions` cancellation does not propagate upstream; only `stop` / `abort` do.

## 19. File mode (Case B1) contract

- `recognizeFile(blob)` is a Core command. v1 always uses the **async v2** path: POST to enqueue with the APPKEY, poll the job (exponential backoff, bounded by a deadline), normalize `segments`, and append them to `transcript` / `segments`. A sync `recognize` path and size-threshold selection remain an open item ([Q8](docs/implementation-notes.md)), not current behavior.
- No browser data plane is involved beyond handing the Core a `File` / `Blob`.
- **One thing at a time.** A Core has one result history and one `loading`. While a realtime session is live or starting, or another file job runs, `recognizeFile()` MUST be refused: it publishes `error` (`cancelled`) and resolves `[]`, and the session or job in progress is untouched. Conversely `start()` during a file job resolves `null` without an error, as for any busy Core (§10.2). (Run together, a recording's `stop()` dropped the job's result with no error, a job that completed during a recording landed in the middle of its transcript and cleared its `interim`, and the first of two jobs to finish cleared `loading` for both.)
- **Cancellation.** `abort()` / `reset()` cancel a file job: the Core aborts the `AbortSignal` it handed the provider (`recognizeFile(audio, options, { signal })`), the provider stops its request and its polling, and `recognizeFile()` resolves `[]` with no error. `loading` clears when the provider settles; a provider that ignores the signal keeps `loading` true until it does, and its result is dropped. `stop()` does not cancel a file job.
- **Limits** (§10.3). Each request has its own time limit, and the job's overall deadline aborts whichever request is in flight when it passes — it used to be checked only between polls.
- **Options.** Only `engine`, `profileId` and `noLog` apply to a file job; `profileWords`, `keepFillerToken`, `segmenterProperties`, `resultUpdatedInterval` and `codec` are not sent. They go into the `d` parameter in AmiVoice's format: the engine name alone, or space-separated `<key>=<value>` pairs with URL-encoded values (`grammarFileNames=<engine> profileId=<id> loggingOptOut=True`).
- **Results** are appended like finalized realtime results (§8): `segments`, `speakers`, `transcript`, and `confidence` (the last segment's).

## 20. Performance expectations

- Server cost scales with **audio volume**, not just connection count — explicitly unlike `s3-uploader`, because audio traverses the server ([ADR 0003](docs/adr/0003-realtime-audio-transport.md)). This MUST be stated in the README so integrators size servers accordingly.
- `level` emission SHOULD be throttled to avoid flooding the consumer with per-frame updates (see [implementation-notes.md Q5](docs/implementation-notes.md)).
- **The result history is sent whole.** A bindable property is a value, not a delta: every finalized result sends the entire `segments` and `speakers` arrays (and `transcript`) over the control channel again. The bytes sent therefore grow with the SQUARE of the number of finalized results in the history. Measured with 12-token utterances: about 9 MB in total after 100 results, 35 MB after 200, 78 MB after 300, the 300th update alone being about 0.5 MB. There is no cap, and no way to trim the history inside a session. An application that records for long stretches SHOULD take the finalized results out and call `reset()` between sessions. Delta updates or a cap would be a change to the public contract (§21) and are not planned for v1.

## 21. Compatibility and evolution

- The bindable surface (property/input/command names, the `error`-as-signal convention, the codec contract) is the public contract; changes are breaking and go through the release skill.
- A further transport, or child projection tags, MUST preserve the existing bindable surface.

## 22. Non-goals

- Automatic reconnection, of the upstream (§10.1) or of the control channel (§10.4): recovery is an explicit `start()`.
- A recording and a file job at once on one Core (§19).
- ADPCM streaming.
- Speaker-identity UI beyond surfacing token `label` (diarization output).
- Offline / on-device recognition.
- Two-way audio or TTS.

## 23. Implementation status

| Area | Status |
|---|---|
| Bindable surface, Core state/events, target injection | Implemented (`src/core/AmiVoiceCore.ts`) |
| `s`/`p`/`e` builder + `S`/`E`/`C`/`U`/`A`/`G` parser | Implemented + tested (`src/protocol/wnnProtocol.ts`) |
| PCM downsample / `LSB16K` framing / level | Implemented + tested (`src/audio/pcmEncoder.ts`) |
| Shell modes, state forwarding, two-channel wiring | Implemented (`src/components/AmiVoice.ts`) |
| Mic capture (`getUserMedia` + `AudioWorklet`) | Implemented + e2e-tested (Playwright real browser) |
| AmiVoice realtime WSS loop | Implemented + tested (`AmiVoiceProvider.openRealtimeSession`, injectable socket) |
| File recognition HTTP (async v2 enqueue + poll + normalize) | Implemented (`AmiVoiceProvider.recognizeFile`) |
| One-time APPKEY mint (direct-mode seam) | Implemented (`AmiVoiceProvider.issueOneTimeAppKey` / `prepareDirectSession`) |
| Relay server helper (control + audio + session table) | Implemented + tested (`createAmiVoiceRelayServer`) |
| Error-code normalization | Implemented + tested (`src/errorCodes.ts`) |
| **Browser-direct mode** (ADR 0006) | **Implemented + tested** — `transport="direct"`; shared `runRealtimeSession`, browser `DirectBrowserProvider`, server mint route with `ipa` binding; Node + real-browser Playwright |
| Integration harness | Implemented + green — Node full-stack (`test:integration`, relay + direct) + real-browser Playwright (`test:e2e`, relay + direct) against a fake AmiVoice WSS |
| Upstream-drop policy (§10.1) | Implemented + tested — unsolicited close → `error` (`upstream`) + `connected=false`, finalized `transcript` preserved, explicit restart (`runRealtimeSession`, Q3) |
| Speaker view (§7.1/§8, ADR 0007) | Implemented + tested — derived final-only `speakers` property (`src/speakerView.ts`) |
| Codec rejection (§13) | Implemented + tested — Shell refuses a `codec` it cannot encode (v1: `LSB16K` only); `8K`/`MULAW`/`ALAW` out of scope (Q9) |
| Structured logging (§14) | Implemented + tested — injectable `logger` on `createAmiVoiceRelayServer` (open/close, rejected audio, emitted errors; no secrets); the exception behind a published `error` via the undeclared `AmiVoiceCore.originalError` (real proxy: never in `sync` / `update` / `throw`, refused as cmd / input), APPKEY-redacted through its `cause` chain and extra fields; `redactSecrets` exported from `/server` — the provider's APPKEY / service password by value (any form), plus the `authorization=` / `Bearer` / `u=` / `spw=` / JSON-member forms (HTTP failures of file mode and the mint covered end to end) |
| Coverage gate | Implemented — `npm run test:coverage` over the portable logic layer |
| `@wc-bindable/remote` ≥ 0.10 `JsonValue` gate (§7.2, §8, §11.4, §17) | Implemented + tested — JSON-safe Core `error`, re-normalized `segments` (unpaired surrogates → U+FFFD for ≥ 0.13, also in `interim` / `error`), `null` / `""` input reset, Error-only direct-mint rejection, direct-session result re-shaped to `{ endpoint, sCommand }`, no server `stack` / `cause` on `throw` envelopes (the helper opts in to log them and strips them before the wire); unit suites through the real proxies (`__tests__/remoteWire*.test.ts`) + Node integration failure paths (rejected `s`, upstream drop, mint failure) |
| Start ordering vs stale control-channel state (§10.2) | Implemented + tested — `start()` before the initial `sync`, `abort()`/`reset()` + immediate `start()`, cancel/disconnect while pending, failed in-page start; unit (real proxy), Node integration (the Shell over real sockets), Playwright (`?presync`) |
| `start()` right behind `stop()` / `abort()` / `reset()` (§10, §10.2) | Implemented + tested — the Shell holds `start` until its own pending `stop` / `start` settle (cancelled by a stop/abort/reset/disconnect meanwhile); the Core ignores callbacks (incl. the late socket close) of a session it already left. Relay / local / direct: unit (real proxy + the real session loop over an async-close upstream), Node integration (the Shell over real sockets), Playwright (`restart.browser.spec.ts`) |
| Inputs set before connect (§7.2) | Implemented + tested — replayed to the server Core (relay/direct) and applied to the in-page Core (local/direct) on connect |
| Input validation (§7.2) | Implemented + tested — the Core refuses a value that is not one `s` / `d` parameter or has the wrong type (`src/inputValidation.ts`), the builders refuse it again, the element's `start()` waits for input acks and refuses on a rejected input; unit (real proxy) + Node integration (the `s` on the wire) |
| Failed utterances and error responses (§8, §10.3) | Implemented + tested — a failed `A` is not a segment (`o` silent, other codes published); `p <error>` / an unsolicited `e <error>` end the session once, time limits as `timeout`; unit + Node integration against a scripted fake AmiVoice. **Not run against the real AmiVoice** |
| Channel teardown (§10, §10.4, §11.3) | Implemented + tested — audio close ends the session (`channel-lost` unless clean), the session's end closes the audio socket, one audio socket per session, text / empty frames dropped; the element detects a lost control channel (relay + direct) and a lost audio channel, and reconnects at the next `start()`; unit (real proxy), Node integration (sockets cut on the server side), Playwright (`channels.browser.spec.ts`: the server cuts the control / audio socket with no closing handshake, relay + direct) |
| Flush before `e` (§18) | Implemented + tested — the server waits for the audio socket's close before `e`; Node integration with 640-byte and 32 KiB frames |
| Recording / file job exclusivity, HTTP limits (§10.3, §19) | Implemented + tested — `recognizeFile()` refused while busy, `stop()` leaves a job alone, `abort()` / `reset()` cancel it through an `AbortSignal`; per-request limits and an overall deadline that aborts the request in flight |
| Capture (§13) | Implemented + tested (unit, fakes) — exact 16 kHz across frames, sample rate checked once at start, one report for a failed capture (frame error, track ended, context stopped) and the session ended. Playwright (`channels.browser.spec.ts`): a real `statechange` (the context suspended under the capture), and the track's `ended` dispatched by hand on the real track — Chromium's fake device cannot be unplugged, so **a device that is really removed is not exercised** |

Both transports are implemented and verified end to end in Node and a real browser, and the Phase 3 hardening is in place. **Relay**: browser mic data plane → control proxy → Core → provider WSS loop; binary audio over a `Sec-WebSocket-Protocol`-correlated channel → server helper → `feedAudio`. **Direct** (docs/adr/0006): the control proxy mints (one-time APPKEY + approved `s`); the browser opens the AmiVoice WSS itself and streams audio direct, reusing the shared `runRealtimeSession` loop — the permanent APPKEY never leaves the server and the bindable surface is byte-identical. What remains is a real-AmiVoice smoke run (gated behind `AMIVOICE_APPKEY`) and the user-driven release (version bump + `npm publish`). Resolved/remaining tuning decisions are tracked in [docs/implementation-notes.md](docs/implementation-notes.md).
