import { Plugin } from "@opencode/plugin";
import { registerTasksCommands } from "./commands/index.js";
import { TaskDatabase, getDefaultDbPath } from "./db.js";

/**
 * OpenCode Tasks Plugin - Sovereign Task Scheduler
 * 
 * 7-dimensional regime: T(trigger), G(guard), B(budget), F(fallback), J(goal), L(loop), S(spawn)
 * Native OpenCode plugin with native command surface: `opencode tasks ...`
 */
export default Plugin.define({
  id: "kpihx.opencode-tasks",
  name: "Sovereign Tasks",
  version: "2.0.0",
  description: "Sovereign task scheduler with 7-dimensional regime, native goal judge, model fallback, and task spawning",
  
  async setup(ctx) {
    // Initialize database
    const db = new TaskDatabase();
    
    // Register native commands
    await registerTasksCommands(ctx);
    
    // Register event handlers for goal/loop integration
    ctx.events.on("session:start", async (session) => {
      // Initialize goal/loop for this session if tasks are configured
    });
    
    ctx.events.on("turn:end", async (session) => {
      // Check goal watchdog, loop tick
    });

    // Cleanup on plugin unload
    return () => {
      // Cleanup database connections if needed
    };
  },
  
  // Provide the database for other modules
  provide: {
    taskDatabase: () => new TaskDatabase(),
    getDefaultDbPath,
  },
});

export { TaskDatabase, getDefaultDbPath } from "./db.js";
export { RegimeEvaluator, parseTaskFrontmatter, parseTimeout, getNextRunTime, getPreviousRunTime, isDue, DEFAULT_TASK_TIMEOUT_MS } from "./scheduler.js";
export { GoalJudge, createGoalJudge, GoalConfig } from "./goal.js";
export { TaskSpawner, createSpawner, SpawnConfig } from "./spawn.js";
export { ModelFallback, createFallbackConfig, FallbackConfig } from "./models.js";
export { TaskDatabase, getDefaultDbPath } from "./db.js";
export { registerTasksCommands } from "./commands/index.js";
export type { 
  TaskFrontmatter, 
  SevenDimConfig, 
  GuardConfig, 
  BudgetConfig, 
  FallbackConfig, 
  GoalConfig, 
  LoopConfig, 
  SpawnConfig,
  TaskState,
  SpawnRole 
} from "./types.js";