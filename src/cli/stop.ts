/**
 * Process-tree shutdown helpers.
 *
 * The scheduler used to SIGKILL a worker the instant its window closed,
 * guillotining in-flight writes, checkpoints and git commits. Shutdown is now
 * graceful: pause the native /goal (so the judge stops steering), SIGTERM the
 * worker tree, wait a configurable grace period (`wrap_up.grace_seconds`,
 * default 15s), and only SIGKILL what is still alive.
 */
import { execFileSync } from "node:child_process";
import { DEFAULT_GRACE_SECONDS, graceSecondsToMs } from "../scheduler.js";

// The grace default lives with the wrap-up config (`wrap_up.grace_seconds`);
// process helpers only translate it into milliseconds.
export { DEFAULT_GRACE_SECONDS, graceSecondsToMs };

export const DEFAULT_GRACE_MS = graceSecondsToMs(DEFAULT_GRACE_SECONDS);
export const DEFAULT_POLL_MS = 250;

export type StopOutcome = "already-dead" | "terminated" | "killed" | "skipped";

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A scheduler must never signal its own process. Tick tests (and any in-process
 * worker mode) run with `pid === process.pid` as a stand-in worker, and killing
 * it would take down the scheduler itself.
 */
export function isSignallable(pid: number | null | undefined): pid is number {
  return typeof pid === "number" && pid > 0 && pid !== process.pid;
}

function childrenByParent(): Map<number, number[]> {
  try {
    const out = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    const children = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const parent = Number(m[2]);
      children.set(parent, [...(children.get(parent) ?? []), Number(m[1])]);
    }
    return children;
  } catch {
    return new Map();
  }
}

/** `pid` followed by every descendant, parents before children. */
export function collectProcessTree(pid: number): number[] {
  const children = childrenByParent();
  const ordered: number[] = [];
  const seen = new Set<number>();
  const visit = (p: number) => {
    if (seen.has(p)) return;
    seen.add(p);
    ordered.push(p);
    for (const child of children.get(p) ?? []) visit(child);
  };
  visit(pid);
  return ordered;
}

/** Signal the whole tree, deepest first so children never get reparented. */
export function signalProcessTree(pid: number, signal: NodeJS.Signals): boolean {
  if (!isSignallable(pid)) return false;
  for (const target of [...collectProcessTree(pid)].reverse()) {
    if (target === process.pid) continue;
    try {
      process.kill(target, signal);
    } catch {}
  }
  return true;
}

/** Immediate hard kill (last resort, and the legacy `killWorkerProcessTree`). */
export function killWorkerProcessTree(pid: number): boolean {
  // Self/invalid pid: never signal, but report "handled" so the caller's
  // bookkeeping (run completion) still happens.
  if (!isSignallable(pid)) return true;
  signalProcessTree(pid, "SIGKILL");
  return true;
}

export interface GracefulStopOptions {
  /** Time allowed between SIGTERM and SIGKILL (defaults to `wrap_up.grace_seconds`, 15s). */
  graceMs?: number;
  /** Liveness poll interval (default 250ms). */
  pollMs?: number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * SIGTERM -> grace -> SIGKILL if still alive. Returns the outcome:
 * `already-dead` (nothing to do), `terminated` (exited during grace),
 * `killed` (needed SIGKILL), `skipped` (self / invalid pid).
 */
export async function gracefulStopProcessTree(
  pid: number | null | undefined,
  opts: GracefulStopOptions = {}
): Promise<StopOutcome> {
  if (!isSignallable(pid)) return "skipped";
  if (!isProcessAlive(pid)) return "already-dead";

  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const sleep = opts.sleep ?? defaultSleep;

  signalProcessTree(pid, "SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return "terminated";
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  if (!isProcessAlive(pid)) return "terminated";

  signalProcessTree(pid, "SIGKILL");
  return "killed";
}
