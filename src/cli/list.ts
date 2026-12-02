import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { TaskDatabase } from "../db.js";
import { RegimeEvaluator, getNextRunTime } from "../scheduler.js";
import { readAllTasks } from "./read.js";
import { formatRelativeTime, formatStateBadge, formatTable, ui } from "./ui.js";

const GOAL_KV_PREFIX = "plugin:006f00700065006e0063006f00640065002e0067006f0061006c:session:";

export function readNativeGoalState(sessionId: string | null | undefined): any | null {
  if (!sessionId) return null;
  const dbPath = process.env.OPENCODE_DB ?? resolve(homedir(), ".local", "share", "opencode", "opencode.db");
  if (!existsSync(dbPath)) return null;
  const odb = new Database(dbPath, { readonly: true });
  try {
    const row = odb
      .query("SELECT value FROM kv WHERE key = ?")
      .get(`${GOAL_KV_PREFIX}${sessionId}`) as { value: string } | null;
    return row?.value ? JSON.parse(row.value) : null;
  } catch {
    return null;
  } finally {
    odb.close();
  }
}

export function listTasksData(options: { state?: string; limit?: number } = {}) {
  const { tasks, errors, options: pluginOpts } = readAllTasks();
  const db = new TaskDatabase();
  try {
    const items = tasks.map((t) => {
      const running = db.hasRunningTask(t.name);
      const lastRun = db.getLastTaskRun(t.name);
      const mapping = t.session_name ? db.getSessionMapping(t.session_name) : null;
      const regime = new RegimeEvaluator({ T: t.T, G: t.G, B: t.B, F: t.F, J: t.J });
      const guardOpen = regime.evaluateGuard();
      let nextTrigger: string | null = null;
      if (t.when) {
        try {
          nextTrigger = getNextRunTime(t.when).toISOString();
        } catch {}
      }

      const effectiveState = running ? "running" : t.enabled ? "active" : "paused";
      return {
        name: t.name,
        description: t.description,
        state: effectiveState,
        enabled: t.enabled,
        running,
        agent: t.agent,
        when: t.when,
        schedule: t.scheduleText,
        scheduleKind: t.schedule.kind,
        guardOpen,
        nextTrigger,
        goalEnabled: Boolean(t.J?.enabled),
        sessionName: t.session_name ?? null,
        sessionId: mapping?.session_id ?? null,
        lastRun: lastRun
          ? {
              id: lastRun.id,
              status: lastRun.status,
              startedAt: lastRun.started_at,
              completedAt: lastRun.completed_at,
              error: lastRun.error,
              pid: lastRun.pid,
            }
          : null,
        filePath: t.filePath,
      };
    });

    const filter = (options.state ?? "all").toLowerCase();
    const filtered = items
      .filter((item) => {
        if (filter === "all") return true;
        if (filter === "enabled") return item.enabled;
        if (filter === "disabled" || filter === "paused") return !item.enabled;
        return item.state === filter;
      })
      .slice(0, options.limit ?? 50);

    return { items: filtered, errors, tasksDir: pluginOpts.tasksDir };
  } finally {
    db.close();
  }
}

export function listTasks(options: { status?: string; state?: string; format?: string; limit?: number } = {}): string {
  const stateFilter = options.state ?? options.status ?? "all";
  const { items, errors } = listTasksData({ state: stateFilter, limit: options.limit });

  if (options.format === "json") {
    return JSON.stringify({ tasks: items, errors }, null, 2);
  }

  if (!items.length && !errors.length) {
    return ui.dim("No tasks found");
  }

  const rows = items.map((t) => {
    const guardBadge = t.guardOpen ? ui.green("open") : ui.yellow("closed");
    const sched = `${t.schedule} ${ui.dim("(")}${guardBadge}${ui.dim(")")}`;
    const next = t.enabled && t.nextTrigger ? formatRelativeTime(t.nextTrigger) : ui.dim("—");
    const last = t.lastRun
      ? `${formatStateBadge(t.lastRun.status)} ${ui.dim(formatRelativeTime(t.lastRun.startedAt))}`
      : ui.dim("never");
    const goal = t.goalEnabled ? ui.cyan("ON") : ui.dim("off");
    return [ui.bold(t.name), formatStateBadge(t.state), t.agent, sched, next, last, goal];
  });

  const out: string[] = [];
  if (rows.length) {
    out.push(formatTable(["NAME", "STATE", "AGENT", "SCHEDULE", "NEXT", "LAST RUN", "GOAL"], rows));
  }
  for (const e of errors) {
    out.push(`${ui.redBold("Error:")} ${e.file}: ${e.error}`);
  }
  return out.join("\n");
}

export function formatTaskShow(taskName: string, format = "text"): string {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) {
    return format === "json"
      ? JSON.stringify({ error: `Task "${taskName}" not found` }, null, 2)
      : `${ui.redBold("Error:")} Task "${taskName}" not found`;
  }

  const db = new TaskDatabase();
  try {
    const running = db.hasRunningTask(taskName);
    const runs = db.getRecentTaskRuns(5, taskName);
    const mapping = task.session_name ? db.getSessionMapping(task.session_name) : null;
    const goalState = readNativeGoalState(mapping?.session_id);
    const regime = new RegimeEvaluator({ T: task.T, G: task.G, B: task.B, F: task.F, J: task.J });
    const guardOpen = regime.evaluateGuard();
    let nextTrigger: string | null = null;
    if (task.when) {
      try {
        nextTrigger = getNextRunTime(task.when).toISOString();
      } catch {}
    }

    const effectiveState = running ? "running" : task.enabled ? "active" : "paused";

    if (format === "json") {
      return JSON.stringify(
        {
          name: task.name,
          description: task.description,
          filePath: task.filePath,
          state: effectiveState,
          enabled: task.enabled,
          stateReason: task.stateReason ?? null,
          frontmatterEnabled: task.frontmatterEnabled,
          cwd: task.cwd,
          agent: task.agent,
          schedule: task.schedule,
          scheduleText: task.scheduleText,
          timeout: task.timeoutText,
          sessionName: task.session_name ?? null,
          sessionId: mapping?.session_id ?? null,
          nativeGoal: goalState,
          regime: {
            T: task.T,
            G: { ...task.G, currentlyOpen: guardOpen },
            B: task.B,
            F: task.F,
            J: task.J,
          },
          permission: task.permission ?? [],
          wrapUp: task.wrapUp ?? null,
          nextTrigger,
          recentRuns: runs,
        },
        null,
        2
      );
    }

    const kv = (k: string, v: string) => `  ${ui.dim(k.padEnd(14))} ${v}`;
    const lines: string[] = [
      `${ui.bold(task.name)}  ${formatStateBadge(effectiveState)}${task.stateReason ? ` ${ui.dim(`(${task.stateReason})`)}` : ""}`,
      ...(task.description ? [`  ${ui.dim(task.description)}`] : []),
      "",
      kv("File", task.filePath),
      kv("CWD", task.cwd),
      kv("Agent", task.agent),
      kv("Timeout", task.timeoutText),
      kv("Session", `${task.session_name ?? "ephemeral"}${mapping ? ` (${ui.cyan(mapping.session_id)})` : ""}`),
      kv("Schedule", `${task.scheduleText}${nextTrigger ? ui.dim(`  next: ${nextTrigger} (${formatRelativeTime(nextTrigger)})`) : ""}`),
      kv("G Guard", `${guardOpen ? ui.green("OPEN") : ui.yellow("CLOSED")}  ${ui.dim(JSON.stringify(task.G))}`),
      kv("B Budget", JSON.stringify(task.B)),
      kv("F Fallback", JSON.stringify(task.F?.models ?? [])),
      kv("J Goal", task.J?.enabled ? task.J.objective : ui.dim("disabled")),
      ...(goalState
        ? [kv("Goal Runtime", `${formatStateBadge(goalState.status)}  rounds=${goalState.rounds ?? 0}/${goalState.maxRounds ?? 50}${goalState.reason ? ` — ${goalState.reason}` : ""}`)]
        : []),
      kv(
        "Wrap-up",
        task.wrapUp?.enabled
          ? `${task.wrapUp.minutes}m before hard stop, ${task.wrapUp.graceSeconds ?? 15}s grace${task.wrapUp.explicit ? "" : ui.dim(" (default)")}`
          : ui.dim("disabled")
      ),
      kv("Permissions", task.permission?.length ? `${task.permission.length} rule(s)` : ui.dim("inherit defaults")),
    ];

    if (runs.length) {
      lines.push("");
      lines.push(ui.bold("RECENT RUNS"));
      lines.push(
        formatTable(
          ["RUN ID", "STATUS", "STARTED", "ENDED", "SESSION", "ERROR"],
          runs.map((r) => [
            r.id.slice(0, 8),
            formatStateBadge(r.status),
            formatRelativeTime(r.started_at),
            r.completed_at ? formatRelativeTime(r.completed_at) : ui.dim("—"),
            r.session_id ? ui.cyan(r.session_id.slice(0, 16)) : ui.dim("—"),
            r.error ? ui.red(r.error.slice(0, 48)) : ui.dim("—"),
          ])
        )
      );
    }

    return lines.join("\n");
  } finally {
    db.close();
  }
}

export function formatTaskSummary(taskName: string): string {
  return formatTaskShow(taskName, "text");
}
