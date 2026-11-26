import { readFileSync } from "node:fs";
import { basename } from "node:path";
import matter from "gray-matter";
import { DEFAULT_TASK_AGENT } from "../types.js";

export function parseTimeout(input: string): number {
  const match = input.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid timeout format: ${input}`);
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return value * (multipliers[unit] ?? 1);
}

export function parseTaskFile(filePath: string, defaultAgent = DEFAULT_TASK_AGENT): any {
  const content = readFileSync(filePath, "utf-8");
  const fileName = basename(filePath);
  const { data: fm, content: body } = matter(content);
  const errors = validateFrontmatter(fm, fileName);
  if (errors.length > 0) {
    throw new Error(`Invalid task file "${fileName}":\n  - ${errors.join("\n  - ")}`);
  }
  const name = fileName.replace(/\.md$/, "");
  const fallbackModels =
    fm.fallback?.models ?? fm.models ?? (fm.model ? (Array.isArray(fm.model) ? fm.model : [fm.model]) : []);
  return {
    name,
    description: fm.description ?? name,
    when: fm.when ?? fm.schedule,
    cwd: fm.cwd,
    session_name: fm.session_name,
    model: fm.model,
    agent: fm.agent ?? defaultAgent,
    timeoutMs: fm.timeout ? parseTimeout(fm.timeout) : 60 * 60 * 1000,
    timeoutText: fm.timeout ?? "60m",
    permission: fm.permission,
    enabled: fm.enabled ?? true,
    prompt: body.trim(),
    filePath,
    // 6-dimension regime (T, G, B, F, J, S) — /loop purged
    T: { cron: fm.when ?? fm.schedule },
    G: fm.guard ?? {},
    B: fm.budget ?? { type: "until_guard_closes" },
    F: {
      ...(fm.fallback ?? {}),
      models: fallbackModels,
    },
    J: fm.goal ?? { enabled: false },
    S: fm.spawn ?? { role: "worker", children: [], activation: "manual" },
  };
}

function validateFrontmatter(data: any, _fileName: string): string[] {
  const errors: string[] = [];
  const scheduleField = data.when ?? data.schedule;
  if (!scheduleField || typeof scheduleField !== "string") {
    errors.push("Missing or invalid 'when' (or legacy 'schedule') field");
  }
  if (!data.cwd || typeof data.cwd !== "string") {
    errors.push("Missing or invalid 'cwd' field");
  }
  if (data.session_name !== undefined && typeof data.session_name !== "string") {
    errors.push("Invalid 'session_name' field (must be a string)");
  }
  if (data.model !== undefined && typeof data.model !== "string" && !Array.isArray(data.model)) {
    errors.push("Invalid 'model' field (must be a string or array)");
  }
  if (data.agent !== undefined && typeof data.agent !== "string") {
    errors.push("Invalid 'agent' field (must be a string)");
  }
  if (data.timeout !== undefined) {
    try { parseTimeout(data.timeout); }
    catch { errors.push("Invalid 'timeout' field (must be a positive duration such as '30m' or numeric seconds)"); }
  }
  if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
    errors.push("Invalid 'enabled' field (must be a boolean)");
  }
  return errors;
}
