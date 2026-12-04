import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { TaskDatabase } from "../src/db.ts";
import {
  decideLaunch,
  DEFAULT_MAX_WINDOW_RECOVERIES,
  DEFAULT_RELAUNCH_COOLDOWN_MS,
  RESUME_PROMPT,
  type LaunchGuardInput,
  type PromptMode,
} from "../src/cli/launch-guard.ts";
import { getOpenWindowStart } from "../src/scheduler.ts";
import { runTick } from "../src/cli/tick.ts";

// ---------------------------------------------------------------------------
// Pure decision matrix
// ---------------------------------------------------------------------------

const NOW = new Date("2026-01-05T18:00:00Z");

function input(overrides: Partial<LaunchGuardInput> = {}): LaunchGuardInput {
  return {
    now: NOW,
    due: true,
    guardOpen: true,
    activeRun: false,
    activeGoal: false,
    lastRun: null,
    windowKey: "2026-01-05T17:00:00Z",
    state: null,
    cooldownMs: DEFAULT_RELAUNCH_COOLDOWN_MS,
    maxRecoveries: DEFAULT_MAX_WINDOW_RECOVERIES,
    ...overrides,
  };
}

function launched(overrides: Partial<LaunchGuardInput> = {}) {
  return {
    window_key: "2026-01-05T17:00:00Z",
    launches: 1,
    recoveries: 0,
    last_launch_at: NOW.toISOString(),
    last_outcome: null as "completed" | "failed" | null,
    ...overrides,
  };
}

describe("decideLaunch: no redundant re-injection", () => {
  test("first launch in a window sends the full brief", () => {
    expect(decideLaunch(input())).toMatchObject({ launch: true, mode: "full", reason: "fresh" });
  });

  test("an active native /goal blocks re-injection even with no running worker", () => {
    const d = decideLaunch(input({ activeGoal: true }));
    expect(d.launch).toBe(false);
    expect(d.reason).toBe("active-goal");
  });

  test("an active run row blocks a second worker", () => {
    expect(decideLaunch(input({ activeRun: true })).reason).toBe("active-run");
  });

  test("a completed run in the same window is not relaunched", () => {
    const d = decideLaunch(
      input({
        state: launched(),
        lastRun: { status: "completed", started_at: NOW.toISOString(), completed_at: NOW.toISOString() },
      })
    );
    expect(d.launch).toBe(false);
    expect(d.reason).toBe("window-complete");
  });

  test("a new window generation resets the circuit and allows a fresh full brief", () => {
    const d = decideLaunch(
      input({
        state: launched({ window_key: "yesterday", launches: 9, recoveries: 9 }),
        lastRun: { status: "completed", started_at: NOW.toISOString(), completed_at: NOW.toISOString() },
      })
    );
    expect(d).toMatchObject({ launch: true, mode: "full", reason: "fresh" });
  });

  test("closed guard and unmet cron gate hold the launch", () => {
    expect(decideLaunch(input({ guardOpen: false })).reason).toBe("guard-closed");
    expect(decideLaunch(input({ due: false })).reason).toBe("not-due");
  });
});

describe("decideLaunch: bounded crash recovery", () => {
  const crashed = (endedAt: Date = NOW) => ({
    status: "failed",
    started_at: endedAt.toISOString(),
    completed_at: endedAt.toISOString(),
  });

  test("a crashed run inside cooldown is not relaunched", () => {
    const d = decideLaunch(input({ state: launched(), lastRun: crashed() }));
    expect(d.launch).toBe(false);
    expect(d.reason).toBe("cooldown");
  });

  test("after cooldown a crash resumes with a short nudge, never the full brief", () => {
    const after = new Date(NOW.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    const d = decideLaunch(input({ now: after, state: launched(), lastRun: crashed() }));
    expect(d).toMatchObject({ launch: true, mode: "resume", reason: "recovery" });
    expect(RESUME_PROMPT.length).toBeLessThan(300);
    expect(RESUME_PROMPT.toLowerCase()).not.toContain("deliberately long task brief");
  });

  test("the circuit opens after the recovery budget is exhausted", () => {
    const after = new Date(NOW.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    const d = decideLaunch(
      input({
        now: after,
        state: launched({ recoveries: DEFAULT_MAX_WINDOW_RECOVERIES }),
        lastRun: crashed(),
      })
    );
    expect(d.launch).toBe(false);
    expect(d.reason).toBe("circuit-open");
  });

  test("missing window key never reuses stale circuit state", () => {
    const after = new Date(NOW.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    const d = decideLaunch(
      input({ now: after, windowKey: null, state: launched({ recoveries: 99 }), lastRun: crashed() })
    );
    expect(d).toMatchObject({ launch: true, mode: "full", reason: "fresh" });
  });

  test("a completed run with a recoverable judge-paused goal resumes after cooldown", () => {
    const after = new Date(NOW.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    const completed = {
      status: "completed",
      started_at: NOW.toISOString(),
      completed_at: NOW.toISOString(),
    };
    expect(
      decideLaunch(
        input({
          now: after,
          state: launched(),
          lastRun: completed,
          pausedGoalReason: "Goal not met: transient blocker",
        })
      )
    ).toMatchObject({ launch: true, mode: "resume", reason: "recovery" });
    expect(decideLaunch(input({ state: launched(), lastRun: completed })).reason).toBe("window-complete");
  });
});

describe("getOpenWindowStart", () => {
  test("returns null outside a window and a stable key inside it", () => {
    const windows = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "18:00", end: "23:59" }];
    expect(getOpenWindowStart(new Date("2026-01-05T17:00:00Z"), windows, "UTC")).toBeNull();
    const a = getOpenWindowStart(new Date("2026-01-05T18:30:00Z"), windows, "UTC");
    const b = getOpenWindowStart(new Date("2026-01-05T21:00:00Z"), windows, "UTC");
    expect(a?.toISOString()).toBe("2026-01-05T18:00:00.000Z");
    expect(b?.toISOString()).toBe(a?.toISOString());
  });
});

// ---------------------------------------------------------------------------
// runTick integration: no duplicated workers or prompts across ticks
// ---------------------------------------------------------------------------

let tmp: string;
let dbPath: string;
let goalDbPath: string;
let now: Date;
let spawns: Array<{ runId: string; mode: PromptMode }>;
const savedEnv = {
  dir: process.env.OPENCODE_TASKS_DIR,
  db: process.env.OPENCODE_TASKS_DB,
  goalDb: process.env.OPENCODE_DB,
};

const GOAL_PREFIX = "plugin:006f00700065006e0063006f00640065002e0067006f0061006c:session:";
const SID = "ses_antiloop";

function writeTask() {
  writeFileSync(
    join(tmp, "tasks", "watch.md"),
    [
      "---",
      "description: Continuous watcher",
      "schedule:",
      "  timezone: UTC",
      "  windows:",
      "    - days: [0, 1, 2, 3, 4, 5, 6]",
      '      start: "00:00"',
      '      end: "23:59"',
      "  on_close: stop",
      `cwd: ${tmp}`,
      "session_name: antiloop",
      "models: [test/model]",
      "fallback:",
      "  test_count: 1",
      "goal:",
      "  enabled: true",
      "  objective: Keep watching the system",
      "---",
      "This is a deliberately long task brief that must not be re-injected on every tick. ".repeat(30),
      "",
    ].join("\n")
  );
}

function mapSession() {
  const db = new TaskDatabase(dbPath);
  try {
    db.upsertSessionMapping("antiloop", SID, "watch");
  } finally {
    db.close();
  }
}

function setGoal(status: string, objective = "Keep watching the system") {
  const odb = new Database(goalDbPath);
  try {
    odb.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)");
    odb.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      `${GOAL_PREFIX}${SID}`,
      JSON.stringify({ status, objective, updatedAt: now.getTime() })
    );
  } finally {
    odb.close();
  }
}

function tick(at: Date) {
  now = at;
  return runTick({
    now: at,
    cooldownMs: DEFAULT_RELAUNCH_COOLDOWN_MS,
    maxRecoveries: 2,
    spawnWorker: (_cliPath, runId, isOneoff, mode) => {
      if (!isOneoff) spawns.push({ runId, mode });
      return process.pid; // a live PID: the reaper leaves this fake worker alone
    },
  });
}

function finishLastRun(status: "completed" | "failed", at: Date) {
  const last = spawns[spawns.length - 1];
  const db = new TaskDatabase(dbPath);
  try {
    db.completeTaskRun(last.runId, status, undefined, at.toISOString());
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "opencode-task-antiloop-"));
  mkdirSync(join(tmp, "tasks"));
  dbPath = join(tmp, "tasks.db");
  goalDbPath = join(tmp, "opencode.db");
  now = new Date("2026-01-05T12:00:00Z");
  spawns = [];
  process.env.OPENCODE_TASKS_DIR = join(tmp, "tasks");
  process.env.OPENCODE_TASKS_DB = dbPath;
  process.env.OPENCODE_DB = goalDbPath;
  writeTask();
  mapSession();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("guard state persistence", () => {
  test("prompt mode round-trips, outcomes are recorded, and a new window resets the budget", () => {
    const db = new TaskDatabase(dbPath);
    try {
      const run = db.createTaskRun("watch", { promptMode: "resume", startedAt: NOW.toISOString() });
      expect(db.getRunningTaskRuns().find((r) => r.id === run.id)?.prompt_mode).toBe("resume");

      db.recordLaunch("watch", "window-1", "resume", NOW.toISOString());
      db.completeTaskRun(run.id, "failed", "crash", NOW.toISOString());
      expect(db.getGuardState("watch")).toMatchObject({
        window_key: "window-1",
        launches: 1,
        recoveries: 1,
        last_outcome: "failed",
      });

      db.recordLaunch("watch", "window-2", "full", NOW.toISOString());
      expect(db.getGuardState("watch")).toMatchObject({
        window_key: "window-2",
        launches: 1,
        recoveries: 0,
        last_outcome: null,
      });
    } finally {
      db.close();
    }
  });
});

describe("runTick anti-loop", () => {
  test("does not re-inject the brief while the native /goal is active", async () => {
    setGoal("active");
    await tick(now);
    await tick(new Date(now.getTime() + 60_000));
    await tick(new Date(now.getTime() + 120_000));
    expect(spawns).toHaveLength(0);
  });

  test("a completed worker is not relaunched inside the same window", async () => {
    await tick(now);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].mode).toBe("full");

    finishLastRun("completed", now);
    await tick(new Date(now.getTime() + 60_000));
    await tick(new Date(now.getTime() + 120_000));
    expect(spawns).toHaveLength(1);
  });

  test("a crashed worker recovers once with a nudge after cooldown, then the circuit opens", async () => {
    await tick(now);
    expect(spawns[0].mode).toBe("full");

    const failedAt = now;
    finishLastRun("failed", failedAt);
    await tick(new Date(failedAt.getTime() + 60_000)); // cooldown
    expect(spawns).toHaveLength(1);

    const r1 = new Date(failedAt.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    await tick(r1);
    expect(spawns).toHaveLength(2);
    expect(spawns[1].mode).toBe("resume");

    finishLastRun("failed", r1);
    const r2 = new Date(r1.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000);
    await tick(r2);
    expect(spawns).toHaveLength(3);
    expect(spawns[2].mode).toBe("resume");

    finishLastRun("failed", r2);
    await tick(new Date(r2.getTime() + DEFAULT_RELAUNCH_COOLDOWN_MS + 1000));
    expect(spawns).toHaveLength(3); // circuit open — no fourth launch
  });

  test("goal completion does not restart the same window with the full brief", async () => {
    await tick(now);
    finishLastRun("completed", now);
    setGoal("completed");
    await tick(new Date(now.getTime() + 60_000));
    await tick(new Date(now.getTime() + 300_000));
    expect(spawns).toHaveLength(1);
  });
});
