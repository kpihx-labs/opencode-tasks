import { TaskDatabase } from "../../db.js";

export async function taskHistory(options: {
  taskName?: string;
  limit?: number;
}): Promise<string> {
  const db = new TaskDatabase();
  const limit = options.limit ?? 20;
  
  if (options.taskName) {
    // Would filter by task name
    return `History for task ${options.taskName} not yet implemented`;
  }
  
  return "Task history not yet fully implemented";
}