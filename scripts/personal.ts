import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { type ChromeProfile, chromeBinary, within } from "./chrome";
import { config, onShutdown, publish, stopping } from "./host";
import type { RelayStatus } from "./relay";

// A detached host for a --personal session: one tab in the user's own Chrome,
// in the profile probe.ts names, driven through the extension in ../extension.
// chrome.debugger has no "Allow remote debugging?" prompt, which Chrome 144+
// shows for every new connection to the debugging port and cannot remember.
// The host serves a blank page on a loopback port and opens it in that
// profile; the extension, loaded there, connects back on the same port,
// and once the host proves it knows the shared secret, attaches to that one
// tab. Probes connect to the host one at a time. Their root commands and
// events carry ROOT_SESSION, so probe code addresses the tab as it would a
// flattened target session. Between probes the extension reattaches, which
// clears every domain the last probe enabled, as a fresh session would.

const EXTENSION_DIR = join(import.meta.dir, "../extension");
const ROOT_SESSION = "smart-cdp-tab";
const SECRET_PATH =
  process.env.SMART_CDP_SECRET_PATH || join(EXTENSION_DIR, "secret.json");
const ATTACH_TIMEOUT_MS = 20_000;

type Message = {
  id?: number;
  type?: string;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
  challenge?: string;
  targetId?: string;
  message?: string;
};

type Data = { role: "extension" | "probe" | "end" };
type Socket = ServerWebSocket<Data>;
type Request =
  | { client: Socket; id: number | undefined }
  | { resolve: (message: Message) => void };

const profile = config.personal as ChromeProfile;
const idleMs = config.idleMs ?? 30 * 60 * 1000;
const tabPath = `/smart-cdp/${crypto.randomUUID()}`;
const probePath = `/${crypto.randomUUID()}`;
const pending = new Map<number, Request>();
const attached = Promise.withResolvers<string | undefined>();
const extensionClosed = Promise.withResolvers<void>();
let server: Server<Data> | undefined;
let extension: Socket | undefined;
let client: Socket | undefined;
let queued: string[] = [];
let ready = false;
let tabReady = false;
let idle: ReturnType<typeof setTimeout> | undefined;
let nextId = 1;

/** The secret the extension checks the host with, created on first use. */
async function secret(): Promise<string> {
  try {
    return (await Bun.file(SECRET_PATH).json()).secret;
  } catch {
    const value = crypto.randomUUID();
    await writeFile(SECRET_PATH, JSON.stringify({ secret: value }), {
      mode: 0o600,
    });
    await chmod(SECRET_PATH, 0o600);
    return value;
  }
}

const toExtension = (message: Message, request?: Request) => {
  const id = nextId++;
  if (request) pending.set(id, request);
  extension?.send(JSON.stringify({ ...message, id }));
};

const call = (method: string, params: Record<string, unknown> = {}) =>
  new Promise<Message>((resolve) =>
    toExtension({ method, params }, { resolve })
  );

const forwardFromClient = (socket: Socket, raw: string) => {
  const { id, ...command } = JSON.parse(raw) as Message;
  if (command.sessionId === ROOT_SESSION) delete command.sessionId;
  toExtension(command, { client: socket, id });
};

// The profile's own passkeys open Chrome's passkey sheet (Touch ID), which
// nothing in the page can close. An empty virtual authenticator answers the
// tab's passkey requests instead, so they fail at once, as on a device with no
// passkey, and the site offers another way in. Focus emulation keeps
// document.visibilityState === "visible" and requestAnimationFrame running
// even when --background tucks the tab behind another tab or the user switches
// to a different Chrome profile window on macOS (without taking OS focus).
// Reattaching drops all three.
async function prepareTab() {
  // Lets the host answer "Leave site?": it blocks navigation and closing the tab.
  await Promise.all([
    call("Page.enable"),
    call("WebAuthn.enable", { enableUI: false }),
    call("Emulation.setFocusEmulationEnabled", { enabled: true }),
  ]);
  await call("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

// Ends what this host owns: its tab (the extension closes it), then itself.
const shutdown = onShutdown(async () => {
  clearTimeout(idle);
  client?.close(1001, "Browser released");
  if (extension?.readyState === WebSocket.OPEN) {
    extension.send(JSON.stringify({ type: "close" }));
    await within(extensionClosed.promise, 2000);
  }
  server?.stop(true);
});

const armIdle = () => {
  clearTimeout(idle);
  if (idleMs && !client) idle = setTimeout(() => void shutdown(), idleMs);
};

async function fromExtension(socket: Socket, message: Message, key: string) {
  if (message.type === "hello") {
    const proof = new Bun.CryptoHasher("sha256", key)
      .update(`${message.challenge}:${tabPath.split("/").pop()}`)
      .digest("hex");
    return socket.send(
      JSON.stringify({ type: "proof", proof, background: config.background })
    );
  }
  if (message.type === "ready") {
    await prepareTab();
    tabReady = true;
    if (!ready) {
      ready = true;
      attached.resolve(message.targetId);
    }
    // Flush commands from a probe that connected while the tab was resetting.
    if (client?.readyState === WebSocket.OPEN && queued.length) {
      for (const raw of queued) forwardFromClient(client, raw);
      queued = [];
    }
    return armIdle();
  }
  if (message.type === "error")
    return void shutdown(
      new Error(`Chrome refused the tab: ${message.message}`)
    );
  if (message.type) return;
  if (message.id !== undefined) {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (!request) return;
    if ("resolve" in request) return request.resolve(message);
    if (request.client.readyState === WebSocket.OPEN)
      request.client.send(JSON.stringify({ ...message, id: request.id }));
    return;
  }
  const dialog = message.params as { type?: string } | undefined;
  if (
    message.method === "Page.javascriptDialogOpening" &&
    dialog?.type === "beforeunload"
  )
    void call("Page.handleJavaScriptDialog", { accept: true });
  if (client?.readyState === WebSocket.OPEN && tabReady)
    client.send(
      JSON.stringify({
        ...message,
        sessionId: message.sessionId ?? ROOT_SESSION,
      })
    );
}

try {
  const key = await secret();
  server = Bun.serve<Data>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      const { pathname } = new URL(request.url);
      if (pathname === tabPath) return new Response("");
      if (pathname === `${probePath}/status`) {
        const status: RelayStatus = {
          busy: Boolean(client) || !ready,
          closing: Boolean(stopping),
        };
        return Response.json(status);
      }
      if (stopping) return new Response("Closing", { status: 503 });
      const role =
        pathname === `${tabPath}/extension`
          ? "extension"
          : pathname === probePath
            ? "probe"
            : pathname === `${probePath}/end`
              ? "end"
              : undefined;
      if (!role) return new Response(null, { status: 404 });
      if (role === "extension" && extension)
        return new Response("Tab taken", { status: 409 });
      // One tab, one driver: concurrent probes race on navigation and input.
      // A probe arriving during the brief reset between probes is accepted and
      // its commands are queued until the extension finishes reattaching.
      if (role === "probe" && (client || !ready))
        return new Response("Session busy", { status: 409 });
      if (bun.upgrade(request, { data: { role } })) {
        return;
      }
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    },
    websocket: {
      open(socket) {
        const { role } = socket.data;
        if (role === "end") {
          socket.close(1000, "Session ending");
          return void shutdown();
        }
        if (role === "extension") extension = socket;
        else {
          client = socket;
          queued = [];
          clearTimeout(idle);
        }
      },
      message(socket, raw) {
        const text = String(raw);
        if (socket === extension)
          return void fromExtension(socket, JSON.parse(text) as Message, key);
        if (socket !== client) return;
        if (tabReady) forwardFromClient(socket, text);
        else queued.push(text);
      },
      close(socket) {
        if (socket === extension) {
          extension = undefined;
          extensionClosed.resolve();
          return void shutdown(
            ready ? undefined : new Error("The extension closed the connection")
          );
        }
        if (socket !== client) return;
        client = undefined;
        queued = [];
        tabReady = false;
        // Extension detaches and reattaches to clear domains enabled by the probe.
        extension?.send(JSON.stringify({ type: "reset" }));
      },
    },
  });
  const url = `http://127.0.0.1:${server.port}${tabPath}`;
  // A running Chrome hands the URL to its open instance and this process
  // exits; a closed one starts here, detached, so it outlives the host.
  Bun.spawn(
    [await chromeBinary(), `--profile-directory=${profile.directory}`, url],
    { detached: true, stdio: ["ignore", "ignore", "ignore"] }
  ).unref();
  const timeout = setTimeout(
    () =>
      attached.reject(
        new Error(
          `The smart-cdp extension did not take the tab in Chrome's ${profile.name} profile (${profile.directory}). ` +
            `Open chrome://extensions in that profile, turn on Developer mode, click Load unpacked and pick ${EXTENSION_DIR}`
        )
      ),
    ATTACH_TIMEOUT_MS
  );
  const targetId = await attached.promise.finally(() => clearTimeout(timeout));
  await publish({
    pid: process.pid,
    url: `ws://127.0.0.1:${server.port}${probePath}`,
    session: config.session,
    targetId,
    personal: profile,
    sessionId: ROOT_SESSION,
    idleMs,
  });
} catch (error) {
  await shutdown(error);
}
