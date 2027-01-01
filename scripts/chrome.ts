import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { browserEndpoint, type CdpClient, connect } from "./cdp";

/** `promise`, or `late` after `ms`, on a timer that keeps no process alive. */
export const within = <T, L = undefined>(
  promise: Promise<T>,
  ms: number,
  late?: L
) => Promise.race([promise, delay(ms, late as L, { ref: false })]);

/** A launched Chrome, or Electron app, that this process owns. */
export type Chrome = {
  child: Bun.Subprocess;
  profile: string;
  /** A --profile the caller keeps; otherwise a temp profile stopChrome removes. */
  kept: boolean;
  /** Downloads still running, by guid, which stopChrome cancels before closing. */
  downloads: Set<string>;
  /** Called when the last running download ends. */
  onDrained?: () => void;
};

/** A launched browser with its open CDP client, whose PID proved it ours. */
export type LaunchedChrome = Chrome & { endpoint: string; client: CdpClient };

/**
 * Browser.setDownloadBehavior for a launched Chrome: downloads go to its own
 * profile's Downloads folder, deleted with a temporary profile, and report
 * their progress, which trackDownload follows. Without it Chrome saves into
 * the user's ~/Downloads, even headless.
 */
export const profileDownloads = (chrome: Chrome) => ({
  behavior: "allow" as const,
  downloadPath: join(chrome.profile, "Downloads"),
  eventsEnabled: true,
});

/** Follows Browser.downloadWillBegin and Browser.downloadProgress events. */
export function trackDownload(
  chrome: Chrome,
  { guid, state }: { guid: string; state?: string }
) {
  if (state === undefined || state === "inProgress") {
    chrome.downloads.add(guid);
    return;
  }
  chrome.downloads.delete(guid);
  if (!chrome.downloads.size) chrome.onDrained?.();
}

export async function chromeBinary(): Promise<string> {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ];
  for (const path of candidates) if (await Bun.file(path).exists()) return path;
  throw new Error(
    "Chrome not found in standard locations; set CHROME_BIN to its executable"
  );
}

/** One of the user's own Chrome profiles: its directory and the label Chrome shows. */
export type ChromeProfile = { directory: string; name: string };

/** Chrome's first profile, used when no other is named. */
export const DEFAULT_PROFILE: ChromeProfile = {
  directory: "Default",
  name: "Default",
};

// Google Chrome's user data directory, whose Local State lists its profiles.
const CHROME_USER_DATA_DIR = join(
  homedir(),
  "Library/Application Support/Google/Chrome"
);

/** A name as people match it: ignoring case and punctuation. */
export const normalize = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

async function readChromeProfiles(userDataDir = CHROME_USER_DATA_DIR) {
  const path = join(userDataDir, "Local State");
  type Info = { name?: string; gaia_given_name?: string };
  let cache: Record<string, Info>;
  try {
    cache = (await Bun.file(path).json()).profile.info_cache;
  } catch (cause) {
    throw new Error(
      `Cannot read Chrome's profile list in ${path}. Use an explicit directory such as "Profile 2" instead of a profile name.`,
      { cause }
    );
  }
  return Object.entries(cache).map(([directory, info]) => {
    const name = info.name ?? directory;
    // Chrome's menu shows a signed-in profile as "<given name> (<name>)".
    const label = info.gaia_given_name
      ? `${info.gaia_given_name} (${name})`
      : name;
    return {
      directory,
      name: label,
      matches: [label, name, directory].map(normalize),
    };
  });
}

/** Lists all Chrome profiles (menu label + directory) from Local State. */
export async function listChromeProfiles(
  userDataDir = CHROME_USER_DATA_DIR
): Promise<ChromeProfile[]> {
  return (await readChromeProfiles(userDataDir)).map(({ directory, name }) => ({
    directory,
    name,
  }));
}

/**
 * Finds one of the user's Chrome profiles however they name it: the label in
 * Chrome's profile menu ("Alex (Work)", or "Alex Work"), the profile's own
 * name ("Work") or its directory ("Profile 2"), ignoring case and punctuation.
 */
export async function chromeProfile(
  wanted: string,
  userDataDir = CHROME_USER_DATA_DIR
): Promise<ChromeProfile> {
  // Explicit directories need no access to Chrome's protected app-data files.
  if (/^(?:Default|Profile [1-9]\d*)$/.test(wanted))
    return { directory: wanted, name: wanted };
  const profiles = await readChromeProfiles(userDataDir);
  const wantedNorm = normalize(wanted);
  const found = profiles.find(({ matches }) => matches.includes(wantedNorm));
  if (found) return { directory: found.directory, name: found.name };
  const wantedWords = wantedNorm ? wantedNorm.split(" ") : [];
  const partial = wantedWords.length
    ? profiles.filter(({ matches }) =>
        matches.some((m) => {
          const words = m.split(" ");
          return wantedWords.every((w) => words.includes(w));
        })
      )
    : [];
  const list = (items: typeof profiles) =>
    items.map(({ name, directory }) => `"${name}" (${directory})`).join(", ");
  if (partial.length > 1)
    throw new Error(
      `Chrome profile "${wanted}" is ambiguous; matches: ${list(partial)}`
    );
  throw new Error(
    `Chrome has no profile named "${wanted}". Its profiles: ${list(profiles)}`
  );
}

// A fixed port, never --remote-debugging-port=0: port 0 turns on Blink's
// AutomationControlled feature (navigator.webdriver === true), and Google
// sign-in rejects that browser as "not secure".
function reserveLoopbackPort(): number {
  using listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  return listener.port;
}

/**
 * Turns off the password manager in the profile's preferences before launch.
 * Without --enable-automation (which sets navigator.webdriver) Chrome offers
 * "Save password?" after every scripted sign-in, and that bubble covers the
 * page in visible windows and screen captures. A kept profile's other
 * preferences are preserved.
 */
async function disablePasswordManager(profile: string) {
  const file = Bun.file(join(profile, "Default/Preferences"));
  type Preferences = {
    credentials_enable_service?: boolean;
    profile?: Record<string, unknown>;
  };
  // No profile yet, or Chrome left it unreadable: start fresh.
  const prefs: Preferences = await file.json().catch(() => ({}));
  prefs.credentials_enable_service = false;
  prefs.profile = {
    ...prefs.profile,
    password_manager_enabled: false,
    password_manager_leak_detection: false,
  };
  await file.write(JSON.stringify(prefs));
}

/**
 * Launches Chrome as this process's child on its own profile and proves the
 * CDP endpoint belongs to that child. The returned handle is the only cleanup
 * authority: stop it with stopChrome.
 */
export async function launchChrome({
  headless,
  profile: keptProfile,
  log,
  signal,
}: {
  headless?: boolean;
  profile?: string;
  log?: (line: string) => void;
  /** Aborting stops a launch still in progress, and the Chrome it spawned. */
  signal?: AbortSignal;
}): Promise<LaunchedChrome> {
  const makeProfile = async () => {
    if (!keptProfile) return mkdtemp(join(tmpdir(), "smart-cdp-"));
    const path = resolve(keptProfile);
    await mkdir(path, { recursive: true });
    return path;
  };
  const [binary, profile] = await Promise.all([chromeBinary(), makeProfile()]);
  await disablePasswordManager(profile);
  return launchBrowser({
    name: "Chrome",
    binary,
    profile,
    kept: Boolean(keptProfile),
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      ...(headless ? ["--headless=new"] : []),
      "--no-startup-window",
    ],
    log,
    signal,
  });
}

/**
 * Spawns a Chromium-based executable (Chrome, or an Electron app) as this
 * process's child on `profile`, with CDP on a reserved loopback port, and
 * proves the endpoint belongs to that child. The returned handle is the only
 * cleanup authority: stop it with stopChrome.
 */
export async function launchBrowser({
  name,
  binary,
  profile,
  kept = false,
  args = [],
  log,
  onSpawn,
  signal,
}: {
  /** What log lines and errors call it: "Chrome", or the app's name. */
  name: string;
  binary: string;
  profile: string;
  /** A profile the caller keeps; otherwise stopChrome removes it. */
  kept?: boolean;
  args?: string[];
  log?: (line: string) => void;
  onSpawn?: (pid: number) => void;
  /**
   * Aborting stops the launch and the browser it spawned. A caller that stops
   * before the endpoint is ready (a probe timing out under load) would
   * otherwise orphan a browser it never received.
   */
  signal?: AbortSignal;
}): Promise<LaunchedChrome> {
  const port = reserveLoopbackPort();
  let chrome: Chrome | undefined;
  try {
    const child = Bun.spawn(
      [
        binary,
        "--remote-debugging-address=127.0.0.1",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        // A window behind the user's must work like a front one: without these,
        // Chromium throttles a covered or hidden window's renderer and its
        // timers, and on a loaded machine delays or drops the input a probe
        // sends it. Puppeteer launches with the same three.
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        ...args,
      ],
      // Its own process group, so stopChrome can reach the helpers too.
      { stdio: ["ignore", "ignore", "ignore"], detached: true }
    );
    chrome = { child, profile, kept, downloads: new Set() };
    onSpawn?.(child.pid);
    log?.(`Owned ${name} pid=${child.pid} profile=${profile}`);
    let endpoint: string | undefined;
    while (!endpoint) {
      if (signal?.aborted) throw new Error(`${name} launch cancelled`);
      if (child.killed)
        throw new Error(
          `${name} exited before CDP became ready (profile already open?)`
        );
      try {
        endpoint = await browserEndpoint(port);
      } catch {
        await delay(10, undefined, { signal }).catch(() => {});
      }
    }
    // The reserved port was briefly free: prove the endpoint is our child.
    const client = await connect(endpoint);
    try {
      const { processInfo } = await client.SystemInfo.getProcessInfo();
      if (processInfo.find((p) => p.type === "browser")?.id !== child.pid)
        throw new Error(`Port ${port} belongs to another browser`);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    return Object.assign(chrome, { endpoint, client });
  } catch (error) {
    if (chrome) await stopChrome(chrome);
    else if (!kept) await rm(profile, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Stops a launched Chrome or app and removes its generated profile, never a
 * kept one.
 * Browser.close is a graceful shutdown: it flushes cookies to disk, which a
 * signal can drop (a fresh sign-in vanishes on the next launch). A download
 * still running holds Browser.close on Chrome's "Download is in progress"
 * prompt until the signals below, about 8 seconds, so those are cancelled first.
 */
export async function stopChrome(
  chrome: Chrome,
  browser?: {
    cancelDownload: (guid: string) => Promise<unknown>;
    close: () => Promise<unknown>;
  }
): Promise<void> {
  const { child } = chrome;
  if (!child.killed && browser) {
    // Chrome cancels asynchronously: closing before each download reports
    // "canceled" still meets the prompt. Wait for those events first.
    const drained = Promise.withResolvers<void>();
    chrome.onDrained = drained.resolve;
    if (!chrome.downloads.size) drained.resolve();
    await Promise.all(
      [...chrome.downloads].map((guid) =>
        browser.cancelDownload(guid).catch(() => {})
      )
    );
    await within(drained.promise, 2000);
    await within(
      browser.close().catch(() => {}),
      3000
    );
    await within(child.exited, 5000);
  }
  if (!child.killed) {
    child.kill("SIGTERM");
    await within(child.exited, 3000);
    if (!child.killed) child.kill("SIGKILL");
    await child.exited;
  }
  // A browser killed by a signal orphans its helpers, and a surviving one can
  // recreate the profile after rm. Puppeteer kills the group the same way.
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
  if (!chrome.kept) await rm(chrome.profile, { recursive: true, force: true });
}
