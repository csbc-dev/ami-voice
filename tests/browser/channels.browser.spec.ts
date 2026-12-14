import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

/**
 * SPEC §10, §10.4, §13: a channel or the capture fails under a live session, in
 * a real Chromium. The session must end on both sides, the microphone must be
 * released, the failure must be reported once, and the next `start()` must
 * record again.
 *
 * The Node suites cut the same sockets, but only a browser shows what its own
 * `WebSocket` and `@wc-bindable/remote` client transport report for a socket
 * that dies without a closing handshake (`GET /__fake/drop` on the harness),
 * and only a browser has a real `MediaStreamTrack` and `AudioContext`.
 */
type Upstream = Array<{ open: boolean; audioFrames: number }>;
type DropTarget = "relay-control" | "relay-audio" | "direct-control";

async function upstream(request: APIRequestContext): Promise<Upstream> {
  return (await request.get("/__fake/upstream")).json() as Promise<Upstream>;
}

async function drop(request: APIRequestContext, target: DropTarget): Promise<{ dropped: boolean }> {
  return (await request.get(`/__fake/drop?target=${target}`)).json() as Promise<{ dropped: boolean }>;
}

interface Probe {
  __streams: MediaStream[];
  __contexts: AudioContext[];
  __errors: string[];
  __av: HTMLElement;
}

/** Keep every stream and audio context the page obtains, so a spec can read (and end) them. */
async function watchCapture(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Probe;
    w.__streams = [];
    w.__contexts = [];
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await getUserMedia(constraints);
      w.__streams.push(stream);
      return stream;
    };
    const Native = window.AudioContext;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) {
        super(options);
        w.__contexts.push(this);
      }
    };
  });
}

/** Open `path`, record until the first interim result, and count the errors raised from here on. */
async function record(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.evaluate(() => {
    const w = window as unknown as Probe;
    w.__errors = [];
    w.__av.addEventListener("ami-voice:error", (event) => {
      const detail = (event as CustomEvent<{ code?: string; message?: string } | null>).detail;
      if (detail) w.__errors.push(String(detail.code ?? detail.message));
    });
  });
  await page.locator("#start").click();
  await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "true");
  await expect(page.locator("#interim")).toHaveText("こん");
}

/** Every track the page was given has ended and every audio context is closed. */
async function expectMicReleased(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const w = window as unknown as Probe;
    return w.__streams.length > 0
      && w.__streams.every((stream) => stream.getTracks().every((track) => track.readyState === "ended"))
      && w.__contexts.every((context) => context.state === "closed");
  })).toBe(true);
}

const errorsRaised = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as Probe).__errors);

/** A new session records: the microphone feeds an upstream connection opened after `before`. */
async function expectRecordsAgain(page: Page, request: APIRequestContext, before: number): Promise<void> {
  await page.locator("#start").click();
  await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "true");
  await expect(page.locator("#error")).toHaveText("");
  await expect.poll(async () => {
    const u = await upstream(request);
    return u.length > before && u[u.length - 1].open && u[u.length - 1].audioFrames > 0;
  }).toBe(true);
}

test("relay: the control channel is cut while recording → channel-lost, both sides end, start() reconnects", async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await watchCapture(page);
  await record(page, "/");
  const first = (await upstream(request)).length - 1;

  expect(await drop(request, "relay-control")).toEqual({ dropped: true });

  const status = page.locator("#status");
  await expect(status).toHaveAttribute("data-recognizing", "false");
  await expect(status).toHaveAttribute("data-connected", "false");
  await expect(page.locator("#error")).toHaveAttribute("data-code", "channel-lost");
  await expect(page.locator("#interim")).toHaveText("");
  await expectMicReleased(page);
  // The server ended its side too: the upstream session is closed, not left to
  // AmiVoice's own 60 s without data.
  await expect.poll(async () => (await upstream(request))[first].open).toBe(false);
  expect(await errorsRaised(page)).toEqual(["channel-lost"]);

  // No automatic reconnection; the next start() opens a new control connection.
  await expectRecordsAgain(page, request, first + 1);
  await page.locator("#stop").click();
  await expect(page.locator("#transcript")).toHaveText("こんにちは");
  expect(pageErrors).toEqual([]);
});

test("relay: the audio channel is cut while recording → channel-lost once, the trailing result is kept, start() records again", async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await watchCapture(page);
  await record(page, "/");
  const first = (await upstream(request)).length - 1;

  expect(await drop(request, "relay-audio")).toEqual({ dropped: true });

  await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "false");
  await expect(page.locator("#error")).toHaveAttribute("data-code", "channel-lost");
  // Ended as a graceful stop does: `e`, and the result it flushes out.
  await expect(page.locator("#transcript")).toHaveText("こんにちは");
  await expectMicReleased(page);
  await expect.poll(async () => (await upstream(request))[first].open).toBe(false);
  // The server and the element both saw the loss; it is reported once.
  await page.waitForTimeout(300);
  expect(await errorsRaised(page)).toEqual(["channel-lost"]);

  // The control connection survived: the same connection starts the next session.
  await expectRecordsAgain(page, request, first + 1);
  await page.locator("#stop").click();
  await expect(page.locator("#transcript")).toHaveText("こんにちはこんにちは");
  expect(pageErrors).toEqual([]);
});

test("direct: the control channel is cut while recording → the in-page session is aborted, start() reconnects", async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await watchCapture(page);
  await record(page, "/direct.html");
  const first = (await upstream(request)).length - 1;

  expect(await drop(request, "direct-control")).toEqual({ dropped: true });

  await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "false");
  await expect(page.locator("#error")).toHaveAttribute("data-code", "channel-lost");
  await expectMicReleased(page);
  // The browser's own AmiVoice socket: the control channel was the server's
  // only hold on it.
  await expect.poll(async () => (await upstream(request))[first].open).toBe(false);
  expect(await errorsRaised(page)).toEqual(["channel-lost"]);

  await expectRecordsAgain(page, request, first + 1);
  await page.locator("#stop").click();
  await expect(page.locator("#transcript")).toHaveText("こんにちは");
  expect(pageErrors).toEqual([]);
});

for (const [transport, path] of Object.entries({ relay: "/", direct: "/direct.html" })) {
  test(`${transport}: the audio context stops running while recording → one error, the session ends with its trailing result`, async ({ page, request }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await watchCapture(page);
    await record(page, path);
    const first = (await upstream(request)).length - 1;

    // A real `statechange`: the platform suspends the context under the capture.
    await page.evaluate(async () => {
      const contexts = (window as unknown as Probe).__contexts;
      await contexts[contexts.length - 1].suspend();
    });

    await expect(page.locator("#error")).toContainText("the audio context stopped running (suspended)");
    await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "false");
    await expect(page.locator("#transcript")).toHaveText("こんにちは");
    await expectMicReleased(page);
    await expect.poll(async () => (await upstream(request))[first].open).toBe(false);
    expect(await errorsRaised(page)).toHaveLength(1);

    await expectRecordsAgain(page, request, first + 1);
    expect(pageErrors).toEqual([]);
  });
}

test("relay: the microphone track ends while recording → one error, the session ends with its trailing result", async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await watchCapture(page);
  await record(page, "/");
  const first = (await upstream(request)).length - 1;

  // Chromium's fake device cannot be unplugged, so the track's `ended` event is
  // dispatched by hand on the real track. Everything it sets off is real.
  await page.evaluate(() => {
    const streams = (window as unknown as Probe).__streams;
    streams[streams.length - 1].getAudioTracks()[0].dispatchEvent(new Event("ended"));
  });

  await expect(page.locator("#error")).toContainText("the microphone track ended");
  await expect(page.locator("#status")).toHaveAttribute("data-recognizing", "false");
  await expect(page.locator("#transcript")).toHaveText("こんにちは");
  await expectMicReleased(page);
  await expect.poll(async () => (await upstream(request))[first].open).toBe(false);
  expect(await errorsRaised(page)).toHaveLength(1);
  expect(pageErrors).toEqual([]);
});
