#!/usr/bin/env bun
import { TaskDatabase, getDefaultDbPath } from "./db.js";
import { parseTaskFile } from "./cli/parse.js";
import { readAllTasks, getTasksDir } from "./cli/read.js";
import { runTick } from "./cli/tick.js";
import { execTask } from "./cli/exec.js";
import { scheduleTask } from "./cli/schedule.js";
import { listTasks } from "./cli/list.js";
import { cancelTask } from "./cli/cancel.js";
import { taskHistory } from "./cli/history.js";

const DEFAULT_DB_PATH = getDefaultDbPath();
const SCHEDULER_PATH = import.meta.url;

interface CliArgs {
  "run-once": boolean;
  "exec-task": string;
  "oneoff": boolean;
  "install": boolean;
  "uninstall": boolean;
  "install-skill": boolean;
  "install-commands": boolean;
  "status": boolean;
  "list": boolean;
  "limit": number;
  "schedule-task": boolean;
  help: boolean;
}

function parseArgs(args: string[]): CliArgs {
  const result: CliArgs = {
    "run-once": false,
    "exec-task": "",
    "oneoff": false,
    install: false,
    uninstall: false,
    "install-skill": false,
    "install-commands": false,
    status: false,
    list: false,
    limit: 20,
    "schedule-task": false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--run-once":
        result["run-once"] = true;
        break;
      case "--exec-task":
        result["exec-task"] = args[++i] ?? "";
        break;
      case "--oneoff":
        result.oneoff = true;
        break;
      case "--install":
        result.install = true;
        break;
      case "--uninstall":
        result.uninstall = true;
        break;
      case "--install-skill":
        result["install-skill"] = true;
        break;
      case "--install-commands":
        result["install-commands"] = true;
        break;
      case "--status":
        result.status = true;
        break;
      case "--list":
        result.list = true;
        break;
      case "--limit":
        result.limit = parseInt(args[++i] ?? "20", 10);
        break;
      case "--schedule-task":
        result["schedule-task"] = true;
        break;
      case "--help":
      case "-h":
        result.help = true;
        break;
    }
  }
  return result;
}

async function main() {
  const raw = process.argv.slice(2);
  // Native-looking subcommands: `opencode tasks list|summary|run|cancel|close|enable|disable|goal|loop|spawn`
  const SUBCOMMANDS: Record<string, string[]> = {
    list: ["--list"],
    ls: ["--list"],
    status: ["--status"],
    summary: ["--status"],
    run: ["--run-once"],
    "run-once": ["--run-once"],
    tick: ["--run-once"],
    schedule: ["--schedule-task"],
  };
  const sub = raw[0];
  if (sub && SUBCOMMANDS[sub] && !sub.startsWith("-")) {
    raw.splice(0, 1, ...SUBCOMMANDS[sub]);
  }
  const args = parseArgs(raw);

  if (args.help) {
    printHelp();
    return;
  }

  if (args.install) {
    await installScheduler();
    return;
  }

  if (args.uninstall) {
    await uninstallScheduler();
    return;
  }

  if (args["install-skill"]) {
    await installSkill();
    return;
  }

  if (args["install-commands"]) {
    await installCommands();
    return;
  }

  if (args["exec-task"]) {
    const db = new TaskDatabase();
    await execTask(args["exec-task"], args.oneoff);
    return;
  }

  if (args["run-once"]) {
    await runTick();
    return;
  }

  if (args.status) {
    const result = await listTasks({ limit: args.limit, status: "all", type: "all" });
    console.log(result);
    return;
  }

  if (args.list) {
    const result = await listTasks({ limit: args.limit, status: "all", type: "all" });
    console.log(result);
    return;
  }

  if (args["schedule-task"]) {
    // Would parse additional args for scheduling
    console.log("schedule-task not yet implemented");
    return;
  }

  printHelp();
}

function printHelp(): void {
  console.log(`
Usage: opencode-tasks [options]

Options:
  --run-once              Run one scheduler tick
  --exec-task <id>        Execute a specific task run
  --oneoff                Combined with --exec-task for one-off tasks
  --install               Install the system scheduler (systemd/launchd)
  --uninstall             Remove the system scheduler
  --install-skill         Install the scheduled-tasks agent skill
  --install-commands      Install just the /loop slash commands
  --status                Show scheduler status and recent tasks
  --list                  List recurring tasks
  --limit <n>             Limit number of tasks shown (default: 20)
  --schedule-task         Schedule a one-off task
  --help, -h              Show this help

Examples:
  opencode-tasks --run-once
  opencode-tasks --status
  opencode-tasks --list --limit 50
`);
}

async function installScheduler(): Promise<void> {
  console.log("Scheduler installation not yet implemented");
}

async function uninstallScheduler(): Promise<void> {
  console.log("Scheduler uninstallation not yet implemented");
}

async function installSkill(): Promise<void> {
  console.log("Skill installation not yet implemented");
}

async function installCommands(): Promise<void> {
  console.log("Command installation not yet implemented");
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});