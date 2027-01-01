import { expect, test } from "bun:test";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ServerWebSocket } from "bun";
import type { CdpClient } from "./cdp";
import { chromeBinary } from "./chrome";
import {
  activePortEndpoint,
  isAlive as alive,
  parseOptions,
  relayStatePath,
  runProbe,
  sessionStatePath,
  type WaitFor,
  waitForExit,
} from "./probe";

const probe = join(import.meta.dir, "probe.ts");

async function cli(
  code: string,
  args: string[] = [],
  entry = probe,
  prefix: string[] = [],
  env: Record<string, string> = {}
) {
  // A Bun.spawn child without env gets the startup environment.
  const child = Bun.spawn([...prefix, process.execPath, entry, ...args], {
    cwd: tmpdir(),
    env: { ...process.env, ...env },
    stdin: new Blob([code]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { status, stdout, stderr };
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

async function expectCleaned(result: { stderr: string }) {
  const owned = /Owned Chrome pid=(\d+) profile=(.+)/.exec(result.stderr);
  expect(owned, result.stderr).not.toBeNull();
  const [, pid = "", profile = ""] = owned ?? [];
  expect(alive(Number(pid))).toBe(false);
  // A Chrome helper that outlives its browser can recreate the profile.
  const processes = await new Response(
    Bun.spawn(["ps", "-axo", "command="]).stdout
  ).text();
  expect(processes).not.toContain(profile);
  expect(await exists(profile)).toBe(false);
}

const message = (error: Error) => error.message;

const pageLoaded = (cdp: CdpClient, sessionId: string) =>
  new Promise((resolve) =>
    cdp.once(`Page.loadEventFired.${sessionId}`, resolve)
  );

async function serve(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

// A click into a fresh cross-origin frame can miss (see CAPTCHA.md), so
// click until the frame reports the press.
async function clickUntilLanded(
  click: () => Promise<boolean>,
  waitFor: WaitFor
) {
  const deadline = Date.now() + 3000;
  for (;;) {
    if (!(await click())) return { clicked: false, title: "" };
    const title = await waitFor(() => document.title, {
      timeoutMs: 200,
      intervalMs: 50,
    }).catch(() => "");
    if (title || Date.now() >= deadline) return { clicked: true, title };
  }
}

const portOf = (server: Server) => (server.address() as AddressInfo).port;
const close = (server: Server) =>
  new Promise((resolve) => server.close(resolve));

test("validates attachment boundaries and DevToolsActivePort", () => {
  for (const args of [
    ["--port", "9222"],
    ["--target", "unowned"],
    ["--port", "0", "--target", "x"],
    ["--port", "65536", "--target", "x"],
    ["--port", "9222", "--target", "x", "--headless"],
    ["--port", "9222", "--target", "x", "--profile", "/tmp/p"],
    ["--ws-url", "https://example.com", "--target", "x"],
    ["--ws-url", "ws://localhost:9222", "--port", "9222", "--target", "x"],
    ["--timeout-ms", "0"],
    ["--timeout-ms", "1.1"],
    ["--timeout-ms", "Infinity"],
    ["--session", "two words"],
    ["--session", "x", "--port", "9222", "--target", "t"],
    ["--session", "x", "--idle-ms", "-1"],
    ["--once", "--session", "x"],
    ["--once", "--release"],
    ["--once", "--idle-ms", "5000"],
    ["--once", "--port", "9222", "--target", "t"],
    ["--release", "--port", "9222", "--target", "t"],
    ["--end-session", "x", "--headless"],
    ["--personal", "--headless"],
    ["--personal", "--profile", "/tmp/p"],
    ["--personal", "--port", "9222", "--target", "t"],
    ["--background"],
    ["--app", "Slack", "--personal"],
    ["--app", "Slack", "--headless"],
    ["--app", "Slack", "--profile", "/tmp/p"],
    ["--app", "Slack", "--port", "9222", "--target", "t"],
  ])
    expect(() => parseOptions(args)).toThrow();
  for (const args of [
    ["--release"],
    ["--personal", "--once"],
    ["--personal-profile", "Work", "--once"],
    ["--personal", "--release"],
    ["--app", "Slack", "--once"],
    ["--app", "Slack", "--release"],
  ])
    expect(() => parseOptions(args)).not.toThrow();
  expect(() => parseOptions(["--url", "https://example.com"])).toThrow(
    /Unknown option '--url'.*stdin, --eval \(-e\), or --file/
  );
  expect(() => parseOptions(["https://example.com"])).toThrow(
    /Unexpected argument.*stdin, --eval \(-e\), or --file/
  );
  expect(parseOptions(["--port", "9222", "--target", "x"]).target).toBe("x");
  for (const ending of ["", "\n", "\r\n"]) {
    expect(
      activePortEndpoint(`12345\n/devtools/browser/abc-123${ending}`)
    ).toBe("ws://127.0.0.1:12345/devtools/browser/abc-123");
  }
  expect(() => activePortEndpoint("0\n/devtools/browser/id")).toThrow();
  expect(() => activePortEndpoint("12345\n/devtools/page/id")).toThrow();
});

test("runs through a global-style symlink", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-cdp-link-test-"));
  try {
    const link = join(directory, "probe.ts");
    await symlink(probe, link);
    const result = await cli("", ["--help"], link);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Usage: bun/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("standalone Chrome extraction, attachment, failures, and cleanup", async () => {
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>Portable CDP</title><h1>Local fixture</h1>");
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}`;
    const [success, failure, timeout, stray, lost] = await Promise.all([
      cli(
        `
      await send("Page.enable");
      const loaded = new Promise(resolve => cdp.once(\`Page.loadEventFired.\${sessionId}\`, resolve));
      await send("Page.navigate", { url: ${JSON.stringify(url)} });
      await loaded;
      return await evaluate(suffix => ({ title: document.title, text: document.querySelector("h1").textContent + suffix, webdriver: navigator.webdriver }), "!");
    `,
        ["--once"]
      ),
      cli(
        'return await evaluate(() => { throw new Error("page failure"); });',
        ["--once"]
      ),
      // The iframe waits for a debugger that never resumes it.
      cli(
        `
      await goto(${JSON.stringify(url)});
      on("Target.attachedToTarget", (event) => void cdp.send("Runtime.evaluate", { expression: "1" }, event.sessionId));
      await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await evaluate(() => {
        const frame = document.createElement("iframe");
        frame.src = "http://localhost:" + location.port;
        document.body.append(frame);
      });
      void type("hunter2 ".repeat(200));
      await sleep(1000);
      await waitFor(() => false, { timeoutMs: 60000 });
    `,
        ["--once", "--timeout-ms", "8000"]
      ),
      // Like an attach listener awaiting a command on a paused popup: closing
      // Chrome rejects it, which used to crash cleanup and lose the result.
      cli(
        `
      (async () => { await send("Runtime.evaluate", { expression: "new Promise(() => {})", awaitPromise: true }); })();
      void send("Page.captureScreenshot");
      Promise.reject(new Error("listener failure"));
      return "kept";
    `,
        ["--once"]
      ),
      cli(
        `
      const { processInfo } = await cdp.SystemInfo.getProcessInfo();
      process.kill(processInfo.find(p => p.type === "browser").id, "SIGKILL");
      await new Promise(() => {});
    `,
        ["--once", "--timeout-ms", "20000"]
      ),
    ]);
    expect(success.status, success.stderr).toBe(0);
    expect(JSON.parse(success.stdout)).toEqual({
      title: "Portable CDP",
      text: "Local fixture!",
      // Port 0 flips this to true and Google sign-in rejects the browser.
      webdriver: false,
    });
    expect(failure.status).toBe(1);
    expect(failure.stderr).toMatch(/page failure/);
    expect(timeout.status).toBe(1);
    expect(timeout.stderr).toMatch(
      /Probe timed out after 8000ms\nStill running: type\(\) \d\.\ds, waitFor\(\(\) => false\) \d\.\ds\nSlowest finished: .*sleep\(1000\) 1\.\ds/
    );
    expect(timeout.stderr).not.toContain("hunter2");
    expect(timeout.stderr).toMatch(
      /Unanswered CDP commands at shutdown: .*Runtime\.evaluate \(session \w+\).* A target paused by waitForDebuggerOnStart/
    );
    expect(timeout.stderr).not.toContain("The probe ended before");
    expect(stray.status, stray.stderr).toBe(0);
    expect(JSON.parse(stray.stdout)).toBe("kept");
    expect(stray.stderr).toMatch(
      /Unhandled rejection in probe code: listener failure/
    );
    expect(stray.stderr).toMatch(
      /Unanswered CDP commands at shutdown: Runtime\.evaluate \(session \w+\), Page\.captureScreenshot \(session \w+\)\. An awaitPromise evaluation answers only when its promise settles\. The probe ended before Chrome answered: await commands sent from an event listener\.\n/
    );
    expect(stray.stderr).not.toMatch(/WebSocket connection closed/);
    expect(lost.status).toBe(1);
    expect(lost.stderr).toMatch(
      /Lost the browser connection .*: Chrome exited with SIGKILL/
    );
    await Promise.all(
      [success, failure, timeout, stray, lost].map(expectCleaned)
    );

    // A signed-in profile must survive relaunch: a signal-only shutdown drops
    // cookies set moments before, so the next launch lands on /login again.
    const profile = await mkdtemp(join(tmpdir(), "smart-cdp-profile-"));
    try {
      const visit = (body: string) =>
        cli(
          `
          await send("Page.enable");
          const loaded = new Promise(resolve => cdp.once(\`Page.loadEventFired.\${sessionId}\`, resolve));
          await send("Page.navigate", { url: ${JSON.stringify(url)} });
          await loaded;
          ${body}
        `,
          ["--once", "--profile", profile]
        );
      const signIn = await visit(
        'return await evaluate(() => { document.cookie = "session=1; max-age=3600"; return true; });'
      );
      expect(signIn.status, signIn.stderr).toBe(0);
      const again = await visit(
        "return await evaluate(() => document.cookie);"
      );
      expect(again.status, again.stderr).toBe(0);
      expect(JSON.parse(again.stdout)).toBe("session=1");
      expect(await exists(profile)).toBe(true);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }

    let relayPid = 0;
    let proxied = "";
    await runProbe(
      parseOptions(["--once"]),
      async ({ cdp, targetId, send }) => {
        // Chrome prompts per upstream WebSocket, so count them through a proxy.
        let upstreams = 0;
        let upstreamClosed: Promise<unknown> = Promise.resolve();
        const browserUrl = cdp.url;
        type Link = {
          browser: WebSocket;
          queued: string[];
          closed: () => void;
        };
        const clients = new Set<ServerWebSocket<Link>>();
        const proxy = Bun.serve<Link>({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (req, bun) =>
            bun.upgrade(req, {
              data: {
                browser: new WebSocket(browserUrl),
                queued: [],
                closed: () => {},
              },
            })
              ? undefined
              : new Response(null, { status: 426 }),
          websocket: {
            open(client) {
              upstreams++;
              clients.add(client);
              upstreamClosed = new Promise<void>((resolve) => {
                client.data.closed = resolve;
              });
              const { browser, queued } = client.data;
              browser.addEventListener("open", () => {
                for (const data of queued) browser.send(data);
              });
              browser.addEventListener("message", (event) =>
                client.send(String(event.data))
              );
              browser.addEventListener("close", () => client.close());
            },
            message(client, data) {
              const { browser, queued } = client.data;
              if (browser.readyState === WebSocket.OPEN)
                browser.send(String(data));
              else queued.push(String(data));
            },
            close(client) {
              clients.delete(client);
              client.data.browser.close();
              client.data.closed();
            },
          },
        });
        proxied = `ws://127.0.0.1:${proxy.port}/devtools/browser/test`;
        const attach = (code: string, target = targetId) =>
          cli(code, [
            "--ws-url",
            proxied,
            "--target",
            target,
            "--timeout-ms",
            "10000",
          ]);
        try {
          const version = await cdp.Browser.getVersion();
          // Browser-level state left behind must not reach the next probe:
          // a leaked Fetch.enable would pause its navigation forever.
          const first = await attach(`
            await cdp.Fetch.enable({ patterns: [{ urlPattern: "*" }] });
            return await evaluate(() => location.href);
          `);
          expect(first.status, first.stderr).toBe(0);
          expect(JSON.parse(first.stdout)).toBe("about:blank");
          relayPid = Number(/Started relay pid=(\d+)/.exec(first.stderr)?.[1]);
          expect(relayPid, first.stderr).toBeGreaterThan(0);
          const second = await attach(`
            await send("Page.enable");
            const loaded = new Promise(resolve => cdp.once(\`Page.loadEventFired.\${sessionId}\`, resolve));
            await send("Page.navigate", { url: ${JSON.stringify(url)} });
            await loaded;
            return await evaluate(() => document.title);
          `);
          expect(second.status, second.stderr).toBe(0);
          expect(JSON.parse(second.stdout)).toBe("Portable CDP");
          expect(second.stderr).toBe("");
          const missing = await attach("return true;", "missing-target");
          expect(missing.status).toBe(1);
          expect(upstreams).toBe(1);
          expect((await cdp.Browser.getVersion()).product).toBe(
            version.product
          );
          const sum = await send("Runtime.evaluate", {
            expression: "1+1",
            returnByValue: true,
          });
          expect(sum.result.value).toBe(2);

          // Stopping the relay must end the browser session and leave no files.
          process.kill(relayPid, "SIGTERM");
          await upstreamClosed;
        } finally {
          for (const client of clients) client.terminate();
          await proxy.stop(true);
        }
      }
    );
    expect(await waitForExit(relayPid, 1000)).toBe(true);
    expect(await exists(relayStatePath(proxied))).toBe(false);
  } finally {
    await close(server);
  }
}, 60000);

test("waitFor survives a page that replaces itself after load", async () => {
  // Redirects and bot-check reloads replace the document after load.
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      req.url === "/hop"
        ? '<title>Checking</title><script>onload = () => setTimeout(() => location.replace("/landed"), 300)</script>'
        : `<title>${req.url === "/stay" ? "Stay" : "Landed"}</title>`
    );
  });
  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const hop = `${base}/hop`;
    const { longWait, landed, timedOut } = await runProbe(
      parseOptions(["--once"]),
      async ({ send, evaluate, waitFor }) => {
        // The evaluation starts the replacement itself: on a loaded machine
        // /hop can replace itself before Page.navigate even returns.
        await send("Page.navigate", { url: `${base}/stay` });
        await waitFor(() => document.title === "Stay");
        const longWait = await evaluate(() => {
          setTimeout(() => location.replace("/landed"), 300);
          return new Promise((resolve) => setTimeout(resolve, 3000));
        }).catch(message);
        await send("Page.navigate", { url: hop });
        const landed = await waitFor(
          () => document.title === "Landed" && location.pathname
        );
        const timedOut = await waitFor(
          () => {
            throw new Error("boom");
          },
          { timeoutMs: 300 }
        ).catch(message);
        return { longWait, landed, timedOut };
      }
    );
    expect(longWait).toMatch(
      /navigated or closed\. The page navigated while evaluate ran/
    );
    expect(landed).toBe("/landed");
    expect(timedOut).toMatch(
      /^waitFor timed out after 300ms on http:.*\/landed; last error: Error: boom$/
    );
  } finally {
    await close(server);
  }
}, 30000);

test("goto and settle wait for a quiet network; screenshot saves the page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "smart-cdp-shot-test-"));
  // Renders only after a slow request, as a single-page app does.
  const server = await serve((req, res) => {
    if (req.url === "/slow") return void setTimeout(() => res.end("data"), 400);
    if (req.url === "/hang") return;
    res.statusCode = req.url === "/missing" ? 404 : 200;
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<title>Loading</title><button>Load</button><div style="height:3000px"></div><script>
        const load = (title) => fetch("/slow").then(() => { document.title = title; });
        load("Ready");
        document.querySelector("button").onclick = () => load("Clicked");
      </script>`
    );
  });
  const closed = await serve(() => {});
  const refused = `http://127.0.0.1:${portOf(closed)}/`;
  await close(closed);
  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ goto, settle, screenshot, click, evaluate }) => {
        const title = () => evaluate(() => document.title);
        const page = await goto(`${base}/`);
        const loaded = await title();
        await click("button");
        const clickSettled = await settle();
        const clicked = await title();
        const viewport = await screenshot(join(dir, "viewport.png"));
        const fullPage = await screenshot(join(dir, "new/full.jpg"), {
          fullPage: true,
        });
        const missing = await goto(`${base}/missing`);
        void evaluate(() => void fetch("/hang"));
        return {
          page,
          loaded,
          clickSettled,
          clicked,
          viewport,
          fullPage,
          missing: missing.status,
          hung: await settle({ timeoutMs: 700 }),
          failed: await goto(refused).catch(message),
          format: await screenshot(join(dir, "page.gif")).catch(message),
          option: await settle({ timeout: 1 } as never).catch(message),
        };
      }
    );
    expect(result).toMatchObject({
      page: { url: `${base}/`, status: 200, settled: true },
      loaded: "Ready",
      clickSettled: true,
      clicked: "Clicked",
      viewport: join(dir, "viewport.png"),
      fullPage: join(dir, "new/full.jpg"),
      missing: 404,
      hung: false,
      option:
        "settle: unknown option timeout; it takes quietMs, timeoutMs, maxInFlight",
    });
    expect(result.failed).toMatch(
      /^goto http:.*: net::ERR_CONNECTION_REFUSED$/
    );
    expect(result.format).toMatch(/page\.gif must end in \.png, \.jpg/);
    const [viewport, fullPage] = await Promise.all([
      readFile(result.viewport),
      readFile(result.fullPage),
    ]);
    expect(viewport.subarray(1, 4).toString()).toBe("PNG");
    // A JPEG holds its height at bytes after the SOF0 marker; the full page
    // is taller than any viewport.
    const sof = fullPage.indexOf(Buffer.from([0xff, 0xc0]));
    expect(fullPage.readUInt16BE(sof + 5)).toBeGreaterThanOrEqual(3000);
  } finally {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("waitFor answers a DOM change as it happens and polls what no event announces", async () => {
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<title>Watch</title><script>
        setTimeout(() => { document.body.dataset.at = performance.now(); document.body.append(Object.assign(document.createElement("p"), { id: "late" })); }, 400);
        setTimeout(() => { window.ready = true; }, 300);
      </script>`
    );
  });
  try {
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ cdp, send, sessionId, evaluate, waitFor }) => {
        const page = pageLoaded(cdp, sessionId);
        await send("Page.navigate", {
          url: `http://127.0.0.1:${portOf(server)}`,
        });
        await page;
        // The page's own `ready` may be set before or after the first count.
        const countGlobals = () =>
          evaluate(
            () =>
              Object.getOwnPropertyNames(window).filter(
                (name) => name !== "ready"
              ).length
          );
        const globals = await countGlobals();
        // A 5-second poll: only the page's own report can answer within it.
        await waitFor(() => Boolean(document.getElementById("late")), {
          intervalMs: 5000,
        });
        const lag = await evaluate(
          () => performance.now() - Number(document.body.dataset.at)
        );
        // Script state changes no DOM: the poll answers it.
        const ready = await waitFor(() => Reflect.get(window, "ready"), {
          intervalMs: 100,
        });
        const after = await countGlobals();
        // With scripts off the page reports nothing, and the poll still answers.
        await send("Emulation.setScriptExecutionDisabled", { value: true });
        const off = await waitFor(() => document.title, { timeoutMs: 2000 });
        const offTimeout = await waitFor(
          () => document.getElementById("never"),
          {
            timeoutMs: 300,
          }
        ).catch(message);
        return { lag, ready, newGlobals: after - globals, off, offTimeout };
      }
    );
    // Well under the 5-second poll, with room for a loaded CPU.
    expect(result.lag).toBeLessThan(1000);
    expect(result.ready).toBe(true);
    expect(result.newGlobals).toBe(0);
    expect(result.off).toBe("Watch");
    expect(result.offTimeout).toMatch(/^waitFor timed out after 300ms/);
  } finally {
    await close(server);
  }
}, 30000);

test("explains a sandbox that blocks loopback sockets", async () => {
  const { status, stderr } = await cli("return 1;", [], probe, [
    "sandbox-exec",
    "-p",
    "(version 1)(allow default)(deny network*)",
  ]);
  expect(status).toBe(1);
  expect(stderr).toMatch(
    /EPERM.*a sandbox blocked the loopback socket.*network or escalated permission/
  );
}, 30000);

test("a probe claims a browser by default and keeps it until released", async () => {
  // The probe declares a name the context also has: stdin code may.
  const claimed = await cli(
    'const click = "mine"; await send("Page.navigate", { url: "data:text/html,<title>claimed</title>" }); return click;',
    []
  );
  expect(claimed.status, claimed.stderr).toBe(0);
  expect(JSON.parse(claimed.stdout)).toBe("mine");
  const [, id, chromePid] =
    /Claimed browser (b-[0-9a-f]{6}): Chrome pid=(\d+)/.exec(claimed.stderr) ??
    [];
  expect(id, claimed.stderr).toBeDefined();
  expect(claimed.stderr).toMatch(
    new RegExp(
      `Continue with --session ${id}; release it with --end-session ${id}`
    )
  );
  try {
    expect(alive(Number(chromePid))).toBe(true);
    const next = await cli("return await evaluate(() => document.title);", [
      "--session",
      id ?? "",
    ]);
    expect(next.status, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toBe("claimed");
  } finally {
    const released = await cli("", ["--end-session", id ?? ""]);
    expect(released.stderr).toMatch(
      new RegExp(`Released browser ${id}: closed Chrome pid=${chromePid}`)
    );
  }
  expect(alive(Number(chromePid))).toBe(false);
}, 30000);

// Stands in for Chrome and the extension in ../extension: CHROME_BIN starts
// it on the URL the host opens, and it speaks the extension's side of the
// handshake and relay, answering every CDP command itself.
const fakeExtension = `
const url = process.argv.at(-1);
const [, port, id] = /127\\.0\\.0\\.1:(\\d+)\\/smart-cdp\\/([0-9a-f-]{36})$/.exec(url);
const { secret } = await Bun.file(process.env.SMART_CDP_SECRET_PATH).json();
const { createHmac } = await import("node:crypto");
const socket = new WebSocket("ws://127.0.0.1:" + port + "/smart-cdp/" + id + "/extension");
const send = (message) => socket.send(JSON.stringify(message));
const ready = () => send({ type: "ready", targetId: "TAB" });
let resets = 0;
socket.onopen = () => send({ type: "hello", challenge: "c" });
socket.onclose = () => process.exit(0);
socket.onmessage = async ({ data }) => {
  const message = JSON.parse(data);
  if (message.type === "proof") {
    await Bun.write(process.env.FAKE_BACKGROUND, String(message.background));
    const expected = createHmac("sha256", secret).update("c:" + id).digest("hex");
    return message.proof === expected ? ready() : socket.close();
  }
  if (message.type === "reset") return setTimeout(() => { resets++; ready(); }, 150);
  if (message.type === "close") {
    await Bun.write(process.env.FAKE_TAB_CLOSED, "closed");
    return socket.close();
  }
  if (message.method === "Page.enable")
    setTimeout(() => send({ method: "Page.loadEventFired", params: {} }), 50);
  // chrome.debugger refuses the Target domain on a tab, as the real host reports.
  if (message.method?.startsWith("Target."))
    return send({ id: message.id, error: { code: -32000, message: "Not allowed" } });
  const expression = message.params?.expression ?? "";
  const value = expression.includes("location.href")
    ? "https://tab.test/page"
    : expression.includes("NOT_YET")
      ? null
      : { sessionId: message.sessionId ?? null, resets };
  // The page's returnByValueInPage wraps every value.
  send({ id: message.id, result: { result: { type: "object", value: { value } } } });
};
`;

test("a personal session drives one extension tab until released", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smart-cdp-personal-test-"));
  const chromeBin = join(directory, "chrome");
  const closed = join(directory, "closed");
  const opened = join(directory, "opened");
  await writeFile(join(directory, "extension.ts"), fakeExtension);
  await writeFile(
    chromeBin,
    `#!/bin/bash\nprintf '%s\\n' "$@" > "${opened}"\n"${process.execPath}" "${join(directory, "extension.ts")}" "$@" &\n`
  );
  await chmod(chromeBin, 0o755);
  // Chrome's profile list, where chromeProfile looks for it, under a stub HOME.
  const userData = join(directory, "Library/Application Support/Google/Chrome");
  await mkdir(userData, { recursive: true });
  await writeFile(
    join(userData, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: "Personal", gaia_given_name: "Alex" },
          "Profile 8": { name: "Work", gaia_given_name: "Alex" },
        },
      },
    })
  );
  const env = {
    CHROME_BIN: chromeBin,
    FAKE_TAB_CLOSED: closed,
    FAKE_BACKGROUND: join(directory, "background"),
    HOME: directory,
    SMART_CDP_SECRET_PATH: join(directory, "secret.json"),
  };
  const background = () => readFile(env.FAKE_BACKGROUND, "utf8");
  const openedWith = async () =>
    (await readFile(opened, "utf8")).split("\n")[0];
  const unknown = await cli(
    "return 1;",
    ["--personal-profile", "Travel"],
    probe,
    [],
    env
  );
  expect(unknown.status).toBe(1);
  expect(unknown.stderr).toMatch(
    /no profile named "Travel"\. Its profiles: "Alex \(Personal\)" \(Default\), "Alex \(Work\)" \(Profile 8\)/
  );
  let id: string | undefined;
  try {
    const claimed = await cli(
      `const loaded = new Promise((resolve) =>
         cdp.once("Page.loadEventFired." + sessionId, () => resolve(true)));
       await send("Page.enable");
       return { tab: await evaluate(() => 1), loaded: await loaded, targetId, sessionId };`,
      ["--personal-profile", "alex work"],
      probe,
      [],
      env
    );
    expect(claimed.status, claimed.stderr).toBe(0);
    id =
      /Claimed browser (b-[0-9a-f]{6}): a tab in your Chrome's Alex \(Work\) profile/.exec(
        claimed.stderr
      )?.[1];
    expect(id, claimed.stderr).toBeDefined();
    expect(claimed.stderr).toContain(
      `Continue with --personal --session ${id}`
    );
    expect(await openedWith()).toBe("--profile-directory=Profile 8");
    expect(await background()).toBe("false");
    // The host strips its root session before the extension sees a command,
    // and tags the tab's events with it on the way back.
    expect(JSON.parse(claimed.stdout)).toEqual({
      tab: { sessionId: null, resets: 0 },
      loaded: true,
      targetId: "TAB",
      sessionId: "smart-cdp-tab",
    });
    const next = await cli(
      "return await evaluate(() => 1);",
      ["--session", id ?? "", "--personal"],
      probe,
      [],
      env
    );
    expect(next.status, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toEqual({ sessionId: null, resets: 1 });
    // The tab has no Target domain to name its URL, so a timeout asks the page.
    const waited = await cli(
      'return await waitFor(() => "NOT_YET" && null, { timeoutMs: 300 }).catch(e => e.message);',
      ["--session", id ?? "", "--personal"],
      probe,
      [],
      env
    );
    expect(waited.status, waited.stderr).toBe(0);
    expect(JSON.parse(waited.stdout)).toBe(
      "waitFor timed out after 300ms on https://tab.test/page"
    );
    const mismatch = await cli("return 1;", ["--session", id ?? ""]);
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toMatch(/pass --personal to continue/);
    const otherProfile = await cli(
      "return 1;",
      ["--session", id ?? "", "--personal-profile", "Personal"],
      probe,
      [],
      env
    );
    expect(otherProfile.status).toBe(1);
    expect(otherProfile.stderr).toMatch(
      /Alex \(Work\) profile\. To continue in it, leave out --personal-profile/
    );
    const otherIdle = await cli(
      "return 1;",
      ["--session", id ?? "", "--personal", "--idle-ms", "0"],
      probe,
      [],
      env
    );
    expect(otherIdle.status).toBe(1);
    expect(otherIdle.stderr).toMatch(
      /Alex \(Work\) profile with --idle-ms \d+\. To continue in it, leave out --idle-ms/
    );
    expect(otherIdle.stderr).not.toContain("undefined");
  } finally {
    const released = await cli("", ["--end-session", id ?? ""]);
    expect(released.stderr).toMatch(/closed its tab in your Chrome/);
  }
  expect(await readFile(closed, "utf8")).toBe("closed");
  // Claimed again by name once its host is gone, the session stays in its
  // profile instead of falling back to Default.
  try {
    const reclaimed = await cli(
      "return 1;",
      ["--session", id ?? "", "--personal", "--background"],
      probe,
      [],
      env
    );
    expect(reclaimed.status, reclaimed.stderr).toBe(0);
    expect(await background()).toBe("true");
    expect(reclaimed.stderr).toMatch(
      /Claimed browser b-[0-9a-f]{6}: a tab in your Chrome's Alex \(Work\) profile/
    );
    expect(await openedWith()).toBe("--profile-directory=Profile 8");
  } finally {
    await cli("", ["--end-session", id ?? ""]);
  }
  // --once and --release (without --session) close the personal tab automatically.
  await rm(closed, { force: true });
  const oneShot = await cli(
    "return await evaluate(() => 1);",
    ["--personal-profile", "alex work", "--background", "--once"],
    probe,
    [],
    env
  );
  expect(oneShot.status, oneShot.stderr).toBe(0);
  expect(oneShot.stderr).not.toContain("Claimed browser");
  expect(await readFile(closed, "utf8")).toBe("closed");

  await rm(closed, { force: true });
  const oneShotFail = await cli(
    'throw new Error("boom");',
    ["--personal-profile", "alex work", "--once"],
    probe,
    [],
    env
  );
  expect(oneShotFail.status).toBe(1);
  expect(await readFile(closed, "utf8")).toBe("closed");

  await rm(closed, { force: true });
  const autoRelease = await cli(
    "return await evaluate(() => 1);",
    ["--personal-profile", "alex work", "--release"],
    probe,
    [],
    env
  );
  expect(autoRelease.status, autoRelease.stderr).toBe(0);
  expect(autoRelease.stderr).toMatch(
    /Released browser b-[0-9a-f]{6}: closed its tab/
  );
  expect(await readFile(closed, "utf8")).toBe("closed");

  await rm(directory, { recursive: true, force: true });
}, 30000);

test("an app session reads a hidden copy of an Electron app until released", async () => {
  const home = await mkdtemp(join(tmpdir(), "smart-cdp-app-test-"));
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>Fixture App</title><h1>Signed in</h1>");
  });
  // A stand-in Electron app in ~/Applications whose executable is Chrome,
  // headless so that it opens no window: a test must not take the user's
  // focus, and only the hide watcher keeps a real app's window from doing so.
  // It inherits the stub HOME, where macOS finds no keychain and asks the user
  // to reset theirs: the mock keychain keeps Chrome away from the Keychain.
  const bundle = join(home, "Applications/Smart CDP Fixture.app/Contents");
  await mkdir(join(bundle, "Frameworks/Electron Framework.framework"), {
    recursive: true,
  });
  await mkdir(join(bundle, "MacOS"));
  await mkdir(join(home, "Applications/Plain.app/Contents"), {
    recursive: true,
  });
  await writeFile(
    join(bundle, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>fixture</string>
<key>CFBundleName</key><string>Fixture Data</string>
</dict></plist>`
  );
  await writeFile(
    join(bundle, "MacOS/fixture"),
    `#!/bin/bash\nexec "${await chromeBinary()}" --headless=new --use-mock-keychain --no-first-run --no-default-browser-check "$@" "http://127.0.0.1:${portOf(server)}/"\n`
  );
  await chmod(join(bundle, "MacOS/fixture"), 0o755);
  // The app's profile: signed-in state, a cache and a link to leave behind.
  const data = join(home, "Library/Application Support/Fixture Data");
  await mkdir(join(data, "Cache"), { recursive: true });
  await mkdir(join(data, "state"));
  await writeFile(join(data, "state/session.json"), "signed in");
  await writeFile(join(data, "Cache/entry"), "cached");
  await mkdir(join(data, "Service Worker/CacheStorage"), { recursive: true });
  await mkdir(join(data, "Service Worker/Database"));
  await writeFile(join(data, "Service Worker/CacheStorage/entry"), "cached");
  await writeFile(join(data, "Service Worker/Database/entry"), "registered");
  await symlink("host-1234", join(data, "fixture-link"));
  const env = { HOME: home };
  const run = (code: string, args: string[]) => cli(code, args, probe, [], env);
  let id: string | undefined;
  try {
    const [unknown, plain] = await Promise.all([
      run("return 1;", ["--app", "No Such App"]),
      run("return 1;", ["--app", "plain"]),
    ]);
    expect(unknown.stderr).toMatch(
      /No app named "No Such App" in \/Applications or .+\. Electron apps installed: .*Smart CDP Fixture/
    );
    expect(plain.stderr).toMatch(/Plain is not an Electron app/);
    const claimed = await run(
      `const attempt = (fn) => fn().then(() => "allowed", (e) => e.message);
       return {
         title: await waitFor(() => document.title),
         press: await attempt(() => press("Enter")),
         navigate: await attempt(() => send("Page.navigate", { url: "about:blank" })),
         screenshot: (await send("Page.captureScreenshot")).data.length > 0,
       };`,
      ["--app", "smart cdp fixture"]
    );
    expect(claimed.status, claimed.stderr).toBe(0);
    const [, name, pid, copy = ""] =
      /Claimed browser (b-[0-9a-f]{6}): a hidden, read-only copy of Smart CDP Fixture pid=(\d+) profile=(\S+)\. /.exec(
        claimed.stderr
      ) ?? [];
    id = name;
    expect(id, claimed.stderr).toBeDefined();
    expect(claimed.stderr).toContain(
      `Continue with --app "Smart CDP Fixture" --session ${id}`
    );
    expect(JSON.parse(claimed.stdout)).toEqual({
      title: "Fixture App",
      press: "Input.dispatchKeyEvent is refused: this session is read-only",
      navigate: "Page.navigate is refused: this session is read-only",
      screenshot: true,
    });
    expect(await readFile(join(copy, "state/session.json"), "utf8")).toBe(
      "signed in"
    );
    expect(await exists(join(copy, "Cache/entry"))).toBe(false);
    expect(
      await readFile(join(copy, "Service Worker/Database/entry"), "utf8")
    ).toBe("registered");
    expect(await exists(join(copy, "Service Worker/CacheStorage/entry"))).toBe(
      false
    );
    expect(await exists(join(copy, "fixture-link"))).toBe(false);
    const [next, withoutApp] = await Promise.all([
      run("return await evaluate(() => location.pathname);", [
        "--session",
        id ?? "",
        "--app",
        "Smart CDP Fixture",
      ]),
      run("return 1;", ["--session", id ?? ""]),
    ]);
    expect(next.status, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toBe("/");
    expect(withoutApp.stderr).toMatch(
      /is a read-only copy of Smart CDP Fixture: pass --app "Smart CDP Fixture" to continue in it/
    );
    const released = await run("", ["--end-session", id ?? ""]);
    id = undefined;
    expect(released.stderr).toMatch(
      new RegExp(
        `quit the copy of Smart CDP Fixture pid=${pid} and removed ${copy}`
      )
    );
    expect(alive(Number(pid))).toBe(false);
    expect(await exists(copy)).toBe(false);
    // The app's own profile is never changed.
    expect(await exists(join(data, "Cache/entry"))).toBe(true);
    // --once and --release (without --session) work with --app and clean up.
    const oneShotApp = await run(
      "return await waitFor(() => document.title);",
      ["--app", "smart cdp fixture", "--once"]
    );
    expect(oneShotApp.status, oneShotApp.stderr).toBe(0);
    expect(JSON.parse(oneShotApp.stdout)).toBe("Fixture App");
    expect(oneShotApp.stderr).not.toContain("Claimed browser");

    const releaseApp = await run(
      "return await waitFor(() => document.title);",
      ["--app", "smart cdp fixture", "--release"]
    );
    expect(releaseApp.status, releaseApp.stderr).toBe(0);
    expect(JSON.parse(releaseApp.stdout)).toBe("Fixture App");
    const [, relPid, relCopy = ""] =
      /quit the copy of Smart CDP Fixture pid=(\d+) and removed (\S+)/.exec(
        releaseApp.stderr
      ) ?? [];
    expect(relPid, releaseApp.stderr).toBeDefined();
    expect(alive(Number(relPid))).toBe(false);
    expect(await exists(relCopy)).toBe(false);
  } finally {
    if (id) await run("", ["--end-session", id]);
    await close(server);
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

test("a session keeps Chrome and its tab across probes until ended", async () => {
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>${req.url}</title>`);
  });
  const name = `test-${process.pid}`;
  const inSession = ["--session", name];
  try {
    const url = `http://127.0.0.1:${portOf(server)}/kept`;
    const first = await cli(
      `await send("Page.navigate", { url: ${JSON.stringify(url)} });
       return await waitFor(() => document.title === "/kept" && (window.marker = 1));`,
      inSession
    );
    expect(first.status, first.stderr).toBe(0);
    const started = /Claimed browser .*Chrome pid=(\d+) profile=(\S+)\./.exec(
      first.stderr
    );
    expect(started, first.stderr).not.toBeNull();
    const chromePid = Number(started?.[1]);
    const profile = started?.[2] ?? "";

    // A probe that throws ends itself, not the browser or the page.
    const failed = await cli(
      'await evaluate(() => { window.marker = 2; }); throw new Error("probe bug");',
      inSession
    );
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/probe bug/);

    // One tab, one driver: a second probe waits its turn instead of racing.
    const holder = cli(
      "await new Promise(r => setTimeout(r, 1500)); return 1;",
      inSession
    );
    await delay(500);
    const refused = await cli("return 1;", inSession);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/is busy: another probe is running in it/);
    expect((await holder).status).toBe(0);

    const later = await cli(
      `const { processInfo } = await cdp.SystemInfo.getProcessInfo();
       return { browser: processInfo.find(p => p.type === "browser").id,
         page: await evaluate(() => [location.pathname, window.marker]) };`,
      inSession
    );
    expect(later.status, later.stderr).toBe(0);
    expect(JSON.parse(later.stdout)).toEqual({
      browser: chromePid,
      page: ["/kept", 2],
    });

    // Adding --headless asks for another browser; the refusal says how to continue.
    const headless = await cli("return 1;", ["--session", name, "--headless"]);
    expect(headless.status).toBe(1);
    expect(headless.stderr).toMatch(
      /runs visible Chrome .*To continue in it, leave out --headless/
    );

    const ended = await cli("", ["--end-session", name]);
    expect(ended.status, ended.stderr).toBe(0);
    expect(ended.stderr).toMatch(
      new RegExp(
        `Released browser ${name}: closed Chrome pid=${chromePid} and removed`
      )
    );
    expect(alive(chromePid)).toBe(false);
    expect(await exists(profile)).toBe(false);
    expect(await exists(sessionStatePath(name))).toBe(false);
    expect((await cli("", ["--end-session", name])).stderr).toMatch(
      /No claimed browser/
    );

    // A host killed outright leaves Chrome running; the next probe proves it is
    // the session's own launch before closing it.
    const orphaned = await cli("return 1;", inSession);
    const orphan = JSON.parse(await readFile(sessionStatePath(name), "utf8"));
    process.kill(orphan.pid, "SIGKILL");
    await waitForExit(orphan.pid, 5000);
    expect(alive(orphan.chromePid), orphaned.stderr).toBe(true);
    const recovered = await cli("return 1;", inSession);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.stderr).toMatch(
      new RegExp(`Closed Chrome pid=${orphan.chromePid} left running`)
    );
    expect(alive(orphan.chromePid)).toBe(false);
    expect(await exists(orphan.profile)).toBe(false);
    // --end-session does the same for a host that died.
    const second = JSON.parse(await readFile(sessionStatePath(name), "utf8"));
    process.kill(second.pid, "SIGKILL");
    await waitForExit(second.pid, 5000);
    const endedOrphan = await cli("", ["--end-session", name]);
    expect(endedOrphan.status, endedOrphan.stderr).toBe(0);
    expect(endedOrphan.stderr).toMatch(
      new RegExp(`Closed Chrome pid=${second.chromePid} left running`)
    );
    expect(alive(second.chromePid)).toBe(false);
    expect(await exists(sessionStatePath(name))).toBe(false);

    // Forgotten sessions close themselves.
    const idle = await cli("return 1;", [...inSession, "--idle-ms", "500"]);
    expect(idle.status, idle.stderr).toBe(0);
    const idlePid = Number(/Chrome pid=(\d+)/.exec(idle.stderr)?.[1]);
    // The host removes its state file last, after Chrome and its profile.
    for (let i = 0; i < 100 && (await exists(sessionStatePath(name))); i++)
      await delay(100);
    expect(await exists(sessionStatePath(name))).toBe(false);
    expect(alive(idlePid)).toBe(false);
  } finally {
    await cli("", ["--end-session", name]);
    await close(server);
  }
}, 60000);

test("--release ends the session once its probe succeeds", async () => {
  const name = `release-${process.pid}`;
  try {
    const failed = await cli('throw new Error("boom");', [
      "--session",
      name,
      "--release",
    ]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(`Claimed browser ${name}`);
    expect(failed.stderr).not.toContain("Released browser");
    expect(await exists(sessionStatePath(name))).toBe(true);
    const done = await cli("return await evaluate(() => 1 + 1);", [
      "--session",
      name,
      "--release",
    ]);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toBe("2\n");
    expect(done.stderr).toMatch(
      new RegExp(`Released browser ${name}: closed Chrome pid=\\d+ and removed`)
    );
    expect(await exists(sessionStatePath(name))).toBe(false);

    // --release without --session auto-claims and releases on success, or keeps on error.
    const autoOk = await cli("return await evaluate(() => 2 + 2);", [
      "--release",
    ]);
    expect(autoOk.status, autoOk.stderr).toBe(0);
    expect(autoOk.stdout).toBe("4\n");
    const autoId = /Released browser (b-[0-9a-f]{6}): closed Chrome/.exec(
      autoOk.stderr
    )?.[1];
    expect(autoId, autoOk.stderr).toBeDefined();
    expect(await exists(sessionStatePath(autoId ?? ""))).toBe(false);
  } finally {
    if (await exists(sessionStatePath(name)))
      await cli("", ["--end-session", name]);
  }
}, 60000);

test("click, type and press send trusted input, in a hidden tab too", async () => {
  // Sites such as payroll apps sign the user out on untrusted (page-script)
  // events, so the page records every event's isTrusted.
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<button id="year" style="position:absolute;left:40px;top:40px">Year</button>
      <input id="field" style="position:absolute;left:40px;top:100px">
      <button id="under" style="position:absolute;left:40px;top:160px">Under</button>
      <div id="overlay" style="position:absolute;left:30px;top:150px;width:200px;height:50px"></div>
      <script>
        window.events = [];
        for (const type of ["mousemove", "pointerdown", "mousedown", "mouseup", "click", "keydown", "input"])
          addEventListener(type, (e) => events.push([type, e.isTrusted, e.target.id, e.key ?? null, e.keyCode ?? null, e.shiftKey ?? null]), true);
        year.onclick = () => setTimeout(() => {
          const option = document.createElement("div");
          option.role = "option";
          option.textContent = "2024";
          option.style = "position:absolute;left:40px;top:2000px;width:80px;height:20px";
          option.onclick = () => (document.title = "picked " + option.textContent);
          document.body.append(option);
        }, 400);
      </script>`);
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}`;
    const { clickMs, nodeWait, failures, paints, title, value, events } =
      await runProbe(
        parseOptions(["--once"]),
        async ({
          cdp,
          send,
          targetId,
          evaluate,
          waitFor,
          click,
          type,
          press,
        }) => {
          // Hide the tab without taking focus (SKILL.md, Boundaries), and
          // before the page loads: a page hidden before its first paint drops
          // a press unless click forces a frame.
          const { windowId } = await cdp.Browser.getWindowForTarget({
            targetId,
          });
          await cdp.Browser.setWindowBounds({
            windowId,
            bounds: { windowState: "minimized" },
          });
          await send("Page.navigate", { url });
          await waitFor(
            () =>
              document.readyState === "complete" &&
              document.visibilityState === "hidden",
            { intervalMs: 50 }
          );
          const paints = await evaluate(
            () => performance.getEntriesByType("paint").length
          );
          // A hidden tab holds a mouseMoved for at least 5 seconds, so a click
          // that waited on one would take that long, however loaded the machine.
          const started = Date.now();
          await click("#year", { timeoutMs: 10000 });
          const clickMs = Date.now() - started;
          // The option renders 400ms later and below the fold.
          await click(
            (text: string) =>
              [...document.querySelectorAll("[role=option]")].find(
                (option) => option.textContent === text
              ),
            { args: ["2024"], timeoutMs: 10000 }
          );
          await click("#field", { timeoutMs: 10000 });
          await type("Ab1 .-é");
          await press("-");
          await press("Enter");
          await type("fast", { fast: true });
          const nodeWait = await waitFor(() => document.body);
          const failures = await Promise.all(
            [
              click("#under", { timeoutMs: 300 }),
              click("#missing", { timeoutMs: 300 }),
              press("F13"),
              // @ts-expect-error stdin probes are not type-checked
              waitFor(() => true, { timeout: 5000 }),
              evaluate(() => document.body),
            ].map((done) => done.then(() => "resolved", message))
          );
          const page = await evaluate(() => ({
            title: document.title,
            value: document.querySelector<HTMLInputElement>("#field")?.value,
            events: (window as unknown as { events: unknown[][] }).events,
          }));
          return { clickMs, nodeWait, failures, paints, ...page };
        }
      );
    expect(paints).toBe(0);
    expect(clickMs).toBeLessThan(4000);
    expect(title).toBe("picked 2024");
    expect(value).toBe("Ab1 .-é-fast");
    expect(events.filter(([, trusted]) => !trusted)).toEqual([]);
    const on = (id: string) =>
      events
        .filter((event) => event[2] === id && event[0] !== "keydown")
        .map(([type]) => type);
    // The move a hidden tab holds still arrives, before the press.
    expect(on("year")).toEqual([
      "mousemove",
      "pointerdown",
      "mousedown",
      "mouseup",
      "click",
    ]);
    expect(
      events
        .filter(([type]) => type === "keydown")
        .map((event) => event.slice(3))
    ).toEqual([
      ["A", 65, true],
      ["b", 66, false],
      ["1", 49, false],
      [" ", 32, false],
      [".", 190, false],
      ["-", 189, false],
      ["-", 189, false],
      ["Enter", 13, false],
    ]);
    expect(failures[0]).toMatch(
      /^click timed out after 300ms on http:.*: #under is covered by <div#overlay>$/
    );
    expect(failures[1]).toMatch(
      /: #missing matched no element; visible controls:.*#year/
    );
    expect(failures[2]).toMatch(/^press: unknown key "F13"; use a US key/);
    expect(failures[3]).toBe(
      "waitFor: unknown option timeout; it takes args, timeoutMs, intervalMs"
    );
    expect(nodeWait).toBe(true);
    expect(failures[4]).toMatch(/^The page function returned a DOM element/);
  } finally {
    await close(server);
  }
}, 30000);

test("clicks only a visible, uncovered reCAPTCHA or Turnstile checkbox", async () => {
  const recaptcha = (size: string) =>
    `<iframe src="https://www.google.com/recaptcha/api2/anchor?k=test" ${size}
      style="border:0;position:absolute;left:40px;top:60px"></iframe>`;
  const turnstileFrame = (style: string) =>
    `<iframe src="https://challenges.cloudflare.com/turnstile/v0/site/test/none/normal/fbE/new/hidden"
      style="border:0;${style}"></iframe>`;
  // A real Turnstile box: the hidden response input's parent div, with the
  // checkbox iframe inside it. A 300x65 box puts the clickable point 30px
  // from the left, vertically centered.
  const turnstile = `<div style="position:absolute;left:40px;top:60px;width:300px;height:65px">
      <input name="cf-turnstile-response" type="hidden">${turnstileFrame("width:100%;height:100%")}</div>`;
  const cover = (width: number, height: number) =>
    `<div style="position:absolute;left:40px;top:60px;width:${width}px;height:${height}px"></div>`;
  const pages: Record<string, string> = {
    "/recaptcha/normal": recaptcha('width="304" height="78"'),
    "/recaptcha/covered": recaptcha('width="304" height="78"') + cover(304, 78),
    "/recaptcha/compact": recaptcha('width="164" height="144"'),
    // Standard layout: the response input's parent is the widget box.
    "/turnstile/widget": turnstile,
    // A custom wrapper that renders no marker input: only the iframe is
    // there to find.
    "/turnstile/unmarked": turnstileFrame(
      "position:absolute;left:40px;top:60px;width:300px;height:65px"
    ),
    // A foreign overlay over the box must not be clicked through.
    "/turnstile/covered": turnstile + cover(300, 65),
  };
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      `${pages[req.url ?? ""]}<script>addEventListener("message", e => { if (e.data === "painted") window.painted = true; else document.title = e.data; })</script>`
    );
  });
  // Stands in for both challenge frames: it reports a press and its first
  // paint to the page.
  const anchor = Buffer.from(
    "<script>onmousedown = () => parent.postMessage('clicked', '*');" +
      "requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage('painted', '*')))</script>"
  ).toString("base64");
  try {
    const results = await runProbe(
      parseOptions(["--once"]),
      async ({
        cdp,
        send,
        sessionId,
        waitFor,
        clickRecaptchaCheckbox,
        clickTurnstileCheckbox,
      }) => {
        cdp.on("Fetch.requestPaused", ({ requestId }) =>
          cdp.Fetch.fulfillRequest({
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html" }],
            body: anchor,
          })
        );
        await cdp.Fetch.enable({
          patterns: [
            { urlPattern: "https://www.google.com/recaptcha/*" },
            { urlPattern: "https://challenges.cloudflare.com/*" },
          ],
        });
        await send("Page.enable");
        const results: Record<string, { clicked: boolean; title: string }> = {};
        for (const path of Object.keys(pages)) {
          const loaded = pageLoaded(cdp, sessionId);
          await send("Page.navigate", {
            url: `http://127.0.0.1:${portOf(server)}${path}`,
          });
          await loaded;
          await waitFor(
            () => (window as unknown as { painted?: boolean }).painted,
            { intervalMs: 50 }
          );
          results[path] = await clickUntilLanded(
            path.startsWith("/recaptcha/")
              ? clickRecaptchaCheckbox
              : clickTurnstileCheckbox,
            waitFor
          );
        }
        return results;
      }
    );
    expect(results).toEqual({
      "/recaptcha/normal": { clicked: true, title: "clicked" },
      "/recaptcha/covered": { clicked: false, title: "" },
      "/recaptcha/compact": { clicked: false, title: "" },
      "/turnstile/widget": { clicked: true, title: "clicked" },
      "/turnstile/unmarked": { clicked: true, title: "clicked" },
      "/turnstile/covered": { clicked: false, title: "" },
    });
  } finally {
    await close(server);
  }
}, 30000);

test("holds a HUMAN Press & Hold button until the challenge completes", async () => {
  // The live challenge frame, as PX serves it: a wide role=button whose hold
  // timer draws the checkmark and announces completion; release after that
  // clears the challenge. Mouse events and the press timing go to the page.
  const frame = `<body style="margin:1px">
    <div role="button" aria-label="Press &amp; Hold Human Challenge" id="hold"
      style="width:260px;height:100px;border:2px solid">Press &amp; Hold
      <div id="checkmark"></div><span aria-live="assertive" id="live"></span></div>
    <script>
      const hold = document.getElementById("hold");
      let timer = 0, done = false;
      hold.addEventListener("mousedown", (e) => {
        parent.postMessage(["mousedown", e.isTrusted], "*");
        timer = setTimeout(() => {
          done = true;
          document.getElementById("checkmark").className = "draw";
          document.getElementById("live").textContent = "Human Challenge completed, please wait";
        }, 1500);
      });
      hold.addEventListener("mouseup", (e) => {
        parent.postMessage(["mouseup", e.isTrusted], "*");
        clearTimeout(timer);
        if (done) parent.postMessage(["cleared", true], "*");
      });
      addEventListener("mousemove", (e) => parent.postMessage(["mousemove", e.isTrusted], "*"));
    </script></body>`;
  const challenge = (visible: boolean) =>
    `<iframe title="Human verification challenge" src="/px-frame"
      style="${visible ? "" : "display:none;"}width:100%;height:102px;border:0"></iframe>`;
  // As on walmart.ca: the challenge sits in a shadow root, below the fold,
  // next to display:none decoys of itself.
  const page = (frames: string) => `
    <body><div style="height:3000px"></div><div id="px-captcha"></div>
    <script>
      const host = document.getElementById("px-captcha");
      host.attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(frames)};
      window.events = [];
      addEventListener("message", (e) => {
        if (!Array.isArray(e.data)) return;
        window.events.push(e.data);
        if (e.data[0] === "cleared") { host.remove(); document.title = "cleared"; }
      });
    </script></body>`;
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      req.url === "/px-frame"
        ? frame
        : req.url === "/challenge"
          ? page(challenge(false) + challenge(false) + challenge(true))
          : page(challenge(false) + challenge(false))
    );
  });
  try {
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ cdp, send, sessionId, evaluate, holdPressAndHoldButton }) => {
        const base = `http://127.0.0.1:${portOf(server)}`;
        await send("Page.enable");
        let loaded = pageLoaded(cdp, sessionId);
        await send("Page.navigate", { url: `${base}/challenge` });
        await loaded;
        const held = await holdPressAndHoldButton();
        const events = await evaluate(
          () => (window as unknown as { events: [string, boolean][] }).events
        );
        const title = await evaluate(() => document.title);
        loaded = pageLoaded(cdp, sessionId);
        await send("Page.navigate", { url: `${base}/decoys-only` });
        await loaded;
        const decoys = await holdPressAndHoldButton();
        return { held, events, title, decoys };
      }
    );
    expect(typeof result.held).toBe("object");
    const held = result.held as {
      heldMs: number;
      completed: boolean;
      cleared: boolean;
    };
    // Held until the frame's 1.5s timer was seen at the next poll, then
    // released well before the 12s cap.
    expect(held.heldMs).toBeGreaterThanOrEqual(1400);
    expect(held.heldMs).toBeLessThan(8000);
    expect(held.completed).toBe(true);
    expect(held.cleared).toBe(true);
    expect(result.title).toBe("cleared");
    const types = result.events.map(([type]) => type);
    expect(result.events.filter(([, trusted]) => !trusted)).toEqual([]);
    expect(types).toContain("mousedown");
    expect(types).toContain("mouseup");
    // The approach and the in-hold tremble both move the mouse.
    expect(types.filter((t) => t === "mousemove").length).toBeGreaterThan(2);
    expect(result.decoys).toBe(false);
  } finally {
    await close(server);
  }
}, 30000);

test("a launched Chrome downloads into its profile and closes mid-download at once", async () => {
  // A file still downloading when the probe ends, as a receipt link or an
  // export button leaves behind.
  const server = await serve((req, res) => {
    if (req.url !== "/file") return res.end("<title>Home</title>");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="smart-cdp-slow.pdf"'
    );
    const timer = setInterval(() => res.write(Buffer.alloc(1000)), 200);
    res.on("close", () => clearInterval(timer));
  });
  const profile = await mkdtemp(join(tmpdir(), "smart-cdp-downloads-"));
  const userDownloads = join(homedir(), "Downloads");
  const before = new Set(await readdir(userDownloads).catch(() => []));
  try {
    let ended = 0;
    const saved = await runProbe(
      parseOptions(["--once", "--profile", profile]),
      async ({ cdp, send }) => {
        const receiving = new Promise((resolve) =>
          cdp.on("Browser.downloadProgress", ({ receivedBytes }) => {
            if (receivedBytes > 0) resolve(receivedBytes);
          })
        );
        await send("Page.navigate", {
          url: `http://127.0.0.1:${portOf(server)}/file`,
        }).catch(() => {});
        await receiving;
        const files = await readdir(join(profile, "Downloads"));
        ended = Date.now();
        return files;
      }
    );
    // Without cancelling it first, Browser.close waits on Chrome's
    // "Download is in progress" prompt until the kill, about 8 seconds.
    expect(Date.now() - ended).toBeLessThan(3000);
    expect(saved.some((name) => name.endsWith(".crdownload"))).toBe(true);
    const added = (await readdir(userDownloads).catch(() => [])).filter(
      (name) =>
        !before.has(name) &&
        /smart-cdp-slow|\.crdownload$|^\.com\.google\.Chrome\./.test(name)
    );
    expect(added).toEqual([]);
  } finally {
    await close(server);
    await rm(profile, { recursive: true, force: true });
  }
}, 30000);

test('a "Leave site?" dialog cannot block navigation', async () => {
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      req.url === "/next"
        ? "<title>Next</title>"
        : `<title>Guarded</title><button style="position:fixed;inset:0">x</button>
           <script>addEventListener("beforeunload", e => { e.preventDefault(); e.returnValue = ""; });</script>`
    );
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ cdp, send, sessionId, evaluate, click }) => {
        let page = pageLoaded(cdp, sessionId);
        await send("Page.navigate", { url });
        await page;
        const opened: string[] = [];
        cdp.on(`Page.javascriptDialogOpening.${sessionId}`, ({ type }) =>
          opened.push(type)
        );
        await click("button");
        page = pageLoaded(cdp, sessionId);
        await send("Page.navigate", { url: `${url}/next` });
        await page;
        return { title: await evaluate(() => document.title), opened };
      }
    );
    expect(result).toEqual({ title: "Next", opened: ["beforeunload"] });
  } finally {
    await close(server);
  }
});

test("goto settles past SSE/beacons, workers and cross-origin iframes, supports wait: dom, snapshot returns clickable selectors, and click is event-driven", async () => {
  const streams: Set<ReturnType<typeof setInterval>> = new Set();
  const server = await serve((req, res) => {
    if (req.url === "/sse" || req.url === "/sse-fetch") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write("data: ok\n\n");
      const timer = setInterval(() => res.write("data: ping\n\n"), 500);
      streams.add(timer);
      req.on("close", () => {
        clearInterval(timer);
        streams.delete(timer);
      });
      return;
    }
    if (req.url === "/slow-fetch") {
      setTimeout(() => res.end("done"), 1500);
      return;
    }
    if (req.url === "/ping") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/worker.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end("0");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/streaming") {
      res.end(`<title>Live App</title><main><h1>Ready</h1>
        <button id="show-late">Show</button>
        <button style="display:none" id="hidden-btn">Hidden</button>
        <input type="radio" id="plan-pro" name="plan" style="display:none">
        <label for="plan-pro" style="display:inline-block;padding:8px">Pro Plan</label>
        <input name="q" placeholder="Search">
      </main><iframe src="http://localhost:${portOf(server)}/ping-frame"></iframe><script>
        new EventSource("/sse");
        fetch("/sse-fetch");
        navigator.sendBeacon("/ping", "x");
        new Worker("/worker.js");
        new SharedWorker("/worker.js");
        new Worker(URL.createObjectURL(new Blob(["0"])));
        document.getElementById("show-late").onclick = () => setTimeout(() => {
          const btn = document.createElement("button");
          btn.id = "late-btn";
          btn.textContent = "Late";
          btn.dataset.at = String(performance.now());
          btn.onclick = () => (document.title = "Late Clicked");
          document.body.append(btn);
        }, 300);
      </script>`);
      return;
    }
    res.end(`<title>Slow Fetch Page</title><h1>Parsed</h1>
      <script>fetch("/slow-fetch");</script>`);
  });
  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ goto, snapshot, click, waitFor, evaluate }) => {
        const t0 = Date.now();
        const streamPage = await goto(`${base}/streaming`);
        const streamMs = Date.now() - t0;

        const snap = await snapshot({ selector: "main" });
        const label = snap.elements.find((e) => e.text === "Pro Plan");
        if (label) await click(label.selector);
        const checkedAfter = await evaluate(
          () =>
            (document.getElementById("plan-pro") as HTMLInputElement).checked
        );

        // Trigger a late-rendering button and click it with a 5s poll interval:
        // only the event-driven watch can land it within ~1s.
        await click("#show-late");
        await click("#late-btn", { intervalMs: 5000, timeoutMs: 5000 });
        const clickLag = await evaluate(
          () =>
            performance.now() -
            Number(document.getElementById("late-btn")?.dataset.at)
        );
        const afterTitle = await evaluate(() => document.title);

        // waitFor timeout reports a page preview when no page error occurred.
        const previewErr = await waitFor(() => false, {
          timeoutMs: 250,
        }).catch(message);

        // Same-document hash goto resolves immediately.
        const tHash = Date.now();
        const hashPage = await goto(`${base}/streaming#part`, { wait: "dom" });
        const hashMs = Date.now() - tHash;

        // wait: "dom" does not wait for the 1500ms /slow-fetch.
        const tDom = Date.now();
        const domPage = await goto(`${base}/slow-page`, { wait: "dom" });
        const domMs = Date.now() - tDom;

        const badWait = await goto(`${base}/slow-page`, {
          wait: "bogus" as never,
        }).catch(message);

        return {
          streamPage,
          streamMs,
          snap,
          checkedAfter,
          clickLag,
          afterTitle,
          previewErr,
          hashPage,
          hashMs,
          domPage,
          domMs,
          badWait,
        };
      }
    );

    expect(result.streamPage).toMatchObject({ status: 200, settled: true });
    expect(result.streamMs).toBeLessThan(4000);
    expect(result.snap.title).toBe("Live App");
    expect(result.snap.elements.some((e) => e.text === "Hidden")).toBe(false);
    expect(result.snap.elements.some((e) => e.text === "Pro Plan")).toBe(true);
    expect(result.checkedAfter).toBe(true);
    expect(result.afterTitle).toBe("Late Clicked");
    expect(result.clickLag).toBeLessThan(1500);
    expect(result.previewErr).toMatch(/title="Late Clicked"/);
    expect(result.hashPage.settled).toBe(true);
    expect(result.hashMs).toBeLessThan(500);
    expect(result.domPage).toMatchObject({ status: 200, settled: true });
    expect(result.domMs).toBeLessThan(1000);
    expect(result.badWait).toMatch(/goto: unknown wait "bogus"/);

    // Static import in stdin gives an actionable message instead of a cryptic SyntaxError.
    const badImport = await cli('import fs from "node:fs"; return 1;', [
      "--once",
    ]);
    expect(badImport.status).toBe(1);
    expect(badImport.stderr).toMatch(
      /static `import` statements are not allowed/
    );
  } finally {
    for (const timer of streams) clearInterval(timer);
    await close(server);
  }
}, 30000);

test("withTab runs parallel background tabs, waitForResponse and captureResponses capture API calls, a long goto timeout keeps the settle cap, fill replaces input with trusted chords, and maxInFlight settles past a long-poll", async () => {
  const server = await serve((req, res) => {
    if (req.url === "/hang") return;
    if (req.url === "/api/graphql") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "*");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "OPTIONS") res.statusCode = 204;
      return void res.end(req.method === "OPTIONS" ? "" : '{"cart":1}');
    }
    if (req.url === "/api/blocked") {
      res.statusCode = 403;
      return void res.end("denied");
    }
    if (req.url === "/api/items") {
      res.setHeader("Content-Type", "application/json");
      setTimeout(
        () => res.end(JSON.stringify({ items: ["a", "b"], count: 2 })),
        150
      );
      return;
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url?.startsWith("/tab/")) {
      const id = req.url.slice(5);
      res.end(`<title>Tab ${id}</title><p id="val">${id}</p>`);
      return;
    }
    res.end(`<title>Hub</title>
      <input id="search" value="stale query">
      <button id="load-api">Load</button>
      <button id="load-cross">Load cross-origin</button>
      <script>
        window.untrusted = 0;
        for (const t of ["keydown", "input", "mousedown", "click"])
          addEventListener(t, (e) => { if (!e.isTrusted) window.untrusted++; }, true);
        fetch("/hang");
        document.getElementById("load-api").onclick = () => fetch("/api/items");
        document.getElementById("load-cross").onclick = () => {
          const other = "http://localhost:" + location.port;
          fetch(other + "/api/graphql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: '{"operationName":"Cart"}',
          });
          fetch(other + "/api/blocked");
        };
      </script>`);
  });
  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({
        cdp,
        goto,
        settle,
        waitForResponse,
        captureResponses,
        click,
        fill,
        withTab,
        evaluate,
      }) => {
        const beforeTargets = (
          await cdp.Target.getTargets()
        ).targetInfos.filter((t) => t.type === "page").length;

        // A page that never goes quiet costs the settle cap, not all of a
        // timeoutMs meant for a slow navigation.
        const neverQuiet = withTab(async (tab) => {
          const began = Date.now();
          const { settled } = await tab.goto(`${base}/`, { timeoutMs: 25000 });
          return { settled, ms: Date.now() - began };
        });

        // maxInFlight: 1 settles past the 1 hanging /hang request; default 0 does not.
        const t0 = Date.now();
        const page = await goto(`${base}/`, { maxInFlight: 1 });
        const settleWithAllowanceMs = Date.now() - t0;
        const strictSettled = await settle({ timeoutMs: 400 });

        // waitForResponse captures the JSON response triggered by a click.
        const responses = captureResponses(/\/api\//g);
        const apiPending = waitForResponse("/api/items");
        await click("#load-api");
        const api = await apiPending;
        const apiTimeout = await waitForResponse("/never-called", {
          timeoutMs: 200,
        }).catch(message);

        // A cross-origin POST answers with its own body, not its preflight's.
        const crossPending = waitForResponse("/api/graphql");
        await click("#load-cross");
        const cross = await crossPending;
        await settle({ maxInFlight: 1 });
        const captured = await responses();

        // fill replaces existing input text via trusted Meta+a + Backspace + type.
        await fill("#search", "fresh", { fast: true });
        const afterFast = await evaluate(
          () => document.querySelector<HTMLInputElement>("#search")?.value
        );
        await fill("#search", "typed");
        const afterTyped = await evaluate(() => ({
          value: document.querySelector<HTMLInputElement>("#search")?.value,
          untrusted: (window as unknown as { untrusted: number }).untrusted,
        }));

        // withTab fans out 3 background tabs in parallel and closes them in finally.
        const tabs = await Promise.all(
          ["one", "two", "three"].map((id) =>
            withTab(async (tab) => {
              await tab.goto(`${base}/tab/${id}`, { wait: "dom" });
              return await tab.evaluate(() => ({
                title: document.title,
                val: document.getElementById("val")?.textContent,
              }));
            })
          )
        );
        const quiet = await neverQuiet;
        const afterTargets = (await cdp.Target.getTargets()).targetInfos.filter(
          (t) => t.type === "page"
        ).length;

        return {
          beforeTargets,
          afterTargets,
          page,
          settleWithAllowanceMs,
          strictSettled,
          api: { status: api.status, json: api.json },
          apiTimeout,
          cross,
          captured,
          quiet,
          afterFast,
          afterTyped,
          tabs,
        };
      }
    );

    expect(result.page).toMatchObject({ status: 200, settled: true });
    expect(result.settleWithAllowanceMs).toBeLessThan(4000);
    expect(result.strictSettled).toBe(false);
    expect(result.api).toEqual({
      status: 200,
      json: { items: ["a", "b"], count: 2 },
    });
    expect(result.apiTimeout).toMatch(
      /waitForResponse timed out after 200ms waiting for "\/never-called"/
    );
    expect(result.cross).toMatchObject({
      status: 200,
      method: "POST",
      postData: '{"operationName":"Cart"}',
      json: { cart: 1 },
    });
    expect(
      result.captured
        .map(({ url, method, status, json, error }) => ({
          path: new URL(url).pathname,
          method,
          status,
          json,
          error,
        }))
        .sort((a, b) => a.path.localeCompare(b.path))
    ).toEqual([
      {
        path: "/api/blocked",
        method: "GET",
        status: 403,
        json: undefined,
        error: expect.stringMatching(/^HTTP 403, CORS: .*net::ERR_FAILED$/),
      },
      {
        path: "/api/graphql",
        method: "POST",
        status: 200,
        json: { cart: 1 },
        error: undefined,
      },
      {
        path: "/api/items",
        method: "GET",
        status: 200,
        json: { items: ["a", "b"], count: 2 },
        error: undefined,
      },
    ]);
    expect(result.quiet.settled).toBe(false);
    expect(result.quiet.ms).toBeLessThan(15000);
    expect(result.afterFast).toBe("fresh");
    expect(result.afterTyped).toEqual({ value: "typed", untrusted: 0 });
    expect(result.tabs).toEqual([
      { title: "Tab one", val: "one" },
      { title: "Tab two", val: "two" },
      { title: "Tab three", val: "three" },
    ]);
    expect(result.afterTargets).toBe(result.beforeTargets);
  } finally {
    await close(server);
  }
}, 30000);

test("snapshot and timeout previews strip script/style/noscript, scroll() works on smooth-scroll background tabs, click skips hidden duplicates, and timeouts close leaked withTab tabs", async () => {
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <style>html { scroll-behavior: smooth; } .hidden-cls { display: none; }</style>
      <title>Clean Text</title>
      <body>
        <noscript><iframe title="gtag-noscript"></iframe>NO_SCRIPT_LEAK</noscript>
        <style>#inline-css { color: red; }</style>
        <script>window.__noise = "SCRIPT_LEAK";</script>
        <p class="hidden-cls">DISPLAY_NONE_LEAK</p>
        <p hidden>HIDDEN_ATTR_LEAK</p>
        <h1>Visible Heading</h1>
        <button id="hid" class="dup" hidden>Sizing chart</button>
        <button id="vis" class="dup" onclick="document.title='Clicked Visible'">Sizing chart</button>
        <div id="box" style="height:100px;overflow:auto"><div style="height:600px">Inner</div></div>
        <div style="height:4000px">Tall content</div>
      </body>`);
  });
  const sid = `leak-check-${process.pid}`;
  try {
    const url = `http://127.0.0.1:${portOf(server)}/`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ withTab, goto, click, evaluate }) => {
        // Background tab with scroll-behavior: smooth + noscript/style/script tags.
        const bg = await withTab(async (tab) => {
          await tab.goto(url, { wait: "dom" });
          const raf = await tab.evaluate(
            () =>
              new Promise<{ fired: boolean; vis: string }>((resolve) => {
                let done = false;
                requestAnimationFrame(() => {
                  done = true;
                  resolve({ fired: true, vis: document.visibilityState });
                });
                setTimeout(() => {
                  if (!done)
                    resolve({ fired: false, vis: document.visibilityState });
                }, 1000);
              })
          );
          const snap = await tab.snapshot();
          const s1 = await tab.scroll(1200);
          const sBottom = await tab.scroll("bottom");
          const sTop = await tab.scroll("top");
          const sBox = await tab.scroll({ selector: "#box", y: 200 });
          const previewErr = await tab
            .waitFor(() => false, { timeoutMs: 200 })
            .catch(message);
          return { raf, snap, s1, sBottom, sTop, sBox, previewErr };
        });

        await goto(url, { wait: "dom" });
        // CSS selector click skips the hidden first `.dup` and clicks the visible second one.
        await click("button.dup");
        const titleAfterDupClick = await evaluate(() => document.title);
        // Custom finder returning a hidden element names it in the error.
        const hiddenErr = await click(() => document.getElementById("hid"), {
          timeoutMs: 250,
        }).catch(message);

        return { bg, titleAfterDupClick, hiddenErr };
      }
    );

    for (const leak of [
      "gtag-noscript",
      "NO_SCRIPT_LEAK",
      "#inline-css",
      "SCRIPT_LEAK",
      "DISPLAY_NONE_LEAK",
      "HIDDEN_ATTR_LEAK",
    ]) {
      expect(result.bg.snap.text).not.toContain(leak);
      expect(result.bg.previewErr).not.toContain(leak);
    }
    expect(result.bg.raf).toEqual({ fired: true, vis: "visible" });
    expect(result.bg.snap.text).toContain("Visible Heading");
    expect(result.bg.previewErr).toContain("Visible Heading");
    expect(result.bg.s1.y).toBeGreaterThanOrEqual(1000);
    expect(result.bg.sBottom.atBottom).toBe(true);
    expect(result.bg.sTop.y).toBe(0);
    expect(result.bg.sBox.y).toBeGreaterThan(0);
    expect(result.titleAfterDupClick).toBe("Clicked Visible");
    expect(result.hiddenErr).toMatch(
      /matched <button#hid\[hidden\]> with no size/
    );

    // A probe that times out while withTab tabs are open closes them in cleanup().
    const timedOut = await cli(
      `await Promise.all([1, 2].map(() => withTab(async (t) => {
        await t.goto(${JSON.stringify(url)}, { wait: "dom" });
        await new Promise(() => {});
      })));`,
      ["--session", sid, "--timeout-ms", "2000"]
    );
    expect(timedOut.status).toBe(1);
    const remaining = await cli(
      `return (await cdp.Target.getTargets()).targetInfos.filter(t => t.type === "page").length;`,
      ["--session", sid, "--release"]
    );
    expect(remaining.status, remaining.stderr).toBe(0);
    expect(JSON.parse(remaining.stdout)).toBe(1);

    // Node-side DOM ReferenceError gets a clear evaluate() hint.
    const refErr = await cli("return document.title;", ["--once"]);
    expect(refErr.status).toBe(1);
    expect(refErr.stderr).toMatch(/wrap DOM access in evaluate/);
  } finally {
    if (await exists(sessionStatePath(sid)))
      await cli("", ["--end-session", sid]);
    await close(server);
  }
}, 30000);

test("session-grounded fixes: SVG styles, inline text spacing, sticky-footer click, main controls hint, redirect/CORS waitForResponse, on(), and human input", async () => {
  const corsServer = await serve((_req, res) => {
    // 403 with no Access-Control-Allow-Origin triggers CORS failure without responseReceived.
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("blocked");
  });
  const corsUrl = `http://127.0.0.1:${portOf(corsServer)}/accounts.login`;
  const server = await serve((req, res) => {
    if (req.url === "/submit-redirect") {
      res.writeHead(302, { Location: "/done" });
      res.end();
      return;
    }
    if (req.url === "/done") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        "<!doctype html><title>Done</title><body><p>Submitted</p></body>"
      );
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <style>
        body { margin: 0; }
        header { height: 40px; }
        #sticky-footer { position: fixed; bottom: 0; left: 0; right: 0; height: 90px; background: rgba(0,0,0,0.5); z-index: 10; }
      </style>
      <title>Session Fixes</title>
      <body>
        <header>
          <a href="#nav1">Top Nav 1</a>
          <a href="#nav2">Top Nav 2</a>
        </header>
        <svg viewBox="0 0 10 10"><style>.st1{fill:#2e2a25}</style><rect width="10" height="10"/></svg>
        <main>
          <p><span>Dec 13, 2026</span><span>, 4:30 PM</span></p>
          <p><a href="#g">100% Buyer Guarantee</a>. <span>$</span><span>97</span> <span>Hello</span> <span>world</span></p>
          <input id="login" type="text" placeholder="Username" />
          <button id="human-btn" onclick="window.__humanClicked = true">Sign in</button>
          <form id="redir-form" method="POST" action="/submit-redirect">
            <button id="redir-btn" type="submit">Send</button>
          </form>
          <div style="height: 2000px"></div>
          <button id="sticky-target" onclick="window.__stickyClicked = true">Sticky Submit</button>
          <div style="height: 600px"></div>
        </main>
        <div id="sticky-footer">Footer bar</div>
        <script>
          window.__moves = 0;
          addEventListener("mousemove", () => { window.__moves++; });
          window.__corsFail = () => fetch(${JSON.stringify(corsUrl)}, { method: "POST" }).catch(() => {});
        </script>
      </body>`);
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}/`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({
        goto,
        snapshot,
        waitFor,
        waitForResponse,
        click,
        fill,
        on,
        sleep,
        evaluate,
      }) => {
        const tSleep = Date.now();
        await sleep(35);
        const sleepMs = Date.now() - tSleep;
        const badSleep = await sleep(-1).catch(message);
        const seenUrls: string[] = [];
        const off = on("Network.responseReceived", ({ response }) => {
          seenUrls.push(response.url);
        });
        await goto(url, { wait: "dom" });
        const snap = await snapshot();
        const previewErr = await waitFor(() => false, {
          timeoutMs: 200,
        }).catch(message);

        // Missing click hint reports <main> controls, not header nav links.
        const missingErr = await click("#does-not-exist", {
          timeoutMs: 250,
        }).catch(message);

        // Position sticky-target right behind the fixed footer inside the viewport;
        // click() should re-center it and land on the first try.
        await evaluate(() => {
          const btn = document.getElementById("sticky-target");
          if (!btn) return;
          const top =
            btn.getBoundingClientRect().top +
            window.scrollY -
            (innerHeight - 35);
          window.scrollTo({ top, behavior: "instant" });
        });
        await click("#sticky-target", { timeoutMs: 2000 });
        const stickyClicked = await evaluate(() =>
          Boolean(Reflect.get(window, "__stickyClicked"))
        );

        // Human-paced fill + click dispatches a multi-step curved pointer path.
        await fill("#login", "ab", { human: true });
        await click("#human-btn", { human: true });
        const human = await evaluate(() => ({
          val: (document.getElementById("login") as HTMLInputElement).value,
          clicked: Boolean(Reflect.get(window, "__humanClicked")),
          moves: Number(Reflect.get(window, "__moves")),
        }));
        const badCombo = await fill("#login", "x", {
          fast: true,
          human: true,
        }).catch(message);

        // CORS-blocked 403 rejects waitForResponse immediately with HTTP 403.
        const tCors = Date.now();
        const corsWait = waitForResponse(/accounts\.login/, {
          timeoutMs: 10000,
        }).catch(message);
        await evaluate(() =>
          (Reflect.get(window, "__corsFail") as () => Promise<void>)()
        );
        const corsErr = await corsWait;
        const corsMs = Date.now() - tCors;

        // 302 form submission resolves waitForResponse immediately.
        const tRedir = Date.now();
        const redirWait = waitForResponse(/submit-redirect/, {
          timeoutMs: 10000,
        });
        await click("#redir-btn");
        const redir = await redirWait;
        const redirMs = Date.now() - tRedir;
        off();

        return {
          snap,
          previewErr,
          missingErr,
          stickyClicked,
          human,
          badCombo,
          corsErr,
          corsMs,
          redir,
          redirMs,
          seenUrls,
          sleepMs,
          badSleep,
        };
      }
    );

    // SVG <style> stripped from both snapshot and waitFor preview.
    expect(result.snap.text).not.toContain(".st1");
    expect(result.previewErr).not.toContain(".st1");
    // Inline spans and punctuation keep exact spacing without phantom spaces.
    expect(result.snap.text).toContain("Dec 13, 2026, 4:30 PM");
    expect(result.snap.text).toContain("100% Buyer Guarantee. $97 Hello world");
    // Missing-click hint prefers <main> controls over <header> links.
    expect(result.missingErr).toContain("#login");
    expect(result.missingErr).not.toContain("Top Nav 1");
    // Sticky-footer covered button was auto-centered and clicked.
    expect(result.stickyClicked).toBe(true);
    // Human-paced input moved along a multi-step path and typed cleanly.
    expect(result.human.val).toBe("ab");
    expect(result.human.clicked).toBe(true);
    expect(result.human.moves).toBeGreaterThanOrEqual(14);
    expect(result.badCombo).toMatch(/fast and human cannot both be set/);
    // CORS-blocked 403 failed fast with HTTP 403 instead of timing out.
    expect(result.corsErr).toMatch(/HTTP 403/);
    expect(result.corsMs).toBeLessThan(3000);
    // 302 redirect resolved immediately with status 302.
    expect(result.redir.status).toBe(302);
    expect(result.redirMs).toBeLessThan(3000);
    // on() received page-scoped events; sleep() pauses and rejects invalid ms.
    expect(result.seenUrls.some((u) => u === url)).toBe(true);
    expect(result.sleepMs).toBeGreaterThanOrEqual(25);
    expect(result.badSleep).toMatch(/non-negative timer-safe number/);

    // An abandoned waitForResponse when click fails produces no unhandled-rejection noise.
    const abandoned = await cli(
      `await goto(${JSON.stringify(url)}, { wait: "dom" });
       const pending = waitForResponse(/never-happens/, { timeoutMs: 10000 });
       await click("#does-not-exist", { timeoutMs: 200 });
       return await pending;`,
      ["--once"]
    );
    expect(abandoned.status).toBe(1);
    expect(abandoned.stderr).not.toContain("Unhandled rejection");
  } finally {
    await close(server);
    await close(corsServer);
  }
}, 30000);

test("label-covered inputs, fast-fail page errors, overlay control hints, fn guards, and clean waitFor shutdown", async () => {
  const server = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <style>
        body { margin: 0; font-family: sans-serif; }
        .field { position: relative; width: 220px; height: 36px; margin: 16px; }
        .field input { position: absolute; inset: 0; width: 100%; height: 100%; }
        .field label.ph { position: absolute; inset: 0; z-index: 2; display: flex; align-items: center; padding-left: 8px; }
        .chk-wrap { position: relative; display: inline-block; width: 160px; height: 32px; margin: 16px; }
        .chk-wrap input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; }
        .chk-wrap span { position: absolute; inset: 0; z-index: 2; background: #eee; }
        .blocked-wrap { position: relative; width: 160px; height: 32px; margin: 16px; }
        .blocked-wrap button { position: absolute; inset: 0; width: 100%; height: 100%; }
        .blocked-wrap #real-blocker { position: absolute; inset: 0; z-index: 2; background: rgba(0,0,0,0.4); }
      </style>
      <title>Transcript Fixes</title>
      <body>
        <main>
          <div class="field">
            <input id="user" name="UserName" type="text" />
            <label class="ph" for="user"><span>Username</span></label>
          </div>
          <label class="chk-wrap">
            <input id="agree" type="checkbox" />
            <span>I agree</span>
          </label>
          <div class="blocked-wrap">
            <button id="blocked-btn">Blocked</button>
            <div id="real-blocker"></div>
          </div>
          <button id="main-btn">Main Button</button>
        </main>
        <div role="dialog" style="display:none"><button id="hidden-dlg-btn">Hidden Dialog</button></div>
        <div role="menu" style="position:fixed;right:20px;top:20px;width:160px;background:#fff;border:1px solid #ccc">
          <div role="menuitem" id="menu-delete">Delete item</div>
        </div>
        <script>
          setTimeout(() => {
            const p = document.createElement("p");
            p.id = "delayed";
            p.textContent = "ready-later";
            document.body.appendChild(p);
          }, 180);
        </script>
      </body>`);
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}/`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ goto, click, fill, waitFor, evaluate }) => {
        await goto(url, { wait: "dom" });
        // Input covered by its associated <label for="..."> (floating placeholder).
        await fill("#user", "ada", { fast: true });
        const userVal = await evaluate(
          () => (document.getElementById("user") as HTMLInputElement).value
        );
        // Checkbox covered by a wrapping <label> + <span>.
        await click("#agree");
        const agreed = await evaluate(
          () => (document.getElementById("agree") as HTMLInputElement).checked
        );
        // Unrelated overlay still blocks click.
        const blockedErr = await click("#blocked-btn", {
          timeoutMs: 400,
        }).catch(message);
        // Invalid CSS selector fast-fails on SyntaxError instead of waiting timeoutMs.
        const tSyn = Date.now();
        const synErr = await click("#_tt$mdb", { timeoutMs: 8000 }).catch(
          message
        );
        const synMs = Date.now() - tSyn;
        // ReferenceError in waitFor fast-fails instead of waiting timeoutMs.
        const tRef = Date.now();
        const refErr = await waitFor(
          (() => {
            // @ts-expect-error intentionally unbound in page
            return missingProbeVar;
          }) as () => unknown,
          { timeoutMs: 8000 }
        ).catch(message);
        const refMs = Date.now() - tRef;
        // Transient TypeError (null deref before element mounts) still retries and succeeds.
        const delayedText = await waitFor(
          () => (document.getElementById("delayed") as HTMLElement).textContent,
          { timeoutMs: 3000 }
        );
        // Missing-click hint prefers visible portaled menu over hidden dialog and <main>.
        const portalHint = await click("#no-such-item", {
          timeoutMs: 300,
        }).catch(message);
        // Non-function guards fail immediately with a clear TypeError.
        const evalStrErr = await evaluate("location.href" as never).catch(
          message
        );
        const waitStrErr = await waitFor("true" as never).catch(message);
        return {
          userVal,
          agreed,
          blockedErr,
          synErr,
          synMs,
          refErr,
          refMs,
          delayedText,
          portalHint,
          evalStrErr,
          waitStrErr,
        };
      }
    );

    expect(result.userVal).toBe("ada");
    expect(result.agreed).toBe(true);
    expect(result.blockedErr).toContain("covered by <div#real-blocker>");
    expect(result.synErr).toMatch(/SyntaxError.*CSS\.escape/);
    expect(result.synMs).toBeLessThan(2000);
    expect(result.refErr).toMatch(/ReferenceError.*\{ args: \[\.\.\.\] \}/);
    expect(result.refMs).toBeLessThan(2000);
    expect(result.delayedText).toBe("ready-later");
    expect(result.portalHint).toContain("#menu-delete");
    expect(result.portalHint).not.toContain("#main-btn");
    expect(result.portalHint).not.toContain("#hidden-dlg-btn");
    expect(result.evalStrErr).toMatch(/evaluate expects a function/);
    expect(result.waitStrErr).toMatch(/waitFor expects a function/);

    // Returning immediately after waitFor drains its racing poll with no shutdown warning.
    const clean = await cli(
      `await goto(${JSON.stringify(url)}, { wait: "dom" });
       return await waitFor(() => document.getElementById("delayed")?.textContent);`,
      ["--once"]
    );
    expect(clean.status, clean.stderr).toBe(0);
    expect(JSON.parse(clean.stdout)).toBe("ready-later");
    expect(clean.stderr).not.toContain("Unanswered CDP commands at shutdown");
  } finally {
    await close(server);
  }
}, 30000);

test("transcript-grounded helpers: click({x,y}), same-origin iframe click, covered text, setViewport, captureErrors, iframe preview, --eval, and page hint", async () => {
  const server = await serve((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/frame") {
      return res.end(
        `<button id="in-frame" style="position:absolute;left:20px;top:20px;width:120px;height:40px" onclick="window.parent.__frameClicked = event.isTrusted">Frame Button</button>`
      );
    }
    res.end(`<title>Helpers Fixture</title>
      <button id="coord-btn" style="position:absolute;left:30px;top:30px;width:100px;height:40px" onclick="window.__coordClicked = event.isTrusted">Coord</button>
      <button id="blocked-btn" style="position:absolute;left:30px;top:100px;width:140px;height:40px">Behind</button>
      <div class="paywall" style="position:absolute;left:20px;top:95px;width:180px;height:55px;background:#fff">Upgrade to continue</div>
      <iframe id="child" src="/frame" style="position:absolute;left:40px;top:180px;width:240px;height:120px;border:0"></iframe>
      <script>
        window.__coordClicked = false;
        window.__frameClicked = false;
        window.triggerErrors = () => {
          console.error("boom-error");
          console.warn("soft-warn");
          setTimeout(() => { throw new Error("uncaught-kaboom"); }, 10);
        };
      </script>`);
  });
  try {
    const url = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({
        goto,
        evaluate,
        waitFor,
        click,
        setViewport,
        captureErrors,
        sleep,
      }) => {
        const message = (e: unknown) => (e as Error).message;
        const errors = await captureErrors({ warnings: true });
        await setViewport(900, 620, { deviceScaleFactor: 2 });
        await goto(url);
        const vp1 = await evaluate(() => ({
          w: innerWidth,
          h: innerHeight,
          dpr: devicePixelRatio,
        }));
        await setViewport({ width: 1120, height: 700 });
        const vp2 = await evaluate(() => ({
          w: innerWidth,
          h: innerHeight,
        }));

        // Coordinate click with trusted input.
        const coordRect = await evaluate(() => {
          const el = document.getElementById("coord-btn");
          if (!el) throw new Error("missing #coord-btn");
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        await click(coordRect);

        // Same-origin iframe click through a finder returning a cross-realm Element.
        await click(() => {
          const f = document.getElementById(
            "child"
          ) as HTMLIFrameElement | null;
          return f?.contentDocument?.getElementById("in-frame") ?? null;
        });

        // Covered element error reports the overlay's visible text too.
        const coveredErr = await click("#blocked-btn", {
          timeoutMs: 300,
        }).catch(message);

        // Wait timeout preview includes iframe count when iframes are present.
        const iframeTimeoutErr = await waitFor(() => false, {
          timeoutMs: 250,
        }).catch(message);

        // Capture console.error, console.warn, and uncaught exception.
        await evaluate(() => {
          (window as unknown as { triggerErrors: () => void }).triggerErrors();
        });
        await sleep(80);

        const clicked = await evaluate(() => ({
          coord: (window as unknown as { __coordClicked: boolean })
            .__coordClicked,
          frame: (window as unknown as { __frameClicked: boolean })
            .__frameClicked,
        }));

        return { vp1, vp2, clicked, coveredErr, iframeTimeoutErr, errors };
      }
    );

    expect(result.vp1).toEqual({ w: 900, h: 620, dpr: 2 });
    expect(result.vp2).toEqual({ w: 1120, h: 700 });
    expect(result.clicked).toEqual({ coord: true, frame: true });
    expect(result.coveredErr).toContain(
      'covered by <div.paywall> "Upgrade to continue"'
    );
    expect(result.iframeTimeoutErr).toContain("iframes=1");
    expect(result.errors.some((e) => e.includes("boom-error"))).toBe(true);
    expect(result.errors.some((e) => e.includes("[warn] soft-warn"))).toBe(
      true
    );
    expect(result.errors.some((e) => e.includes("uncaught-kaboom"))).toBe(true);

    // CLI -e/--eval, option conflicts, long positional truncation, and `page` hint.
    expect(() =>
      parseOptions(["--file", "a.ts", "--eval", "return 1;"])
    ).toThrow(/Choose either --file or --eval/);
    expect(() => parseOptions(["--once", "x".repeat(300)])).toThrow(
      /…'.*--eval \(-e\)/
    );

    const [evalRun, pageHint] = await Promise.all([
      cli("", ["--once", "-e", "return 40 + 2;"]),
      cli("await page.goto('about:blank');", ["--once"]),
    ]);
    expect(evalRun.status, evalRun.stderr).toBe(0);
    expect(JSON.parse(evalRun.stdout)).toBe(42);
    expect(pageHint.status).toBe(1);
    expect(pageHint.stderr).toContain("there is no `page` object");
  } finally {
    await close(server);
  }
}, 30000);

test("snapshot roles/selectors/iframes, click({text}), download(), and nested sandboxed srcdoc OOPIF recipe", async () => {
  const binaryPayload = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff]);
  const server = await serve((req, res) => {
    if (req.url === "/set-cookie") {
      res.setHeader("Set-Cookie", "sid=secret-42; Path=/");
      res.setHeader("Content-Type", "text/html");
      return res.end("ok");
    }
    if (req.url === "/private.pdf") {
      if (!req.headers.cookie?.includes("sid=secret-42")) {
        res.statusCode = 403;
        return res.end("forbidden");
      }
      res.setHeader("Content-Type", "application/pdf");
      return res.end(binaryPayload);
    }
    if (req.url === "/missing") {
      res.statusCode = 404;
      return res.end("nope");
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/child") {
      return res.end(
        `<button style="width:140px;height:36px" onclick="window.parent.__clicks.push('frame:' + event.isTrusted)">Frame Action</button>`
      );
    }
    if (req.url === "/nested-srcdoc") {
      const inner = `<!doctype html><body><div id="out"></div><script>document.getElementById('out').textContent='sandboxed-hydrated-content';</script></body>`;
      return res.end(
        `<iframe sandbox="allow-scripts" srcdoc="${inner.replace(/"/g, "&quot;")}" style="width:300px;height:100px"></iframe>`
      );
    }
    if (req.url === "/plain") {
      return res.end("<title>Plain</title><p>No iframes here</p>");
    }
    res.end(`<title>Snapshot & Click Fixture</title>
      <script>window.__clicks = [];</script>
      <button id="base-ui-_r_f_" aria-label="Song version" onclick="window.__clicks.push('ver')">v3</button>
      <button id="radix-42" onclick="window.__clicks.push('gen')">Only Generated ID</button>
      <button onclick="window.__clicks.push('long')">Core Chords in Sheet</button>
      <button onclick="window.__clicks.push('exact')">Sheet</button>
      <div role="slider" aria-label="Scrubber" style="width:200px;height:20px">0:00</div>
      <div role="treeitem" style="width:120px;height:20px">Workspace</div>
      <div role="menu">
        <div role="menuitemradio" aria-checked="true" onclick="window.__clicks.push('r1')">v3 latest</div>
        <div role="menuitemradio" aria-checked="false" onclick="window.__clicks.push('r2')">v1 old</div>
        <div role="menuitemcheckbox" aria-checked="true">Autoplay</div>
        <div role="menuitem" onclick="window.__clicks.push('del')">Delete item</div>
      </div>
      <iframe title="Child Frame" src="/child" style="width:220px;height:80px;border:0"></iframe>`);
  });
  const tmpDir = await mkdtemp(join(tmpdir(), "smart-cdp-dl-"));
  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const dlPath = join(tmpDir, "nested", "file.pdf");
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({
        goto,
        snapshot,
        click,
        download,
        evaluate,
        cdp,
        sessionId,
        sleep,
      }) => {
        const message = (e: unknown) => (e as Error).message;

        // 1. Plain page omits iframes property.
        await goto(`${base}/plain`);
        const plainSnap = await snapshot();

        // 2. Snapshot ARIA roles, semantic selector priority over generated IDs, and iframe summary.
        await goto(base);
        const snap = await snapshot();

        // 3. click({ text }) exact-first preference, scoped regex, and same-origin iframe click.
        await click({ text: "Sheet" });
        await click({ text: /delete/i, selector: "[role=menuitem]" });
        await click({ text: "Frame Action" });
        const clicks = await evaluate(
          () => (window as unknown as { __clicks: string[] }).__clicks
        );

        // 4. click(fn) timeout reports a snippet of fn AND menuitemradio appears in visible controls.
        const fnTimeoutErr = await click(
          () => document.querySelector("#never-appears-xyz"),
          { timeoutMs: 250 }
        ).catch(message);

        // 5. download() streams authenticated binary bytes using page cookies and errors on 404.
        await goto(`${base}/set-cookie`);
        const dl = await download("/private.pdf", dlPath);
        const dl404 = await download(
          `${base}/missing`,
          join(tmpDir, "404.bin")
        ).catch(message);

        // 6. Nested sandbox="allow-scripts" srcdoc iframe reachable via recursive Target.setAutoAttach.
        const frames = new Map<string, string>();
        const attachChildren = (sid: string) =>
          cdp
            .send(
              "Target.setAutoAttach",
              {
                autoAttach: true,
                flatten: true,
                waitForDebuggerOnStart: false,
              },
              sid
            )
            .catch(() => {});
        const onAttach = ({
          sessionId: sid,
          targetInfo,
        }: {
          sessionId: string;
          targetInfo: { type: string; url: string };
        }) => {
          if (targetInfo.type !== "iframe") return;
          frames.set(sid, targetInfo.url);
          void attachChildren(sid);
        };
        const onDetach = ({ sessionId: sid }: { sessionId: string }) =>
          frames.delete(sid);
        cdp.on("Target.attachedToTarget", onAttach);
        cdp.on("Target.detachedFromTarget", onDetach);
        await attachChildren(sessionId);
        await goto(`${base}/nested-srcdoc`);
        await sleep(300);
        const frameTexts: string[] = [];
        for (const sid of frames.keys()) {
          const r = (await cdp
            .send(
              "Runtime.evaluate",
              {
                expression: "document.body?.innerText ?? ''",
                returnByValue: true,
              },
              sid
            )
            .catch(() => null)) as { result?: { value?: string } } | null;
          if (r?.result?.value) frameTexts.push(r.result.value);
        }
        cdp.off("Target.attachedToTarget", onAttach);
        cdp.off("Target.detachedFromTarget", onDetach);

        return { plainSnap, snap, clicks, fnTimeoutErr, dl, dl404, frameTexts };
      }
    );

    expect(result.plainSnap.iframes).toBeUndefined();
    expect(result.snap.iframes).toEqual([
      { src: "/child", title: "Child Frame", sameOrigin: true },
    ]);
    const verBtn = result.snap.elements.find((e) => e.text === "Song version");
    expect(verBtn?.selector).toBe('button[aria-label="Song version"]');
    const genBtn = result.snap.elements.find(
      (e) => e.text === "Only Generated ID"
    );
    expect(genBtn?.selector).toBe("#radix-42");
    const radio1 = result.snap.elements.find(
      (e) => e.role === "menuitemradio" && e.text === "v3 latest"
    );
    const radio2 = result.snap.elements.find(
      (e) => e.role === "menuitemradio" && e.text === "v1 old"
    );
    expect(radio1?.checked).toBe(true);
    expect(radio2?.checked).toBe(false);
    expect(
      result.snap.elements.some((e) => e.role === "menuitemcheckbox")
    ).toBe(true);
    expect(result.snap.elements.some((e) => e.role === "slider")).toBe(true);
    expect(result.snap.elements.some((e) => e.role === "treeitem")).toBe(true);

    expect(result.clicks).toEqual(["exact", "del", "frame:true"]);
    expect(result.fnTimeoutErr).toContain("#never-appears-xyz");
    expect(result.fnTimeoutErr).toContain("v3 latest");

    expect(result.dl.status).toBe(200);
    expect(result.dl.bytes).toBe(binaryPayload.length);
    expect(Buffer.from(await Bun.file(result.dl.path).arrayBuffer())).toEqual(
      binaryPayload
    );
    expect(result.dl404).toContain("HTTP 404");

    expect(result.frameTexts).toContain("sandboxed-hydrated-content");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await close(server);
  }
}, 30000);

test("audit improvements: goto Page.navigate timeout, click({text}) cursor:pointer fallback, hover, setViewport(null), captureErrors({network}), tab.sleep, select snapshot, --list-profiles, and browser-level cdp hint", async () => {
  expect(parseOptions(["--list-profiles"])["list-profiles"]).toBe(true);
  expect(() => parseOptions(["--list-profiles", "--personal"])).toThrow(
    /--list-profiles takes no other options/
  );

  const pendingResponses: import("node:http").ServerResponse[] = [];
  const server = await serve((req, res) => {
    if (req.url === "/hang") {
      pendingResponses.push(res);
      return;
    }
    if (req.url === "/fail-500") {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain");
      return res.end("boom");
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/tab") {
      return res.end("<title>Tab Page</title><p>tab ok</p>");
    }
    res.end(`<meta name="viewport" content="width=device-width, initial-scale=1"><title>Audit Fixture</title>
      <script>
        window.__events = [];
        window.__runFailFetch = () => fetch('/fail-500').then((r) => r.status);
      </script>
      <p>Plain static copy</p>
      <div style="cursor:pointer;padding:12px;width:220px" onclick="window.__events.push('card:' + event.isTrusted)">
        <span>Recurring <b>transfers</b></span>
      </div>
      <div style="cursor:pointer;padding:8px;width:180px" onclick="window.__events.push('div-dup')">Same Label</div>
      <button style="padding:8px" onclick="window.__events.push('btn-dup')">Same Label</button>
      <div id="hover-box" style="width:160px;height:40px;background:#eee"
        onmouseenter="window.__events.push('hover:' + event.isTrusted)"
        onclick="window.__events.push('hover-clicked')">Hover Target</div>
      <label for="quarter">Billing Period</label>
      <select id="quarter"><option>Q1 2026</option><option>Q2 2026</option></select>
      <select id="bare"><option>Alpha</option><option>Beta</option></select>`);
  });

  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({
        goto,
        waitFor,
        click,
        hover,
        snapshot,
        setViewport,
        captureErrors,
        withTab,
        evaluate,
        cdp,
      }) => {
        const message = (e: unknown) => (e as Error).message;

        // 1. goto() bounds Page.navigate itself with timeoutMs and leaves the tab usable.
        const hangStart = Date.now();
        const hangErr = await goto(`${base}/hang`, {
          wait: "dom",
          timeoutMs: 400,
        }).catch(message);
        const hangMs = Date.now() - hangStart;

        await goto(base);

        // 2. snapshot() keeps <select> labels clean instead of concatenating all <option> text.
        const snap = await snapshot();

        // 3. click({ text }) matches cursor:pointer cards (even with nested markup), prefers semantic controls, and skips plain static copy.
        await click({ text: "Recurring transfers" });
        await click({ text: "Same Label" });
        const staticErr = await click(
          { text: "Plain static copy" },
          { timeoutMs: 250 }
        ).catch(message);

        // 4. hover() fires trusted mouseenter without clicking.
        await hover("#hover-box");
        await hover({ x: 10, y: 10 }, { human: true });
        const events = await evaluate(
          () => (window as unknown as { __events: string[] }).__events
        );

        // 5. setViewport(null) clears device metrics override.
        const initialWidth = await evaluate(() => window.innerWidth);
        await setViewport(390, 844, { mobile: true, deviceScaleFactor: 2 });
        const mobileWidth = await waitFor(
          () => window.innerWidth === 390 && window.innerWidth,
          { timeoutMs: 3000 }
        );
        await setViewport(null);
        const restoredWidth = await waitFor(
          (w) => window.innerWidth === w && window.innerWidth,
          { args: [initialWidth], timeoutMs: 3000 }
        );

        // 6. captureErrors({ network: true }) records HTTP >= 400 alongside console errors.
        const plainErrors = await captureErrors();
        const netErrors = await captureErrors({ network: true });
        await evaluate(() =>
          (
            window as unknown as { __runFailFetch: () => Promise<number> }
          ).__runFailFetch()
        );

        // 7. tab.sleep() is exposed on PageContext inside withTab().
        const tabResult = await withTab(async (tab) => {
          await tab.goto(`${base}/tab`);
          const t0 = Date.now();
          await tab.sleep(30);
          return {
            hasSleep: typeof tab.sleep === "function",
            sleptMs: Date.now() - t0,
            title: await tab.evaluate(() => document.title),
          };
        });

        // 8. Browser-level cdp.send() on a page domain gives a page-scoped send() hint.
        const cdpHintErr = await cdp
          .send("Page.addScriptToEvaluateOnNewDocument", { source: "" })
          .catch(message);

        return {
          hangErr,
          hangMs,
          snap,
          staticErr,
          events,
          initialWidth,
          mobileWidth,
          restoredWidth,
          plainErrors,
          netErrors,
          tabResult,
          cdpHintErr,
        };
      }
    );

    expect(result.hangErr).toContain("timed out after 400ms");
    expect(result.hangMs).toBeLessThan(3000);

    const quarter = result.snap.elements.find((e) => e.selector === "#quarter");
    expect(quarter?.value).toBe("Q1 2026");
    expect(quarter?.text).toBe("Billing Period");
    const bare = result.snap.elements.find((e) => e.selector === "#bare");
    expect(bare?.value).toBe("Alpha");
    expect(bare?.text).toBeUndefined();

    expect(result.events).toEqual(["card:true", "btn-dup", "hover:true"]);
    expect(result.staticErr).toContain("matched no element");

    expect(result.mobileWidth).toBe(390);
    expect(result.restoredWidth).toBe(result.initialWidth);

    expect(result.plainErrors.some((e) => e.includes("[HTTP 500]"))).toBe(
      false
    );
    expect(
      result.netErrors.some(
        (e) => e.includes("[HTTP 500] GET") && e.includes("/fail-500")
      )
    ).toBe(true);

    expect(result.tabResult.hasSleep).toBe(true);
    expect(result.tabResult.sleptMs).toBeGreaterThanOrEqual(20);
    expect(result.tabResult.title).toBe("Tab Page");

    expect(result.cdpHintErr).toContain("use page-scoped send(...)");
  } finally {
    for (const r of pendingResponses) r.destroy();
    await close(server);
  }
}, 30000);

test("captureErrors works synchronously without await and screenshot({ selector }) clips a single element", async () => {
  const dir = await mkdtemp(join(tmpdir(), "smart-cdp-v612-"));
  const server = await serve((req, res) => {
    if (req.url === "/fail-503") {
      res.statusCode = 503;
      res.end("down");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <html>
        <body style="margin:0">
          <div class="card" style="display:none">hidden duplicate</div>
          <div style="height:1200px">spacer</div>
          <div class="card" id="target-card" style="width:240px;height:120px;background:#2563eb;color:#fff">Visible card</div>
          <div id="zero" style="width:0;height:0"></div>
          <script>
            window.__trigger = async () => {
              console.warn("soft-warn");
              console.error("hard-err");
              await fetch("/fail-503");
              setTimeout(() => { throw new Error("async-boom"); }, 0);
            };
          </script>
        </body>
      </html>`);
  });

  try {
    const base = `http://127.0.0.1:${portOf(server)}`;
    const shotPath = join(dir, "card.png");
    const result = await runProbe(
      parseOptions(["--once"]),
      async ({ goto, evaluate, screenshot, captureErrors, sleep }) => {
        const message = (e: unknown) => (e as Error).message;
        // Calling captureErrors() without `await` returns a live string[].
        const syncErrors = captureErrors({ warnings: true, network: true });
        const awaitedErrors = await captureErrors();
        const isArrayBefore = Array.isArray(syncErrors);
        await goto(base);
        await evaluate(() =>
          (window as unknown as { __trigger: () => Promise<void> }).__trigger()
        );
        await sleep(50);

        const dpr = await evaluate(() => window.devicePixelRatio);
        const saved = await screenshot(shotPath, { selector: ".card" });
        const bothErr = await screenshot(join(dir, "both.png"), {
          fullPage: true,
          selector: "#target-card",
        }).catch(message);
        const missingErr = await screenshot(join(dir, "missing.png"), {
          selector: "#does-not-exist",
        }).catch(message);
        const zeroErr = await screenshot(join(dir, "zero.png"), {
          selector: "#zero",
        }).catch(message);

        return {
          isArrayBefore,
          syncErrors: [...syncErrors],
          awaitedErrors: [...awaitedErrors],
          dpr,
          saved,
          bothErr,
          missingErr,
          zeroErr,
        };
      }
    );

    expect(result.isArrayBefore).toBe(true);
    expect(result.syncErrors.some((e) => e.includes("[warn] soft-warn"))).toBe(
      true
    );
    expect(result.syncErrors.some((e) => e.includes("hard-err"))).toBe(true);
    expect(
      result.syncErrors.some(
        (e) => e.includes("[HTTP 503] GET") && e.includes("/fail-503")
      )
    ).toBe(true);
    expect(result.syncErrors.some((e) => e.includes("async-boom"))).toBe(true);
    expect(result.awaitedErrors.some((e) => e.includes("hard-err"))).toBe(true);

    expect(result.saved).toBe(shotPath);
    const png = Buffer.from(await Bun.file(shotPath).arrayBuffer());
    // PNG IHDR signature + exact 240x120 CSS-pixel element dimensions in device pixels.
    expect(
      png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ).toBe(true);
    expect(png.readUInt32BE(16)).toBe(Math.round(240 * result.dpr));
    expect(png.readUInt32BE(20)).toBe(Math.round(120 * result.dpr));

    expect(result.bothErr).toContain("choose either fullPage or selector");
    expect(result.missingErr).toContain("matched no element");
    expect(result.zeroErr).toContain("with no size");
  } finally {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
