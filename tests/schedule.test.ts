import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import matter from "gray-matter";
import {
  RegimeEvaluator,
  isScheduleDue,
  isWithinWindows,
  normalizeSchedule,
  parseTaskFrontmatter,
  validateSchedule,
} from "../src/scheduler.ts";
import { parseTaskFile } from "../src/cli/parse.ts";

const ASSETS = resolve(import.meta.dir, "../../../../assets/tasks");
const NTL = resolve(ASSETS, "name-that-llm.md");
const QWEN = resolve(ASSETS, "qwen-06b-research-continuation.md");

const NTL_WINDOWS = [
  { days: [1, 2, 3, 4], start: "18:10", end: "07:45" },
  { days: [5], start: "18:10", end: "23:59" },
  { days: [6, 0], start: "00:00", end: "23:59" },
];

describe("polymorphic schedule normalization", () => {
  test("cron string", () => {
    const s = normalizeSchedule({ schedule: "*/5 * * * *" });
    expect(s.kind).toBe("cron");
    expect(s.cron).toBe("*/5 * * * *");
    expect(s.windows).toEqual([]);
    expect(s.display).toBe("*/5 * * * *");
  });

  test("window object with defaults", () => {
    const s = normalizeSchedule({ schedule: { windows: [{ days: [6, 0], start: "00:00", end: "23:59" }] } });
    expect(s.kind).toBe("window");
    expect(s.cron).toBe(null);
    expect(s.timezone).toBe("UTC");
    expect(s.onClose).toBe("stop");
    expect(s.windows).toHaveLength(1);
  });

  test("window object keeps timezone and on_close", () => {
    const s = normalizeSchedule({ schedule: { timezone: "CET", windows: NTL_WINDOWS, on_close: "continue" } });
    expect(s.kind).toBe("window");
    expect(s.timezone).toBe("CET");
    expect(s.onClose).toBe("continue");
    expect(s.windows).toHaveLength(3);
  });

  test("legacy when + guard.allowed_windows normalize as a guarded cron", () => {
    const s = normalizeSchedule({ when: "10 18 * * *", guard: { allowed_windows: NTL_WINDOWS, timezone: "CET" } });
    expect(s.kind).toBe("cron");
    expect(s.cron).toBe("10 18 * * *");
    expect(s.windows).toHaveLength(3);
    expect(s.timezone).toBe("CET");
    expect(s.display).toContain("[guarded]");
  });

  test("validateSchedule accepts both forms and rejects malformed ones", () => {
    expect(validateSchedule(normalizeSchedule({ schedule: "*/5 * * * *" }))).toEqual([]);
    expect(validateSchedule(normalizeSchedule({ schedule: "not a cron" })).length).toBeGreaterThan(0);
    expect(validateSchedule(normalizeSchedule({})).length).toBeGreaterThan(0);
    expect(validateSchedule(normalizeSchedule({ schedule: { timezone: "CET", windows: NTL_WINDOWS } }))).toEqual([]);
    expect(validateSchedule(normalizeSchedule({ schedule: { windows: [] } })).length).toBeGreaterThan(0);
    expect(validateSchedule(normalizeSchedule({ schedule: { timezone: "Mars/Olympus", windows: NTL_WINDOWS } })).length).toBeGreaterThan(0);
    expect(validateSchedule(normalizeSchedule({ schedule: { windows: [{ days: [9], start: "xx", end: "23:59" }] } })).length).toBeGreaterThan(0);
  });
});

describe("window guard evaluation", () => {
  test("CET timezone, overnight windows, weekend full days", () => {
    const open = (iso: string) => isWithinWindows(new Date(iso), NTL_WINDOWS, "CET");
    // Mon 18:10 CET -> open; 17:00 CET -> closed.
    expect(open("2026-01-05T17:10:00Z")).toBe(true);
    expect(open("2026-01-05T16:00:00Z")).toBe(false);
    // Tue 03:00 CET and Fri 03:00 CET -> inside Mon-Thu 18:10-07:45 overnight window.
    expect(open("2026-01-06T02:00:00Z")).toBe(true);
    expect(open("2026-01-09T02:00:00Z")).toBe(true);
    // Fri midday -> closed; Sat midday -> open.
    expect(open("2026-01-09T11:00:00Z")).toBe(false);
    expect(open("2026-01-10T11:00:00Z")).toBe(true);
  });

  test("RegimeEvaluator uses windows from the schedule for on_close", () => {
    const regime = new RegimeEvaluator(parseTaskFrontmatter({
      schedule: { timezone: "CET", windows: NTL_WINDOWS, on_close: "stop" },
    }));
    expect(regime.evaluateGuard(new Date("2026-01-05T17:10:00Z"))).toBe(true);
    expect(regime.evaluateGuard(new Date("2026-01-05T16:00:00Z"))).toBe(false);
    expect(parseTaskFrontmatter({
      schedule: { timezone: "CET", windows: NTL_WINDOWS, on_close: "stop" },
    }).B).toEqual({ type: "until_guard_closes" });
    expect(parseTaskFrontmatter({
      schedule: { timezone: "CET", windows: NTL_WINDOWS, on_close: "continue" },
    }).B).toEqual({ type: "unlimited" });
  });

  test("isScheduleDue: window tasks always due, cron tasks use last-run gate", () => {
    const now = new Date("2026-01-05T17:10:00Z");
    expect(isScheduleDue({ cron: "* * * * *", continuous: true }, now.toISOString(), now)).toBe(true);
    expect(isScheduleDue({ cron: "*/5 * * * *" }, now.toISOString(), now)).toBe(false);
    expect(isScheduleDue({ cron: "*/5 * * * *" }, new Date(now.getTime() - 3600_000).toISOString(), now)).toBe(true);
  });
});

describe("task assets", () => {
  test("name-that-llm.md is a continuous window task with a single models chain", () => {
    const raw = matter(readFileSync(NTL, "utf8"));
    expect(raw.data.schedule).toBeObject();
    expect(raw.data.when).toBeUndefined();
    expect(raw.data.guard).toBeUndefined();
    expect(raw.data.budget).toBeUndefined();
    expect(raw.data.fallback.models).toBeUndefined();
    expect(raw.data.models).toHaveLength(2);

    const task = parseTaskFile(NTL);
    expect(task.schedule.kind).toBe("window");
    expect(task.T.continuous).toBe(true);
    expect(task.when).toBe(null);
    expect(task.B.type).toBe("until_guard_closes");
    expect(task.G.allowed_windows).toHaveLength(3);
    expect(task.F.models).toEqual(raw.data.models);
    expect(task.F.response_wait_sec).toBe(45);
    expect(task.wrapUp.graceSeconds).toBe(15);
  });

  test("qwen-06b-research-continuation.md is a periodic cron task", () => {
    const raw = matter(readFileSync(QWEN, "utf8"));
    expect(raw.data.schedule).toBe("*/5 * * * *");
    expect(raw.data.models).toEqual(["openai/gpt-6.1-sol-fast"]);

    const task = parseTaskFile(QWEN);
    expect(task.schedule.kind).toBe("cron");
    expect(task.when).toBe("*/5 * * * *");
    expect(task.T.continuous).toBeUndefined();
    expect(task.F.models).toEqual(["openai/gpt-6.1-sol-fast"]);
  });
});
