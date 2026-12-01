import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as readline from "node:readline/promises";
import { Database } from "bun:sqlite";
import matter from "gray-matter";
import { TaskDatabase } from "../db.js";
import { getNextRunTime, parseTimeout } from "../scheduler.js";
import { DEFAULT_TASK_AGENT } from "../types.js";
import { expandConfigPath, getDefaultDbPath, readAllTasks, readOpencodeTasksOptions } from "./read.js";
import { formatRelativeTime, formatStateBadge, formatTable, ui } from "./ui.js";

const SYSTEMD_SERVICE = "opencode-task.service";
const SYSTEMD_TIMER = "opencode-task.timer";
const CLI_ENTRY_PATH = resolve(import.meta.dirname, "..", "dist", "cli.js");

async function promptLine(rl: readline.Interface, label: string, def?: string): Promise<string> {
  const hint = def ? ` ${ui.dim(`[${def}]`)}` : "";
  const ans = (await rl.question(`${label}${hint}: `)).trim();
  return ans || def || "";
}

export async function createTaskCommand(
  name: string,
  opts: {
    schedule?: string;
    when?: string; // legacy alias for --schedule
    cwd?: string;
    prompt?: string;
    agent?: string;
    model?: string;
    goal?: string;
    session?: string;
    timeout?: string;
    description?: string;
    paused?: boolean;
  }
): Promise<{ ok: boolean; message: string }> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    return { ok: false, message: `Invalid task name "${name}" (use lowercase kebab-case, e.g. my-task)` };
  }

  const pluginOpts = readOpencodeTasksOptions();
  mkdirSync(pluginOpts.tasksDir, { recursive: true });
  const filePath = join(pluginOpts.tasksDir, `${name}.md`);
  if (existsSync(filePath)) {
    return { ok: false, message: `Task "${name}" already exists at ${filePath}` };
  }

  let { schedule, when, cwd, prompt, agent, model, goal, session, timeout, description } = opts;
  schedule = schedule ?? when; // canonical wins; legacy --when is accepted

  if ((!schedule || !prompt) && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      description = description ?? (await promptLine(rl, "Description", name));
      schedule = schedule ?? (await promptLine(rl, "Cron schedule (schedule)", "0 9 * * *"));
      cwd = cwd ?? (await promptLine(rl, "Working directory (cwd)", process.cwd()));
      agent = agent ?? (await promptLine(rl, "Agent", pluginOpts.configFlags.defaultAgent));
      model = model ?? (await promptLine(rl, "Model(s), comma-separated", "opencode-go/hy4-flash-free"));
      session = session ?? (await promptLine(rl, "Persistent session name", name));
      timeout = timeout ?? (await promptLine(rl, "Timeout", "60m"));
      goal = goal ?? (await promptLine(rl, "Native /goal objective (optional)", ""));
      prompt = prompt ?? (await promptLine(rl, "Task prompt", ""));
    } finally {
      rl.close();
    }
  }

  if (!schedule) return { ok: false, message: "Missing --schedule <cron> (e.g. --schedule '10 18 * * *')" };
  if (!prompt) return { ok: false, message: "Missing --prompt <text>" };
  try {
    getNextRunTime(schedule);
  } catch (err: any) {
    return { ok: false, message: `Invalid cron expression "${schedule}": ${err?.message ?? err}` };
  }
  if (timeout) {
    try {
      parseTimeout(timeout);
    } catch (err: any) {
      return { ok: false, message: err?.message ?? String(err) };
    }
  }

  const models = (model ? model.split(",") : ["opencode-go/hy4-flash-free"]).map((s) => s.trim()).filter(Boolean);
  const fm: Record<string, any> = {
    description: description ?? name,
    schedule,
    cwd: cwd ?? process.cwd(),
    session_name: session ?? name,
    agent: agent ?? pluginOpts.configFlags.defaultAgent ?? DEFAULT_TASK_AGENT,
    timeout: timeout ?? "60m",
    enabled: !opts.paused,
    models,
  };
  if (goal) {
    fm.goal = { enabled: true, objective: goal };
  }

  const serialized = matter.stringify(`${prompt.trim()}\n`, fm);
  writeFileSync(filePath, serialized, "utf8");

  const db = new TaskDatabase();
  try {
    db.syncTaskState(name, !opts.paused);
  } finally {
    db.close();
  }

  return { ok: true, message: `Created task "${name}" at ${filePath}` };
}

export async function editTaskCommand(
  name: string,
  updates: {
    schedule?: string;
    when?: string; // legacy alias for --schedule
    cwd?: string;
    agent?: string;
    model?: string;
    goal?: string;
    timeout?: string;
    description?: string;
  }
): Promise<{ ok: boolean; message: string }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === name);
  if (!task) return { ok: false, message: `Task "${name}" not found` };

  const hasFlagUpdates = Object.values(updates).some((v) => v !== undefined);
  if (!hasFlagUpdates) {
    const editor = process.env.EDITOR || process.env.VISUAL || "nvim";
    const res = spawnSync(editor, [task.filePath], { stdio: "inherit" });
    if (res.error) return { ok: false, message: `Failed to launch ${editor}: ${res.error.message}` };
    return { ok: true, message: `Edited ${task.filePath}` };
  }

  const parsed = matter(readFileSync(task.filePath, "utf8"));
  const fm: Record<string, any> = { ...parsed.data };
  const scheduleUpdate = updates.schedule ?? updates.when;
  if (scheduleUpdate) {
    getNextRunTime(scheduleUpdate);
    fm.schedule = scheduleUpdate;
    delete fm.when; // migrate legacy cron alias to the canonical field
  }
  if (updates.cwd) fm.cwd = updates.cwd;
  if (updates.agent) fm.agent = updates.agent;
  if (updates.description) fm.description = updates.description;
  if (updates.timeout) {
    parseTimeout(updates.timeout);
    fm.timeout = updates.timeout;
  }
  if (updates.model) {
    // Single source of truth: top-level `models` (fallback reuses it at parse time).
    fm.models = updates.model.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (updates.goal !== undefined) {
    if (updates.goal === "" || updates.goal === "off" || updates.goal === "false") {
      fm.goal = { ...(fm.goal ?? {}), enabled: false };
    } else {
      fm.goal = { ...(fm.goal ?? {}), enabled: true, objective: updates.goal };
    }
  }

  writeFileSync(task.filePath, matter.stringify(parsed.content, fm), "utf8");
  return { ok: true, message: `Updated ${task.filePath}` };
}

export async function removeTaskCommand(
  name: string,
  opts: { yes?: boolean } = {}
): Promise<{ ok: boolean; message: string }> {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === name);
  if (!task) return { ok: false, message: `Task "${name}" not found` };

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      return { ok: false, message: `Refusing to remove "${name}" without --yes in non-interactive mode` };
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question(`Move "${name}" (${task.filePath}) to trash? [y/N] `)).trim().toLowerCase();
      if (ans !== "y" && ans !== "yes") return { ok: false, message: "Cancelled" };
    } finally {
      rl.close();
    }
  }

  const rmBin = resolve(homedir(), ".local", "bin", "rm");
  const res = spawnSync(existsSync(rmBin) ? rmBin : "rm", [task.filePath], { encoding: "utf8" });
  if (res.status !== 0) {
    return { ok: false, message: `Failed to trash ${task.filePath}: ${res.stderr || res.stdout}` };
  }

  const db = new TaskDatabase();
  try {
    db.deleteTaskState(name);
  } finally {
    db.close();
  }
  return { ok: true, message: `Trashed task "${name}" (${task.filePath})` };
}

export function showRuns(opts: { taskName?: string; limit?: number; status?: string; format?: string }): string {
  const db = new TaskDatabase();
  try {
    const runs = db.getRecentTaskRuns(opts.limit ?? 20, opts.taskName, opts.status);
    if (opts.format === "json") {
      return JSON.stringify(runs, null, 2);
    }
    if (!runs.length) {
      return ui.dim("No task runs recorded");
    }
    return formatTable(
      ["RUN ID", "TASK", "STATUS", "STARTED", "ENDED", "SESSION", "ERROR"],
      runs.map((r) => [
        r.id.slice(0, 8),
        ui.bold(r.task_name),
        formatStateBadge(r.status),
        formatRelativeTime(r.started_at),
        r.completed_at ? formatRelativeTime(r.completed_at) : ui.dim("—"),
        r.session_id ? ui.cyan(r.session_id.slice(0, 16)) : ui.dim("—"),
        r.error ? ui.red(r.error.slice(0, 44)) : ui.dim("—"),
      ])
    );
  } finally {
    db.close();
  }
}

export function showLogs(taskName: string, opts: { limit?: number; format?: string } = {}): { ok: boolean; output: string } {
  const { tasks } = readAllTasks();
  const task = tasks.find((t) => t.name === taskName);
  if (!task) return { ok: false, output: `Task "${taskName}" not found` };

  const db = new TaskDatabase();
  let sid: string | null = null;
  try {
    sid = (task.session_name ? db.getSessionMapping(task.session_name)?.session_id : null) ?? db.getTaskSessionId(taskName);
  } finally {
    db.close();
  }

  if (!sid) {
    return { ok: false, output: `No OpenCode session recorded yet for "${taskName}"` };
  }

  const odbPath = process.env.OPENCODE_DB ?? resolve(homedir(), ".local", "share", "opencode", "opencode.db");
  if (!existsSync(odbPath)) {
    return { ok: false, output: `OpenCode DB not found at ${odbPath}` };
  }

  const odb = new Database(odbPath, { readonly: true });
  try {
    const v2Msgs = odb
      .query(
        `SELECT id, type, seq, time_created, data FROM session_message
         WHERE session_id = ? AND type IN ('user', 'assistant', 'synthetic')
         ORDER BY seq DESC LIMIT ?`
      )
      .all(sid, opts.limit ?? 12) as Array<{ id: string; type: string; seq: number; time_created: number; data: string }>;

    let entries: Array<{ id: string; role: string; agent: string | null; createdAt: string; tools: string[]; text: string }> = [];

    if (v2Msgs.length > 0) {
      for (const m of v2Msgs.reverse()) {
        const mData = JSON.parse(m.data || "{}");
        const texts: string[] = [];
        const tools: string[] = [];

        if (Array.isArray(mData.content)) {
          for (const item of mData.content) {
            if (!item || typeof item !== "object") continue;
            if (item.type === "text" && item.text) texts.push(String(item.text));
            else if (item.type === "tool" && (item.name || item.tool)) tools.push(String(item.name || item.tool));
          }
        } else if (typeof mData.content === "string" && mData.content) {
          texts.push(mData.content);
        }

        if (!texts.length && !tools.length) {
          const parts = odb
            .query("SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal ASC")
            .all(m.id) as Array<{ type: string; data: string }>;
          for (const p of parts) {
            const pd = JSON.parse(p.data || "{}");
            if (p.type === "text" && pd.text) texts.push(pd.text);
            else if (p.type === "tool") tools.push(pd.name || pd.tool || "tool");
          }
        }

        entries.push({
          id: m.id,
          role: m.type,
          agent: mData.agent ?? null,
          createdAt: new Date(m.time_created).toISOString(),
          tools,
          text: texts.join("\n").trim(),
        });
      }
    } else {
      const msgs = odb
        .query("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT ?")
        .all(sid, opts.limit ?? 12) as Array<{ id: string; time_created: number; data: string }>;

      if (!msgs.length) {
        return { ok: true, output: ui.dim(`Session ${sid} has no messages yet`) };
      }

      for (const m of msgs.reverse()) {
        const mData = JSON.parse(m.data || "{}");
        const parts = odb
          .query("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC")
          .all(m.id) as Array<{ data: string }>;
        const texts: string[] = [];
        const tools: string[] = [];
        for (const p of parts) {
          const pd = JSON.parse(p.data || "{}");
          if (pd.type === "text" && pd.text) texts.push(pd.text);
          else if (pd.type === "tool") tools.push(pd.tool || "tool");
        }
        entries.push({
          id: m.id,
          role: mData.role ?? "unknown",
          agent: mData.agent ?? null,
          createdAt: new Date(m.time_created).toISOString(),
          tools,
          text: texts.join("\n").trim(),
        });
      }
    }

    if (opts.format === "json") {
      return { ok: true, output: JSON.stringify({ task: taskName, sessionId: sid, messages: entries }, null, 2) };
    }

    const lines: string[] = [
      `${ui.bold(taskName)}  session ${ui.cyan(sid)}  ${ui.dim(`(last ${entries.length} messages)`)}`,
      "",
    ];
    for (const e of entries) {
      const roleColor = e.role === "assistant" ? ui.cyan(e.role) : e.role === "user" ? ui.green(e.role) : ui.dim(e.role);
      const toolInfo = e.tools.length ? ` ${ui.dim(`[tools: ${e.tools.join(", ")}]`)}` : "";
      lines.push(`${roleColor}${e.agent ? ui.dim(` (${e.agent})`) : ""} ${ui.dim(e.createdAt)}${toolInfo}`);
      if (e.text) {
        const snippet = e.text.length > 320 ? `${e.text.slice(0, 320)}…` : e.text;
        lines.push(`  ${snippet.replace(/\n/g, "\n  ")}`);
      }
    }
    return { ok: true, output: lines.join("\n") };
  } finally {
    odb.close();
  }
}

function querySystemdTimer(): { active: string; enabled: string; nextTrigger: string | null } {
  const run = (args: string[]) => {
    const r = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
    return (r.stdout || "").trim();
  };
  const active = run(["is-active", SYSTEMD_TIMER]) || "unknown";
  const enabled = run(["is-enabled", SYSTEMD_TIMER]) || "unknown";
  const rawShow = run(["show", SYSTEMD_TIMER, "-p", "NextElapseUSecRealtime", "--value"]);
  return { active, enabled, nextTrigger: rawShow || null };
}

function queryOpenCodeServer(): { url: string; reachable: boolean } {
  let url = process.env.OPENCODE_SERVER_URL || "http://127.0.0.1:49374";
  try {
    const bin = process.env.OPENCODE_BIN ?? resolve(homedir(), ".opencode", "bin", "opencode");
    const out = execFileSync(bin, ["service", "status"], { encoding: "utf8", timeout: 3000 }).trim();
    if (out.startsWith("http")) url = out;
    return { url, reachable: true };
  } catch {
    return { url, reachable: false };
  }
}

export function showStatus(format = "text"): string {
  const { tasks, errors, options } = readAllTasks();
  const db = new TaskDatabase();
  try {
    const running = db.getRunningTaskRuns().length;
    const active = tasks.filter((t) => t.enabled).length;
    const paused = tasks.length - active;
    const timer = querySystemdTimer();
    const server = queryOpenCodeServer();

    const payload = {
      timer: { unit: SYSTEMD_TIMER, ...timer },
      server,
      tasksDir: options.tasksDir,
      dbPath: getDefaultDbPath(),
      configFlags: options.configFlags,
      counts: { total: tasks.length, active, paused, running, errors: errors.length },
    };

    if (format === "json") {
      return JSON.stringify(payload, null, 2);
    }

    const kv = (k: string, v: string) => `  ${ui.dim(k.padEnd(16))} ${v}`;
    const timerBadge = timer.active === "active" ? ui.green("active") : ui.yellow(timer.active);
    const enabledBadge = timer.enabled === "enabled" ? ui.green("enabled") : ui.yellow(timer.enabled);
    const srvBadge = server.reachable ? ui.green("reachable") : ui.yellow("unreachable");

    return [
      ui.bold("SCHEDULER STATUS"),
      kv("Timer", `${SYSTEMD_TIMER}  ${timerBadge} / ${enabledBadge}${timer.nextTrigger ? ui.dim(`  next: ${timer.nextTrigger}`) : ""}`),
      kv("OpenCode Server", `${server.url}  ${srvBadge}`),
      kv("Tasks Dir", options.tasksDir),
      kv("Database", getDefaultDbPath()),
      kv("Default Agent", options.configFlags.defaultAgent),
      kv("Goal Default", options.configFlags.goalDefault ? ui.green("true") : ui.dim("false")),
      kv(
        "Tasks",
        `${tasks.length} total (${ui.green(`${active} active`)}, ${ui.yellow(`${paused} paused`)}, ${ui.cyan(`${running} running`)}${errors.length ? `, ${ui.red(`${errors.length} invalid`)}` : ""})`
      ),
    ].join("\n");
  } finally {
    db.close();
  }
}

export function runDoctor(opts: { fix?: boolean; format?: string } = {}): { ok: boolean; output: string } {
  const checks: Array<{ name: string; status: "ok" | "warn" | "error"; detail: string }> = [];
  const pluginOpts = readOpencodeTasksOptions();

  // 1. tasksDir
  if (existsSync(pluginOpts.tasksDir)) {
    checks.push({ name: "tasksDir", status: "ok", detail: pluginOpts.tasksDir });
  } else {
    checks.push({ name: "tasksDir", status: "error", detail: `Missing directory: ${pluginOpts.tasksDir}` });
  }

  // 2. opencode.jsonc plugin registration
  if (existsSync(pluginOpts.configPath)) {
    const raw = readFileSync(pluginOpts.configPath, "utf8");
    const hasPlugin = raw.includes("opencode-task");
    checks.push({
      name: "opencode.jsonc",
      status: hasPlugin ? "ok" : "warn",
      detail: hasPlugin ? `Registered in ${pluginOpts.configPath}` : `opencode-task not found in ${pluginOpts.configPath}`,
    });
  } else {
    checks.push({ name: "opencode.jsonc", status: "warn", detail: `Config not found: ${pluginOpts.configPath}` });
  }

  // 3. Parse tasks & validate cwd / polymorphic schedule
  const { tasks, errors } = readAllTasks();
  for (const e of errors) {
    checks.push({ name: `task:${e.file}`, status: "error", detail: e.error });
  }
  for (const t of tasks) {
    const cwdPath = expandConfigPath(t.cwd);
    if (!existsSync(cwdPath)) {
      checks.push({ name: `task:${t.name}:cwd`, status: "error", detail: `Directory missing: ${cwdPath}` });
    } else {
      checks.push({ name: `task:${t.name}`, status: "ok", detail: `valid (${t.agent}, ${t.scheduleText})` });
    }
    if (t.schedule.kind === "window") {
      checks.push({
        name: `task:${t.name}:window`,
        status: "ok",
        detail: `${t.schedule.windows.length} window(s) in ${t.schedule.timezone} (on_close:${t.schedule.onClose})`,
      });
    } else {
      try {
        getNextRunTime(t.when);
      } catch (err: any) {
        checks.push({ name: `task:${t.name}:cron`, status: "error", detail: `Invalid cron "${t.when}": ${err?.message ?? err}` });
      }
    }
  }

  // 4. Stale running PIDs in DB
  const db = new TaskDatabase();
  try {
    if (opts.fix) {
      const cleaned = db.cleanupStaleRuns();
      checks.push({
        name: "stale-runs",
        status: "ok",
        detail: cleaned > 0 ? `Cleaned ${cleaned} dead run(s)` : "No stale runs",
      });
    } else {
      const running = db.getRunningTaskRuns();
      const dead = running.filter((r) => {
        if (!r.pid) return true;
        try {
          process.kill(r.pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      checks.push({
        name: "stale-runs",
        status: dead.length ? "warn" : "ok",
        detail: dead.length ? `${dead.length} dead running row(s) — run \`opencode-task doctor --fix\`` : "Clean",
      });
    }
  } finally {
    db.close();
  }

  // 5. Systemd timer
  const timer = querySystemdTimer();
  checks.push({
    name: "systemd-timer",
    status: timer.active === "active" ? "ok" : "warn",
    detail: `${SYSTEMD_TIMER}: ${timer.active} (${timer.enabled})`,
  });

  const hasError = checks.some((c) => c.status === "error");
  if (opts.format === "json") {
    return { ok: !hasError, output: JSON.stringify({ ok: !hasError, checks }, null, 2) };
  }

  const table = formatTable(
    ["CHECK", "STATUS", "DETAIL"],
    checks.map((c) => [ui.bold(c.name), formatStateBadge(c.status), c.detail])
  );
  return { ok: !hasError, output: table };
}

export function manageService(action: string): { ok: boolean; output: string } {
  const allowed = ["start", "stop", "restart", "status", "enable", "disable"];
  if (!allowed.includes(action)) {
    return { ok: false, output: `Invalid service action "${action}". Expected: ${allowed.join(" | ")}` };
  }
  if (action === "enable") {
    const r = spawnSync("systemctl", ["--user", "enable", "--now", SYSTEMD_TIMER], { encoding: "utf8" });
    return { ok: r.status === 0, output: (r.stdout || r.stderr || `${SYSTEMD_TIMER} enabled & started`).trim() };
  }
  if (action === "disable") {
    const r = spawnSync("systemctl", ["--user", "disable", "--now", SYSTEMD_TIMER], { encoding: "utf8" });
    return { ok: r.status === 0, output: (r.stdout || r.stderr || `${SYSTEMD_TIMER} disabled & stopped`).trim() };
  }
  const r = spawnSync("systemctl", ["--user", action, SYSTEMD_TIMER], { encoding: "utf8" });
  const text = (r.stdout || r.stderr || `${SYSTEMD_TIMER}: ${action} ok`).trim();
  return { ok: r.status === 0 || action === "status", output: text };
}

export function installServiceCommand(opts: { enable?: boolean } = {}): { ok: boolean; output: string } {
  const unitDir = resolve(homedir(), ".config", "systemd", "user");
  mkdirSync(unitDir, { recursive: true });

  const bunBin = process.execPath;
  const rawPath = process.env.PATH || `${resolve(homedir(), ".opencode", "bin")}:${resolve(homedir(), ".bun", "bin")}:/usr/local/bin:/usr/bin:/bin`;
  const cleanPath = Array.from(
    new Set(rawPath.split(":").filter((p) => p && !p.includes("/fnm_multishells/")))
  ).join(":");

  const serviceContent = [
    "[Unit]",
    "Description=OpenCode Tasks Scheduler Runner",
    "",
    "[Service]",
    "Type=oneshot",
    "KillMode=process",
    `ExecStart=${bunBin} ${CLI_ENTRY_PATH} tick`,
    `Environment=PATH=${cleanPath}`,
    "",
  ].join("\n");

  const timerContent = [
    "[Unit]",
    "Description=OpenCode Tasks Scheduler Timer",
    "",
    "[Timer]",
    "OnBootSec=60",
    "OnUnitActiveSec=60",
    "AccuracySec=1s",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  const servicePath = join(unitDir, SYSTEMD_SERVICE);
  const timerPath = join(unitDir, SYSTEMD_TIMER);
  writeFileSync(servicePath, serviceContent, "utf8");
  writeFileSync(timerPath, timerContent, "utf8");

  const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
  if (reload.status !== 0) {
    return { ok: false, output: `Wrote ${servicePath} & ${timerPath}, but systemctl daemon-reload failed: ${reload.stderr || reload.stdout}` };
  }

  const lines = [
    `Installed ${servicePath}`,
    `Installed ${timerPath}`,
  ];

  if (opts.enable) {
    const en = spawnSync("systemctl", ["--user", "enable", "--now", SYSTEMD_TIMER], { encoding: "utf8" });
    if (en.status !== 0) {
      return { ok: false, output: `Installed units, but enable failed: ${en.stderr || en.stdout}` };
    }
    lines.push(`Enabled & started ${SYSTEMD_TIMER}`);
  } else {
    lines.push(`Run \`opencode-task service enable\` to start the 60s timer.`);
  }

  return { ok: true, output: lines.join("\n") };
}

export function uninstallServiceCommand(): { ok: boolean; output: string } {
  spawnSync("systemctl", ["--user", "disable", "--now", SYSTEMD_TIMER], { encoding: "utf8" });
  spawnSync("systemctl", ["--user", "stop", SYSTEMD_SERVICE], { encoding: "utf8" });

  const unitDir = resolve(homedir(), ".config", "systemd", "user");
  const removed: string[] = [];
  const rmBin = resolve(homedir(), ".local", "bin", "rm");
  for (const unit of [SYSTEMD_SERVICE, SYSTEMD_TIMER]) {
    const p = join(unitDir, unit);
    if (existsSync(p)) {
      spawnSync(existsSync(rmBin) ? rmBin : "rm", [p], { encoding: "utf8" });
      removed.push(p);
    }
  }
  spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
  return {
    ok: true,
    output: removed.length ? `Uninstalled ${removed.join(", ")}` : `No ${SYSTEMD_SERVICE}/${SYSTEMD_TIMER} units found in ${unitDir}`,
  };
}
