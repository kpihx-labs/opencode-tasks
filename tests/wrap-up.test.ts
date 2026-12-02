import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskDatabase } from "../src/db.ts";
import {
  DEFAULT_GRACE_SECONDS,
  DEFAULT_WRAP_UP_MINUTES,
  DEFAULT_WRAP_UP_PROMPT,
  graceSecondsToMs,
  isWrapUpDue,
  normalizeSchedule,
  normalizeWrapUp,
  remainingBeforeHardStop,
  timeUntilWindowClose,
} from "../src/scheduler.ts";
import { parseTaskFile } from "../src/cli/parse.ts";
import { runTick } from "../src/cli/tick.ts";
import { pauseTask } from "../src/cli/cancel.ts";
import { DEFAULT_GRACE_MS, gracefulStopProcessTree, isSignallable } from "../src/cli/stop.ts";

// ---------------------------------------------------------------------------
// Pure: normalization + due math
// ---------------------------------------------------------------------------

const WEEKEND = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59" }];

describe("normalizeWrapUp", () => {
  test("windowed tasks default to enabled, 30 minutes, default prompt", () => {
    const w = normalizeWrapUp({ schedule: { windows: WEEKEND } }, normalizeSchedule({ schedule: { windows: WEEKEND } }));
    expect(w.enabled).toBe(true);
    expect(w.minutes).toBe(DEFAULT_WRAP_UP_MINUTES);
    expect(w.minutes).toBe(30);
    expect(w.prompt).toBe(DEFAULT_WRAP_UP_PROMPT);
    expect(w.explicit).toBe(false);
  });

  test("timed cron tasks default to enabled; untimed cron tasks opt in", () => {
    const cron = normalizeSchedule({ schedule: "*/5 * * * *" });
    expect(normalizeWrapUp({ schedule: "*/5 * * * *" }, cron).enabled).toBe(false);
    expect(normalizeWrapUp({ schedule: "*/5 * * * *", timeout: "2h" }, cron).enabled).toBe(true);
    expect(normalizeWrapUp({ schedule: "*/5 * * * *", budget: { type: "fixed_minutes", max_minutes: 90 } }, cron).enabled).toBe(true);
  });

  test("nested overrides win over flat aliases; explicit disable wins over defaults", () => {
    expect(normalizeWrapUp({ wrap_up: { minutes: 15, prompt: "custom" }, wrap_up_minutes: 45, wrap_up_prompt: "flat" })).toMatchObject({
      minutes: 15,
      prompt: "custom",
      explicit: false,
    });
    expect(normalizeWrapUp({ wrap_up_minutes: 12, wrap_up_prompt: "flat prompt" })).toMatchObject({
      minutes: 12,
      prompt: "flat prompt",
    });
    expect(normalizeWrapUp({ schedule: { windows: WEEKEND }, wrap_up: { enabled: false } })).toMatchObject({
      enabled: false,
      explicit: true,
      minutes: 30,
    });
    expect(normalizeWrapUp({ schedule: "*/5 * * * *", wrap_up: { enabled: true, minutes: 5 } })).toMatchObject({
      enabled: true,
      explicit: true,
      minutes: 5,
    });
  });

  test("garbage minutes fall back to the default", () => {
    expect(normalizeWrapUp({ wrap_up: { minutes: -4 } }).minutes).toBe(30);
    expect(normalizeWrapUp({ wrap_up_minutes: 0 }).minutes).toBe(30);
    expect(normalizeWrapUp({ wrap_up: { minutes: 2.9 } }).minutes).toBe(2);
  });

  test("grace_seconds defaults to 15, is configurable, and aliases resolve", () => {
    // Default: the historical hardcoded 15s is now a declared field.
    expect(normalizeWrapUp({}).graceSeconds).toBe(DEFAULT_GRACE_SECONDS);
    expect(DEFAULT_GRACE_SECONDS).toBe(15);
    // Per-task override, nested and flat (nested wins).
    expect(normalizeWrapUp({ wrap_up: { grace_seconds: 45 } }).graceSeconds).toBe(45);
    expect(normalizeWrapUp({ wrap_up_grace_seconds: 90 }).graceSeconds).toBe(90);
    expect(
      normalizeWrapUp({ wrap_up: { grace_seconds: 20 }, wrap_up_grace_seconds: 99 }).graceSeconds
    ).toBe(20);
    // Garbage falls back to the default instead of producing a 0ms grace.
    expect(normalizeWrapUp({ wrap_up: { grace_seconds: 0 } }).graceSeconds).toBe(15);
    expect(normalizeWrapUp({ wrap_up: { grace_seconds: -5 } }).graceSeconds).toBe(15);
    expect(normalizeWrapUp({ wrap_up_grace_seconds: 1.5 }).graceSeconds).toBe(1);
    expect(graceSecondsToMs(45)).toBe(45_000);
    expect(graceSecondsToMs(undefined)).toBe(DEFAULT_GRACE_MS);
    expect(graceSecondsToMs(0)).toBe(DEFAULT_GRACE_MS);
  });
});

describe("isWrapUpDue / remainingBeforeHardStop", () => {
  const wrapUp = { enabled: true, minutes: 30 };

  test("fires inside the wrap-up window only", () => {
    expect(isWrapUpDue(30 * 60_000, wrapUp)).toBe(true);
    expect(isWrapUpDue(29 * 60_000, wrapUp)).toBe(true);
    expect(isWrapUpDue(31 * 60_000, wrapUp)).toBe(false);
    expect(isWrapUpDue(0, wrapUp)).toBe(false); // on_close owns a closed window
    expect(isWrapUpDue(-60_000, wrapUp)).toBe(false);
    expect(isWrapUpDue(Infinity, wrapUp)).toBe(false);
    expect(isWrapUpDue(60_000, { enabled: false, minutes: 30 })).toBe(false);
  });

  test("hard stop is the sooner of timeout and window budget", () => {
    const now = new Date("2026-01-05T21:00:00Z");
    const startedAt = now.toISOString();
    expect(remainingBeforeHardStop({ now, startedAt, timeoutMs: 3_600_000, budgetRemainingMs: 600_000 })).toBe(600_000);
    expect(remainingBeforeHardStop({ now, startedAt, timeoutMs: 1_800_000, budgetRemainingMs: 600_000 })).toBe(600_000);
    expect(remainingBeforeHardStop({ now, startedAt, timeoutMs: 3_600_000, budgetRemainingMs: Infinity })).toBe(3_600_000);
    expect(remainingBeforeHardStop({ now, startedAt: "not-a-date", timeoutMs: 3_600_000, budgetRemainingMs: 60_000 })).toBe(60_000);
    // A run that already outlived its timeout has no remaining time at all.
    expect(
      remainingBeforeHardStop({
        now,
        startedAt: new Date("2026-01-05T20:00:00Z").toISOString(),
        timeoutMs: 3_600_000,
        budgetRemainingMs: 600_000,
      })
    ).toBe(0);
  });

  test("timeUntilWindowClose is forward-looking and null without windows", () => {
    const windows = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "21:10" }];
    expect(timeUntilWindowClose(new Date("2026-01-05T21:00:00Z"), windows, "UTC")).toBe(10 * 60_000);
    expect(timeUntilWindowClose(new Date("2026-01-05T22:00:00Z"), windows, "UTC")).toBe(0);
    expect(timeUntilWindowClose(new Date("2026-01-05T22:00:00Z"), [], "UTC")).toBe(null);
  });
});

describe("parseTaskFile wrap_up", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "opencode-task-wrapup-parse-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const write = (frontmatter: string[]) => {
    const p = join(tmp, "t.md");
    writeFileSync(p, ["---", ...frontmatter, "---", "Body.", ""].join("\n"));
    return p;
  };

  test("nested wrap_up and flat aliases parse into the runtime task", () => {
    const p = write([
      "schedule:",
      "  windows:",
      "    - days: [0, 1, 2, 3, 4, 5, 6]",
      '      start: "00:00"',
      '      end: "23:59"',
      `cwd: ${tmp}`,
      "models: [m/x]",
      "wrap_up:",
      "  minutes: 20",
      "  prompt: Consolidate and commit.",
    ]);
    const task = parseTaskFile(p);
    expect(task.wrapUp).toMatchObject({ enabled: true, minutes: 20, graceSeconds: 15, prompt: "Consolidate and commit." });

    const flat = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up_minutes: 7",
      "wrap_up_prompt: flat",
    ]);
    expect(parseTaskFile(flat).wrapUp).toMatchObject({ enabled: false, minutes: 7, prompt: "flat", graceSeconds: 15 });
  });

  test("custom wrap_up.grace_seconds parses (nested and flat)", () => {
    const nested = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up:",
      "  grace_seconds: 45",
    ]);
    expect(parseTaskFile(nested).wrapUp.graceSeconds).toBe(45);

    const flat = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up_grace_seconds: 120",
    ]);
    expect(parseTaskFile(flat).wrapUp.graceSeconds).toBe(120);
  });

  test("invalid wrap_up fields fail validation", () => {
    const bad = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up:",
      "  minutes: -1",
      "  enabled: yes-please",
    ]);
    expect(() => parseTaskFile(bad)).toThrow(/wrap_up/);

    const badGrace = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up:",
      "  grace_seconds: 0",
    ]);
    expect(() => parseTaskFile(badGrace)).toThrow(/grace_seconds/);

    const badFlatGrace = write([
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "wrap_up_grace_seconds: -2",
    ]);
    expect(() => parseTaskFile(badFlatGrace)).toThrow(/wrap_up_grace_seconds/);
  });
});

// ---------------------------------------------------------------------------
// runTick integration: one-shot wrap-up injection + graceful on_close
// ---------------------------------------------------------------------------

let tmp: string;
let dbPath: string;
let tasksDir: string;
const savedEnv = { dir: process.env.OPENCODE_TASKS_DIR, db: process.env.OPENCODE_TASKS_DB };
const SID = "ses_wrapup";

function writeTask(opts: { end: string; wrapUp?: string[]; timeout?: string }) {
  writeFileSync(
    join(tasksDir, "watch.md"),
    [
      "---",
      "description: Wrap-up watcher",
      "schedule:",
      "  timezone: UTC",
      "  windows:",
      "    - days: [0, 1, 2, 3, 4, 5, 6]",
      '      start: "00:00"',
      `      end: "${opts.end}"`,
      "  on_close: stop",
      `cwd: ${tmp}`,
      "session_name: wrapup",
      "models: [test/model]",
      "fallback:",
      "  test_count: 1",
      ...(opts.timeout ? [`timeout: ${opts.timeout}`] : []),
      ...(opts.wrapUp ?? ["wrap_up:", "  minutes: 30"]),
      "---",
      "Long brief.",
      "",
    ].join("\n")
  );
}

function startRun(startedAt: Date): string {
  const db = new TaskDatabase(dbPath);
  try {
    const run = db.createTaskRun("watch", { startedAt: startedAt.toISOString() });
    db.setTaskRunPid(run.id, process.pid); // live PID: the reaper leaves it alone
    db.setTaskRunSessionId(run.id, SID);
    db.upsertSessionMapping("wrapup", SID, "watch");
    return run.id;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "opencode-task-wrapup-"));
  tasksDir = join(tmp, "tasks");
  mkdirSync(tasksDir);
  dbPath = join(tmp, "tasks.db");
  process.env.OPENCODE_TASKS_DIR = tasksDir;
  process.env.OPENCODE_TASKS_DB = dbPath;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("runTick wrap-up", () => {
  test("injects the wrap-up prompt once when inside the last minutes", async () => {
    writeTask({ end: "21:10" });
    startRun(new Date("2026-01-05T20:50:00Z"));
    const sent: Array<{ sid: string; prompt: string }> = [];

    const tick = (at: Date) =>
      runTick({
        now: at,
        sendWrapUp: (sid, prompt) => {
          sent.push({ sid, prompt });
          return true;
        },
        gracefulStop: async () => "terminated",
        pauseGoal: () => true,
      abortSession: () => true,
        spawnWorker: () => process.pid,
      });

    // 21:00 -> 10 minutes before the 21:10 close: inside the 30m wrap-up window.
    await tick(new Date("2026-01-05T21:00:00Z"));
    expect(sent).toHaveLength(1);
    expect(sent[0].sid).toBe(SID);
    expect(sent[0].prompt).toBe(DEFAULT_WRAP_UP_PROMPT);

    const db = new TaskDatabase(dbPath);
    try {
      const run = db.getRunningTaskRuns()[0];
      expect(run.wrap_up_sent_at).not.toBeNull();
    } finally {
      db.close();
    }

    // Later ticks must never re-inject: wrap_up_sent_at is the one-shot flag.
    await tick(new Date("2026-01-05T21:01:00Z"));
    await tick(new Date("2026-01-05T21:05:00Z"));
    expect(sent).toHaveLength(1);
  });

  test("does not inject before the wrap-up window opens", async () => {
    writeTask({ end: "21:10" });
    startRun(new Date("2026-01-05T20:00:00Z"));
    const sent: string[] = [];
    await runTick({
      now: new Date("2026-01-05T20:00:00Z"), // 70 minutes before close
      sendWrapUp: (_sid, prompt) => {
        sent.push(prompt);
        return true;
      },
      gracefulStop: async () => "terminated",
      pauseGoal: () => true,
      abortSession: () => true,
      spawnWorker: () => process.pid,
    });
    expect(sent).toHaveLength(0);
  });

  test("honours wrap_up.enabled: false", async () => {
    writeTask({ end: "21:10", wrapUp: ["wrap_up:", "  enabled: false"] });
    startRun(new Date("2026-01-05T20:00:00Z"));
    const sent: string[] = [];
    await runTick({
      now: new Date("2026-01-05T21:05:00Z"),
      sendWrapUp: (_sid, prompt) => {
        sent.push(prompt);
        return true;
      },
      gracefulStop: async () => "terminated",
      pauseGoal: () => true,
      abortSession: () => true,
      spawnWorker: () => process.pid,
    });
    expect(sent).toHaveLength(0);
  });

  test("does not stamp the flag when delivery fails (retries next tick)", async () => {
    writeTask({ end: "21:10" });
    startRun(new Date("2026-01-05T20:50:00Z"));
    let attempts = 0;
    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      sendWrapUp: () => {
        attempts++;
        return false;
      },
      gracefulStop: async () => "terminated",
      pauseGoal: () => true,
      abortSession: () => true,
      spawnWorker: () => process.pid,
    });
    expect(attempts).toBe(1);
    const db = new TaskDatabase(dbPath);
    try {
      expect(db.getRunningTaskRuns()[0].wrap_up_sent_at).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("runTick graceful on_close", () => {
  test("pauses /goal and SIGTERMs with a grace period instead of SIGKILLing", async () => {
    writeTask({ end: "20:00" }); // window already closed at 21:00
    const runId = startRun(new Date("2026-01-05T20:50:00Z"));
    const stops: Array<{ pid: number; graceMs: number }> = [];
    const goals: string[] = [];

    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      gracefulStopMs: 1234,
      gracefulStop: async (pid, graceMs) => {
        stops.push({ pid, graceMs });
        return "terminated";
      },
      pauseGoal: (sid) => {
        goals.push(sid);
        return true;
      },
      abortSession: () => true,
      sendWrapUp: () => true,
      spawnWorker: () => process.pid,
    });

    expect(stops).toEqual([{ pid: process.pid, graceMs: 1234 }]);
    expect(goals).toEqual([SID]);

    const db = new TaskDatabase(dbPath);
    try {
      const run = db.getRecentTaskRuns(1, "watch")[0];
      expect(run.id).toBe(runId);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("Guard window closed");
      expect(run.error).toContain("paused /goal");
      expect(run.error).toContain(`aborted session ${SID}`);
      expect(run.error).toContain("SIGTERM");
      expect(db.hasRunningTask("watch")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("timeout reaping is graceful too", async () => {
    writeTask({ end: "23:59", timeout: "30m" });
    const runId = startRun(new Date("2026-01-05T20:00:00Z"));
    const stops: number[] = [];
    await runTick({
      now: new Date("2026-01-05T21:00:00Z"), // 60m elapsed > 30m timeout
      gracefulStopMs: 999,
      gracefulStop: async (pid) => {
        stops.push(pid);
        return "killed";
      },
      pauseGoal: () => true,
      abortSession: () => true,
      sendWrapUp: () => true,
      spawnWorker: () => process.pid,
    });
    expect(stops).toEqual([process.pid]);
    const db = new TaskDatabase(dbPath);
    try {
      const run = db.getRecentTaskRuns(10, "watch").find((r) => r.id === runId)!;
      expect(run.status).toBe("failed");
      expect(run.error).toContain("timed out");
      expect(run.error).toContain("SIGKILL");
    } finally {
      db.close();
    }
  });

  test("defaults the graceful stop to 15s (wrap_up.grace_seconds absent)", async () => {
    writeTask({ end: "20:00" });
    startRun(new Date("2026-01-05T20:50:00Z"));
    const stops: number[] = [];
    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      gracefulStop: async (_pid, graceMs) => {
        stops.push(graceMs);
        return "terminated";
      },
      pauseGoal: () => true,
      abortSession: () => true,
      sendWrapUp: () => true,
      spawnWorker: () => process.pid,
    });
    expect(stops).toEqual([DEFAULT_GRACE_MS]);
    expect(DEFAULT_GRACE_MS).toBe(15_000);
  });

  test("honours a task's custom wrap_up.grace_seconds", async () => {
    writeTask({ end: "20:00", wrapUp: ["wrap_up:", "  minutes: 30", "  grace_seconds: 5"] });
    startRun(new Date("2026-01-05T20:50:00Z"));
    const stops: Array<{ pid: number; graceMs: number }> = [];
    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      gracefulStop: async (pid, graceMs) => {
        stops.push({ pid, graceMs });
        return "terminated";
      },
      pauseGoal: () => true,
      abortSession: () => true,
      sendWrapUp: () => true,
      spawnWorker: () => process.pid,
    });
    expect(stops).toEqual([{ pid: process.pid, graceMs: 5000 }]);
  });

  test("an injected gracefulStopMs still overrides the task's grace_seconds", async () => {
    writeTask({ end: "20:00", wrapUp: ["wrap_up:", "  grace_seconds: 5"] });
    startRun(new Date("2026-01-05T20:50:00Z"));
    const stops: number[] = [];
    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      gracefulStopMs: 777,
      gracefulStop: async (_pid, graceMs) => {
        stops.push(graceMs);
        return "terminated";
      },
      pauseGoal: () => true,
      abortSession: () => true,
      sendWrapUp: () => true,
      spawnWorker: () => process.pid,
    });
    expect(stops).toEqual([777]);
  });
});

// ---------------------------------------------------------------------------
// pauseTask / cancel: the task's grace_seconds drives the CLI shutdown
// ---------------------------------------------------------------------------

describe("pauseTask graceful stop", () => {
  test("uses the task's wrap_up.grace_seconds as the SIGTERM grace", async () => {
    writeTask({ end: "23:59", wrapUp: ["wrap_up:", "  minutes: 30", "  grace_seconds: 7"] });
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);

    const db = new TaskDatabase(dbPath);
    try {
      const run = db.createTaskRun("watch", { startedAt: new Date().toISOString() });
      db.setTaskRunPid(run.id, child.pid!);
    } finally {
      db.close();
    }

    // No session mapping is recorded, so the /goal pause is skipped entirely.
    const res = await pauseTask("watch", { reason: "test grace" });
    expect(res.ok).toBe(true);
    expect(res.message).toContain("7000ms grace");

    await waitForExit(child, 3000);
  });
});

// ---------------------------------------------------------------------------
// Real graceful escalation (SIGTERM -> grace -> SIGKILL)
// ---------------------------------------------------------------------------

function waitForExit(child: ReturnType<typeof spawn>, ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(), ms);
    child.on("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

describe("gracefulStopProcessTree", () => {
  test("never signals the scheduler's own process", async () => {
    expect(isSignallable(process.pid)).toBe(false);
    expect(await gracefulStopProcessTree(process.pid, { graceMs: 10, pollMs: 5 })).toBe("skipped");
    expect(await gracefulStopProcessTree(null)).toBe("skipped");
  });

  test("SIGTERMs a well-behaved worker and it exits within the grace period", async () => {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
    const outcome = await gracefulStopProcessTree(child.pid, { graceMs: 5000, pollMs: 25 });
    expect(outcome).toBe("terminated");
    await waitForExit(child, 2000);
  });

  test("escalates to SIGKILL when the worker ignores SIGTERM", async () => {
    const child = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 30"], { stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
    const outcome = await gracefulStopProcessTree(child.pid, { graceMs: 300, pollMs: 25 });
    expect(outcome).toBe("killed");
    await waitForExit(child, 2000);
    expect(() => process.kill(child.pid!, 0)).toThrow();
  });
});
