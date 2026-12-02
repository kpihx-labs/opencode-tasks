import cronParser from "cron-parser";
import type { ScheduleWindow } from "./types.js";
const { parseExpression } = cronParser as any;

export const DEFAULT_TASK_TIMEOUT_MS = 60 * 60 * 1000;

export function parseTimeout(input: string): number {
  const match = input.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid timeout format: ${input}`);
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return value * (multipliers[unit] ?? 1);
}

export function getNextRunTime(expression: string, after: Date = new Date()): Date {
  const expr = parseExpression(expression, { currentDate: after });
  return new Date(expr.next().toISOString());
}

export function getPreviousRunTime(expression: string, before: Date = new Date()): Date {
  const expr = parseExpression(expression, { currentDate: before });
  return new Date(expr.prev().toISOString());
}

export function isDue(expression: string, lastRunTime: string | null | undefined, now: Date = new Date()): boolean {
  if (!expression) return false;
  if (!lastRunTime) {
    const prevTrigger = getPreviousRunTime(expression, now);
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    return prevTrigger >= twentyFourHoursAgo;
  }
  const prevTrigger = getPreviousRunTime(expression, now);
  const lastRun = new Date(lastRunTime);
  if (Number.isNaN(lastRun.getTime())) {
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    return prevTrigger >= twentyFourHoursAgo;
  }
  return prevTrigger > lastRun;
}

// ---------------------------------------------------------------------------
// Polymorphic `schedule`
// ---------------------------------------------------------------------------

export type ScheduleKind = "cron" | "window";

export interface NormalizedSchedule {
  kind: ScheduleKind;
  cron: string | null;
  timezone: string;
  windows: ScheduleWindow[];
  onClose: "stop" | "continue";
  display: string;
}

export interface TriggerConfig {
  cron: string;
  /** Window schedules: launch whenever a window is open and no worker is running. */
  continuous?: boolean;
}

/**
 * Normalize the polymorphic `schedule` frontmatter field.
 * Canonical forms:
 *   schedule: "<cron expression>"                         (periodic cron, e.g. every 5 minutes)
 *   schedule: { timezone, windows: [...], on_close: stop } (continuous window)
 * Legacy `when` / `guard.allowed_windows` / `budget: until_guard_closes` are
 * accepted so existing task files keep parsing.
 */
export function normalizeSchedule(fm: any): NormalizedSchedule {
  const raw = fm?.schedule;
  const legacyWindows: ScheduleWindow[] = Array.isArray(fm?.guard?.allowed_windows)
    ? fm.guard.allowed_windows
    : [];

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const timezone = typeof raw.timezone === "string" && raw.timezone ? raw.timezone : "UTC";
    const windows = Array.isArray(raw.windows) ? raw.windows : [];
    const onClose: "stop" | "continue" = raw.on_close === "continue" ? "continue" : "stop";
    return {
      kind: "window",
      cron: null,
      timezone,
      windows,
      onClose,
      display: `window(${timezone}, ${windows.length} windows, on_close:${onClose})`,
    };
  }

  const cron = typeof raw === "string" ? raw : typeof fm?.when === "string" ? fm.when : null;
  if (legacyWindows.length) {
    // Legacy: cron instants constrained by guard windows.
    return {
      kind: "cron",
      cron,
      timezone: fm?.guard?.timezone ?? "UTC",
      windows: legacyWindows,
      onClose: "stop",
      display: cron ? `${cron} [guarded]` : `window(${fm?.guard?.timezone ?? "UTC"}, ${legacyWindows.length} windows)`,
    };
  }
  return {
    kind: "cron",
    cron,
    timezone: "UTC",
    windows: [],
    onClose: "stop",
    display: cron ?? "(missing schedule)",
  };
}

export function scheduleGuard(schedule: NormalizedSchedule, fm?: any): any {
  const guard: any = { ...(fm?.guard ?? {}) };
  if (schedule.kind === "window") {
    guard.allowed_windows = schedule.windows;
    guard.timezone = schedule.timezone;
  }
  return guard;
}

export function scheduleBudget(schedule: NormalizedSchedule, fm?: any): any {
  if (fm?.budget) return { ...fm.budget };
  if (schedule.kind === "window" && schedule.onClose === "continue") return { type: "unlimited" };
  return { type: "until_guard_closes" };
}

export function scheduleTrigger(schedule: NormalizedSchedule): TriggerConfig {
  return schedule.kind === "window"
    ? { cron: "* * * * *", continuous: true }
    : { cron: schedule.cron ?? "" };
}

/** Periodic tasks honour the last-run cron gate; window tasks do not. */
export function isScheduleDue(trigger: TriggerConfig, lastRunTime: string | null | undefined, now: Date = new Date()): boolean {
  if (trigger.continuous) return true;
  return isDue(trigger.cron, lastRunTime, now);
}

export function validateSchedule(schedule: NormalizedSchedule): string[] {
  const errors: string[] = [];
  if (schedule.kind === "cron") {
    if (!schedule.cron) {
      errors.push("Missing 'schedule' field (cron string or window object)");
    } else {
      try { getNextRunTime(schedule.cron); }
      catch (err: any) { errors.push(`Invalid cron in 'schedule': ${err?.message ?? err}`); }
    }
    return errors;
  }
  if (!schedule.windows.length) {
    errors.push("'schedule.windows' must contain at least one window");
  }
  for (const window of schedule.windows) {
    if (!Array.isArray(window.days) || window.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      errors.push("Invalid 'schedule.windows[].days' (expected integers 0-6)");
    }
    if (!/^\d{2}:\d{2}$/.test(window.start) || !/^\d{2}:\d{2}$/.test(window.end)) {
      errors.push("Invalid 'schedule.windows[].start/end' (expected HH:MM)");
    }
  }
  try { new Intl.DateTimeFormat("en-US", { timeZone: schedule.timezone }); }
  catch { errors.push(`Invalid 'schedule.timezone': ${schedule.timezone}`); }
  return errors;
}

// ---------------------------------------------------------------------------
// Guard evaluation (timezone-aware, supports windows spanning midnight)
// ---------------------------------------------------------------------------

function zonedParts(now: Date, timeZone?: string): { day: number; time: string } {
  if (!timeZone || timeZone === "local") {
    return { day: now.getDay(), time: now.toTimeString().slice(0, 5) };
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekday);
    const rawHour = parts.find((p) => p.type === "hour")?.value ?? "00";
    const hour = rawHour === "24" ? "00" : rawHour;
    const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
    return { day: day < 0 ? now.getDay() : day, time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}` };
  } catch {
    return { day: now.getDay(), time: now.toTimeString().slice(0, 5) };
  }
}

function windowContains(time: string, start: string, end: string): boolean {
  if (start <= end) return time >= start && time < end;
  // Window spans midnight (e.g. 18:10 -> 07:45).
  return time >= start || time < end;
}

export function isWithinWindows(now: Date, windows: ScheduleWindow[], timeZone?: string): boolean {
  if (!windows.length) return false;
  const { day, time } = zonedParts(now, timeZone);
  const prevDay = (day + 6) % 7;
  return windows.some((window) => {
    if (window.days.includes(day) && windowContains(time, window.start, window.end)) return true;
    // An overnight window (e.g. 18:10 -> 07:45) continues into the small hours
    // of the following day even when that day is not listed itself.
    if (window.end <= window.start && window.days.includes(prevDay) && time < window.end) return true;
    return false;
  });
}

/**
 * Start of the contiguous open window containing `now` (or null when closed).
 *
 * Used as an idempotency key: a continuous task may launch at most once per
 * window generation, so a completed/failed worker cannot make `tick` re-inject
 * the whole prompt every 60s. The scan is minute-granular (matching the timer)
 * and capped at one week, which covers weekly window patterns.
 */
export function getOpenWindowStart(now: Date, windows: ScheduleWindow[], timeZone?: string): Date | null {
  if (!windows.length || !isWithinWindows(now, windows, timeZone)) return null;
  let cursor = new Date(now);
  cursor.setUTCSeconds(0, 0);
  for (let i = 0; i < 7 * 24 * 60; i++) {
    const prev = new Date(cursor.getTime() - 60_000);
    if (!isWithinWindows(prev, windows, timeZone)) return cursor;
    cursor = prev;
  }
  return cursor;
}

/**
 * Forward-looking counterpart of `getOpenWindowStart`: how long until the
 * window containing `now` closes. Returns 0 when already closed and null when
 * there is no window at all. Minute-granular and capped at one week.
 */
export function timeUntilWindowClose(now: Date, windows: ScheduleWindow[], timeZone?: string): number | null {
  if (!windows.length) return null;
  if (!isWithinWindows(now, windows, timeZone)) return 0;
  let cursor = new Date(now);
  cursor.setUTCSeconds(0, 0);
  for (let i = 1; i <= 7 * 24 * 60; i++) {
    const next = new Date(cursor.getTime() + i * 60_000);
    if (!isWithinWindows(next, windows, timeZone)) return i * 60_000;
  }
  return 7 * 24 * 60 * 60_000;
}

// ---------------------------------------------------------------------------
// Graceful wrap-up (before the hard stop)
// ---------------------------------------------------------------------------

export const DEFAULT_WRAP_UP_MINUTES = 30;

/** Grace between SIGTERM and SIGKILL at the hard stop (seconds). */
export const DEFAULT_GRACE_SECONDS = 15;

/** Convert a configured `wrap_up.grace_seconds` into a stop grace in ms. */
export function graceSecondsToMs(seconds?: number | null): number {
  const n = typeof seconds === "number" && Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  return (n > 0 ? n : DEFAULT_GRACE_SECONDS) * 1000;
}

/**
 * Task-agnostic default: never start new work, consolidate what exists, leave
 * the world resumable. Tasks override it with their own project-specific
 * `wrap_up.prompt` (e.g. rsync remote artifacts, update docs, git commit).
 */
export const DEFAULT_WRAP_UP_PROMPT =
  "WRAP-UP PHASE — the scheduled window / timeout closes in a few minutes and this run will be stopped automatically. " +
  "Do NOT start new experiments or long-running work. Switch to consolidation: " +
  "(1) persist every useful artifact (checkpoints, predictions/OOF, logs, configs, notebooks) to durable storage outside volatile scratch; " +
  "(2) update the project's state and ledger documentation with exact results, parameters and paths; " +
  "(3) stage and commit your work with `git add` + `git commit`; " +
  "(4) stop or cleanly park remote jobs so they are resumable — record how to resume them and leave no orphan processes holding GPU memory; " +
  "(5) finish with a short factual summary of what was achieved and what comes next.";

export interface NormalizedWrapUp {
  enabled: boolean;
  minutes: number;
  /** Seconds between SIGTERM and SIGKILL at the hard stop. */
  graceSeconds: number;
  prompt: string;
  /** True when the task file explicitly set `enabled` (audit/debug aid). */
  explicit: boolean;
}

/**
 * Window/budget-bounded tasks and tasks with an explicit wall-clock `timeout`
 * always know their hard stop, so wrap-up is on by default. Plain cron tasks
 * without a declared timeout opt in explicitly via `wrap_up.enabled: true`.
 */
export function wrapUpAppliesTo(schedule: NormalizedSchedule, fm?: any): boolean {
  if (schedule.kind === "window") return true;
  if (typeof fm?.timeout === "string" && fm.timeout.trim()) return true;
  return fm?.budget?.type === "fixed_minutes";
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n > 0 ? n : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Resolve `wrap_up: { enabled, minutes, grace_seconds, prompt }` with the flat
 * aliases `wrap_up_minutes` / `wrap_up_grace_seconds` / `wrap_up_prompt`.
 * Nested fields win over the aliases.
 */
export function normalizeWrapUp(fm: any, schedule?: NormalizedSchedule): NormalizedWrapUp {
  const raw = fm?.wrap_up && typeof fm.wrap_up === "object" && !Array.isArray(fm.wrap_up) ? fm.wrap_up : {};
  const minutes =
    positiveInt(raw.minutes) ?? positiveInt(fm?.wrap_up_minutes) ?? DEFAULT_WRAP_UP_MINUTES;
  const graceSeconds =
    positiveInt(raw.grace_seconds) ??
    positiveInt(raw.graceSeconds) ??
    positiveInt(fm?.wrap_up_grace_seconds) ??
    DEFAULT_GRACE_SECONDS;
  const prompt =
    nonEmptyString(raw.prompt) ?? nonEmptyString(fm?.wrap_up_prompt) ?? DEFAULT_WRAP_UP_PROMPT;
  const explicit = typeof raw.enabled === "boolean";
  const enabled = explicit ? (raw.enabled as boolean) : wrapUpAppliesTo(schedule ?? normalizeSchedule(fm), fm);
  return { enabled, minutes, graceSeconds, prompt, explicit };
}

/**
 * Milliseconds left before the run's hard stop: the sooner of the wall-clock
 * timeout and the remaining window budget. `Infinity` means "no known stop".
 */
export function remainingBeforeHardStop(opts: {
  now: Date;
  startedAt: string;
  timeoutMs: number;
  budgetRemainingMs?: number;
}): number {
  const startedMs = new Date(opts.startedAt).getTime();
  const timeoutRemaining = Number.isNaN(startedMs) ? Infinity : startedMs + opts.timeoutMs - opts.now.getTime();
  const budgetRemaining = opts.budgetRemainingMs ?? Infinity;
  return Math.min(timeoutRemaining, budgetRemaining);
}

/** Wrap-up fires once the remaining time drops inside the configured window. */
export function isWrapUpDue(
  remainingMs: number,
  wrapUp: { enabled: boolean; minutes: number }
): boolean {
  if (!wrapUp.enabled) return false;
  if (!Number.isFinite(remainingMs)) return false;
  // Still positive: at <= 0 the on_close stop path owns the shutdown.
  return remainingMs > 0 && remainingMs <= wrapUp.minutes * 60_000;
}

/**
 * 5-Dimensional Regime Evaluator (T, G, B, F, J)
 * T (Trigger)  - cron instants, or continuous window mode
 * G (Guard)    - predicate that must be true at trigger (allowed windows live in `schedule`)
 * B (Budget)   - max wall-clock duration
 * F (Fallback) - 3 constants + model chain from top-level `models`
 * J (Judge)    - native OpenCode /goal objective
 */
export class RegimeEvaluator {
  private config: {
    T: TriggerConfig;
    G: any;
    B: any;
    F: any;
    J: any;
  };

  constructor(config: {
    T: TriggerConfig;
    G: any;
    B: any;
    F: any;
    J: any;
  }) {
    this.config = config;
  }

  /** G (Guard) - evaluates if the current time is within allowed windows. */
  evaluateGuard(now: Date = new Date()): boolean {
    const guard = this.config.G;
    if (!guard || (!guard.expression && !guard.allowed_windows?.length)) {
      return true;
    }

    if (guard.expression) {
      try {
        parseExpression(guard.expression, { currentDate: now });
        return true;
      } catch {
        return false;
      }
    }

    if (guard.allowed_windows?.length) {
      return isWithinWindows(now, guard.allowed_windows, guard.timezone);
    }

    return true;
  }

  /** B (Budget) - computes remaining budget in milliseconds. */
  getRemainingBudget(now: Date = new Date()): number {
    const budget = this.config.B;
    if (!budget || budget.type === "unlimited") return Infinity;

    if (budget.type === "fixed_minutes" && budget.max_minutes) {
      return budget.max_minutes * 60 * 1000;
    }

    if (budget.type === "until_guard_closes") {
      const nowMs = now.getTime();
      for (let i = 1; i <= 1440; i++) {
        const future = new Date(nowMs + i * 60 * 1000);
        if (!this.evaluateGuard(future)) {
          return i * 60 * 1000;
        }
      }
      return 24 * 60 * 60 * 1000;
    }

    return Infinity;
  }

  getFallbackChain(): string[] {
    return this.config.F?.models ?? [];
  }

  getGoalConfig(): any {
    return this.config.J;
  }

  getNextTrigger(after: Date = new Date()): Date {
    return getNextRunTime(this.config.T.cron, after);
  }

  isDue(lastRunTime?: string | null, now: Date = new Date()): boolean {
    return isScheduleDue(this.config.T, lastRunTime, now);
  }

  isActive(now: Date = new Date()): boolean {
    return this.evaluateGuard(now);
  }

  getTimeUntilNextChange(now: Date = new Date()): number {
    const nowMs = now.getTime();
    const guardOpen = this.evaluateGuard(now);

    for (let i = 1; i <= 1440; i++) {
      const future = new Date(nowMs + i * 60 * 1000);
      if (this.evaluateGuard(future) !== guardOpen) {
        return i * 60 * 1000;
      }
    }

    if (!this.config.T.continuous) {
      const nextTrigger = this.getNextTrigger(now);
      const triggerMs = nextTrigger.getTime() - nowMs;
      if (triggerMs > 0 && triggerMs < 24 * 60 * 60 * 1000) {
        return Math.min(24 * 60 * 60 * 1000, triggerMs);
      }
    }

    return 24 * 60 * 60 * 1000;
  }
}

export function parseTaskFrontmatter(frontmatter: any): {
  T: TriggerConfig;
  G: any;
  B: any;
  F: any;
  J: any;
} {
  const schedule = normalizeSchedule(frontmatter);
  return {
    T: scheduleTrigger(schedule),
    G: scheduleGuard(schedule, frontmatter),
    B: scheduleBudget(schedule, frontmatter),
    // `models` is the single source of truth; fallback holds only the 3 params.
    F: { ...(frontmatter.fallback ?? {}), models: frontmatter.models ?? [] },
    J: frontmatter.goal ?? { enabled: false },
  };
}
