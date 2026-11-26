#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runTick } from "./cli/tick.js";
import { execTask } from "./cli/exec.js";
import { formatTaskShow, listTasks } from "./cli/list.js";
import { cancelTaskRunByName, pauseTask, resumeTask, runTaskNow } from "./cli/cancel.js";
import {
  createTaskCommand,
  editTaskCommand,
  installServiceCommand,
  manageService,
  removeTaskCommand,
  runDoctor,
  showLogs,
  showRuns,
  showStatus,
  uninstallServiceCommand,
} from "./cli/manage.js";
import { formatHelp, type HelpSpec, printError } from "./cli/ui.js";

const GLOBAL_FLAGS = [
  { flag: "--format", type: "<table|json>", desc: "Output format (choices: table, json)" },
  { flag: "--help, -h", desc: "Show help information" },
  { flag: "--version, -v", desc: "Show version information" },
];

const ROOT_HELP: HelpSpec = {
  description: "Manage scheduled tasks (6D regime, native /goal continuity)",
  usage: "opencode tasks <subcommand> [flags]",
  globalFlags: GLOBAL_FLAGS,
  subcommands: [
    { name: "list, ls", desc: "List all tasks and their current schedule/run state" },
    { name: "show, info", desc: "Show full 6D configuration, guard status, and runs for a task" },
    { name: "create, add", desc: "Create a new task markdown file in tasksDir" },
    { name: "edit", desc: "Edit a task definition in $EDITOR or update fields via flags" },
    { name: "run", desc: "Run a named task immediately (or trigger one scheduler tick)" },
    { name: "tick", desc: "Evaluate cron triggers and guards once and spawn due tasks" },
    { name: "pause, disable", desc: "Pause a task schedule without modifying its .md file" },
    { name: "resume, enable", desc: "Resume a paused task schedule" },
    { name: "cancel", desc: "Stop a task's live worker and pause its active /goal" },
    { name: "runs, history", desc: "Show durable execution attempts from task_runs" },
    { name: "logs", desc: "Show recent OpenCode session messages for a task" },
    { name: "status", desc: "Show systemd timer status, OpenCode server health, and task counts" },
    { name: "doctor", desc: "Check task files, config, stale PIDs, and timer health" },
    { name: "service", desc: "Manage the opencode-tasks.timer systemd unit" },
    { name: "install", desc: "Install opencode-tasks.{service,timer} systemd user units" },
    { name: "uninstall", desc: "Remove opencode-tasks.{service,timer} systemd user units" },
    { name: "remove, rm", desc: "Move a task markdown file to trash" },
  ],
};

const SUB_HELPS: Record<string, HelpSpec> = {
  list: {
    description: "List all scheduled tasks and their current state",
    usage: "opencode tasks list [flags]",
    flags: [
      { flag: "--state", type: "<all|active|paused|running>", desc: "Filter tasks by state (default: all)" },
      { flag: "--limit, -n", type: "integer", desc: "Maximum tasks to display (default: 50)" },
    ],
    globalFlags: GLOBAL_FLAGS,
  },
  show: {
    description: "Show full 6D configuration, live guard status, /goal state, and recent runs",
    usage: "opencode tasks show <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name (without .md extension)" }],
    globalFlags: GLOBAL_FLAGS,
  },
  create: {
    description: "Create a new task markdown file in tasksDir",
    usage: "opencode tasks create <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name in lowercase kebab-case" }],
    flags: [
      { flag: "--when", type: "string", desc: "Cron schedule expression (e.g. '10 18 * * *')" },
      { flag: "--cwd", type: "string", desc: "Working directory for task execution" },
      { flag: "--prompt, -p", type: "string", desc: "Task prompt body" },
      { flag: "--agent", type: "string", desc: "OpenCode agent (default: Agent)" },
      { flag: "--model, -m", type: "string", desc: "Comma-separated fallback models" },
      { flag: "--goal", type: "string", desc: "Native /goal objective injected once at launch" },
      { flag: "--session, -s", type: "string", desc: "Persistent session name (default: <name>)" },
      { flag: "--timeout", type: "string", desc: "Wall-clock timeout (e.g. 60m, 4h)" },
      { flag: "--description", type: "string", desc: "Short description" },
      { flag: "--paused", desc: "Create the task in paused state" },
    ],
    globalFlags: GLOBAL_FLAGS,
  },
  edit: {
    description: "Edit a task definition in $EDITOR or update frontmatter fields via flags",
    usage: "opencode tasks edit <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [
      { flag: "--when", type: "string", desc: "Update cron schedule" },
      { flag: "--cwd", type: "string", desc: "Update working directory" },
      { flag: "--agent", type: "string", desc: "Update agent" },
      { flag: "--model, -m", type: "string", desc: "Update comma-separated fallback models" },
      { flag: "--goal", type: "string", desc: "Update /goal objective (or 'off' to disable)" },
      { flag: "--timeout", type: "string", desc: "Update wall-clock timeout" },
      { flag: "--description", type: "string", desc: "Update description" },
    ],
    globalFlags: GLOBAL_FLAGS,
  },
  run: {
    description: "Run a named task immediately, or trigger one scheduler tick if no name is given",
    usage: "opencode tasks run [<name>] [flags]",
    args: [{ name: "name", type: "string", desc: "Task name to run immediately (optional)" }],
    flags: [
      { flag: "--force, -f", desc: "Bypass paused state and guard window checks" },
      { flag: "--wait, -w", desc: "Run in foreground and wait for completion" },
      { flag: "--model, -m", type: "string", desc: "Override model for this run" },
      { flag: "--agent", type: "string", desc: "Override agent for this run" },
    ],
    globalFlags: GLOBAL_FLAGS,
  },
  tick: {
    description: "Run one scheduler tick (evaluate all due tasks and reap finished workers)",
    usage: "opencode tasks tick [flags]",
    globalFlags: GLOBAL_FLAGS,
  },
  pause: {
    description: "Pause a task schedule in SQLite (keeps git-tracked .md clean)",
    usage: "opencode tasks pause <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [{ flag: "--no-kill", desc: "Keep any currently running worker alive" }],
    globalFlags: GLOBAL_FLAGS,
  },
  resume: {
    description: "Resume a paused task schedule",
    usage: "opencode tasks resume <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [{ flag: "--goal", desc: "Also resume a paused native /goal in the task's session" }],
    globalFlags: GLOBAL_FLAGS,
  },
  cancel: {
    description: "Stop a task's live running worker and pause its active /goal",
    usage: "opencode tasks cancel <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [{ flag: "--pause", desc: "Also pause the task schedule" }],
    globalFlags: GLOBAL_FLAGS,
  },
  runs: {
    description: "Show execution history across all tasks or for one task",
    usage: "opencode tasks runs [<name>] [flags]",
    args: [{ name: "name", type: "string", desc: "Filter by task name (optional)" }],
    flags: [
      { flag: "--limit, -n", type: "integer", desc: "Maximum runs to display (default: 20)" },
      { flag: "--status", type: "<all|running|completed|failed>", desc: "Filter by run status (default: all)" },
    ],
    globalFlags: GLOBAL_FLAGS,
  },
  logs: {
    description: "Show recent OpenCode session transcript messages for a task",
    usage: "opencode tasks logs <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [{ flag: "--limit, -n", type: "integer", desc: "Maximum messages to show (default: 12)" }],
    globalFlags: GLOBAL_FLAGS,
  },
  status: {
    description: "Show systemd timer status, OpenCode server health, and task counts",
    usage: "opencode tasks status [flags]",
    globalFlags: GLOBAL_FLAGS,
  },
  doctor: {
    description: "Validate task definitions, config, stale PIDs, and systemd timer",
    usage: "opencode tasks doctor [flags]",
    flags: [{ flag: "--fix", desc: "Clean up any stale running worker rows in the database" }],
    globalFlags: GLOBAL_FLAGS,
  },
  service: {
    description: "Manage the opencode-tasks.timer systemd user unit",
    usage: "opencode tasks service <action>",
    args: [{ name: "action", type: "string", desc: "start | stop | restart | status | enable | disable" }],
    globalFlags: GLOBAL_FLAGS,
  },
  install: {
    description: "Install opencode-tasks.{service,timer} systemd user units",
    usage: "opencode tasks install [flags]",
    flags: [{ flag: "--enable", desc: "Also enable and start opencode-tasks.timer immediately" }],
    globalFlags: GLOBAL_FLAGS,
  },
  uninstall: {
    description: "Stop, disable, and remove opencode-tasks.{service,timer} systemd user units",
    usage: "opencode tasks uninstall [flags]",
    globalFlags: GLOBAL_FLAGS,
  },
  remove: {
    description: "Move a task markdown file to trash",
    usage: "opencode tasks remove <name> [flags]",
    args: [{ name: "name", type: "string", desc: "Task name" }],
    flags: [{ flag: "--yes, -y", desc: "Skip confirmation prompt" }],
    globalFlags: GLOBAL_FLAGS,
  },
};

function getVersion(): string {
  try {
    const pkgPath = resolve(import.meta.dirname, "..", "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "2.0.0";
  } catch {
    return "2.0.0";
  }
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliTokens(tokens: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const BOOLEAN_FLAGS = new Set([
    "help", "h", "version", "v", "force", "f", "wait", "w",
    "paused", "no-kill", "goal", "pause", "fix", "yes", "y",
    "enable", "run-once", "oneoff",
  ]);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          if (key === "goal" && tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("-")) {
            // --goal can be boolean (resume) or string (create/edit)
            flags[key] = tokens[++i];
          } else {
            flags[key] = true;
          }
        } else if (tokens[i + 1] !== undefined && tokens[i + 1] !== "--") {
          flags[key] = tokens[++i];
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (tok.startsWith("-") && tok.length === 2) {
      const short = tok.slice(1);
      if (BOOLEAN_FLAGS.has(short)) {
        flags[short] = true;
      } else if (tokens[i + 1] !== undefined && tokens[i + 1] !== "--") {
        flags[short] = tokens[++i];
      } else {
        flags[short] = true;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true);
}

const ALIASES: Record<string, string> = {
  ls: "list",
  info: "show",
  summary: "show",
  add: "create",
  disable: "pause",
  enable: "resume",
  history: "runs",
  rm: "remove",
  delete: "remove",
};

async function main() {
  const raw = process.argv.slice(2);
  const { positionals, flags } = parseCliTokens(raw);

  // Internal worker invocation (daemon / runTaskNow)
  const execTaskId = strFlag(flags, "exec-task");
  if (execTaskId) {
    await execTask(execTaskId, boolFlag(flags, "oneoff"));
    return;
  }
  if (boolFlag(flags, "run-once")) {
    await runTick();
    return;
  }

  if (boolFlag(flags, "version", "v")) {
    console.log(getVersion());
    return;
  }

  const subRaw = positionals[0];
  if (!subRaw) {
    console.log(formatHelp(ROOT_HELP));
    return;
  }

  const sub = ALIASES[subRaw] ?? subRaw;
  const arg1 = positionals[1];

  if (boolFlag(flags, "help", "h")) {
    const spec = SUB_HELPS[sub] ?? ROOT_HELP;
    console.log(formatHelp(spec));
    return;
  }

  const format = strFlag(flags, "format") ?? "table";
  const limitRaw = strFlag(flags, "limit", "n");
  const limit = limitRaw ? parseInt(limitRaw, 10) : undefined;

  switch (sub) {
    case "list": {
      console.log(listTasks({ state: strFlag(flags, "state"), format, limit }));
      return;
    }
    case "show": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks show <name>");
        process.exit(1);
      }
      console.log(formatTaskShow(arg1, format === "json" ? "json" : "text"));
      return;
    }
    case "create": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks create <name> [flags]");
        process.exit(1);
      }
      const res = await createTaskCommand(arg1, {
        when: strFlag(flags, "when"),
        cwd: strFlag(flags, "cwd"),
        prompt: strFlag(flags, "prompt", "p"),
        agent: strFlag(flags, "agent"),
        model: strFlag(flags, "model", "m"),
        goal: strFlag(flags, "goal"),
        session: strFlag(flags, "session", "s"),
        timeout: strFlag(flags, "timeout"),
        description: strFlag(flags, "description"),
        paused: boolFlag(flags, "paused"),
      });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "edit": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks edit <name> [flags]");
        process.exit(1);
      }
      const res = await editTaskCommand(arg1, {
        when: strFlag(flags, "when"),
        cwd: strFlag(flags, "cwd"),
        agent: strFlag(flags, "agent"),
        model: strFlag(flags, "model", "m"),
        goal: strFlag(flags, "goal"),
        timeout: strFlag(flags, "timeout"),
        description: strFlag(flags, "description"),
      });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "run": {
      if (!arg1) {
        await runTick();
        return;
      }
      const res = await runTaskNow(arg1, {
        force: boolFlag(flags, "force", "f"),
        wait: boolFlag(flags, "wait", "w"),
        model: strFlag(flags, "model", "m"),
        agent: strFlag(flags, "agent"),
      });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "tick": {
      await runTick();
      return;
    }
    case "pause": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks pause <name>");
        process.exit(1);
      }
      const res = await pauseTask(arg1, { kill: !boolFlag(flags, "no-kill") });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "resume": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks resume <name>");
        process.exit(1);
      }
      const res = await resumeTask(arg1, { resumeGoal: boolFlag(flags, "goal") });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "cancel": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks cancel <name>");
        process.exit(1);
      }
      const res = await cancelTaskRunByName(arg1, { pause: boolFlag(flags, "pause") });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    case "runs": {
      console.log(showRuns({ taskName: arg1, limit, status: strFlag(flags, "status"), format }));
      return;
    }
    case "logs": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks logs <name>");
        process.exit(1);
      }
      const res = showLogs(arg1, { limit, format });
      if (!res.ok) {
        printError(res.output);
        process.exit(1);
      }
      console.log(res.output);
      return;
    }
    case "status": {
      console.log(showStatus(format === "json" ? "json" : "text"));
      return;
    }
    case "doctor": {
      const res = runDoctor({ fix: boolFlag(flags, "fix"), format: format === "json" ? "json" : "text" });
      console.log(res.output);
      if (!res.ok) process.exit(1);
      return;
    }
    case "service": {
      const action = arg1 ?? "status";
      const res = manageService(action);
      if (!res.ok) {
        printError(res.output);
        process.exit(1);
      }
      console.log(res.output);
      return;
    }
    case "install": {
      const res = installServiceCommand({ enable: boolFlag(flags, "enable") });
      if (!res.ok) {
        printError(res.output);
        process.exit(1);
      }
      console.log(res.output);
      return;
    }
    case "uninstall": {
      const res = uninstallServiceCommand();
      if (!res.ok) {
        printError(res.output);
        process.exit(1);
      }
      console.log(res.output);
      return;
    }
    case "remove": {
      if (!arg1) {
        printError("Missing task name. Usage: opencode tasks remove <name> [--yes]");
        process.exit(1);
      }
      const res = await removeTaskCommand(arg1, { yes: boolFlag(flags, "yes", "y") });
      if (!res.ok) {
        printError(res.message);
        process.exit(1);
      }
      console.log(res.message);
      return;
    }
    default: {
      printError(`Unknown subcommand "${subRaw}". Run \`opencode tasks --help\` for usage.`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  printError(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
