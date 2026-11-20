import { TaskDatabase } from "../../db.js";

export async function cancelTask(taskName: string): Promise<string> {
  const db = new TaskDatabase();
  
  // Cancel a recurring task by disabling it
  const task = db.getTask(taskName);
  if (!task) {
    return `Task "${taskName}" not found`;
  }
  
  db.updateTaskEnabled(taskName, false);
  return `Task "${taskName}" disabled`;
}

export async function cancelTaskRun(runId: string): Promise<string> {
  const db = new TaskDatabase();
  
  // Would cancel a running task by killing its process
  // This would need to find the PID and kill it
  
  return `Task run ${runId} cancelled (not yet fully implemented)`;
}