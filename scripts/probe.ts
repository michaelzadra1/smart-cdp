import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type ProtocolApi from "devtools-protocol/types/protocol";
import type ProtocolMappingApi from "devtools-protocol/types/protocol-mapping";
import {
  browserEndpoint,
  type CdpClient,
  CdpConnectionClosedError,
  CdpProtocolError,
  connect,
} from "./cdp";
import {
  type ChromeProfile,
  chromeProfile,
  DEFAULT_PROFILE,
  type LaunchedChrome,
  launchChrome,
  listChromeProfiles,
  normalize,
  profileDownloads,
  stopChrome,
  trackDownload,
  within,
} from "./chrome";
import { electronApp } from "./electron";
import {
  changedInPage,
  type ElementClip,
  elementClipInPage,
  findByTextInPage,
  inPageCall,
  type PageSnapshot,
  pagePreviewInPage,
  returnByValueInPage,
  type ScrollResult,
  scrollInPage,
  snapshotInPage,
  stopWatchInPage,
  type WatchResult,
  watchInPage,
} from "./in-page";
import {
  clickPointInPage,
  moveTo,
  type Point,
  press,
  pressAt,
  type,
  watchClickInPage,
} from "./input";
import { trackNetwork } from "./network";
import { holdPressAndHoldButton, type PressAndHoldResult } from "./press-hold";
import { clickRecaptchaCheckbox } from "./recaptcha";
import type { RelayConfig, RelayState, RelayStatus } from "./relay";
import { clickTurnstileCheckbox } from "./turnstile";

type Commands = ProtocolMappingApi.Commands;
type Events = ProtocolMappingApi.Events;

/** Sends a CDP command to the bound page. */
export type Send = <M extends keyof Commands>(
  method: M,
  params?: Commands[M]["paramsType"][0]
) => Promise<Commands[M]["returnType"]>;

/** Subscribes to a CDP event on the bound page; returns an unsubscribe fn and cleans up on exit. */
export type OnEvent = <E extends keyof Events>(
  event: E,
  listener: (params: Events[E][0]) => void
) => () => void;

/** Runs a self-contained page function with JSON arguments; returns its value. */
export type Evaluate = <A extends unknown[], R>(
  fn: (...args: A) => R,
  ...args: A
) => Promise<Awaited<R>>;

type PollOptions<A> = { args?: A; timeoutMs?: number; intervalMs?: number };

type WaitForValue<R> = R extends Node ? true : R;

export type WaitFor = <A extends unknown[], R>(
  fn: (...args: A) => R,
  options?: PollOptions<A>
) => Promise<WaitForValue<Awaited<R>>>;

type ClickOptions<A> = PollOptions<A> & { human?: boolean };
type ClickPoint = { x: number; y: number };
/** A page function that finds an element, as clickPointInPage calls it. */
type Finder = (...args: unknown[]) => unknown;
type ClickText = { text: string | RegExp; selector?: string };

/**
 * Waits for the element (CSS selector, `{ text, selector? }` matcher, viewport
 * `{ x, y }` point, or finder function), then presses with trusted CDP mouse input.
 */
export type Click = <A extends unknown[]>(
  target:
    | string
    | ClickPoint
    | ClickText
    | ((...args: A) => Element | null | undefined),
  options?: ClickOptions<A>
) => Promise<void>;

/**
 * Waits for the element (CSS selector, `{ text, selector? }` matcher, viewport
 * `{ x, y }` point, or finder function), then moves the pointer to it with trusted CDP mouse input.
 */
export type Hover = Click;

type SettleOptions = {
  quietMs?: number;
  timeoutMs?: number;
  maxInFlight?: number;
};

/**
 * Waits event-driven until the document is parsed and at most `maxInFlight`
 * (default 0) non-streaming requests remain open for `quietMs`; false after
 * `timeoutMs`.
 */
export type Settle = (options?: SettleOptions) => Promise<boolean>;

type GotoWait = "settle" | "dom" | "load" | "none";
type GotoOptions = SettleOptions & { wait?: GotoWait };

/**
 * Navigates and waits according to `wait` (default `"settle"`). Use
 * `{ wait: "dom" }` when following immediately with `waitFor()` so you do not
 * wait for network quiet first. `timeoutMs` bounds the whole call; settling
 * takes at most 5 s of it. Throws when the navigation fails; returns
 * `{ url, status, settled }`.
 */
export type Goto = (
  url: string,
  options?: GotoOptions
) => Promise<{ url: string; status: number | undefined; settled: boolean }>;

type SnapshotOptions = {
  selector?: string;
  maxText?: number;
  maxElements?: number;
};

/** Compact page overview: normalized visible text + visible interactive controls with click() selectors. */
export type Snapshot = (options?: SnapshotOptions) => Promise<PageSnapshot>;

type TypeOptions = { fast?: boolean; human?: boolean };

type FillOptions<A> = PollOptions<A> & {
  fast?: boolean;
  human?: boolean;
  clear?: boolean;
};

/** Clicks the element, clears it with trusted Meta+a + Backspace (unless clear: false), then types text. */
export type Fill = <A extends unknown[]>(
  target: string | ((...args: A) => Element | null | undefined),
  text: string,
  options?: FillOptions<A>
) => Promise<void>;

export type ResponseMatch =
  | string
  | RegExp
  | ((info: {
      url: string;
      status: number;
      method?: string;
      postData?: string;
      mimeType: string;
    }) => boolean);

export type WaitForResponseOptions = {
  timeoutMs?: number;
  /** Default true. Set false when you only need status and headers. */
  body?: boolean;
};

export type CapturedResponse = {
  url: string;
  status: number;
  method?: string;
  /** The request's body, which tells GraphQL calls to one URL apart. */
  postData?: string;
  headers: Record<string, string>;
  mimeType: string;
  body?: string;
  json?: unknown;
  /** Why a request that failed has no response (captureResponses only). */
  error?: string;
};

/** Event-driven capture of the next matching network response and its completed body. */
export type WaitForResponse = (
  match: ResponseMatch,
  options?: WaitForResponseOptions
) => Promise<CapturedResponse>;

/**
 * Starts capturing every matching response with its completed body. Call the
 * returned function for those that have finished so far.
 */
export type CaptureResponses = (
  match: ResponseMatch
) => () => Promise<CapturedResponse[]>;

type ScrollOptions = {
  x?: number;
  y?: number;
  to?: "top" | "bottom";
  selector?: string;
};

/**
 * Scrolls the page (or a container) immediately without hanging on hidden or
 * smooth-scroll background tabs. Pass a vertical pixel delta (`scroll(1500)`),
 * `"bottom"`/`"top"`, or `{ x, y, to, selector }`.
 */
export type Scroll = (
  target?: number | "top" | "bottom" | ScrollOptions
) => Promise<ScrollResult>;

/** Saves a .png, .jpg or .webp of the viewport, full page, or one element; returns the path. */
export type Screenshot = (
  path: string,
  options?: { fullPage?: boolean; selector?: string }
) => Promise<string>;

export type DownloadOptions = { disableCache?: boolean };

export type DownloadResult = {
  path: string;
  status: number;
  bytes: number;
  headers: Record<string, string>;
};

/**
 * Downloads a URL through the browser's authenticated network stack (with page
 * cookies, bypassing CORS) directly to a local file; works in isolated Chrome,
 * --personal, and read-only --app sessions.
 */
export type Download = (
  url: string,
  path: string,
  options?: DownloadOptions
) => Promise<DownloadResult>;

type ViewportOptions = {
  deviceScaleFactor?: number;
  mobile?: boolean;
};

/** Sets viewport dimensions via Emulation.setDeviceMetricsOverride, or clears it when passed null. */
export type SetViewport = {
  (width: number, height: number, options?: ViewportOptions): Promise<void>;
  (
    options: ({ width: number; height: number } & ViewportOptions) | null
  ): Promise<void>;
};

type CaptureErrorsOptions = { warnings?: boolean; network?: boolean };

/** Opt-in: enables Runtime and returns a live string[] of uncaught page exceptions + console errors (plus optional warnings/HTTP >=400 network failures). Synchronous — works with or without await. */
export type CaptureErrors = (options?: CaptureErrorsOptions) => string[];

/** Page-bound helpers shared by the main tab and any background tab opened with `withTab`. */
export type PageContext = {
  send: Send;
  on: OnEvent;
  sessionId: string;
  targetId: string;
  evaluate: Evaluate;
  goto: Goto;
  settle: Settle;
  waitFor: WaitFor;
  waitForResponse: WaitForResponse;
  captureResponses: CaptureResponses;
  snapshot: Snapshot;
  scroll: Scroll;
  screenshot: Screenshot;
  download: Download;
  setViewport: SetViewport;
  captureErrors: CaptureErrors;
  click: Click;
  hover: Hover;
  fill: Fill;
  type: (text: string, options?: TypeOptions) => Promise<void>;
  press: (key: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  clickRecaptchaCheckbox: () => Promise<boolean>;
  clickTurnstileCheckbox: () => Promise<boolean>;
  holdPressAndHoldButton: () => Promise<PressAndHoldResult | false>;
};

/** Opens a background tab in the same browser with full PageContext helpers and closes it in finally. */
export type WithTab = <T>(fn: (tab: PageContext) => Promise<T>) => Promise<T>;

/** What a probe (stdin body or --file default export) receives. */
export type ProbeContext = PageContext & {
  cdp: CdpClient;
  withTab: WithTab;
};

export type Probe<T = unknown> = (context: ProbeContext) => Promise<T>;

const SESSION_IDLE_MS = 30 * 60 * 1000;
const SETTLE_MS = 5000;

const POLL_OPTIONS = ["args", "timeoutMs", "intervalMs"];
const CLICK_OPTIONS = ["args", "timeoutMs", "intervalMs", "human"];
const CLICK_TEXT_OPTIONS = ["timeoutMs", "intervalMs", "human"];
const CLICK_TEXT_TARGET_KEYS = ["text", "selector"];
const CLICK_POINT_OPTIONS = ["human"];
const DOWNLOAD_OPTIONS = ["disableCache"];
const SETTLE_OPTIONS = ["quietMs", "timeoutMs", "maxInFlight"];
const GOTO_OPTIONS = ["wait", "quietMs", "timeoutMs", "maxInFlight"];
const GOTO_WAITS = new Set<GotoWait>(["settle", "dom", "load", "none"]);
const SNAPSHOT_OPTIONS = ["selector", "maxText", "maxElements"];
const SCROLL_OPTIONS = ["x", "y", "to", "selector"];
const VIEWPORT_OPTIONS = ["width", "height", "deviceScaleFactor", "mobile"];
const VIEWPORT_EXTRA_OPTIONS = ["deviceScaleFactor", "mobile"];
const CAPTURE_ERRORS_OPTIONS = ["warnings", "network"];
const TYPE_OPTIONS = ["fast", "human"];
const FILL_OPTIONS = [
  "args",
  "timeoutMs",
  "intervalMs",
  "fast",
  "human",
  "clear",
];
const RESPONSE_OPTIONS = ["timeoutMs", "body"];
const SCREENSHOT_FORMATS: Record<string, "png" | "jpeg" | "webp"> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
};

function knownOptions(name: string, options: object, known: string[]) {
  const unknown = Object.keys(options).filter((key) => !known.includes(key));
  if (unknown.length)
    throw new Error(
      `${name}: unknown option ${unknown.join(", ")}; it takes ${known.join(", ")}`
    );
}

class ReturnedNodeError extends Error {
  override message =
    "The page function returned a DOM element, which cannot leave the page: return its text or attributes, or a boolean such as !!document.querySelector(...)";
}

class TabClosedError extends Error {
  override message = "waitForResponse: tab closed";
}

const usage = `Usage: bun <skill>/scripts/probe.ts [options] < probe.js
  -e, --eval <code>      Run an inline async JS body instead of reading stdin
  --file <path>          Import a .ts/.js module exporting default async (context)
  --session <id>         Continue in the browser claimed under this ID (or claim
                         one with a name you choose); its tab keeps its page
  --end-session <id>     Release that browser: close its Chrome and temp profile
  --release              Release the browser once this probe succeeds (claims a
                         new session if --session is omitted); keeps it on error
  --idle-ms <ms>         Release a newly claimed browser after this long with no
                         probe (default 1800000; 0 keeps it until --end-session)
  --once                 Run one probe and always close/release when it exits
                         (works with isolated Chrome, --personal, and --app)
  --headless             Headless instead of the visible default; bot-protected
                         sites usually block it, so use it for local fixtures only
  --profile <dir>        Launch on this persistent profile (kept; e.g. signed in)
  --timeout-ms <ms>      Whole probe deadline (default 120000)
  --ws-url <ws[s]://...> Attach to an authorized browser endpoint
  --port <port>          Attach to an authorized loopback endpoint
  --active-port-file <path>  Read an authorized DevToolsActivePort file
  --target <id>          Required for attachment; never chooses another tab
  --personal             Claim a tab in your own Chrome's Default profile, through
                         the smart-cdp extension: no remote-debugging prompt.
                         Only when the user asks for their own Chrome/profile
  --personal-profile <name>  --personal in another of your Chrome profiles, as
                         its profile menu labels it ("Alex (Work)", "Work") or
                         by directory ("Profile 2")
  --list-profiles        Print available local Chrome profiles as JSON and exit
  --background           With a --personal claim: give focus back to the tab
                         the user was on, and drive this one behind it
  --app <name>           Read an Electron desktop app such as Slack: a hidden copy
                         of the app on a copy of its profile, read-only. Only
                         when the user explicitly asks to read that app
  --help

By default a probe claims a new isolated Chrome, prints its ID, and leaves it
open: pass --session <id> to continue and --end-session <id> when done.
A --personal browser is a tab the extension drives; --end-session closes only
that tab, and browser-level Browser/Target commands are unavailable (tab-level
send("Target.setAutoAttach", ...) still reaches OOPIFs inside that tab).
An --app session binds the app's main window; it refuses input, navigation and
request interception, and --end-session quits the copy and deletes its profile.
Attachment goes through a per-browser relay that keeps one approved connection
open (idle exit after 5 minutes), so Chrome asks to allow debugging only once.
CHROME_BIN overrides executable discovery. Requires Bun and Chrome (--personal and --app require macOS).
stdin and --eval take an async JavaScript function body. --file paths resolve from your cwd;
type a --file probe with the ProbeContext type exported by probe.ts.
Context: { cdp, send, on, sessionId, targetId, evaluate, goto, settle, waitFor,
  waitForResponse, captureResponses, snapshot, scroll, screenshot, download,
  setViewport, captureErrors, click, hover, fill, type, press, withTab, sleep,
  clickRecaptchaCheckbox, clickTurnstileCheckbox, holdPressAndHoldButton }
send(method, params) addresses the bound page. on(event, fn) subscribes to a
  page-scoped CDP event (returns unsubscribe; cleans up on exit; Network and Page
  are already enabled). cdp is the browser-level CDP client.
evaluate(fn, ...args) serializes a self-contained page function and JSON arguments,
and returns its JSON value; a returned DOM element throws.
goto(url, { wait = "settle", quietMs, timeoutMs, maxInFlight }) navigates and waits:
  "settle" (default: event-driven DOM + quiet network), "dom" (DOMContentLoaded,
  fast before waitFor), "load" (load event), or "none". timeoutMs (30000) bounds the
  whole call; settling takes at most 5000 of it. Returns { url, status, settled }.
settle({ quietMs = 300, timeoutMs = 5000, maxInFlight = 0 }) waits event-driven
until the document is parsed and at most maxInFlight non-streaming requests remain
open for quietMs; false on timeout.
waitForResponse(match, { timeoutMs = 15000, body = true }) waits event-driven for a
matching network response (including 3xx redirects) to finish loading and returns
{ url, status, method, postData, headers, mimeType, body, json }; rejects immediately
with status on CORS or network failure.
captureResponses(match) starts capturing every matching response; call the function
it returns (await responses()) for the list finished so far, each as above, or with
error when the request failed.
snapshot({ selector, maxText = 3000, maxElements = 60 }) returns normalized page
text plus visible interactive elements with verified CSS selectors for click().
scroll(deltaY | "top" | "bottom" | { x, y, to, selector }) scrolls immediately
by a relative pixel delta (e.g. scroll(600)) or to "top"/"bottom", and returns
{ x, y, width, height, atBottom }.
screenshot(path, { fullPage, selector }) saves a .png, .jpg or .webp of the
viewport, full page, or one CSS selector, creating its folder, and returns its path.
setViewport(width, height, { deviceScaleFactor = 1, mobile = false }),
setViewport({ width, height, deviceScaleFactor, mobile }), or setViewport(null)
sets or clears viewport metrics.
captureErrors({ warnings = false, network = false }) opts into Runtime.enable
and synchronously returns a live string[] of uncaught exceptions and console
errors (plus warnings and HTTP >=400 / failed network requests when requested).
waitFor(fn, { args, timeoutMs = 15000, intervalMs = 250 }) returns fn's first truthy
value (true for a matched DOM node), event-driven on DOM/page changes with host
fallback; survives redirects.
click(selector | { text, selector? } | { x, y } | fn, { args, timeoutMs = 10000, intervalMs = 150, human })
waits event-driven until visible and uncovered (or presses viewport { x, y }),
then sends trusted mouse input (human: true moves along a curved pointer path).
hover(selector | { text, selector? } | { x, y } | fn, { args, timeoutMs = 10000, intervalMs = 150, human })
moves the pointer to the target without pressing.
fill(selector | fn, text, { args, timeoutMs, fast, human, clear }) clicks, clears with
trusted Meta+a + Backspace, and types text.
type(text, { fast, human }) sends trusted keystrokes (fast: true uses instant
Input.insertText; human: true uses 65-175 ms keystroke pacing).
press(key) presses a named key ("Enter"), US char ("-"), or chord ("Meta+a", "Shift+Tab").
withTab(async (tab) => ...) opens a background tab with the same page helpers for
parallel multi-URL work and closes it in finally.
sleep(ms) pauses for ms milliseconds (use only for loop pacing or scroll dwell,
not instead of waitFor/waitForResponse/settle).
Returns JSON on stdout. Lifecycle diagnostics go to stderr.
`;

type ProbeOptions = ReturnType<typeof parseOptions>;

function readArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        eval: { type: "string", short: "e" },
        file: { type: "string" },
        headless: { type: "boolean" },
        profile: { type: "string" },
        session: { type: "string" },
        "idle-ms": { type: "string" },
        "end-session": { type: "string" },
        release: { type: "boolean" },
        once: { type: "boolean" },
        personal: { type: "boolean" },
        "personal-profile": { type: "string" },
        "list-profiles": { type: "boolean" },
        background: { type: "boolean" },
        app: { type: "string" },
        "timeout-ms": { type: "string", default: "120000" },
        "ws-url": { type: "string" },
        port: { type: "string" },
        "active-port-file": { type: "string" },
        target: { type: "string" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (
      err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ||
      err.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"
    ) {
      const msg =
        err.message.length > 120
          ? `${err.message.slice(0, 120).replace(/\s+/g, " ")}…'`
          : err.message;
      throw new Error(
        `${msg} (probe.ts reads an async JS body from stdin, --eval (-e), or --file; run with --help for options)`
      );
    }
    throw error;
  }
}

export function parseOptions(args: string[]) {
  const values = readArgs(args);
  if (values.file !== undefined && values.eval !== undefined) {
    throw new Error("Choose either --file or --eval, not both");
  }
  const timeout = Number(values["timeout-ms"]);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647) {
    throw new Error("--timeout-ms must be a positive timer-safe integer");
  }
  if (values["list-profiles"]) {
    if (
      Object.keys(values).some(
        (key) => !["list-profiles", "timeout-ms"].includes(key)
      )
    )
      throw new Error("--list-profiles takes no other options");
  }
  if (values["end-session"] !== undefined) {
    validSessionName(values["end-session"]);
    if (
      Object.keys(values).some(
        (key) => !["end-session", "timeout-ms"].includes(key)
      )
    )
      throw new Error(
        "--end-session takes no other options (leave out --personal, --session, --app, etc., or pass --release on your last probe instead)"
      );
  }
  const endpoints = [
    values["ws-url"],
    values.port,
    values["active-port-file"],
  ].filter((v) => v !== undefined);
  const keeps = values.session !== undefined || values["idle-ms"] !== undefined;
  if (values.session !== undefined) validSessionName(values.session);
  if (values.once && values.release)
    throw new Error(
      "--once already closes its browser; do not combine with --release"
    );
  if (keeps && values.once)
    throw new Error(
      "--once closes its browser, so it takes no --session or --idle-ms"
    );
  if (
    (keeps || values.once || values.release) &&
    (endpoints.length || values.target)
  )
    throw new Error(
      "--session, --idle-ms, --once and --release own a browser; they cannot attach"
    );
  let idle = SESSION_IDLE_MS;
  if (values["idle-ms"] !== undefined) {
    idle = Number(values["idle-ms"]);
    if (!Number.isSafeInteger(idle) || idle < 0 || idle > 2147483647)
      throw new Error("--idle-ms must be a timer-safe integer, 0 or more");
  }
  const personal =
    Boolean(values.personal) || values["personal-profile"] !== undefined;
  // Options that shape a launched Chrome or an attachment.
  const chromeOnly =
    values.headless || values.profile || endpoints.length || values.target;
  if (personal && chromeOnly)
    throw new Error(
      "--personal drives a tab in your own Chrome profile; it takes no --headless, --profile or attachment options"
    );
  if (values.app !== undefined && (personal || chromeOnly))
    throw new Error(
      "--app launches a copy of a desktop app; it takes no --personal, --headless, --profile or attachment options"
    );
  if (values.background && !personal)
    throw new Error("--background applies only to a --personal tab");
  if (endpoints.length > 1)
    throw new Error("Select exactly one attachment option");
  if (endpoints.length && (!values.target || values.headless)) {
    throw new Error("Attachment requires --target and cannot use --headless");
  }
  if (!endpoints.length && values.target)
    throw new Error("--target requires an attachment option");
  if (endpoints.length && values.profile)
    throw new Error("--profile only applies to a launched Chrome");
  if (values.port !== undefined) validPort(values.port);
  if (values["ws-url"] !== undefined) validWebSocket(values["ws-url"]);
  return { ...values, personal, timeout, idle };
}

function validSessionName(name: string) {
  if (!/^[\w.-]{1,64}$/.test(name))
    throw new Error("A session name is 1-64 letters, digits, '.', '_' or '-'");
}

function validPort(raw: string | undefined) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid CDP port");
  return port;
}

function validWebSocket(raw: string) {
  const url = new URL(raw);
  if (!["ws:", "wss:"].includes(url.protocol))
    throw new Error("CDP endpoint must use ws:// or wss://");
  return url.href;
}

export function activePortEndpoint(contents: string) {
  const [port, path] = contents.trim().split(/\r?\n/);
  if (!/^\/devtools\/browser\/[\w-]+$/.test(path ?? ""))
    throw new Error("Invalid DevToolsActivePort browser path");
  return `ws://127.0.0.1:${validPort(port)}${path}`;
}

const statePath = (kind: string, key: string) =>
  join(
    tmpdir(),
    `smart-cdp-${kind}-${new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, 16)}.json`
  );
export const relayStatePath = (endpoint: string) =>
  statePath("relay", endpoint);
export const sessionStatePath = (name: string) => statePath("session", name);
// Outlives the host, which removes its state file when it exits, so a session
// claimed again by name stays in the profile it was first claimed in.
const sessionProfilePath = (name: string) => statePath("profile", name);

async function personalProfile(
  name: string,
  wanted: string | undefined,
  persist = true
) {
  const path = sessionProfilePath(name);
  const profile =
    wanted !== undefined
      ? await chromeProfile(wanted)
      : ((await Bun.file(path)
          .json()
          .catch(() => DEFAULT_PROFILE)) as ChromeProfile);
  if (persist) await writeFile(path, JSON.stringify(profile), { mode: 0o600 });
  return profile;
}

export const isAlive = (pid: number | undefined) => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Polls until the process is gone; true if it exited within `ms`. */
export async function waitForExit(pid: number | undefined, ms: number) {
  for (let waited = 0; isAlive(pid); waited += 20) {
    if (waited >= ms) return false;
    await delay(20);
  }
  return true;
}

const readState = (path: string): Promise<RelayState | undefined> =>
  Bun.file(path)
    .json()
    .catch(() => undefined);

const liveState = async (path: string) => {
  const state = await readState(path);
  return state && isAlive(state.pid) ? state : undefined;
};

// The relay is detached so it outlives this probe; it removes its state file
// when it exits.
async function startRelay(
  path: string,
  config: RelayConfig,
  onSpawn?: (pid: number) => void
): Promise<RelayState> {
  const host = config.personal ? "personal.ts" : "relay.ts";
  const { promise, resolve, reject } = Promise.withResolvers<RelayState>();
  const relay = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, host),
      path,
      JSON.stringify(config),
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      ipc({ state, error, ...details }) {
        if (state) resolve(state);
        else reject(Object.assign(new Error(error), details));
      },
      onExit: () => reject(new Error("Relay exited before it was ready")),
    }
  );
  onSpawn?.(relay.pid);
  try {
    return await promise;
  } finally {
    relay.disconnect();
    relay.unref();
  }
}

async function relayEndpoint(endpoint: string) {
  const path = relayStatePath(endpoint);
  const live = await liveState(path);
  if (live) return live.url;
  const state = await startRelay(path, { endpoint }, (pid) =>
    console.warn(
      `Started relay pid=${pid}; approve Chrome's remote-debugging prompt if shown`
    )
  );
  return state.url;
}

// Why a relay refused a connection; undefined when it cannot say.
async function relayStatus(url: string): Promise<RelayStatus | undefined> {
  try {
    const response = await fetch(`${url.replace(/^ws/, "http")}/status`, {
      signal: AbortSignal.timeout(2000),
    });
    return response.ok ? ((await response.json()) as RelayStatus) : undefined;
  } catch {
    return undefined;
  }
}

// An unused ID under which to claim a new browser.
async function claimName() {
  for (;;) {
    const name = `b-${crypto.randomUUID().slice(0, 6)}`;
    if (!(await readState(sessionStatePath(name)))) return name;
  }
}

async function sessionState(options: ProbeOptions) {
  const name = options.session ?? (await claimName());
  const path = sessionStatePath(name);
  const recorded = await readState(path);
  const live = recorded && isAlive(recorded.pid) ? recorded : undefined;
  if (recorded && !live) await closeOrphan(name, recorded);
  if (live) {
    const profile = options.profile && resolve(options.profile);
    const kind = (s: { personal?: unknown; app?: unknown }) =>
      s.personal ? "personal" : s.app ? "app" : "chrome";
    if (kind(options) !== kind(live))
      throw new Error(
        live.personal
          ? `Session ${name} is a tab in your own Chrome: pass --personal to continue in it`
          : live.app
            ? `Session ${name} is a read-only copy of ${live.app.name}: pass --app "${live.app.name}" to continue in it`
            : `Session ${name} is an isolated Chrome: leave out ${options.personal ? "--personal" : "--app"} to continue in it`
      );
    if (
      live.app &&
      options.app &&
      normalize(options.app) !== normalize(live.app.name)
    )
      throw new Error(
        `Session ${name} is a copy of ${live.app.name}. To use ${options.app}, ` +
          `release it with --end-session ${name} or use another name`
      );
    const wanted = options["personal-profile"];
    if (
      live.personal &&
      wanted !== undefined &&
      (await chromeProfile(wanted)).directory !== live.personal.directory
    )
      throw new Error(
        `Session ${name} is a tab in your Chrome's ${live.personal.name} profile. ` +
          `To continue in it, leave out --personal-profile. To use ${wanted}, ` +
          `release it with --end-session ${name} or use another name`
      );
    if (live.personal) {
      if (options["idle-ms"] !== undefined && options.idle !== live.idleMs)
        throw new Error(
          `Session ${name} is a tab in your Chrome's ${live.personal.name} profile ` +
            `with --idle-ms ${live.idleMs}. To continue in it, leave out --idle-ms. ` +
            `To start over, release it with --end-session ${name} or use another name`
        );
      return live;
    }
    if (live.app) {
      if (options["idle-ms"] !== undefined && options.idle !== live.idleMs)
        throw new Error(
          `Session ${name} is a copy of ${live.app.name} with --idle-ms ${live.idleMs}. ` +
            `To continue in it, leave out --idle-ms. To start over, release it with ` +
            `--end-session ${name} or use another name`
        );
      return live;
    }
    if (
      Boolean(options.headless) !== Boolean(live.headless) ||
      (profile && profile !== live.profile) ||
      (options["idle-ms"] !== undefined && options.idle !== live.idleMs)
    )
      throw new Error(
        `Session ${name} runs ${live.headless ? "headless" : "visible"} Chrome on ${live.profile} ` +
          `with --idle-ms ${live.idleMs}. To continue in it, ${live.headless ? "pass" : "leave out"} ` +
          `--headless and leave out --profile and --idle-ms. To start over, release it with ` +
          `--end-session ${name} or use another name`
      );
    return live;
  }
  const state = await startRelay(
    path,
    options.personal
      ? {
          session: name,
          personal: await personalProfile(
            name,
            options["personal-profile"],
            !options.once
          ),
          background: Boolean(options.background),
          idleMs: options.idle,
        }
      : options.app
        ? {
            session: name,
            app: await electronApp(options.app),
            readOnly: true,
            idleMs: options.idle,
          }
        : {
            session: name,
            launch: {
              headless: Boolean(options.headless),
              profile: options.profile,
            },
            idleMs: options.idle,
          }
  );
  if (!options.once) {
    const idleMs = state.idleMs ?? 0;
    const [amount, unit] =
      idleMs >= 60000 ? [idleMs / 60000, "minute"] : [idleMs / 1000, "second"];
    const idle = idleMs
      ? ` It closes itself after ${amount} idle ${unit}${amount === 1 ? "" : "s"}.`
      : "";
    const what = state.personal
      ? `a tab in your Chrome's ${state.personal.name} profile`
      : state.app
        ? `a hidden, read-only copy of ${state.app.name} pid=${state.chromePid} profile=${state.profile}`
        : `Chrome pid=${state.chromePid} profile=${state.profile}`;
    const cont = state.personal
      ? `--personal --session ${name}`
      : state.app
        ? `--app ${JSON.stringify(state.app.name)} --session ${name}`
        : `--session ${name}`;
    console.warn(
      `Claimed browser ${name}: ${what}. ` +
        `Continue with ${cont}; release it with --end-session ${name} (or --release on the last probe) when done.${idle}`
    );
  }
  return state;
}

// A host killed outright (SIGKILL) cannot close its Chrome. A PID alone does
// not prove ownership, but the recorded browser endpoint is unique to that
// launch: only the session's own Chrome answers on it with that PID.
async function closeOrphan(name: string, state: RelayState) {
  // Deletes only a profile the host generated, never a --profile one.
  const removeProfile = async () => {
    if (
      !state.keptProfile &&
      state.profile?.startsWith(join(tmpdir(), "smart-cdp-"))
    )
      await rm(state.profile, { recursive: true, force: true });
  };
  let browser: CdpClient;
  try {
    browser = await connect(validWebSocket(state.chromeEndpoint ?? ""));
  } catch {
    if (isAlive(state.chromePid))
      return console.error(
        `Browser ${name}'s host died and Chrome pid=${state.chromePid} on ${state.profile} ` +
          "does not answer on its recorded endpoint; it was left untouched."
      );
    // Chrome is gone too, so nothing uses the profile it recorded.
    return removeProfile();
  }
  try {
    const { processInfo } = await browser.SystemInfo.getProcessInfo();
    if (
      state.chromePid === undefined ||
      processInfo.find((p) => p.type === "browser")?.id !== state.chromePid
    )
      return;
    await within(
      browser.Browser.close().catch(() => {}),
      3000
    );
    if (!(await waitForExit(state.chromePid, 5000)))
      process.kill(state.chromePid, "SIGKILL");
    await removeProfile();
    console.warn(
      `Closed Chrome pid=${state.chromePid} left running by browser ${name}'s killed host` +
        (state.keptProfile ? "" : ` and removed ${state.profile}`)
    );
  } finally {
    await browser.close().catch(() => {});
  }
}

// The session's tab keeps its page between probes. If a probe closed it,
// continue on a page left in the session's browser, or open one.
async function sessionTab(cdp: CdpClient, recorded: string | undefined) {
  const { targetInfos } = await cdp.Target.getTargets();
  const pages = targetInfos.filter((target) => target.type === "page");
  if (recorded && pages.some((target) => target.targetId === recorded))
    return recorded;
  const open = (params: { newWindow?: boolean } = {}) =>
    cdp.Target.createTarget({
      url: "about:blank",
      background: true,
      ...params,
    });
  const targetId =
    pages[0]?.targetId ??
    (
      await open().catch((error: Error) => {
        if (!/no browser is open/i.test(error.message)) throw error;
        return open({ newWindow: true });
      })
    ).targetId;
  console.warn(`Claimed tab ${recorded} is gone; continuing on ${targetId}`);
  return targetId;
}

async function endSession(name: string) {
  const path = sessionStatePath(name);
  const state = await readState(path);
  if (!state) throw new Error(`No claimed browser named ${name}`);
  if (!isAlive(state.pid)) {
    await closeOrphan(name, state);
    await rm(path, { force: true });
    return;
  }
  // The control path is secret to the private state file, which proves this
  // caller may end the session; the host then stops only its own Chrome.
  await new Promise((resolveEnd, reject) => {
    const control = new WebSocket(`${state.url}/end`);
    control.addEventListener("close", resolveEnd, { once: true });
    control.addEventListener("error", reject, { once: true });
  });
  if (await waitForExit(state.pid, 15000)) return state;
  throw new Error(`Session ${name} is still closing (host pid=${state.pid})`);
}

const attach = async (cdp: CdpClient, targetId: string) => ({
  targetId,
  ...(await cdp.Target.attachToTarget({ targetId, flatten: true })),
});

/** A background tab that withTab opened. */
type OpenTab = { targetId: string; sessionId?: string; dispose?: () => void };

async function closeTab(
  cdp: CdpClient,
  { targetId, sessionId, dispose }: OpenTab
) {
  dispose?.();
  if (sessionId)
    await cdp.Target.detachFromTarget({ sessionId }).catch(() => {});
  await cdp.Target.closeTarget({ targetId }).catch(() => {});
}

/** Follows a probe's helper calls, so one that is stopped says where its time
 *  went: a deadline alone does not show which wait spent it. */
function trackCalls() {
  type Call = { label: string; began: number };
  const running = new Set<Call>();
  const slow: { label: string; ms: number }[] = [];
  const describe = (name: string, arg: unknown) => {
    // What type() types can be a password.
    if (name === "type" || arg === undefined) return `${name}()`;
    const text = (typeof arg === "function" ? String(arg) : Bun.inspect(arg))
      .replace(/\s+/g, " ")
      .trim();
    return `${name}(${text.length > 80 ? `${text.slice(0, 80)}…` : text})`;
  };
  return {
    /** Wraps every helper that returns a promise. */
    follow: <T extends object>(helpers: T, prefix = ""): T =>
      Object.fromEntries(
        Object.entries(helpers).map(([name, helper]) => [
          name,
          typeof helper !== "function"
            ? helper
            : (...args: unknown[]) => {
                const result: unknown = helper(...args);
                if (!(result instanceof Promise)) return result;
                const call = {
                  label: prefix + describe(name, args[0]),
                  began: Date.now(),
                };
                running.add(call);
                return result.finally(() => {
                  running.delete(call);
                  const ms = Date.now() - call.began;
                  if (ms >= 1000) slow.push({ label: call.label, ms });
                });
              },
        ])
      ) as T,
    /** What is still running and what took longest, one line each. */
    summary: () => {
      const line = (title: string, calls: { label: string; ms: number }[]) =>
        calls.length
          ? `\n${title}: ${calls
              .toSorted((a, b) => b.ms - a.ms)
              .slice(0, 5)
              .map(({ label, ms }) => `${label} ${(ms / 1000).toFixed(1)}s`)
              .join(", ")}`
          : "";
      const now = Date.now();
      return (
        line(
          "Still running",
          [...running].map(({ label, began }) => ({ label, ms: now - began }))
        ) + line("Slowest finished", slow)
      );
    },
  };
}

const AsyncFunction = (async () => {}).constructor as new (
  ...args: string[]
) => Probe;

const errorText = (error: unknown) =>
  error instanceof CdpProtocolError
    ? `${error.method}: ${error.message}`
    : ((error as Error)?.message ?? String(error));

// Chrome's errors when the document behind an evaluation was replaced.
const navigated =
  /navigated or closed|context was destroyed|Cannot find (default execution )?context/;

/** Runs a typed probe, or stdin code (the CLI's only), in the browser. */
export async function runProbe<T = unknown>(
  options: ProbeOptions,
  snippet: string | Probe<T>
): Promise<T> {
  let chrome: LaunchedChrome | undefined;
  let session: RelayState | undefined;
  let cdp: CdpClient | undefined;
  let cleaning: Promise<void> | undefined;
  let closing = false;
  // A launch still waiting for Chrome's endpoint when the probe stops (a
  // timeout under load) must stop the Chrome it spawned, not orphan it.
  const launchAbort = new AbortController();
  let launching: Promise<LaunchedChrome> | undefined;
  const openTabs = new Set<OpenTab>();
  const boundSessions = new Set<string>();
  const calls = trackCalls();
  // A launched Chrome stops with the probe; a session's Chrome and tab stay,
  // but any child tabs opened by withTab are closed so timeouts never leak them.
  const cleanup = () => {
    cleaning ??= (async () => {
      const ended = closing;
      closing = true;
      launchAbort.abort();
      chrome ??= await launching?.catch(() => undefined);
      // A command Chrome never answered often names why a probe hung.
      const waiting = cdp?.unanswered() ?? [];
      if (waiting.length) {
        const names = waiting.map(({ method, sessionId }) =>
          sessionId ? `${method} (session ${sessionId})` : method
        );
        const hints = waiting.map(({ method, sessionId }) =>
          sessionId && !boundSessions.has(sessionId)
            ? " A target paused by waitForDebuggerOnStart answers only after Runtime.runIfWaitingForDebugger."
            : /^Runtime\.(evaluate|callFunctionOn)$/.test(method)
              ? " An awaitPromise evaluation answers only when its promise settles."
              : ended
                ? " The probe ended before Chrome answered: await commands sent from an event listener."
                : ""
        );
        console.error(
          `Unanswered CDP commands at shutdown: ${names.join(", ")}.${[...new Set(hints)].join("")}`
        );
      }
      const client = cdp;
      if (client && openTabs.size) {
        const tabs = [...openTabs];
        openTabs.clear();
        await within(
          Promise.all(tabs.map((tab) => closeTab(client, tab))),
          2000
        );
      }
      if (chrome)
        await stopChrome(
          chrome,
          client && {
            cancelDownload: (guid) => client.Browser.cancelDownload({ guid }),
            close: () => client.Browser.close(),
          }
        );
      await client?.close().catch(() => {});
      if (options.once && session?.session)
        await endSession(session.session).catch(() => {});
    })();
    return cleaning;
  };
  const stop = async (code: number, message: string) => {
    console.error(message);
    try {
      await cleanup();
    } finally {
      process.exit(code);
    }
  };
  const interrupt = () => {
    void stop(130, `Probe interrupted${calls.summary()}`);
  };
  const terminate = () => {
    void stop(143, `Probe terminated${calls.summary()}`);
  };
  // An async event listener rejects outside the probe's await chain. The
  // runtime would exit on it mid-run or mid-cleanup, losing the result and the
  // temp profile. Closing the transport rejects every unanswered command;
  // cleanup lists those.
  const unhandled = (error: unknown) => {
    if (
      closing &&
      (error instanceof CdpConnectionClosedError ||
        error instanceof TabClosedError)
    )
      return;
    console.error(`Unhandled rejection in probe code: ${errorText(error)}`);
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.on("unhandledRejection", unhandled);
  const timer = setTimeout(() => {
    void stop(
      1,
      `Probe timed out after ${options.timeout}ms${calls.summary()}`
    );
  }, options.timeout);
  try {
    let endpoint = options["ws-url"];
    if (options["active-port-file"])
      endpoint = activePortEndpoint(
        await Bun.file(options["active-port-file"]).text()
      );
    if (options.port) endpoint = await browserEndpoint(validPort(options.port));
    if (endpoint) endpoint = await relayEndpoint(validWebSocket(endpoint));
    else if (!options.once || options.personal || options.app !== undefined) {
      session = await sessionState(options);
      endpoint = session.url;
    }
    if (!endpoint) {
      launching = launchChrome({
        headless: options.headless,
        profile: options.profile,
        log: console.warn,
        signal: launchAbort.signal,
      });
      chrome = await launching;
    }
    try {
      cdp = chrome?.client ?? (await connect(endpoint ?? ""));
    } catch (error) {
      const status = session && (await relayStatus(session.url));
      if (session && status?.closing)
        throw new Error(
          `Browser ${session.session} is closing; run the probe again to claim a new one`
        );
      if (session && status?.busy)
        throw new Error(
          `Browser ${session.session} is busy: another probe is running in it. ` +
            "Wait for that probe to finish, or use another session name"
        );
      throw error;
    }
    const client = cdp;
    let downloadReady: Promise<unknown> | undefined;
    if (chrome) {
      const launched = chrome;
      client.on("Browser.downloadWillBegin", (event) =>
        trackDownload(launched, event)
      );
      client.on("Browser.downloadProgress", (event) =>
        trackDownload(launched, event)
      );
      downloadReady = client.Browser.setDownloadBehavior(
        profileDownloads(launched)
      );
    }
    // Without this, a lost browser reads as a hang until the probe deadline.
    void client.closed.then(async () => {
      if (closing) return;
      if (chrome) await within(chrome.child.exited, 2000);
      const cause = session
        ? `browser ${session.session} was released or its Chrome quit`
        : !chrome
          ? "the endpoint closed it"
          : !chrome.child.killed
            ? "Chrome is still running"
            : `Chrome exited with ${chrome.child.signalCode ?? `code ${chrome.child.exitCode}`}`;
      void stop(
        1,
        `Lost the browser connection before the probe finished: ${cause}`
      );
    });
    // A personal session's host already holds its one tab, and addresses it
    // as session.sessionId. For a regular session, attach directly to the
    // recorded tab to avoid an extra Target.getTargets round trip on every
    // warm probe; fall back to sessionTab only if that tab was closed.
    const personal = session?.personal ? session : undefined;
    const recorded = session?.targetId;
    const [{ targetId, sessionId }] = await Promise.all([
      personal?.sessionId
        ? Promise.resolve({
            targetId: options.target ?? personal.targetId ?? "",
            sessionId: personal.sessionId,
          })
        : options.target
          ? attach(client, options.target)
          : session
            ? attach(client, recorded ?? "").catch(async () =>
                attach(client, await sessionTab(client, recorded))
              )
            : client.Target.createTarget({ url: "about:blank" }).then(
                (created) => attach(client, created.targetId)
              ),
      downloadReady,
    ]);
    // Builds all page-bound helpers for a target session (both the main tab
    // and any background tab opened with `withTab`). `dispose` cleans up all
    // CDP listeners registered on `client` for that session.
    const bindPage = async (
      boundTargetId: string,
      boundSessionId: string,
      isPersonal: boolean,
      emulateFocus = false
    ): Promise<{
      page: PageContext;
      dispose: () => void;
      flush: () => Promise<void>;
    }> => {
      boundSessions.add(boundSessionId);
      const send: Send = (method, params) =>
        client.send(method, params ?? {}, boundSessionId);
      const disposers = new Set<() => void>();
      let pointer: { x: number; y: number } | undefined;
      let runtimeEnable: Promise<unknown> | undefined;
      const on: OnEvent = (event, listener) => {
        const scoped = `${event}.${boundSessionId}`;
        const wrapped = (params: unknown) => listener(params as never);
        client.on(scoped, wrapped);
        const off = () => {
          disposers.delete(off);
          client.off(scoped, wrapped);
        };
        disposers.add(off);
        return off;
      };
      // "Leave site?" blocks Page.navigate and every command after it until
      // someone answers, and a real CDP click is enough to arm it. A personal
      // session's host answers for its tab, including while the tab closes.
      if (!isPersonal)
        on("Page.javascriptDialogOpening", ({ type: dialogType }) => {
          if (dialogType === "beforeunload")
            void send("Page.handleJavaScriptDialog", { accept: true }).catch(
              () => {}
            );
        });
      const [network] = await Promise.all([
        trackNetwork(send, on),
        !isPersonal && send("Page.enable"),
        // Background tabs (withTab) have visibilityState === "hidden" and pause
        // requestAnimationFrame, stalling React Suspense / Next.js streaming;
        // focus emulation keeps rAF running without taking OS window focus.
        emulateFocus &&
          send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(
            () => {}
          ),
      ]);
      const evaluateOnce = async (expression: string) => {
        const result = await send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (result.exceptionDetails)
          throw new Error(
            result.exceptionDetails.exception?.description ??
              result.exceptionDetails.text
          );
        return result.result.value;
      };
      const evaluateValue = async <A extends unknown[]>(
        fn: (...args: A) => unknown,
        args: A
      ) => {
        const result = await evaluateOnce(
          inPageCall(returnByValueInPage, fn, args)
        );
        if (result.node) throw new ReturnedNodeError();
        return result.value;
      };
      const evaluate: Evaluate = (fn, ...args) => {
        if (typeof fn !== "function")
          return Promise.reject(
            new TypeError(
              `evaluate expects a function (e.g. evaluate(() => ...)), got ${typeof fn}`
            )
          );
        return evaluateValue(fn, args).catch((error: Error) => {
          if (
            error instanceof CdpProtocolError &&
            navigated.test(error.message)
          )
            error.message +=
              ". The page navigated while evaluate ran; wait for the new page with waitFor()";
          throw error;
        });
      };
      const pageUrl = async () => {
        const { targetInfos } = await client.Target.getTargets().catch(() => ({
          targetInfos: [],
        }));
        // A personal tab's host has no Target domain to ask, so ask the page;
        // only a page that cannot answer either has closed.
        const url =
          targetInfos.find((target) => target.targetId === boundTargetId)
            ?.url ??
          (await within(
            evaluate(() => location.href).catch(() => null),
            2000
          ));
        return typeof url === "string" ? url : "a closed page";
      };
      const pagePreview = async () => {
        const preview = (await within(
          evaluateOnce(inPageCall(pagePreviewInPage)).catch(() => null),
          1000
        )) as { title?: unknown; text?: unknown; iframes?: unknown } | null;
        if (!preview || typeof preview.title !== "string") return "";
        const text = typeof preview.text === "string" ? preview.text : "";
        const iframes =
          typeof preview.iframes === "number" ? preview.iframes : 0;
        if (!preview.title && !text && !iframes) return "";
        const parts = [
          preview.title ? `title=${JSON.stringify(preview.title)}` : "",
          text ? `text=${JSON.stringify(text)}` : "",
          iframes > 0 ? `iframes=${iframes}` : "",
        ].filter(Boolean);
        return `; page ${parts.join(" ")}`;
      };
      const visibleControlsHint = async () => {
        const read = (rootSelector: string | null) =>
          within(
            evaluateOnce(inPageCall(snapshotInPage, rootSelector, 0, 10)).catch(
              () => undefined
            ),
            1000
          ) as Promise<PageSnapshot | undefined>;
        const pick = (s: PageSnapshot | undefined) =>
          s?.elements?.length ? s : undefined;
        // Prefer open portaled overlays (menus/listboxes/dialogs) over <main>,
        // since Radix/React portals mount outside <main> while <main> stays populated.
        const snap =
          pick(await read("[role='menu'], [role='listbox']")) ??
          pick(await read("[role='dialog'], [role='alertdialog']")) ??
          pick(await read("main, [role='main']")) ??
          pick(await read(null));
        if (!snap) return "";
        const items = snap.elements.map((el) => {
          const label = el.text ?? el.placeholder ?? el.type ?? "";
          return label
            ? `${el.tag} ${JSON.stringify(label.slice(0, 40))} (${el.selector})`
            : `${el.tag} (${el.selector})`;
        });
        return `; visible controls: ${items.join(", ")}`;
      };
      // The error, if trying again can help; otherwise throws it. A page
      // exception, often a document still loading, is not a protocol error,
      // but a SyntaxError (e.g. invalid CSS selector) or ReferenceError (unbound
      // host variable in a serialized page fn) never recovers on DOM mutations.
      const retryable = (error: Error): Error => {
        if (
          error instanceof ReturnedNodeError ||
          (error instanceof CdpProtocolError && !navigated.test(error.message))
        )
          throw error;
        const firstLine = error.message.split("\n")[0] ?? error.message;
        if (/^SyntaxError:/.test(firstLine))
          throw /not a valid selector/i.test(firstLine)
            ? new Error(
                `${firstLine} (escape special characters with CSS.escape() or use an attribute selector like [id="..."])`
              )
            : error;
        if (/^ReferenceError:/.test(firstLine))
          throw new Error(
            `${firstLine} (page functions cannot close over probe variables — pass them via { args: [...] }; for a page global that loads later, read window.<name>)`
          );
        return error;
      };
      // Tries from the host with short evaluations until `done` accepts a
      // value: a redirect or reload between tries costs one retry, where one
      // long in-page wait fails outright. Throws at the deadline, where
      // `explain` words the last value or page error. `stopped` ends it
      // quietly: the page's own watch answered.
      const poll = async (
        name: string,
        attempt: () => Promise<unknown>,
        done: (value: unknown) => boolean,
        explain: (
          last: unknown,
          lastError?: string
        ) => Promise<string> | string,
        { timeoutMs, intervalMs }: { timeoutMs: number; intervalMs: number },
        stopped: AbortSignal,
        last?: unknown,
        lastError?: Error
      ) => {
        const deadline = Date.now() + timeoutMs;
        const late = Symbol("late");
        const pause = (ms: number) =>
          delay(ms, undefined, { signal: stopped }).catch(() => {});
        // The watch, or click's own first try, covers the first interval.
        await pause(Math.min(intervalMs, Math.floor(timeoutMs / 2)));
        for (;;) {
          if (stopped.aborted) return undefined;
          const remaining = Math.max(deadline - Date.now(), 0);
          if (!remaining && (last !== undefined || lastError)) break;
          try {
            const value = await within(attempt(), remaining, late);
            if (value === late) break;
            if (done(value)) return value;
            last = value;
            lastError = undefined;
          } catch (error) {
            lastError = retryable(error as Error);
          }
          if (Date.now() >= deadline) break;
          await pause(intervalMs);
        }
        throw new Error(
          `${name} timed out after ${timeoutMs}ms on ${await pageUrl()}` +
            (await explain(last, lastError?.message.split("\n")[0]))
        );
      };
      // Settles with the watch expression's first truthy value from the page,
      // which re-checks on DOM changes and page events, unless the host poll
      // gets there first. A new document ends a watch, so it is re-installed.
      const watch = async (
        expression: string,
        ended: AbortSignal,
        allowNode = false
      ): Promise<{ value: unknown } | undefined> => {
        while (!ended.aborted) {
          let objectId: string | undefined;
          const stopWatch = () => {
            if (objectId)
              void send("Runtime.callFunctionOn", {
                objectId,
                functionDeclaration: String(stopWatchInPage),
              }).catch(() => {});
          };
          try {
            const handle = await send("Runtime.evaluate", { expression });
            objectId = handle.result.objectId;
            if (handle.exceptionDetails || !objectId) break;
            ended.addEventListener("abort", stopWatch, { once: true });
            if (ended.aborted) stopWatch();
            const { result } = await send("Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: String(changedInPage),
              awaitPromise: true,
              returnByValue: true,
            });
            const outcome: WatchResult = result.value;
            if (outcome && "node" in outcome) {
              if (allowNode) return { value: true };
              throw new ReturnedNodeError();
            }
            if (outcome) return { value: outcome.value };
            break;
          } catch (error) {
            if (error instanceof ReturnedNodeError) throw error;
            if (
              !(error instanceof CdpProtocolError) ||
              !navigated.test(error.message)
            )
              break;
            await delay(50);
          } finally {
            ended.removeEventListener("abort", stopWatch);
            if (objectId)
              await send("Runtime.releaseObject", { objectId }).catch(() => {});
          }
        }
        return undefined;
      };
      // Answers as the page changes, through watch; the host poll still covers
      // what no event announces, such as script state or a page with scripts off.
      const watchAndPoll = async (
        expression: string,
        polling: (stopped: AbortSignal) => Promise<unknown>,
        allowNode?: boolean
      ) => {
        const ended = new AbortController();
        const watching = watch(expression, ended.signal, allowNode);
        const polled = polling(ended.signal);
        try {
          return await Promise.race([
            polled,
            // Without a watch, the poll alone answers.
            watching.then((found) =>
              found ? found.value : new Promise<never>(() => {})
            ),
          ]);
        } finally {
          ended.abort();
          await within(Promise.allSettled([watching, polled]), 1000);
        }
      };
      const waitFor: WaitFor = async (fn, opts = {}) => {
        if (typeof fn !== "function")
          throw new TypeError(
            `waitFor expects a function (e.g. waitFor(() => ...)), got ${typeof fn}`
          );
        knownOptions("waitFor", opts, POLL_OPTIONS);
        const {
          args = [] as never,
          timeoutMs = 15000,
          intervalMs = 250,
        } = opts;
        return (await watchAndPoll(
          inPageCall(watchInPage, fn, args),
          (stopped) =>
            poll(
              "waitFor",
              async () => {
                const res = await evaluateOnce(
                  inPageCall(returnByValueInPage, fn, args)
                );
                return res.node || res.value;
              },
              Boolean,
              (_, error) => (error ? `; last error: ${error}` : pagePreview()),
              { timeoutMs, intervalMs },
              stopped
            ),
          true
        )) as never;
      };
      /** Hands `report` each matching response as it finishes; returns a stop fn. */
      const watchResponses = (
        match: ResponseMatch,
        wantBody: boolean,
        report: (response: Promise<CapturedResponse>) => void
      ) => {
        type Request = { url: string; method: string; postData?: string };
        const matches = (response: CapturedResponse) =>
          typeof match === "string"
            ? response.url.includes(match)
            : match instanceof RegExp
              ? response.url.search(match) >= 0 // test() skips matches under /g
              : Boolean(match(response));
        const captured = (
          { url, status, headers, mimeType }: ProtocolApi.Network.Response,
          request?: Request
        ): CapturedResponse => ({
          url,
          status,
          method: request?.method,
          postData: request?.postData,
          headers: headers ?? {},
          mimeType: mimeType ?? "",
        });
        const requests = new Map<string, Request>();
        const preflights = new Set<string>();
        const statuses = new Map<string, number>();
        const finished = new Set<string>();
        const pending = new Map<string, CapturedResponse>();

        const withBody = async (
          requestId: string,
          response: CapturedResponse
        ): Promise<CapturedResponse> => {
          try {
            const raw = await send("Network.getResponseBody", { requestId });
            const body = raw.base64Encoded
              ? Buffer.from(raw.body, "base64").toString("utf8")
              : raw.body;
            try {
              return { ...response, body, json: JSON.parse(body) };
            } catch {
              // empty or non-JSON body
              return { ...response, body };
            }
          } catch {
            // 204/304 or empty response body has no stored resource.
            return { ...response, body: "" };
          }
        };

        const offs = [
          on(
            "Network.requestWillBeSent",
            ({ requestId, request, redirectResponse, initiator }) => {
              // A cross-origin call's OPTIONS check has the same URL and
              // finishes first, with no body.
              if (initiator.type === "preflight")
                return void preflights.add(requestId);
              const { url, method, postData } = request;
              if (redirectResponse) {
                const response = captured(
                  redirectResponse,
                  requests.get(requestId) ?? { url, method, postData }
                );
                if (matches(response))
                  report(
                    Promise.resolve(
                      wantBody ? { ...response, body: "" } : response
                    )
                  );
              }
              requests.set(requestId, { url, method, postData });
              finished.delete(requestId);
            }
          ),
          on(
            "Network.responseReceivedExtraInfo",
            ({ requestId, statusCode }) => {
              statuses.set(requestId, statusCode);
            }
          ),
          on("Network.responseReceived", ({ requestId, response: raw }) => {
            if (preflights.has(requestId)) return;
            const response = captured(raw, requests.get(requestId));
            if (!matches(response)) return;
            if (!wantBody) report(Promise.resolve(response));
            else if (finished.has(requestId))
              report(withBody(requestId, response));
            else pending.set(requestId, response);
          }),
          on("Network.loadingFinished", ({ requestId }) => {
            finished.add(requestId);
            const response = pending.get(requestId);
            pending.delete(requestId);
            if (response) report(withBody(requestId, response));
          }),
          on("Network.loadingFailed", (event) => {
            const { requestId, corsErrorStatus } = event;
            const reason = event.errorText || "network error";
            const response = pending.get(requestId);
            pending.delete(requestId);
            if (response)
              return report(Promise.resolve({ ...response, error: reason }));
            // A CORS-blocked response (such as a bot-manager 403 with no ACAO
            // header) fires loadingFailed without responseReceived; report it
            // with its HTTP status instead of leaving the caller to time out.
            const request = requests.get(requestId);
            if (!request) return;
            const status = statuses.get(requestId) ?? 0;
            const failed = { ...request, status, headers: {}, mimeType: "" };
            if (!matches(failed)) return;
            const cors = corsErrorStatus?.corsError;
            const error = [
              status && `HTTP ${status}`,
              cors && `CORS: ${cors}`,
              reason,
            ]
              .filter(Boolean)
              .join(", ");
            report(Promise.resolve({ ...failed, error }));
          }),
        ];
        return () => {
          for (const off of offs) off();
        };
      };
      const waitForResponse: WaitForResponse = (match, opts = {}) => {
        knownOptions("waitForResponse", opts, RESPONSE_OPTIONS);
        const { timeoutMs = 15000, body = true } = opts;
        const { promise, resolve, reject } =
          Promise.withResolvers<CapturedResponse>();
        const onDispose = () => reject(new TabClosedError());
        disposers.add(onDispose);
        const deadline = setTimeout(
          () =>
            reject(
              new Error(
                `waitForResponse timed out after ${timeoutMs}ms waiting for ${
                  typeof match === "string"
                    ? JSON.stringify(match)
                    : match instanceof RegExp
                      ? match
                      : "matching response"
                }`
              )
            ),
          timeoutMs
        );
        const stop = watchResponses(match, body, async (response) => {
          const { error, ...found } = await response;
          if (error)
            reject(
              new Error(`waitForResponse: ${found.url} failed (${error})`)
            );
          else resolve(found);
        });
        return promise.finally(() => {
          clearTimeout(deadline);
          disposers.delete(onDispose);
          stop();
        });
      };
      const captureResponses: CaptureResponses = (match) => {
        const responses: Promise<CapturedResponse>[] = [];
        watchResponses(match, true, (response) => responses.push(response));
        return () => Promise.all(responses);
      };
      const settle: Settle = async (opts = {}) => {
        knownOptions("settle", opts, SETTLE_OPTIONS);
        const { quietMs = 300, timeoutMs = SETTLE_MS, maxInFlight = 0 } = opts;
        return network.waitQuiet(
          quietMs,
          timeoutMs,
          () =>
            evaluateValue(() => document.readyState !== "loading", []).then(
              Boolean
            ),
          maxInFlight
        );
      };
      const goto: Goto = async (url, opts = {}) => {
        knownOptions("goto", opts, GOTO_OPTIONS);
        const { wait = "settle", ...settleOpts } = opts;
        if (!GOTO_WAITS.has(wait))
          throw new Error(
            `goto: unknown wait ${JSON.stringify(wait)}; use "settle", "dom", "load" or "none"`
          );
        const { timeoutMs = 30000 } = opts;
        const deadline = Date.now() + timeoutMs;
        const timedOut = Symbol("timedOut");
        const { promise: fired, resolve: fire } =
          Promise.withResolvers<boolean>();
        const offs = [on("Page.loadEventFired", () => fire(true))];
        if (wait === "dom")
          offs.push(on("Page.domContentEventFired", () => fire(true)));
        try {
          const navigation = await within(
            send("Page.navigate", { url }),
            timeoutMs,
            timedOut
          );
          if (navigation === timedOut) {
            await within(
              send("Page.stopLoading").catch(() => {}),
              500
            );
            throw new Error(`goto ${url} timed out after ${timeoutMs}ms`);
          }
          if (navigation.errorText)
            throw new Error(`goto ${url}: ${navigation.errorText}`);
          const { loaderId } = navigation;
          const remaining = Math.max(deadline - Date.now(), 0);
          // A page that never goes quiet must not spend all of a long timeoutMs.
          const settled =
            wait === "settle"
              ? await settle({
                  ...settleOpts,
                  timeoutMs: Math.min(remaining, SETTLE_MS),
                })
              : wait !== "none" &&
                (!loaderId ||
                  (await within(
                    fired,
                    Math.min(remaining, opts.timeoutMs ?? 15000),
                    false
                  )));
          return {
            url: await evaluateValue(() => location.href, []).catch(pageUrl),
            status: network.status(loaderId),
            settled,
          };
        } finally {
          for (const off of offs) off();
        }
      };
      const snapshot: Snapshot = async (opts = {}) => {
        knownOptions("snapshot", opts, SNAPSHOT_OPTIONS);
        const { selector = null, maxText = 3000, maxElements = 60 } = opts;
        return (await evaluateOnce(
          inPageCall(snapshotInPage, selector, maxText, maxElements)
        )) as PageSnapshot;
      };
      const scroll: Scroll = async (target = 1000) => {
        if (typeof target === "object" && target !== null)
          knownOptions("scroll", target, SCROLL_OPTIONS);
        else if (
          typeof target !== "number" &&
          target !== "top" &&
          target !== "bottom"
        )
          throw new Error(
            'scroll: pass a pixel delta, "top", "bottom", or { x, y, to, selector }'
          );
        const { selector, x, y, to }: ScrollOptions =
          typeof target === "number"
            ? { y: target }
            : typeof target === "string"
              ? { to: target }
              : target;
        if (to !== undefined && to !== "top" && to !== "bottom")
          throw new Error(
            `scroll: unknown to ${JSON.stringify(to)}; use "top" or "bottom"`
          );
        return (await evaluateOnce(
          inPageCall(
            scrollInPage,
            selector ?? null,
            x ?? null,
            y ?? null,
            to ?? null
          )
        )) as ScrollResult;
      };
      const screenshot: Screenshot = async (path, opts = {}) => {
        knownOptions("screenshot", opts, ["fullPage", "selector"]);
        if (opts.fullPage && opts.selector !== undefined)
          throw new Error(
            "screenshot: choose either fullPage or selector, not both"
          );
        const format = SCREENSHOT_FORMATS[extname(path).toLowerCase()];
        if (!format)
          throw new Error(
            `screenshot: ${path} must end in ${Object.keys(SCREENSHOT_FORMATS).join(", ")}`
          );
        let clip: ElementClip | undefined;
        if (opts.fullPage) {
          const size = (await send("Page.getLayoutMetrics")).cssContentSize;
          clip = {
            x: 0,
            y: 0,
            width: size.width,
            height: size.height,
            scale: 1,
          };
        } else if (opts.selector !== undefined) {
          if (typeof opts.selector !== "string" || !opts.selector.trim())
            throw new TypeError(
              "screenshot: selector must be a non-empty CSS selector string"
            );
          const box = (await evaluateOnce(
            inPageCall(elementClipInPage, opts.selector)
          )) as ElementClip | { miss: string };
          if ("miss" in box)
            throw new Error(`screenshot: ${opts.selector} ${box.miss}`);
          clip = box;
        }
        const file = resolve(path);
        const { data } = await send("Page.captureScreenshot", {
          format,
          captureBeyondViewport: Boolean(clip),
          clip,
        });
        await Bun.write(file, Buffer.from(data, "base64"));
        return file;
      };
      const download: Download = async (url, path, opts = {}) => {
        if (typeof url !== "string" || !url.trim())
          throw new TypeError("download expects a non-empty URL string");
        if (typeof path !== "string" || !path.trim())
          throw new TypeError("download expects a non-empty file path");
        knownOptions("download", opts, DOWNLOAD_OPTIONS);
        let resolvedUrl = url;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
          const base = await evaluateValue(() => location.href, []).catch(
            pageUrl
          );
          resolvedUrl = new URL(url, base).href;
        }
        const { frameTree } = await send("Page.getFrameTree");
        const { resource } = await send("Network.loadNetworkResource", {
          frameId: frameTree.frame.id,
          url: resolvedUrl,
          options: {
            disableCache: opts.disableCache ?? false,
            includeCredentials: true,
          },
        });
        const stream = resource.stream;
        try {
          if (!resource.success) {
            const detail = [
              resource.httpStatusCode ? `HTTP ${resource.httpStatusCode}` : "",
              resource.netErrorName ?? "",
            ]
              .filter(Boolean)
              .join(" ");
            throw new Error(
              `download ${resolvedUrl} failed${detail ? `: ${detail}` : ""}`
            );
          }
          if (resource.httpStatusCode && resource.httpStatusCode >= 400) {
            throw new Error(
              `download ${resolvedUrl} failed: HTTP ${resource.httpStatusCode}`
            );
          }
          const chunks: Buffer[] = [];
          if (stream) {
            for (;;) {
              const part = await send("IO.read", { handle: stream });
              chunks.push(
                Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8")
              );
              if (part.eof) break;
            }
          }
          const file = resolve(path);
          const bytes = await Bun.write(file, chunks);
          return {
            path: file,
            status: resource.httpStatusCode ?? 200,
            bytes,
            headers: (resource.headers ?? {}) as Record<string, string>,
          };
        } finally {
          if (stream)
            await send("IO.close", { handle: stream }).catch(() => {});
        }
      };
      const setViewport: SetViewport = async (
        first:
          | number
          | ({ width: number; height: number } & ViewportOptions)
          | null,
        second?: number,
        third?: ViewportOptions
      ) => {
        if (first === null) {
          await send("Emulation.clearDeviceMetricsOverride");
          return;
        }
        let width: number;
        let height: number;
        let deviceScaleFactor = 1;
        let mobile = false;
        if (typeof first === "object" && first !== null) {
          knownOptions("setViewport", first, VIEWPORT_OPTIONS);
          ({ width, height, deviceScaleFactor = 1, mobile = false } = first);
        } else {
          if (third) knownOptions("setViewport", third, VIEWPORT_EXTRA_OPTIONS);
          width = first;
          height = second as number;
          deviceScaleFactor = third?.deviceScaleFactor ?? 1;
          mobile = third?.mobile ?? false;
        }
        if (
          !Number.isFinite(width) ||
          width <= 0 ||
          !Number.isFinite(height) ||
          height <= 0
        )
          throw new TypeError(
            "setViewport expects positive finite width and height"
          );
        if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 0)
          throw new TypeError(
            "setViewport: deviceScaleFactor must be a non-negative finite number"
          );
        await send("Emulation.setDeviceMetricsOverride", {
          width: Math.round(width),
          height: Math.round(height),
          deviceScaleFactor,
          mobile,
        });
      };
      const captureErrors: CaptureErrors = (opts = {}) => {
        knownOptions("captureErrors", opts, CAPTURE_ERRORS_OPTIONS);
        const errors: string[] = [];
        on("Runtime.exceptionThrown", (event) => {
          const details = event.exceptionDetails;
          const text =
            details.exception?.description ??
            details.text ??
            "Uncaught exception";
          errors.push(text.slice(0, 500));
        });
        on("Runtime.consoleAPICalled", (event) => {
          if (
            event.type === "error" ||
            (opts.warnings && event.type === "warning")
          ) {
            const text = event.args
              .map((arg) =>
                arg.value !== undefined
                  ? String(arg.value)
                  : (arg.description ?? arg.type)
              )
              .join(" ");
            errors.push(
              `${event.type === "warning" ? "[warn] " : ""}${text}`.slice(
                0,
                500
              )
            );
          }
        });
        if (opts.network) {
          const reqMeta = new Map<string, { url: string; method: string }>();
          on("Network.requestWillBeSent", ({ requestId, request }) => {
            reqMeta.set(requestId, {
              url: request.url,
              method: request.method,
            });
          });
          on("Network.responseReceived", ({ requestId, response }) => {
            if (response.status >= 400) {
              const method = reqMeta.get(requestId)?.method;
              errors.push(
                `[HTTP ${response.status}] ${method ? `${method} ` : ""}${response.url}`.slice(
                  0,
                  500
                )
              );
            }
          });
          on("Network.loadingFinished", ({ requestId }) => {
            reqMeta.delete(requestId);
          });
          on(
            "Network.loadingFailed",
            ({ requestId, errorText: err, canceled }) => {
              const req = reqMeta.get(requestId);
              reqMeta.delete(requestId);
              if (canceled) return;
              errors.push(
                `[network] ${req ? `${req.method} ${req.url}` : requestId}: ${err || "failed"}`.slice(
                  0,
                  500
                )
              );
            }
          );
        }
        // Sent synchronously on the ordered CDP WebSocket ahead of any later
        // goto()/evaluate(), so callers work with or without `await`.
        runtimeEnable ??= send("Runtime.enable").catch(() => {});
        return errors;
      };
      const resolvePointerTarget = async <A extends unknown[]>(
        action: "click" | "hover",
        target:
          | string
          | ClickPoint
          | ClickText
          | ((...args: A) => Element | null | undefined),
        opts: ClickOptions<A>
      ): Promise<{ point: Point; human?: boolean }> => {
        if (
          typeof target === "object" &&
          target !== null &&
          "x" in target &&
          "y" in target
        ) {
          if ("text" in target)
            throw new TypeError(
              `${action} target cannot combine { x, y } coordinates with { text }`
            );
          knownOptions(action, opts, CLICK_POINT_OPTIONS);
          if (
            typeof target.x !== "number" ||
            !Number.isFinite(target.x) ||
            typeof target.y !== "number" ||
            !Number.isFinite(target.y)
          )
            throw new TypeError(
              `${action}({ x, y }) expects finite numeric coordinates`
            );
          return {
            point: { x: target.x, y: target.y },
            human: opts.human,
          };
        }
        const isTextTarget =
          typeof target === "object" && target !== null && "text" in target;
        if (
          typeof target !== "string" &&
          typeof target !== "function" &&
          !isTextTarget
        )
          throw new TypeError(
            `${action} expects a CSS selector string, { text, selector? }, { x, y } point, or finder function, got ${typeof target}`
          );
        let find: Finder;
        let args: unknown[];
        let label: string;
        let human: boolean | undefined;
        let pollOpts: PollOptions<unknown[]>;
        if (isTextTarget) {
          knownOptions(`${action} target`, target, CLICK_TEXT_TARGET_KEYS);
          knownOptions(action, opts, CLICK_TEXT_OPTIONS);
          ({ human, ...pollOpts } = opts);
          const { text, selector } = target as ClickText;
          const isRegex = text instanceof RegExp;
          if (!isRegex && (typeof text !== "string" || !text.trim()))
            throw new TypeError(
              `${action}({ text }) expects a non-empty string or RegExp`
            );
          if (selector !== undefined && typeof selector !== "string")
            throw new TypeError(`${action}({ selector }) expects a string`);
          find = findByTextInPage as Finder;
          args = isRegex
            ? [text.source, true, text.flags, selector ?? null]
            : [text, false, "", selector ?? null];
          const textDesc = isRegex ? String(text) : JSON.stringify(text);
          label = selector
            ? `{ text: ${textDesc}, selector: ${JSON.stringify(selector)} }`
            : `{ text: ${textDesc} }`;
        } else {
          knownOptions(action, opts, CLICK_OPTIONS);
          ({ human, ...pollOpts } = opts);
          if (typeof target === "string") {
            find = ((selector: string) => {
              const all = document.querySelectorAll(selector);
              for (const el of all) {
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return el;
              }
              return all[0] ?? null;
            }) as Finder;
            args = [target];
            label = target;
          } else {
            find = target as Finder;
            args = pollOpts.args ?? [];
            const fnPreview = target.toString().replace(/\s+/g, " ").trim();
            label =
              fnPreview.length > 60
                ? `${fnPreview.slice(0, 60)}…`
                : fnPreview || "the element";
          }
        }
        const checkPoint = () =>
          evaluateOnce(inPageCall(clickPointInPage, find, args));
        const isPoint = (value: unknown): value is Point =>
          typeof value === "object" && value !== null && "x" in value;
        const { timeoutMs = 10000, intervalMs = 150 } = pollOpts;
        let last: unknown;
        let lastError: Error | undefined;
        try {
          last = await checkPoint();
        } catch (error) {
          lastError = retryable(error as Error);
        }
        const point = isPoint(last)
          ? last
          : await watchAndPoll(
              inPageCall(
                watchClickInPage,
                watchInPage,
                clickPointInPage,
                find,
                args
              ),
              (stopped) =>
                poll(
                  action,
                  checkPoint,
                  isPoint,
                  async (value, error) => {
                    const miss = (value as { miss?: string } | undefined)?.miss;
                    const hint =
                      miss === "matched no element"
                        ? await visibleControlsHint()
                        : "";
                    return `: ${label} ${miss ?? `failed: ${error}`}${hint}`;
                  },
                  { timeoutMs, intervalMs },
                  stopped,
                  last,
                  lastError
                )
            );
        return { point: point as Point, human };
      };
      const click: Click = async (target, opts = {}) => {
        const { point, human } = await resolvePointerTarget(
          "click",
          target,
          opts
        );
        pointer = await pressAt(
          send,
          point,
          human ? { human, from: pointer } : undefined
        );
      };
      const hover: Hover = async (target, opts = {}) => {
        const { point, human } = await resolvePointerTarget(
          "hover",
          target,
          opts
        );
        pointer = await moveTo(
          send,
          point,
          human ? { human, from: pointer } : undefined
        );
      };
      const fill: Fill = async (target, value, opts = {}) => {
        knownOptions("fill", opts, FILL_OPTIONS);
        const { fast, human, clear = true, ...pollOpts } = opts;
        if (fast && human)
          throw new Error("fill: fast and human cannot both be set");
        await click(target, human ? { ...pollOpts, human } : pollOpts);
        if (clear) {
          await press(send, "Meta+a");
          await press(send, "Backspace");
        }
        if (value)
          await type(send, value, fast || human ? { fast, human } : undefined);
      };
      const sleep = async (ms: number) => {
        if (!Number.isFinite(ms) || ms < 0 || ms > 2147483647)
          throw new Error("sleep: ms must be a non-negative timer-safe number");
        await delay(ms);
      };
      const page: PageContext = {
        send,
        on,
        sessionId: boundSessionId,
        targetId: boundTargetId,
        evaluate,
        goto,
        settle,
        waitFor,
        waitForResponse,
        captureResponses,
        snapshot,
        scroll,
        screenshot,
        download,
        setViewport,
        captureErrors,
        click,
        hover,
        fill,
        type: (text, typeOptions) => {
          if (typeOptions) knownOptions("type", typeOptions, TYPE_OPTIONS);
          return type(send, text, typeOptions);
        },
        press: (key) => press(send, key),
        sleep,
        clickRecaptchaCheckbox: () =>
          clickRecaptchaCheckbox({ send, evaluate }),
        clickTurnstileCheckbox: () =>
          clickTurnstileCheckbox({ send, evaluate }),
        holdPressAndHoldButton: () =>
          holdPressAndHoldButton({
            send,
            on: (event, listener) =>
              on(event as keyof Events, listener as never),
          }),
      };
      const dispose = () => {
        for (const fn of [...disposers]) fn();
        network.dispose();
      };
      const flush = async () => {
        if (runtimeEnable) await within(runtimeEnable, 500);
      };
      return { page, dispose, flush };
    };

    const main = await bindPage(targetId, sessionId, Boolean(personal));
    const withTab: WithTab = async (fn) => {
      if (personal)
        throw new Error(
          "withTab is unavailable in --personal sessions (chrome.debugger reaches only one tab)"
        );
      const tab: OpenTab = await client.Target.createTarget({
        url: "about:blank",
      });
      openTabs.add(tab);
      let flushTab: (() => Promise<void>) | undefined;
      try {
        const { sessionId } = await attach(client, tab.targetId);
        tab.sessionId = sessionId;
        const bound = await bindPage(tab.targetId, sessionId, false, true);
        tab.dispose = bound.dispose;
        flushTab = bound.flush;
        return await fn(calls.follow(bound.page, "tab."));
      } finally {
        await flushTab?.();
        openTabs.delete(tab);
        await closeTab(client, tab);
      }
    };
    const context: ProbeContext = {
      cdp: client,
      ...calls.follow(main.page),
      withTab,
    };
    let run: Probe<T>;
    if (typeof snippet === "string") {
      try {
        // The block lets a probe declare its own names, such as a helper
        // called click, over the context's.
        run = new AsyncFunction(
          `{ ${Object.keys(context)} }`,
          `{\n${snippet}\n}`
        ) as Probe<T>;
      } catch (error) {
        if (error instanceof SyntaxError && /^\s*import\s+/m.test(snippet)) {
          throw new SyntaxError(
            'stdin probe code is an async function body, so static `import` statements are not allowed: use `await import("node:fs/promises")`, `Bun.file()`/`Bun.write()`, or `--file`'
          );
        }
        throw error;
      }
    } else {
      run = snippet;
    }
    try {
      return (await run(context)) as T;
    } catch (error) {
      if (error instanceof ReferenceError) {
        if (
          /\b(?:document|window|location)\b is not defined/.test(error.message)
        ) {
          error.message +=
            " (probe code runs in Bun, not the browser page — wrap DOM access in evaluate(() => ...))";
        } else if (/\bpage\b is not defined/.test(error.message)) {
          error.message +=
            " (smart-cdp exposes page helpers at top level: goto(), evaluate(), waitFor(), click(), fill(), snapshot(), scroll(), screenshot(), setViewport() — there is no `page` object)";
        }
      }
      throw error;
    } finally {
      await main.flush();
      closing = true;
      main.dispose();
      if (!personal)
        await client.Target.detachFromTarget({ sessionId }).catch(() => {});
    }
  } finally {
    await cleanup();
    clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("unhandledRejection", unhandled);
  }
}

/** Ends a session and says what that closed. */
async function release(name: string) {
  const state = await endSession(name);
  if (state?.personal)
    console.warn(
      `Released browser ${state.session}: closed its tab in your Chrome`
    );
  else if (state?.app)
    console.warn(
      `Released browser ${state.session}: quit the copy of ${state.app.name} pid=${state.chromePid} and removed ${state.profile}`
    );
  else if (state)
    console.warn(
      `Released browser ${state.session}: closed Chrome pid=${state.chromePid}` +
        (state.keptProfile
          ? `; kept profile ${state.profile}`
          : ` and removed ${state.profile}`)
    );
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return;
  }
  if (options["list-profiles"]) {
    console.log(JSON.stringify(await listChromeProfiles()));
    return;
  }
  if (options["end-session"]) return release(options["end-session"]);
  let snippet: string | Probe;
  if (options.file) {
    const probe: unknown = (
      await import(Bun.pathToFileURL(resolve(options.file)).href)
    ).default;
    if (typeof probe !== "function")
      throw new Error("Probe module must default-export a function");
    snippet = probe as Probe;
  } else if (options.eval !== undefined) {
    if (!options.eval.trim())
      throw new Error("--eval requires non-empty probe code");
    snippet = options.eval;
  } else {
    const code = await Bun.stdin.text();
    if (!code.trim())
      throw new Error("Provide probe code on stdin, --eval (-e), or --file");
    snippet = code;
  }
  const runOptions =
    options.release && !options.session
      ? { ...options, session: await claimName() }
      : options;
  const result = await runProbe(runOptions, snippet);
  if (result !== undefined) console.log(JSON.stringify(result));
  if (runOptions.release && runOptions.session)
    await release(runOptions.session);
}

if (import.meta.main) {
  main().catch((error: Error & { code?: string; syscall?: string }) => {
    const sandboxed =
      ["EPERM", "EACCES"].includes(error.code ?? "") &&
      ["listen", "connect"].includes(error.syscall ?? "");
    console.error(
      sandboxed
        ? `${error.code} ${error.syscall}: ${error.message}: a sandbox blocked the loopback socket the probe uses to reach Chrome. ` +
            "Rerun the probe with network or escalated permission."
        : errorText(error)
    );
    process.exitCode = 1;
  });
}
