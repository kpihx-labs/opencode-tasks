import { readAllTasks } from "./read.js";

export function listTasks(options: { status?: string; type?: string; limit?: number }): string {
  const { tasks, errors } = readAllTasks();
  const limit = options.limit ?? 20;
  let out = "Recurring Tasks:\n";
  const limited = tasks.slice(0, limit);
  for (const t of limited) {
    const guard = t.G?.allowed_windows ? " guard:" + t.G.allowed_windows.length + "win" : "";
    const goal = t.J?.enabled ? " goal:ON" : "";
    out += `  ${t.name} — ${t.enabled ? "enabled" : "disabled"} — when:${t.when}${guard}${goal}\n`;
    if (t.description) out += `    ${t.description}\n`;
  }
  for (const e of errors) out += `  [ERROR] ${e.file}: ${e.error}\n`;
  if (!tasks.length) out += "  (none)\n";
  return out;
}
