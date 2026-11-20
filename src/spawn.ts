import { TaskDatabase } from "./db.js";
import type { SpawnConfig, SpawnRole, TaskState } from "./types.js";

export interface SpawnRecord {
  id: string;
  parent_task_id: string;
  child_task_name: string;
  role: SpawnRole;
  activation: "manual" | "auto" | "scheduled";
  state: TaskState;
  created_at: string;
  activated_at: string | null;
}

/**
 * Task Spawning System - Orchestrator + Idle/Worker tasks
 * 
 * Roles:
 * - orchestrator: can create/activate children at runtime
 * - worker: executes assigned work, reports back
 * - idle: registered but inactive until activated by parent
 * 
 * State Machine: idle → running → completed/failed
 *                    ↑
 *                    └─── paused (by parent or guard)
 */

export interface SpawnOptions {
  parentTaskId: string;
  childTaskName: string;
  role: "orchestrator" | "worker" | "idle";
  activation: "manual" | "auto" | "scheduled";
}

export interface SpawnResult {
  id: string;
  childTaskName: string;
  role: string;
  state: string;
}

export class TaskSpawner {
  private db: TaskDatabase;
  private parentTaskId: string;

  constructor(db: TaskDatabase, parentTaskId: string) {
    this.db = db;
    this.parentTaskId = parentTaskId;
  }

  /**
   * Spawn a new child task
   */
  async spawn(options: SpawnOptions): Promise<SpawnResult> {
    const record = this.db.createSpawn({
      parent_task_id: this.parentTaskId,
      child_task_name: options.childTaskName,
      role: options.role,
      activation: options.activation,
    });

    // If auto-activation, activate immediately
    if (options.activation === "auto") {
      await this.activate(record.id);
    }

    return {
      id: record.id,
      childTaskName: options.childTaskName,
      role: options.role,
      state: "idle",
    };
  }

  /**
   * Activate a spawned child (transition idle → running)
   */
  async activate(spawnId: string): Promise<void> {
    this.db.activateSpawn(spawnId);
    // In a full implementation, this would trigger the child task execution
  }

  /**
   * Complete a spawned child (transition running → completed/failed)
   */
  async complete(spawnId: string, success: boolean): Promise<void> {
    this.db.completeSpawn(spawnId, success ? "completed" : "failed");
  }

  /**
   * Pause a spawned child (transition running → paused)
   */
  async pause(spawnId: string): Promise<void> {
    // Would update state to paused
  }

  /**
   * Resume a paused child
   */
  async resume(spawnId: string): Promise<void> {
    // Would transition paused → running
  }

  /**
   * Get all children of this parent
   */
  getChildren(): any[] {
    return this.db.getSpawnsForParent(this.parentTaskId);
  }

  /**
   * Get children by role
   */
  getChildrenByRole(role: "orchestrator" | "worker" | "idle"): any[] {
    return this.getChildren().filter(c => c.role === role);
  }

  /**
   * Get children by state
   */
  getChildrenByState(state: string): any[] {
    return this.getChildren().filter(c => c.state === state);
  }

  /**
   * Auto-spawn based on spawn configuration
   */
  async autoSpawn(spawnConfig: { role: string; children: string[]; activation: string }): Promise<SpawnResult[]> {
    const results: any[] = [];
    for (const childName of spawnConfig.children) {
      const result = await this.spawn({
        parentTaskId: this.parentTaskId,
        childTaskName: childName,
        role: childName as "orchestrator" | "worker" | "idle",
        activation: "auto",
      });
      results.push(result);
    }
    return results;
  }
}

/**
 * Create spawner from task frontmatter
 */
export function createSpawner(db: TaskDatabase, parentTaskId: string, frontmatter: any): TaskSpawner | null {
  const spawnConfig = frontmatter.spawn;
  if (!spawnConfig || !spawnConfig.children?.length) return null;
  
  return new TaskSpawner(db, spawnConfig.parent_task_id || "unknown");
}

export { TaskSpawner } from "./types.js";