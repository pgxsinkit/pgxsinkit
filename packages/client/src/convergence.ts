/**
 * The opt-in convergence driver (ADR-0005 decision 3).
 *
 * The mechanism primitives (`flush` / `reconcile` / `retryFailed`) stay public and manual.
 * This driver is the *scheduling-policy seam*: the app decides WHEN to converge (online?
 * foregrounded? on power?) and how it learns those conditions, while the library owns the
 * convergence pass and the congestion policy (jittered backoff + attempt cap, already in the
 * mutation runtime). The driver is opt-in: pass nothing to `createSyncClient` and no scheduling policy
 * runs — convergence stays fully manual until the app installs one.
 *
 * A pass is `flush` → `reconcile`. It deliberately does NOT call `retryFailed`: `flush`
 * already re-attempts `failed` mutations whose `next_retry_at_us` backoff has elapsed, so a
 * pass leaves the jittered backoff intact. Calling `retryFailed` on every pass would reset
 * every failed mutation to "due now" and, under a short trigger interval, burn the whole
 * attempt budget during a transient outage and quarantine writes prematurely. `retryFailed`
 * stays a manual, user-initiated primitive ("retry my failed writes now").
 */

import { syncDebug, timeAsync } from "./debug";

/** The mechanism primitives a convergence pass schedules. */
export interface ConvergenceClient {
  flush: () => Promise<void>;
  reconcile: () => Promise<void>;
}

/**
 * The scheduling-policy seam. Browser (`online` / `visibilitychange`) and React Native
 * (`AppState` / `NetInfo`) are two genuine adapters — which is what earns this its place as a
 * seam rather than being inlined.
 */
export interface ConvergenceTrigger {
  /** Register a callback fired whenever the app wants a convergence attempt; returns an unsubscribe. */
  subscribe: (onSignal: () => void) => () => void;
  /** Whether a convergence pass should run right now (e.g. online and foregrounded). */
  shouldConverge: () => boolean;
}

export interface ConvergenceDriverOptions {
  client: ConvergenceClient;
  trigger: ConvergenceTrigger;
  /** Invoked after each convergence pass with the error it raised, or `null` on success. */
  onPass?: (error: unknown) => void;
}

export interface ConvergenceDriver {
  start: () => void;
  /**
   * Stop scheduling and **await any in-flight pass** before resolving, so a caller can then
   * safely close or wipe the underlying database without a pass racing against it. Idempotent.
   */
  stop: () => Promise<void>;
  /**
   * Request a convergence pass now — the event-driven path. The client calls this the moment a
   * mutation is enqueued, so a local write flushes immediately instead of waiting for the trigger's
   * next interval tick. Coalesced exactly like a trigger signal (one pass at a time; a request mid-pass
   * queues a single follow-up) and still gated by `shouldConverge()`, so a write made while offline
   * stages without flushing. With this, the trigger's interval is only a fallback (retries/recovery),
   * which lets it run far less often — the interval, not real convergence, is what costs idle CPU.
   */
  requestPass: () => void;
}

/**
 * Drive convergence from a {@link ConvergenceTrigger}. Each signal runs at most one pass at a
 * time (`flush` → `reconcile`); a signal arriving mid-pass coalesces into a single follow-up
 * pass, so a burst of triggers never stampedes the server (the per-mutation backoff in the
 * runtime handles the rest).
 */
export function createConvergenceDriver(options: ConvergenceDriverOptions): ConvergenceDriver {
  let unsubscribe: (() => void) | null = null;
  let running = false;
  let queued = false;
  let disposed = false;
  // The promise of the pass currently in flight, so stop() can await it before teardown.
  let currentPass: Promise<void> | null = null;

  const runPass = async (): Promise<void> => {
    if (disposed || running) {
      if (!disposed) {
        queued = true;
      }
      // The signal that mattered most for latency: a write asked to converge but a pass was already
      // running, so this one coalesces and waits for the current pass to finish before it flushes.
      syncDebug("convergence pass coalesced (one already running)", { disposed, queued });
      return;
    }

    if (!options.trigger.shouldConverge()) {
      syncDebug("convergence pass skipped (shouldConverge=false: offline or backgrounded)");
      return;
    }

    running = true;
    let error: unknown = null;
    const pass = (async () => {
      try {
        await timeAsync("convergence flush", () => options.client.flush());
        await timeAsync("convergence reconcile", () => options.client.reconcile());
      } catch (passError) {
        error = passError;
      }
    })();
    currentPass = pass;
    await pass;
    running = false;
    currentPass = null;
    options.onPass?.(error);

    if (queued && !disposed) {
      queued = false;
      void runPass();
    }
  };

  return {
    start: () => {
      if (unsubscribe || disposed) {
        return;
      }

      unsubscribe = options.trigger.subscribe(() => {
        void runPass();
      });
      void runPass();
    },
    stop: async () => {
      disposed = true;
      queued = false;
      unsubscribe?.();
      unsubscribe = null;
      // Await the in-flight pass (if any) so the DB is quiescent before the caller closes/wipes it.
      await currentPass;
    },
    requestPass: () => {
      syncDebug("convergence pass requested (event-driven, e.g. local write enqueued)");
      void runPass();
    },
  };
}

/** Minimal browser globals the trigger needs, read off `globalThis` so the library carries no DOM lib dependency. */
interface EventTargetLike {
  addEventListener: (type: string, handler: () => void) => void;
  removeEventListener: (type: string, handler: () => void) => void;
}
interface BrowserEnv {
  window?: EventTargetLike;
  document?: EventTargetLike & { visibilityState?: string };
  navigator?: { onLine?: boolean };
  addEventListener?: EventTargetLike["addEventListener"];
  removeEventListener?: EventTargetLike["removeEventListener"];
}

/** Read the current browser signal in whichever realm owns the write. */
export function isBrowserOffline(): boolean {
  return (globalThis as unknown as BrowserEnv).navigator?.onLine === false;
}

/**
 * Browser convergence trigger: fires on `online`, `visibilitychange`, and a fallback interval,
 * and converges only while online and not backgrounded. Workers have no visibility state.
 */
export function createBrowserConvergenceTrigger(options: { intervalMs?: number } = {}): ConvergenceTrigger {
  const intervalMs = options.intervalMs ?? 1500;
  const env = globalThis as unknown as BrowserEnv;
  const onlineEvents = env.window ?? env;

  return {
    subscribe: (onSignal) => {
      const handler = () => {
        onSignal();
      };
      onlineEvents.addEventListener?.("online", handler);
      env.document?.addEventListener("visibilitychange", handler);
      const timer = setInterval(handler, intervalMs);

      return () => {
        onlineEvents.removeEventListener?.("online", handler);
        env.document?.removeEventListener("visibilitychange", handler);
        clearInterval(timer);
      };
    },
    shouldConverge: () => !isBrowserOffline() && env.document?.visibilityState !== "hidden",
  };
}

/**
 * Interval convergence trigger: fires on a fixed cadence and always converges. The minimal
 * non-browser adapter — usable directly in tests/servers and the base a React Native
 * `AppState`/`NetInfo` adapter builds on — which is the second adapter that proves the seam.
 */
export function createIntervalConvergenceTrigger(intervalMs: number): ConvergenceTrigger {
  return {
    subscribe: (onSignal) => {
      const timer = setInterval(() => {
        onSignal();
      }, intervalMs);

      return () => {
        clearInterval(timer);
      };
    },
    shouldConverge: () => true,
  };
}
