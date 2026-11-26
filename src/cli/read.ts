import { readdirSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TaskDatabase } from "../db.js";
import { DEFAULT_TASK_AGENT } from "../types.js";
import { parseTaskFile } from "./parse.js";

export interface OpencodeTasksPluginOptions {
  tasksDir: string;
  configFlags: {
    goalDefault: boolean;
    defaultAgent: string;
  };
  configPath: string;
}

export function stripJsoncComments(raw: string): string {
  const noComments = raw.replace(
    /\\"|"(?:\\"|[^"])*"|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g,
    (m, comment) => (comment ? "" : m)
  );
  return noComments.replace(/,(\s*[}\]])/g, "$1");
}

export function expandConfigPath(p: string): string {
  if (!p) return p;
  let out = p.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => process.env[name] ?? "");
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name) => process.env[name] ?? "");
  if (out === "~") return homedir();
  if (out.startsWith("~/")) return resolve(homedir(), out.slice(2));
  return resolve(out);
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function getOpencodeConfigPath(): string {
  return expandConfigPath(
    process.env.OPENCODE_TASKS_CONFIG ??
      process.env.OPENCODE_CONFIG ??
      resolve(homedir(), ".config", "opencode", "opencode.jsonc")
  );
}

export function readOpencodeTasksOptions(override?: any): OpencodeTasksPluginOptions {
  const defaultTasksDir = resolve(homedir(), ".config", "opencode", "tasks");
  const configPath = getOpencodeConfigPath();
  let opts: any = override ?? {};

  if (!override && existsSync(configPath)) {
    try {
      const cfg = JSON.parse(stripJsoncComments(readFileSync(configPath, "utf8")));
      const plugins = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
      const entry = plugins.find(
        (p: any) => typeof p === "object" && typeof p?.package === "string" && p.package.includes("opencode-tasks")
      );
      if (entry?.options && typeof entry.options === "object") {
        opts = entry.options;
      }
    } catch {
      // fall back to defaults if config fails to parse
    }
  }

  const tasksDir = process.env.OPENCODE_TASKS_DIR
    ? expandConfigPath(process.env.OPENCODE_TASKS_DIR)
    : opts.tasksDir
      ? expandConfigPath(String(opts.tasksDir))
      : defaultTasksDir;

  const flags = opts.configFlags ?? {};
  return {
    tasksDir,
    configFlags: {
      goalDefault: typeof flags.goalDefault === "boolean" ? flags.goalDefault : true,
      defaultAgent: typeof flags.defaultAgent === "string" && flags.defaultAgent ? flags.defaultAgent : DEFAULT_TASK_AGENT,
    },
    configPath,
  };
}

export function getTasksDir(override?: any): string {
  return readOpencodeTasksOptions(override).tasksDir;
}

export function readAllTasks(
  override?: any,
  opts?: { syncDb?: boolean }
): { tasks: any[]; errors: any[]; options: OpencodeTasksPluginOptions } {
  const options = readOpencodeTasksOptions(override);
  const tasks: any[] = [];
  const errors: any[] = [];

  if (!existsSync(options.tasksDir)) {
    return { tasks, errors, options };
  }

  const files = readdirSync(options.tasksDir).filter((f: string) => f.endsWith(".md")).sort();
  const db = opts?.syncDb === false ? null : new TaskDatabase();
  try {
    for (const file of files) {
      const filePath = safeRealpath(join(options.tasksDir, file));
      try {
        const task = parseTaskFile(filePath, options.configFlags.defaultAgent);
        task.frontmatterEnabled = task.enabled;
        if (db) {
          const stateRow = db.syncTaskState(task.name, task.frontmatterEnabled);
          task.enabled = stateRow.state === "active";
          task.stateReason = stateRow.reason;
          task.stateUpdatedAt = stateRow.updated_at;
        }
        tasks.push(task);
      } catch (err) {
        errors.push({ file, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    db?.close();
  }

  return { tasks, errors, options };
}

export function getDefaultDbPath(): string {
  return expandConfigPath(
    process.env.OPENCODE_TASKS_DB ?? resolve(homedir(), ".config", "opencode", "tasks.db")
  );
}
