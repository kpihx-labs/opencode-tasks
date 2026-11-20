/**
 * OpenCode plugin entry point — Sovereign Tasks.
 * OpenCode resolves local plugins from the package root (see kernel/index.ts).
 * 7-dimensional regime: T(trigger), G(guard), B(budget), F(fallback), J(goal), L(loop), S(spawn).
 */
import { Plugin } from "@opencode/plugin"
import { registerTasksCommands } from "./src/commands/index.ts"
import { TaskDatabase, getDefaultDbPath } from "./src/db.ts"

export default Plugin.define({
  id: "kpihx.opencode-tasks",
  async setup(ctx: any) {
    const db = new TaskDatabase()
    await registerTasksCommands(ctx)
    trace("boot", "sovereign-tasks ready", { db: getDefaultDbPath() })
    return () => { /* db stays open for scheduler lifetime */ }
  },
})

function trace(scope: string, message: string, extra?: unknown): void {
  if (process.env.KPIHX_KERNEL_DEBUG !== "1") return
  try {
    const suffix = extra === undefined ? "" : ` ${JSON.stringify(extra)}`
    require("node:fs").appendFileSync("/tmp/kpihx-kernel.log", `${new Date().toISOString()} [${scope}] ${message}${suffix}\n`)
  } catch {}
}

export { TaskDatabase, getDefaultDbPath } from "./src/db.ts"
export { RegimeEvaluator, parseTaskFrontmatter, parseTimeout, getNextRunTime, getPreviousRunTime, isDue, DEFAULT_TASK_TIMEOUT_MS } from "./src/scheduler.ts"
export { GoalJudge, createGoalJudge } from "./src/goal.ts"
export { TaskSpawner, createSpawner } from "./src/spawn.ts"
export { ModelFallback, createFallbackConfig } from "./src/models.ts"
