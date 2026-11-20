import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseTaskFile } from "./parse.js";

export function getTasksDir(): string {
  return resolve(homedir(), ".config", "opencode", "tasks");
}

export function readAllTasks(): { tasks: any[]; errors: any[] } {
  const dir = getTasksDir();
  const tasks: any[] = [];
  const errors: any[] = [];

  if (!existsSync(dir)) {
    return { tasks, errors };
  }

  const files = readdirSync(dir).filter((f: string) => f.endsWith(".md"));

  for (const file of files) {
    const filePath = join(dir, file);
    try {
      const task = parseTaskFile(filePath);
      tasks.push(task);
    } catch (err) {
      errors.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { tasks, errors };
}

export function getDefaultDbPath(): string {
  return resolve(homedir(), ".config", "opencode", "sovereign-tasks.db");
}
