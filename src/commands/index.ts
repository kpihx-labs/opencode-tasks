import { Plugin } from "@opencode/plugin";
import { TaskDatabase, getDefaultDbPath } from "../db.js";
import { RegimeEvaluator, parseTaskFrontmatter } from "../scheduler.js";
import { GoalJudge } from "../goal.js";
import { TaskSpawner } from "../spawn.js";
import { ModelFallback } from "../models.js";
import { TaskDatabase, getDefaultDbPath } from "../db.js";
import { parseTaskFile } from "./cli/parse.js";

/**
 * OpenCode Tasks Command Surface
 * 
 * Native commands that feel like built-in OpenCode:
 * - opencode tasks list
 * - opencode tasks summary
 * - opencode tasks run <name>
 * - opencode tasks cancel <name>
 * - opencode tasks enable <name>
 * - opencode tasks disable <name>
 * - opencode tasks create <name>
 * - opencode tasks edit <name>
 * - opencode tasks logs <name>
 * - opencode tasks goal <session> <objective|pause|resume|clear>
 * - opencode tasks loop <session> <interval> <prompt>
 * - opencode tasks spawn <parent> <child> --role <role>
 */

export interface TasksCommandContext {
  db: TaskDatabase;
  cwd: string;
}

export async function registerTasksCommands(ctx: any) {
  const db = new TaskDatabase();
  
  // Register the main `tasks` command group
  ctx.commands.register("tasks", {
    description: "Manage sovereign tasks (list, run, cancel, goal, loop, spawn)",
    subcommands: {
      list: {
        description: "List all tasks",
        async handler(args: any) {
          const tasks = db.listTasks();
          return formatTasksList(tasks);
        }
      },
      summary: {
        description: "Show summary of a task",
        async handler(args: any) {
          const task = db.getTask(args.name);
          if (!task) return `Task "${args.name}" not found`;
          return formatTaskSummary(task);
        }
      },
      run: {
        description: "Run a task immediately (one-off)",
        async handler(args: any) {
          const task = db.getTask(args.name);
          if (!task) return `Task "${args.name}" not found`;
          return await runTaskOneOff(task, args);
        }
      },
      cancel: {
        description: "Cancel a running task",
        async handler(args: any) {
          return await cancelTask(args.name);
        }
      },
      enable: {
        description: "Enable a task",
        async handler(args: any) {
          db.updateTaskEnabled(args.name, true);
          return `Task "${args.name}" enabled`;
        }
      },
      disable: {
        description: "Disable a task",
        async handler(args: any) {
          db.updateTaskEnabled(args.name, false);
          return `Task "${args.name}" disabled`;
        }
      },
      create: {
        description: "Create a new task interactively",
        async handler(args: any) {
          return await createTaskInteractive(args);
        }
      },
      edit: {
        description: "Edit a task's frontmatter",
        async handler(args: any) {
          return await editTask(args.name);
        }
      },
      logs: {
        description: "Show logs for a task",
        async handler(args: any) {
          return await showLogs(args.name);
        }
      },
      goal: {
        description: "Manage goal for a session",
        async handler(args: any) {
          return await handleGoal(args);
        }
      },
      loop: {
        description: "Manage loop for a session",
        async handler(args: any) {
          return await handleLoop(args);
        }
      },
      spawn: {
        description: "Spawn a child task",
        async handler(args: any) {
          return await handleSpawn(args);
        }
      },
    }
  });
}

function formatTasksList(tasks: any[]): string {
  if (!tasks.length) return "No tasks found";
  
  let output = "Tasks:\n";
  for (const task of tasks) {
    const status = task.enabled ? "🟢 enabled" : "🔴 disabled";
    const lastRun = task.updated_at ? new Date(task.updated_at).toLocaleString() : "never";
    output += `  ${task.name} - ${status} (last: ${lastRun})\n`;
    if (task.description) output += `    ${task.description}\n`;
  }
  return output;
}

function formatTaskSummary(task: any): string {
  let output = `Task: ${task.name}\n`;
  output += `Description: ${task.description}\n`;
  output += `CWD: ${task.cwd}\n`;
  output += `Schedule: ${task.when}\n`;
  output += `Session: ${task.session_name || "none"}\n`;
  output += `Agent: ${task.agent || "default"}\n`;
  output += `Model: ${task.model || "default"}\n`;
  output += `Enabled: ${task.enabled ? "yes" : "no"}\n`;
  output += `Timeout: ${task.timeout_ms}ms\n`;
  if (task.guard_json) output += `Guard: ${task.guard_json}\n`;
  if (task.budget_json) output += `Budget: ${task.budget_json}\n`;
  if (task.models_json) output += `Models: ${task.models_json}\n`;
  if (task.fallback_json) output += `Fallback: ${task.fallback_json}\n`;
  if (task.goal_json) output += `Goal: ${task.goal_json}\n`;
  if (task.loop_json) output += `Loop: ${task.loop_json}\n`;
  if (task.spawn_json) output += `Spawn: ${task.spawn_json}\n`;
  return output;
}

async function runTaskOneOff(task: any, args: any): Promise<string> {
  // This would spawn a one-off run
  return `Task "${task.name}" queued for immediate execution`;
}

async function cancelTask(name: string): Promise<string> {
  // Would cancel running task
  return `Task cancelled (not yet implemented)`;
}

async function createTaskInteractive(args: any): Promise<string> {
  // Would launch interactive creation
  return "Interactive creation not yet implemented";
}

async function editTask(name: string): Promise<string> {
  // Would open editor for task frontmatter
  return `Editing task "${name}" not yet implemented`;
}

async function showLogs(name: string): Promise<string> {
  return `Logs for "${name}" not yet implemented`;
}

async function handleGoal(args: any): Promise<string> {
  // Would interact with goal system
  return `Goal management not yet implemented`;
}

async function handleLoop(args: any): Promise<string> {
  return "Loop management not yet implemented";
}

async function handleSpawn(args: any): Promise<string> {
  return "Spawn management not yet implemented";
}

export { registerTasksCommands };