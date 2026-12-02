/**
 * OpenCode 2 plugin entry point — Scheduled Tasks (opencode-task).
 *
 * 5-dimensional regime: T(trigger), G(guard), B(budget), F(fallback), J(goal).
 * /loop is purged: continuity uses OpenCode's native dynamic /goal judge.
 */
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import { readAllTasks } from "./src/cli/read.ts";
import { TaskDatabase, getDefaultDbPath } from "./src/db.ts";

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function matchRule(action: string, resources: string[], rule: any): boolean {
  if (!rule || typeof rule !== "object") return false;
  if (rule.action !== "*" && rule.action !== action) return false;
  const pat = String(rule.resource ?? "*");
  if (pat === "*") return true;
  const re = globToRegExp(pat);
  return resources.some((r) => re.test(r));
}

export default Plugin.define({
  id: "opencode-task",
  async setup(ctx: any) {
    const bootDb = new TaskDatabase();
    bootDb.close();

    // Slash command is the singular markdown command at
    // ~/.config/opencode/commands/task.md — the plugin deliberately registers
    // no slash command so `/tasks` is never proposed alongside `/task`.

    // Enforce per-task `permission` frontmatter rules natively in OpenCode 2
    if (ctx?.permission?.hook) {
      await ctx.permission.hook("evaluate", (event: any) => {
        if (!event?.sessionID || event.effect === "deny") return;
        const db = new TaskDatabase();
        let taskName: string | null = null;
        try {
          taskName = db.getSessionTaskName(event.sessionID);
        } finally {
          db.close();
        }
        if (!taskName) return;

        const { tasks } = readAllTasks(ctx?.options);
        const task = tasks.find((t: any) => t.name === taskName);
        const rules = Array.isArray(task?.permission) ? task.permission : [];
        if (!rules.length) return;

        const resources = Array.isArray(event.resources) ? event.resources.map(String) : [];
        let matchedEffect: "allow" | "deny" | null = null;
        let matchedResource = "";
        for (const rule of rules) {
          if (matchRule(String(event.action ?? ""), resources, rule)) {
            if (rule.effect === "deny" || rule.effect === "allow") {
              matchedEffect = rule.effect;
              matchedResource = String(rule.resource ?? "*");
            }
          }
        }
        if (matchedEffect === "deny") {
          event.effect = "deny";
          event.message = `Denied by task "${taskName}" permission rule (${matchedResource})`;
        } else if (matchedEffect === "allow" && event.effect === "ask") {
          event.effect = "allow";
        }
      });
    }

    trace("boot", "opencode-task ready", { db: getDefaultDbPath() });
    return () => {};
  },
});

function trace(scope: string, message: string, extra?: unknown): void {
  if (process.env.OPENCODE_TASKS_DEBUG !== "1") return;
  try {
    const suffix = extra === undefined ? "" : ` ${JSON.stringify(extra)}`;
    const logPath = process.env.OPENCODE_TASKS_LOG ?? join(tmpdir(), "opencode-task.log");
    appendFileSync(logPath, `${new Date().toISOString()} [${scope}] ${message}${suffix}\n`);
  } catch {}
}

export { TaskDatabase, getDefaultDbPath } from "./src/db.ts";
export {
  RegimeEvaluator,
  parseTaskFrontmatter,
  parseTimeout,
  getNextRunTime,
  getPreviousRunTime,
  isDue,
  isScheduleDue,
  isWithinWindows,
  normalizeSchedule,
  normalizeWrapUp,
  DEFAULT_WRAP_UP_MINUTES,
  DEFAULT_WRAP_UP_PROMPT,
  isWrapUpDue,
  remainingBeforeHardStop,
  timeUntilWindowClose,
  scheduleBudget,
  scheduleGuard,
  scheduleTrigger,
  validateSchedule,
  DEFAULT_TASK_TIMEOUT_MS,
} from "./src/scheduler.ts";
export { readAllTasks, readOpencodeTasksOptions } from "./src/cli/read.ts";
