/**
 * One shared runtime starter for resident hosts.
 *
 * `get()` returns the live runtime, joins an in-flight start, or starts again
 * when the previous attempt failed. Retries are throttled so a hook storm
 * cannot spawn a kernel launch attempt per event; the first failure leaves the
 * host fully usable.
 */

import type { HostRuntime } from "./runtime.js";

export interface RuntimeStarterOptions {
  /** Minimum gap between failed start attempts; default 5 s. */
  readonly retry_ms?: number;
  readonly now?: () => number;
}

export interface RuntimeStarter {
  current(): HostRuntime | null;
  get(): Promise<HostRuntime | null>;
}

const DEFAULT_RETRY_MS = 5_000;

export function createRuntimeStarter(
  start: () => Promise<HostRuntime | null>,
  options: RuntimeStarterOptions = {}
): RuntimeStarter {
  const retryMs = options.retry_ms === undefined ? DEFAULT_RETRY_MS : Math.max(0, options.retry_ms);
  const now = options.now ?? (() => Date.now());
  let current: HostRuntime | null = null;
  let inFlight: Promise<HostRuntime | null> | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;

  const get = (): Promise<HostRuntime | null> => {
    if (current !== null) return Promise.resolve(current);
    if (inFlight !== null) return inFlight;
    const at = now();
    if (at - lastAttempt < retryMs) return Promise.resolve(null);
    lastAttempt = at;
    inFlight = start()
      .then((runtime) => {
        if (runtime !== null) current = runtime;
        return runtime;
      })
      .catch(() => null)
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  return {
    current: () => current,
    get
  };
}
