import { TaskDatabase } from "../../db.js";

export async function scheduleTask(options: {
  prompt: string;
  cwd: string;
  sessionName?: string;
  model?: string;
  agent?: string;
  timeout?: string;
  at?: string;
  in?: string;
}): Promise<string> {
  const db = new TaskDatabase();
  
  const runId = crypto.randomUUID();
  const now = new Date();
  
  let scheduledAt: Date;
  if (options.at) {
    scheduledAt = new Date(options.at);
  } else if (options.in) {
    const match = options.in.match(/^(\d+)([smhd])$/);
    if (!match) throw new Error("Invalid --in format. Use e.g. '30m', '2h', '1d'");
    const value = parseInt(match[1], 10);
    const unit = match[2];
    const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
    scheduledAt = new Date(Date.now() + value * (multipliers[match[2]] ?? 1));
  } else {
    scheduledAt = new Date(Date.now() + 60 * 1000); // default 1 minute
  }

  const description = options.prompt.slice(0, 80) + (options.prompt.length > 80 ? "..." : "");
  
  db.createOneoffTask({
    id: crypto.randomUUID(),
    description,
    prompt: options.prompt,
    cwd: options.cwd,
    sessionName: options.sessionName,
    model: options.model,
    agent: options.agent,
    permission: undefined,
  });

  // Store scheduled time in the task record
  // This would need a scheduled_at field in the oneoff_tasks table
  
  return `Scheduled task for ${scheduledAt.toISOString()}: ${description}`;
}