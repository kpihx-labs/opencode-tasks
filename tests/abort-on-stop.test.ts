import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskDatabase } from "../src/db.ts";
import { cancelTaskRunByName, pauseTask } from "../src/cli/cancel.ts";
import { abortSession } from "../src/cli/opencode-api.ts";
import { runTick } from "../src/cli/tick.ts";

/**
 * Regression: stopping a task used to only SIGTERM the `opencode run` PID.
 * That kills the CLI but leaves the server-owned session alive, so background
 * shells spawned through opencode-pty kept running. Every stop path must also
 * abort the session.
 */

const SID = "ses_abort";
const TRACE: string[] = [];

let tmp: string;
let tasksDir: string;
let dbPath: string;
let fakeBin: string;
let callLog: string;
const savedEnv = {
  dir: process.env.OPENCODE_TASKS_DIR,
  db: process.env.OPENCODE_TASKS_DB,
  bin: process.env.OPENCODE_BIN,
  log: process.env.OC_CALL_LOG,
  abortExit: process.env.OC_ABORT_EXIT,
};

function writeTask(opts: { end?: string; timeout?: string } = {}) {
  writeFileSync(
    join(tasksDir, "watch.md"),
    [
      "---",
      "description: Abort-on-stop watcher",
      "schedule:",
      "  timezone: UTC",
      "  windows:",
      "    - days: [0, 1, 2, 3, 4, 5, 6]",
      '      start: "00:00"',
      `      end: "${opts.end ?? "23:59"}"`,
      "  on_close: stop",
      `cwd: ${tmp}`,
      "session_name: abortstop",
      "models: [test/model]",
      "fallback:",
      "  test_count: 1",
      ...(opts.timeout ? [`timeout: ${opts.timeout}`] : []),
      "---",
      "Long brief.",
      "",
    ].join("\n")
  );
}

/** Real run row (live PID = this process so no reaper ever signals anything). */
function startRun(startedAt: Date, withSession = true): string {
  const db = new TaskDatabase(dbPath);
  try {
    const run = db.createTaskRun("watch", { startedAt: startedAt.toISOString() });
    db.setTaskRunPid(run.id, process.pid);
    if (withSession) {
      db.setTaskRunSessionId(run.id, SID);
      db.upsertSessionMapping("abortstop", SID, "watch");
    }
    return run.id;
  } finally {
    db.close();
  }
}

function readRun(runId: string) {
  const db = new TaskDatabase(dbPath);
  try {
    return db.getRecentTaskRuns(20, "watch").find((r) => r.id === runId)!;
  } finally {
    db.close();
  }
}

/**
 * Hooks that record into TRACE so call order can be asserted. `goalCommand`
 * drives the CLI stop paths, `pauseGoal` the tick shutdown path.
 */
function tracingHooks(abortOk = true) {
  const goal = (sid: string, text: "pause" | "resume") => {
    TRACE.push(`goal:${text}:${sid}`);
    return true;
  };
  return {
    goalCommand: goal,
    pauseGoal: (sid: string) => goal(sid, "pause"),
    abortSession: (sid: string) => {
      TRACE.push(`abort:${sid}`);
      return abortOk;
    },
    gracefulStop: async (pid: number, graceMs: number) => {
      TRACE.push(`stop:${pid}:${graceMs}`);
      return "terminated" as const;
    },
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "opencode-task-abort-"));
  tasksDir = join(tmp, "tasks");
  mkdirSync(tasksDir);
  dbPath = join(tmp, "tasks.db");
  callLog = join(tmp, "opencode-calls.log");
  fakeBin = join(tmp, "opencode");
  // Fake CLI: logs argv; /abort exits with OC_ABORT_EXIT (1 = route missing).
  writeFileSync(
    fakeBin,
    [
      "#!/bin/sh",
      'echo "$@" >> "$OC_CALL_LOG"',
      'case "$*" in',
      '  *"/abort") exit "${OC_ABORT_EXIT:-0}" ;;',
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n")
  );
  chmodSync(fakeBin, 0o755);
  writeFileSync(callLog, "");
  process.env.OPENCODE_TASKS_DIR = tasksDir;
  process.env.OPENCODE_TASKS_DB = dbPath;
  process.env.OPENCODE_BIN = fakeBin;
  process.env.OC_CALL_LOG = callLog;
  process.env.OC_ABORT_EXIT = "0";
  TRACE.length = 0;
  writeTask();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    const envKey =
      key === "dir"
        ? "OPENCODE_TASKS_DIR"
        : key === "db"
          ? "OPENCODE_TASKS_DB"
          : key === "bin"
            ? "OPENCODE_BIN"
            : key === "log"
              ? "OC_CALL_LOG"
              : "OC_ABORT_EXIT";
    if (value === undefined) delete process.env[envKey];
    else process.env[envKey] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

function calls(): string[] {
  return readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean);
}

// ---------------------------------------------------------------------------
// opencode-api: POST /api/session/:id/abort (+ interrupt fallback)
// ---------------------------------------------------------------------------

describe("abortSession", () => {
  test("POSTs /api/session/<sid>/abort and stops there when the route exists", () => {
    expect(abortSession(SID)).toBe(true);
    const log = calls();
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("api POST /api/session/ses_abort/abort");
    expect(log[0]).not.toContain("interrupt");
  });

  test("falls back to /api/session/<sid>/interrupt when /abort is unavailable", () => {
    process.env.OC_ABORT_EXIT = "1";
    expect(abortSession(SID)).toBe(true);
    const log = calls();
    expect(log).toHaveLength(2);
    expect(log[0]).toContain("/api/session/ses_abort/abort");
    expect(log[1]).toContain("/api/session/ses_abort/interrupt");
  });

  test("reports failure when neither route is available", () => {
    const failing = join(tmp, "opencode-failing");
    writeFileSync(failing, "#!/bin/sh\nexit 1\n");
    chmodSync(failing, 0o755);
    process.env.OPENCODE_BIN = failing;
    expect(abortSession(SID)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runTick: on_close: stop and timeout reaping must abort the session
// ---------------------------------------------------------------------------

describe("runTick shutdown aborts the session", () => {
  test("on_close: stop pauses /goal, aborts the session, then stops the tree", async () => {
    writeTask({ end: "20:00" }); // window already closed at 21:00
    const runId = startRun(new Date("2026-01-05T20:50:00Z"));

    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      gracefulStopMs: 111,
      spawnWorker: () => process.pid,
      sendWrapUp: () => true,
      ...tracingHooks(),
    });

    expect(TRACE).toEqual([`goal:pause:${SID}`, `abort:${SID}`, `stop:${process.pid}:111`]);
    const run = readRun(runId);
    expect(run.status).toBe("failed");
    expect(run.error).toContain(`aborted session ${SID}`);
  });

  test("timeout reaping aborts the session too", async () => {
    writeTask({ end: "23:59", timeout: "30m" });
    const runId = startRun(new Date("2026-01-05T20:00:00Z"));

    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      spawnWorker: () => process.pid,
      sendWrapUp: () => true,
      ...tracingHooks(),
    });

    expect(TRACE).toContain(`abort:${SID}`);
    expect(TRACE.indexOf(`abort:${SID}`)).toBeLessThan(TRACE.findIndex((t) => t.startsWith("stop:")));
    expect(readRun(runId).error).toContain(`aborted session ${SID}`);
  });

  test("a failed abort never blocks the stop (best-effort)", async () => {
    writeTask({ end: "20:00" });
    const runId = startRun(new Date("2026-01-05T20:50:00Z"));

    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      spawnWorker: () => process.pid,
      sendWrapUp: () => true,
      ...tracingHooks(false), // abort attempt fails
    });

    // Attempted, but the stop still happens and the failure is not recorded.
    expect(TRACE).toContain(`abort:${SID}`);
    expect(TRACE.some((t) => t.startsWith("stop:"))).toBe(true);
    const run = readRun(runId);
    expect(run.status).toBe("failed");
    expect(run.error).not.toContain("aborted session");
  });

  test("no abort is attempted when the session is unknown", async () => {
    writeTask({ end: "20:00" });
    const runId = startRun(new Date("2026-01-05T20:50:00Z"), false);

    await runTick({
      now: new Date("2026-01-05T21:00:00Z"),
      spawnWorker: () => process.pid,
      sendWrapUp: () => true,
      ...tracingHooks(),
    });

    expect(TRACE.some((t) => t.startsWith("abort:"))).toBe(false);
    expect(readRun(runId).error).not.toContain("aborted session");
  });
});

// ---------------------------------------------------------------------------
// CLI paths: pauseTask / cancelTaskRunByName
// ---------------------------------------------------------------------------

describe("CLI stop paths abort the session", () => {
  test("pauseTask aborts after pausing /goal and before signalling the tree", async () => {
    startRun(new Date());
    const res = await pauseTask("watch", { reason: "test", ...tracingHooks() });

    expect(res.ok).toBe(true);
    expect(TRACE).toEqual([`goal:pause:${SID}`, `abort:${SID}`, `stop:${process.pid}:15000`]);
    expect(res.message).toContain(`aborted session ${SID}`);
  });

  test("cancelTaskRunByName aborts the mapped session", async () => {
    startRun(new Date());
    const res = await cancelTaskRunByName("watch", tracingHooks());

    expect(res.ok).toBe(true);
    expect(TRACE).toContain(`abort:${SID}`);
    expect(res.message).toContain(`aborted session ${SID}`);
  });

  test("pauseTask --no-kill leaves the session alone", async () => {
    startRun(new Date());
    const res = await pauseTask("watch", { kill: false, reason: "test", ...tracingHooks() });

    expect(res.ok).toBe(true);
    expect(TRACE).toEqual([]);
  });

  test("pauseTask without a mapped session never calls abort", async () => {
    startRun(new Date(), false);
    const res = await pauseTask("watch", { reason: "test", ...tracingHooks() });

    expect(res.ok).toBe(true);
    expect(TRACE.some((t) => t.startsWith("abort:"))).toBe(false);
    expect(res.message).not.toContain("aborted session");
  });
});
