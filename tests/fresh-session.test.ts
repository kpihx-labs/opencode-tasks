import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALIASES, boolFlag, booleanFlagsForCommand, parseCliTokens, strFlag } from "../src/cli/args.ts";
import { resumeTask, runTaskNow } from "../src/cli/cancel.ts";
import { TaskDatabase } from "../src/db.ts";

const parse = (argv: string[]) => parseCliTokens(argv, booleanFlagsForCommand(argv));

let tmp: string;
let dbPath: string;
const savedEnv = { dir: process.env.OPENCODE_TASKS_DIR, db: process.env.OPENCODE_TASKS_DB };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "opencode-task-fresh-"));
  const tasksDir = join(tmp, "tasks");
  mkdirSync(tasksDir);
  dbPath = join(tmp, "tasks.db");
  writeFileSync(
    join(tasksDir, "sample.md"),
    [
      "---",
      'schedule: "*/5 * * * *"',
      `cwd: ${tmp}`,
      "fallback:",
      "  test_count: 1",
      "---",
      "Test prompt.",
      "",
    ].join("\n")
  );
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

function seedMappings(db: TaskDatabase): void {
  db.upsertSessionMapping("sample-session", "ses_sample", "sample");
  db.upsertSessionMapping("other-session", "ses_other", "other");
}

describe("--new / -n flag parsing", () => {
  test("--new and -n are booleans for resume and run", () => {
    for (const sub of ["resume", "enable", "run"]) {
      const long = parse([sub, "sample", "--new"]);
      const short = parse([sub, "sample", "-n"]);
      const leading = parse([sub, "-n", "sample"]);
      expect(long.positionals).toEqual([sub, "sample"]);
      expect(boolFlag(long.flags, "new", "n")).toBe(true);
      expect(boolFlag(short.flags, "new", "n")).toBe(true);
      expect(boolFlag(leading.flags, "new", "n")).toBe(true);
      expect(leading.positionals).toEqual([sub, "sample"]);
    }
  });

  test("absent flag leaves fresh-session false", () => {
    const parsed = parse(["resume", "sample"]);
    expect(boolFlag(parsed.flags, "new", "n")).toBe(false);
  });

  test("-n remains the --limit alias for list/runs/logs", () => {
    for (const sub of ["list", "ls", "runs", "logs"]) {
      const parsed = parse([sub, "-n", "5"]);
      expect(strFlag(parsed.flags, "limit", "n")).toBe("5");
      expect(boolFlag(parsed.flags, "new", "n")).toBe(false);
    }
  });

  test("subcommand aliases are resolved for boolean flags", () => {
    expect(ALIASES.enable).toBe("resume");
    expect(boolFlag(parse(["enable", "-n", "sample"]).flags, "new", "n")).toBe(true);
  });
});

describe("deleteSessionMappingsForTask", () => {
  test("clears only the target task's mappings", () => {
    const db = new TaskDatabase(dbPath);
    try {
      seedMappings(db);
      expect(db.getTaskSessionId("sample")).toBe("ses_sample");
      expect(db.deleteSessionMappingsForTask("sample")).toBe(1);
      expect(db.getTaskSessionId("sample")).toBeNull();
      expect(db.getSessionMapping("sample-session")).toBeNull();
      expect(db.getTaskSessionId("other")).toBe("ses_other");
      expect(db.getSessionMapping("other-session")?.session_id).toBe("ses_other");
    } finally {
      db.close();
    }
  });

  test("is a no-op for a task with no mapping", () => {
    const db = new TaskDatabase(dbPath);
    try {
      expect(db.deleteSessionMappingsForTask("never-ran")).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("resumeTask --new", () => {
  test("preserves the session map by default", async () => {
    const db = new TaskDatabase(dbPath);
    try {
      seedMappings(db);
    } finally {
      db.close();
    }

    const res = await resumeTask("sample");
    expect(res.ok).toBe(true);
    expect(res.details).not.toContain("fresh session on next run");

    const check = new TaskDatabase(dbPath);
    try {
      expect(check.getTaskSessionId("sample")).toBe("ses_sample");
    } finally {
      check.close();
    }
  });

  test("clears the task's session map with freshSession", async () => {
    const db = new TaskDatabase(dbPath);
    try {
      seedMappings(db);
    } finally {
      db.close();
    }

    const res = await resumeTask("sample", { freshSession: true });
    expect(res.ok).toBe(true);
    expect(res.message).toContain("fresh session");

    const check = new TaskDatabase(dbPath);
    try {
      expect(check.getTaskSessionId("sample")).toBeNull();
      expect(check.getSessionMapping("sample-session")).toBeNull();
      expect(check.getTaskSessionId("other")).toBe("ses_other");
    } finally {
      check.close();
    }
  });
});

describe("runTaskNow --new", () => {
  test("preserves the session map by default", async () => {
    const db = new TaskDatabase(dbPath);
    try {
      seedMappings(db);
    } finally {
      db.close();
    }

    const res = await runTaskNow("sample", { wait: true });
    expect(res.ok).toBe(true);

    const check = new TaskDatabase(dbPath);
    try {
      expect(check.getTaskSessionId("sample")).toBe("ses_sample");
    } finally {
      check.close();
    }
  });

  test("clears the session map before launching with freshSession", async () => {
    const db = new TaskDatabase(dbPath);
    try {
      seedMappings(db);
    } finally {
      db.close();
    }

    const res = await runTaskNow("sample", { wait: true, freshSession: true });
    expect(res.ok).toBe(true);
    expect(res.message).toContain("fresh session");

    const check = new TaskDatabase(dbPath);
    try {
      expect(check.getTaskSessionId("sample")).toBeNull();
      expect(check.getSessionMapping("sample-session")).toBeNull();
      expect(check.getTaskSessionId("other")).toBe("ses_other");
    } finally {
      check.close();
    }
  });
});
