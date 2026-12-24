# Probe recipes

The transport is `scripts/cdp.ts`, a small client on Bun's native WebSocket.
`cdp` addresses the browser; `send(method, params)` addresses the bound
page's flattened session. Browser and Target commands use `cdp.send` or its
domain methods (`cdp.Target.getTargets()`). `cdp.on`, `cdp.once` and `cdp.off`
take an event name, or `<event>.<sessionId>` for one session, and the listener
gets `(params, sessionId)`. A protocol error is a `CdpProtocolError` with
Chrome's `code` and the `method`; a closed connection rejects pending commands
with `CdpConnectionClosedError`.

## Contents

- [Navigate and extract](#navigate-and-extract)
- [Capture responses](#capture-responses)
- [Screenshots and input](#screenshots-and-input)
- [Targets and child sessions](#targets-and-child-sessions)
  - [Popups and new tabs](#popups-and-new-tabs)

## Navigate and extract

`goto(url, { wait = "settle", quietMs, timeoutMs, maxInFlight })` sends
`Page.navigate`, throws on `errorText`, then waits event-driven. `timeoutMs`
(30 s) bounds the whole call; when the navigation itself uses it up, `goto`
sends `Page.stopLoading` and throws.

- `"settle"` (default): calls `settle()` — waits for parsed DOM and no tracked
  request in flight for `quietMs` (300 ms), for at most 5 s of `timeoutMs`, so
  allowing for a slow server does not make a page that never goes quiet slow
  too. For a longer quiet wait, use `goto(url, { wait: "dom" })` and then
  `settle({ timeoutMs })`. Streaming and fire-and-forget traffic
  (`EventSource`, `text/event-stream`, `WebSocket`, `Media`, `Ping`,
  `Prefetch`, `CSPViolationReport`) is ignored so SSE apps, HMR dev servers and
  audio/video pages settle quickly instead of timing out. Worker scripts and
  what a cross-origin iframe loads are not counted either, because Chrome
  reports those to other CDP sessions: `waitFor` the content an iframe or
  worker produces.
- `"dom"`: waits for `Page.domContentEventFired` (up to `timeoutMs`, 15 s).
  Use `"dom"` when `waitFor()` follows immediately so you do not pay a network
  quiet wait before `waitFor` starts.
- `"load"`: waits for `Page.loadEventFired` (up to `timeoutMs`, 15 s).
- `"none"`: returns as soon as `Page.navigate` accepts.

Every probe starts with `Network` and `Page` enabled for these events; disabling
either leaves `settle` or `goto` blind.

Settling says the page went quiet, not that it shows what you need: wait for
the page state the next step needs. `waitFor(fn, { args, timeoutMs,
intervalMs })` returns a page predicate's first truthy value, waiting up to 15 s
by default. The page re-checks it on DOM mutations (coalesced to at most every
50 ms during hydration storms) and on hashchange, popstate, readystatechange,
load and error events, so DOM state answers immediately. Node also re-evaluates
every `intervalMs` (250 ms) for script variables or pages with scripts disabled.
A redirect, reload or bot check that replaces the document costs one retry. One
long `evaluate`, such as an in-page polling loop, fails with
`Inspected target navigated or closed` when that happens, even after the load
event. On timeout with no page error, `waitFor` includes the page's title and a
short text preview in the error message. Match the block page as well as the
content, so a challenge returns instead of timing out:

```js
const page = await goto("https://example.com/search", { wait: "dom" });
const found = await waitFor(() => {
  const text = document.body?.innerText ?? "";
  if (!/results|access denied|verify you are human/i.test(text)) return null;
  return {
    title: document.title,
    text: text.slice(0, 4000),
    images: [...document.images].map((img) => ({
      src: img.currentSrc,
      loaded: img.complete && img.naturalWidth > 0,
    })),
  };
}, { timeoutMs: 30000 });
return { ...page, ...found };
```

On an unfamiliar page, call `snapshot({ selector, maxText, maxElements })` to
get normalized visible text plus visible interactive controls with verified
unique CSS selectors ready for `click()`, instead of writing custom DOM dumps.

Headless Chrome has no PDF viewer: a navigation to a PDF downloads it rather
than rendering it, so save its bytes directly with `download(url, path)` (which
streams through `Network.loadNetworkResource` + `IO.read` with the page's
cookies and bypasses CORS — works for PDFs, images and private attachments in
isolated Chrome, `--personal` and `--app`).

When an event marks readiness exactly, register it before navigating:
`Page.loadEventFired` (after `Page.enable`) for a document,
`Page.lifecycleEvent` (after `Page.setLifecycleEventsEnabled`) for a milestone,
or `Network.loadingFinished` for a response body.

`evaluate` serializes the function and JSON arguments, awaits its promise, and
throws on page exceptions. Keep each evaluation short. Closures, module imports, and Node globals are not
available inside the page function. Use `send("Runtime.callFunctionOn", ...)`
for remote objects; release retained handles after use.

## Capture responses

For a single API response, use the built-in `waitForResponse(match, { timeoutMs,
body })` — start it before the navigation or click that triggers the request so
there is no race. It captures 3xx redirects immediately, waits for
`Network.loadingFinished` on normal responses, decodes base64 and parses JSON
when valid, and rejects immediately with HTTP status when a matching request
fails at the CORS or network layer:

```js
const pending = waitForResponse("/api/search");
await click("button[type=submit]");
const { status, json } = await pending;
```

For every matching response, such as finding which API calls a page makes or
saving each page of results, start `captureResponses(match)` before the action
and call what it returns for the responses finished so far:

```js
const api = captureResponses(({ url, postData }) =>
  url.includes("/graphql") && /"operationName":"(Cart|Offers)"/.test(postData ?? ""));
await goto("https://example.com/cart");
const calls = await api(); // [{ url, status, method, postData, json, body, error? }]
await Bun.write("/absolute/task/path/calls.json", JSON.stringify(calls));
```

Both read each body as it finishes, because Chrome drops a page's bodies when it
navigates (`No resource with given identifier found`), and both skip CORS
preflights, which share the real request's URL. A request that failed at the
CORS or network layer is listed with `error` and its HTTP status. Bodies are
decoded as text: save an image or PDF with `download(url, path)`.

For other network events, use `on(event, fn)`: `Network` is already enabled on
every probe. `responseReceived` does not prove the body is complete. Check
`Network.loadingFailed` separately, including `blockedReason === "inspector"`
for requests blocked by CDP. Count blocks by that field, not by `errorText`,
which Android Chrome can leave empty. Redirects may reuse request IDs. Do not add broad
request blocking/interception by default: it changes the page being measured.
Bulk runs that only read an API are the exception; see
[THROUGHPUT.md](THROUGHPUT.md#cut-bytes-and-cpu).

## Screenshots and input

```js
return await screenshot("/absolute/task/path/page.png"); // or { fullPage: true }
```

The extension picks the format. For a clip or a quality setting, send
`Page.captureScreenshot` yourself. Inspect the screenshot before acting on
visual controls. Input coordinates are viewport CSS pixels, not necessarily image pixels.
`click`, `hover`, `fill`, `type`, `press` and `scroll` cover presses, hovers,
typing and scrolling. Use `scroll()` instead of `Input.dispatchMouseEvent`
`mouseWheel` or `evaluate(() => window.scrollBy(...))` in background tabs
(`withTab`, `--background`): Chrome hangs `mouseWheel` and unresolved
`scroll-behavior: smooth` Promises in hidden tabs. For a drag, measure visible
bounds and send `mouseMoved`, `mousePressed` and `mouseReleased` through
`send("Input.dispatchMouseEvent", ...)`, then inspect the actual resulting
state.

On macOS, clicking a native `<select>` opens an OS popup menu outside CDP's
keyboard pipeline (so `ArrowDown`/`Enter` do nothing while it is open). Press
`Escape` right after clicking to dismiss the popup while keeping focus on the
`<select>`, then `type()` the option's starting text (or send `ArrowDown` /
`ArrowUp`) to pick an option with trusted input.

To review a layout at another size, call
`setViewport(width, height, { deviceScaleFactor, mobile })` (which wraps
`Emulation.setDeviceMetricsOverride`; pass `setViewport(null)` to clear the
override on persistent or `--personal` tabs) and
`Emulation.setTouchEmulationEnabled` for pointer emulation, then take a
viewport `screenshot`, not a full-page one, so the image matches that viewport.
Width and pointer are independent: a narrow desktop window still has a mouse,
so check touch and hover affordances in all four width × pointer combinations.

To save the current page as a PDF, call
`const { data } = await send("Page.printToPDF", { printBackground: true })` and
write `Buffer.from(data, "base64")` with `Bun.write`. On print-view URLs that
auto-call `window.print()` (which makes `Page.printToPDF` fail with
`Page is already being printed`), suppress the dialog before `goto()` with
`await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.print = () => {};" })`.

To upload a file without popping a native OS file picker, enable
`Page.setInterceptFileChooserDialog({ enabled: true })` before clicking the
upload trigger, wait for `Page.fileChooserOpened`, and pass its `backendNodeId`
to `DOM.setFileInputFiles({ files: ["/abs/path"], backendNodeId })`. If the
`<input type="file">` lives inside an iframe or `DOM.setFileInputFiles` reports
`No node found for given backend id`, call
`DOM.getDocument({ depth: -1, pierce: true })` first so CDP populates the
iframe's node tree (or locate the input with `DOM.querySelector` /
`DOM.describeNode` and pass its `backendNodeId`).

## Targets and child sessions

Use `cdp.Target.attachToTarget({ targetId, flatten: true })` for an authorized
OOPIF or worker. Its commands use `cdp.send(method, params, childSessionId)`;
its events use the `method.childSessionId` event name. A worker has no DOM.
`DOM.getDocument({ depth: -1, pierce: true })` cannot substitute for attaching an
out-of-process frame. Detach child sessions in finally.

To follow every OOPIF or worker as it appears, call
`cdp.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: true }, sessionId)`
(or `send("Target.setAutoAttach", ...)` on the bound tab — this works in
`--personal` too, unlike browser-level `Target.getTargets`). That page-level
call does not report popups or new tabs.

**Nested OOPIFs and `sandbox="allow-scripts"` `srcdoc` iframes:** Chrome puts
an `<iframe sandbox="allow-scripts" srcdoc="...">` (without
`allow-same-origin`) into a separate opaque-origin OOPIF target, so
`Page.getFrameTree` on its parent returns no child frame and `contentDocument`
is `null`. `Target.setAutoAttach` attaches only one level deep, and `on(...)`
only listens on the top tab's session. To reach nested OOPIFs (and avoid stale
`-32001 Session with given id not found` errors when frames navigate), listen
with `cdp.on("Target.attachedToTarget", ...)`, recursively call
`Target.setAutoAttach` on each attached iframe session, and remove sessions on
`Target.detachedFromTarget`:

```js
const frames = new Map(); // childSessionId -> url
const attachChildren = (sid) =>
  cdp.send("Target.setAutoAttach", {
    autoAttach: true,
    flatten: true,
    waitForDebuggerOnStart: false,
  }, sid).catch(() => {});

const onAttach = ({ sessionId: sid, targetInfo }) => {
  if (targetInfo.type !== "iframe") return;
  frames.set(sid, targetInfo.url);
  void attachChildren(sid);
};
const onDetach = ({ sessionId: sid }) => frames.delete(sid);
cdp.on("Target.attachedToTarget", onAttach);
cdp.on("Target.detachedFromTarget", onDetach);
await attachChildren(sessionId);
// Navigate/wait, then evaluate in each live child session:
// for (const [sid, url] of frames) {
//   const r = await cdp.send("Runtime.evaluate", { expression: "document.body?.innerText ?? ''", returnByValue: true }, sid);
// }
cdp.off("Target.attachedToTarget", onAttach);
cdp.off("Target.detachedFromTarget", onDetach);
```

Auto-attach rules:

- Register the `Target.attachedToTarget` listener before calling
  `setAutoAttach`. Existing targets are reported before the command returns.
- A popup attached while waiting (`waitingForDebugger: true`) answers no
  Page, Network or Runtime command until `Runtime.runIfWaitingForDebugger`, so
  awaiting `Network.enable` before resuming never returns. An iframe answers
  the `enable` commands but no `Runtime.evaluate`. Send the setup commands and
  the resume together, then await them all.
- Resume every paused target you are not using. Detaching does not resume it.
- An `async` listener's errors escape the probe's `await` chain. Catch them
  inside the listener.

Puppeteer's
[TargetManager](https://github.com/puppeteer/puppeteer/blob/main/packages/puppeteer-core/src/cdp/TargetManager.ts)
works the same way: it sends setup and the resume in one `Promise.all`, and
resumes a target before detaching it.

### Popups and new tabs

A link with `target=_blank` or `window.open` creates a new page target. When
only its final state matters, call `Target.setDiscoverTargets`, wait for
`Target.targetCreated` whose `targetInfo.openerId` is the probe's `targetId`,
then `Target.attachToTarget({ targetId, flatten: true })`.

To capture the popup's first request, such as its navigation `Referer`, pause it
with browser-level auto-attach: `cdp.send` without a session. Without a filter
this attaches every extension worker, browser UI page and existing tab, so
filter to pages. Pick the popup by `openerId`, which is set even for
`rel=noopener`. Both the on and off calls need `flatten: true`, and turning it
off detaches every session it opened, so finish with the popup first:

```js
const { setTimeout: sleep } = await import("node:timers/promises");
let onAttach;
const popup = new Promise((resolve, reject) => {
  onAttach = ({ sessionId: sid, targetInfo, waitingForDebugger }) => {
    const resume = () => cdp.send("Runtime.runIfWaitingForDebugger", {}, sid);
    if (targetInfo.openerId !== targetId) {
      if (waitingForDebugger) resume().catch(() => {});
      return;
    }
    // Subscribe to `${event}.${sid}` here, before it resumes.
    Promise.all([cdp.send("Network.enable", {}, sid), resume()]).then(
      () => resolve({ sid, popupId: targetInfo.targetId }),
      reject,
    );
  };
  cdp.on("Target.attachedToTarget", onAttach);
});
await cdp.send("Target.setAutoAttach", {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "page" }],
});
// Open it with click(): a page-script el.click() is popup-blocked.
const opened = await Promise.race([popup, sleep(10000)]);
// Read the popup with cdp.send(method, params, opened.sid), then close it.
cdp.off("Target.attachedToTarget", onAttach);
await cdp.send("Target.setAutoAttach", {
  autoAttach: false,
  waitForDebuggerOnStart: false,
  flatten: true,
});
if (opened) await cdp.send("Target.closeTarget", { targetId: opened.popupId });
```

A popup left paused has not committed, so it lists with `url: ""` and hangs
every command sent to it. Close it by target ID (`Target.closeTarget`, or
`/json/close/<targetId>` on the debug port); the profile and its sign-in stay.

If creating an additional task-owned target, use `background: true`, record its
ID, and close only that target when finished. If `Target.createTarget` fails
with "no browser is open" because no window is left, pass `newWindow: true`.
For storage isolation between jobs, create a target inside
`Target.createBrowserContext` and dispose that context when done; disposal skips
`beforeunload`, so save output first. Keep one mutating driver per target:
concurrent sessions race on navigation, input, and emulation. Navigation does not itself require
reattachment. On actual target/transport loss, diagnose before replaying actions.

Check `cdp.Browser.getVersion()` and the live protocol schema before using
experimental methods; CDP capabilities vary with the installed browser.

## Dialogs

Chrome stops a tab's commands while a JavaScript dialog is open, so an unanswered
one looks like a hang. The probe and the personal host accept `beforeunload`
("Leave site?") themselves, because the driver has already decided to leave. A
real CDP click is a user gesture, and that is what arms it. `alert`, `confirm` and
`prompt` carry a decision or a message, so a probe that may meet one handles it:

```js
await send("Page.enable");
cdp.on(`Page.javascriptDialogOpening.${sessionId}`, ({ type, message }) => {
  if (type === "beforeunload") return;
  console.error("Dialog:", type, message);
  void send("Page.handleJavaScriptDialog", { accept: false });
});
```

## Permissions

Chrome's top-left permission bubbles (Web MIDI, geolocation, microphone, camera,
notifications, clipboard) cannot be clicked through the DOM and can stall
feature init or block focus. In isolated Chrome, pre-grant or deny permissions
for an origin before `goto()` using the browser-level `Browser` domain:

```js
await cdp.send("Browser.grantPermissions", {
  origin: "http://localhost:3000",
  permissions: ["midi", "midiSysex"],
});
```

Other common permission names: `"geolocation"`, `"notifications"`,
`"audioCapture"`, `"videoCapture"`, `"clipboardReadWrite"`,
`"clipboardSanitizedWrite"`. Use `Browser.setPermission` (with
`setting: "granted" | "denied" | "prompt"`) to test denied states, and
`Browser.resetPermissions` to clear overrides. Unavailable in `--personal`
(where `cdp` has no `Browser` domain).
