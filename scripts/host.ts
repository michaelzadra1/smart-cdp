import { rename, rm, writeFile } from "node:fs/promises";
import type { RelayConfig, RelayState } from "./relay";

// The process side of a detached host, relay.ts or personal.ts: its arguments,
// its report to the probe that started it, and one shutdown however it ends.

const [statePath = "", rawConfig = "{}"] = process.argv.slice(2);
export const config = JSON.parse(rawConfig) as RelayConfig;

/** Set once the host has begun to shut down. */
export let stopping: Promise<never> | undefined;

/**
 * Returns the host's shutdown, also run on a signal or an uncaught error: it
 * runs `close`, reports the error if no probe has the state yet, and exits.
 */
export function onShutdown(close: () => Promise<unknown>) {
  const shutdown = (error?: unknown) => {
    stopping ??= (async () => {
      await close();
      if (error && process.send && process.connected) {
        const { message, code, syscall } = error as NodeJS.ErrnoException;
        await new Promise((resolve) =>
          process.send?.(
            { error: message ?? String(error), code, syscall },
            undefined,
            undefined,
            resolve
          )
        );
      }
      await rm(statePath, { force: true });
      process.exit(error ? 1 : 0);
    })();
    return stopping;
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => void shutdown());
  process.on("uncaughtException", (error) => void shutdown(error));
  process.on("unhandledRejection", (error) => void shutdown(error));
  return shutdown;
}

/** Records the state for later probes and sends it to the one that waits. */
export async function publish(state: RelayState) {
  // Bun.write ignores `mode`, and the state's URL is a secret.
  await writeFile(`${statePath}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${statePath}.tmp`, statePath);
  process.send?.({ state });
  process.disconnect?.();
}
