/**
 * Anti-loop launch guard.
 *
 * The 60s timer used to re-inject the entire (multi-KB) task brief on every
 * tick whenever a continuous window was open and no worker row was present.
 * Native `/goal` is meant to own continuity inside a session, so re-sending the
 * brief is redundant and actively harmful (repetitive answers, no tool calls).
 *
 * This module is a pure decision function so the behavior is unit-testable
 * without spawning processes or touching SQLite. `tick.ts` supplies the
 * snapshot (DB rows + native goal state) and persists the resulting launch.
 */

export type PromptMode = "full" | "resume";

export type SkipReason =
  | "guard-closed"
  | "not-due"
  | "active-run"
  | "active-goal"
  | "window-complete"
  | "cooldown"
  | "circuit-open";

export type LaunchReason = "fresh" | "recovery";

export interface GuardStateSnapshot {
  window_key: string;
  launches: number;
  recoveries: number;
  last_launch_at: string | null;
  last_outcome: "completed" | "failed" | null;
}

export interface LaunchGuardInput {
  now: Date;
  /** Cron/window trigger gate (recovery may override a failed cron run). */
  due: boolean;
  guardOpen: boolean;
  activeRun: boolean;
  /** Native /goal is active in the task's mapped session for the same objective. */
  activeGoal: boolean;
  /** Recoverable judge-pause reason (user/system pauses are filtered by tick.ts). */
  pausedGoalReason?: string | null;
  lastRun: { status: string; started_at: string; completed_at: string | null } | null;
  windowKey: string | null;
  state: GuardStateSnapshot | null;
  cooldownMs?: number;
  maxRecoveries?: number;
}

export interface LaunchDecision {
  launch: boolean;
  mode: PromptMode;
  reason: LaunchReason | SkipReason;
  windowKey: string | null;
}

/** Minimum quiet period after a crashed worker before one recovery launch. */
export const DEFAULT_RELAUNCH_COOLDOWN_MS = 5 * 60 * 1000;
/** Hard cap on resume-mode launches within a single window generation. */
export const DEFAULT_MAX_WINDOW_RECOVERIES = 3;

/**
 * Deliberately tiny: a crashed worker resumes from the session's existing
 * state and active /goal; it must never restate the original task brief.
 */
export const RESUME_PROMPT =
  "Continue the current task from where the previous run stopped. " +
  "Resume from the existing session state and active /goal; " +
  "do not repeat, restate, or re-read the original task brief.";

function skip(reason: SkipReason, windowKey: string | null): LaunchDecision {
  // `mode` is irrelevant when not launching; "full" keeps the type simple.
  return { launch: false, mode: "full", reason, windowKey };
}

export function decideLaunch(input: LaunchGuardInput): LaunchDecision {
  const { now, due, guardOpen, activeRun, activeGoal, lastRun, windowKey } = input;
  const cooldownMs = input.cooldownMs ?? DEFAULT_RELAUNCH_COOLDOWN_MS;
  const maxRecoveries = input.maxRecoveries ?? DEFAULT_MAX_WINDOW_RECOVERIES;

  if (!guardOpen) return skip("guard-closed", windowKey);
  if (!due) return skip("not-due", windowKey);
  if (activeRun) return skip("active-run", windowKey);
  // An active native /goal is already driving this session. Idempotency guard:
  // opening another `opencode run` would re-send the whole brief into the same
  // session and collide with the judge's continuation.
  if (activeGoal) return skip("active-goal", windowKey);

  const sameWindow = !!windowKey && input.state?.window_key === windowKey;
  const launches = sameWindow ? input.state!.launches : 0;
  const recoveries = sameWindow ? input.state!.recoveries : 0;

  if (launches === 0) {
    return { launch: true, mode: "full", reason: "fresh", windowKey };
  }

  // A launch already happened in this window. Completion is terminal only when
  // the native goal is not paused for a recoverable judge reason. A crashed run
  // OR such a paused goal may be resumed within the bounded recovery budget.
  const recoverable = lastRun?.status === "failed" || Boolean(input.pausedGoalReason);
  if (!lastRun || !recoverable) return skip("window-complete", windowKey);
  if (recoveries >= maxRecoveries) return skip("circuit-open", windowKey);

  const endedAt = lastRun.completed_at ?? lastRun.started_at;
  const endedMs = new Date(endedAt).getTime();
  if (!Number.isNaN(endedMs) && now.getTime() - endedMs < cooldownMs) {
    return skip("cooldown", windowKey);
  }

  // Both schedule kinds share the same bounded recovery path once a launch
  // has already been recorded in this window/cron bucket.
  return { launch: true, mode: "resume", reason: "recovery", windowKey };
}
