import { readFileSync } from "node:fs";
import { basename } from "node:path";
import matter from "gray-matter";
import {
  normalizeSchedule,
  normalizeWrapUp,
  scheduleBudget,
  scheduleGuard,
  scheduleTrigger,
  validateSchedule,
} from "../scheduler.js";
import { DEFAULT_TASK_AGENT } from "../types.js";

export function parseTimeout(input: string): number {
  const match = input.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid timeout format: ${input}`);
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return value * (multipliers[unit] ?? 1);
}

export function parseTaskFile(filePath: string, defaultAgent = DEFAULT_TASK_AGENT): any {
  const content = readFileSync(filePath, "utf-8");
  const fileName = basename(filePath);
  const { data: fm, content: body } = matter(content);
  const errors = validateFrontmatter(fm, fileName);
  if (errors.length > 0) {
    throw new Error(`Invalid task file "${fileName}":\n  - ${errors.join("\n  - ")}`);
  }
  const name = fileName.replace(/\.md$/, "");

  // Polymorphic `schedule` is the single source of truth for trigger, windows
  // and on_close. Legacy `when` / `guard.allowed_windows` still normalize.
  const schedule = normalizeSchedule(fm);

  // `models` is declared exactly once, at top level; `fallback` holds only the
  // 3 timing parameters and reuses this chain (legacy `model` is a single-model alias).
  const fallbackModels = fm.models ?? (fm.model ? (Array.isArray(fm.model) ? fm.model : [fm.model]) : []);
  return {
    name,
    description: fm.description ?? name,
    cwd: fm.cwd,
    session_name: fm.session_name,
    model: fm.model,
    agent: fm.agent ?? defaultAgent,
    timeoutMs: fm.timeout ? parseTimeout(fm.timeout) : 60 * 60 * 1000,
    timeoutText: fm.timeout ?? "60m",
    permission: fm.permission,
    enabled: fm.enabled ?? true,
    prompt: body.trim(),
    filePath,
    schedule,
    scheduleText: schedule.display,
    when: schedule.cron, // display/back-compat; null for continuous window tasks
    // 5-dimension regime (T, G, B, F, J) — /loop purged
    T: scheduleTrigger(schedule),
    G: scheduleGuard(schedule, fm),
    B: scheduleBudget(schedule, fm),
    F: {
      ...(fm.fallback ?? {}),
      models: fallbackModels,
    },
    J: fm.goal ?? { enabled: false },
    // Graceful wrap-up: default on for windowed/timed tasks, 30 minutes.
    wrapUp: normalizeWrapUp(fm, schedule),
  };
}

function validateFrontmatter(data: any, _fileName: string): string[] {
  const errors: string[] = [];
  const schedule = normalizeSchedule(data);
  errors.push(...validateSchedule(schedule));

  if (data.schedule !== undefined && typeof data.schedule !== "string" && typeof data.schedule !== "object") {
    errors.push("Invalid 'schedule' field (expected a cron string or a window object)");
  }
  if (data.when !== undefined && typeof data.when !== "string") {
    errors.push("Invalid legacy 'when' field (expected a cron string)");
  }
  if (!data.cwd || typeof data.cwd !== "string") {
    errors.push("Missing or invalid 'cwd' field");
  }
  if (data.session_name !== undefined && typeof data.session_name !== "string") {
    errors.push("Invalid 'session_name' field (must be a string)");
  }
  if (data.model !== undefined && typeof data.model !== "string" && !Array.isArray(data.model)) {
    errors.push("Invalid 'model' field (must be a string or array)");
  }
  if (data.models !== undefined && (!Array.isArray(data.models) || data.models.some((m: any) => typeof m !== "string"))) {
    errors.push("Invalid 'models' field (must be an array of strings)");
  }
  if (data.fallback !== undefined) {
    if (typeof data.fallback !== "object" || Array.isArray(data.fallback)) {
      errors.push("Invalid 'fallback' field (expected an object of timing parameters)");
    } else if (data.fallback.models !== undefined) {
      errors.push("Invalid 'fallback.models' — declare models once at top level via 'models'");
    }
  }
  if (data.agent !== undefined && typeof data.agent !== "string") {
    errors.push("Invalid 'agent' field (must be a string)");
  }
  if (data.timeout !== undefined) {
    try { parseTimeout(data.timeout); }
    catch { errors.push("Invalid 'timeout' field (must be a positive duration such as '30m' or numeric seconds)"); }
  }
  if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
    errors.push("Invalid 'enabled' field (must be a boolean)");
  }
  if (data.wrap_up !== undefined) {
    if (typeof data.wrap_up !== "object" || Array.isArray(data.wrap_up) || data.wrap_up === null) {
      errors.push("Invalid 'wrap_up' field (expected an object with enabled/minutes/prompt)");
    } else {
      if (data.wrap_up.enabled !== undefined && typeof data.wrap_up.enabled !== "boolean") {
        errors.push("Invalid 'wrap_up.enabled' (must be a boolean)");
      }
      if (
        data.wrap_up.minutes !== undefined &&
        (!Number.isInteger(data.wrap_up.minutes) || data.wrap_up.minutes <= 0)
      ) {
        errors.push("Invalid 'wrap_up.minutes' (must be a positive integer)");
      }
      if (
        data.wrap_up.grace_seconds !== undefined &&
        (!Number.isInteger(data.wrap_up.grace_seconds) || data.wrap_up.grace_seconds <= 0)
      ) {
        errors.push("Invalid 'wrap_up.grace_seconds' (must be a positive integer)");
      }
      if (data.wrap_up.prompt !== undefined && typeof data.wrap_up.prompt !== "string") {
        errors.push("Invalid 'wrap_up.prompt' (must be a string)");
      }
    }
  }
  if (
    data.wrap_up_minutes !== undefined &&
    (!Number.isInteger(data.wrap_up_minutes) || data.wrap_up_minutes <= 0)
  ) {
    errors.push("Invalid 'wrap_up_minutes' (must be a positive integer)");
  }
  if (
    data.wrap_up_grace_seconds !== undefined &&
    (!Number.isInteger(data.wrap_up_grace_seconds) || data.wrap_up_grace_seconds <= 0)
  ) {
    errors.push("Invalid 'wrap_up_grace_seconds' (must be a positive integer)");
  }
  if (data.wrap_up_prompt !== undefined && typeof data.wrap_up_prompt !== "string") {
    errors.push("Invalid 'wrap_up_prompt' (must be a string)");
  }
  return errors;
}
