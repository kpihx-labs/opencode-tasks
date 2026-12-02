import { z } from "zod";

export const DEFAULT_TASK_AGENT = "Agent";

export const ModelFallbackConfig = z.object({
  response_wait_sec: z.number().int().positive().default(45),
  test_count: z.number().int().positive().default(5),
  test_interval_sec: z.number().int().positive().default(1800),
});

// A single allowed window. Windows whose `end` <= `start` span midnight and
// belong to the listed (start) day plus the early hours of the following day.
export const ScheduleWindow = z.object({
  days: z.array(z.number().int().min(0).max(6)),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});

// Window (continuous) schedule: tick launches whenever now is inside an open
// window and no worker is running. `on_close: stop` ends the run at window close.
export const WindowScheduleConfig = z.object({
  timezone: z.string().default("UTC"),
  windows: z.array(ScheduleWindow).min(1),
  on_close: z.enum(["stop", "continue"]).default("stop"),
});

// Polymorphic schedule: a cron string for periodic tasks, or a window object
// for continuous tasks. This is the single source of truth for T (trigger),
// G (windows) and B (on_close => until_guard_closes).
export const ScheduleConfig = z.union([z.string(), WindowScheduleConfig]);

export const GuardConfig = z.object({
  expression: z.string().optional(),
  // Legacy only: windows now live in `schedule` (window object). Kept so old
  // task files with `guard.allowed_windows` keep parsing.
  allowed_windows: z.array(ScheduleWindow).optional(),
  timezone: z.string().optional(),
});

export const BudgetConfig = z.object({
  type: z.enum(["until_guard_closes", "fixed_minutes", "unlimited"]).default("until_guard_closes"),
  max_minutes: z.number().int().positive().optional(),
});

// Runtime F dimension: fallback parameters + the top-level `models` chain.
// Frontmatter `fallback` holds only the 3 parameters (ModelFallbackConfig);
// the parser injects `models` from the single top-level `models` field.
export const FallbackConfig = ModelFallbackConfig.extend({
  models: z.array(z.string()).min(1),
});

export const GoalConfig = z.object({
  enabled: z.boolean().default(false),
  objective: z.string().optional(),
  // Declarative only: `target_score` is not read by this plugin. Continuity/
  // scoring is owned by OpenCode's native /goal judge, so it remains passive
  // metadata that surfaces in `show`/`list` output.
  target_score: z.number().min(0).max(1).optional(),
});

// Graceful wrap-up: injected once per run shortly before the hard stop
// (window close or wall-clock timeout) so the agent can persist artifacts,
// update docs, commit, and leave remote jobs resumable instead of being
// SIGKILLed mid-work. Enabled by default for windowed/timed tasks.
export const WrapUpConfig = z.object({
  enabled: z.boolean().default(true),
  minutes: z.number().int().positive().default(30),
  // Grace period between SIGTERM and SIGKILL at the hard stop (seconds).
  // Configurable per task so a worker that must commit/flush can drain longer.
  grace_seconds: z.number().int().positive().default(15),
  prompt: z.string().optional(),
});

export const TaskState = z.enum(["idle", "running", "paused", "completed", "failed"]);

export const RegimeConfig = z.object({
  T: z.object({ cron: z.string() }),
  G: GuardConfig,
  B: BudgetConfig,
  F: FallbackConfig,
  J: GoalConfig,
});

export const TaskFrontmatter = z.object({
  description: z.string(),
  cwd: z.string(),
  session_name: z.string().optional(),
  agent: z.string().default(DEFAULT_TASK_AGENT),
  // Canonical, polymorphic trigger/window/budget block.
  schedule: ScheduleConfig.optional(),
  // Legacy cron alias (deprecated: use `schedule: "<cron>"`).
  when: z.string().optional(),
  guard: GuardConfig.optional(),
  budget: BudgetConfig.optional(),
  models: z.array(z.string()).min(1).optional(),
  fallback: ModelFallbackConfig.partial().optional(),
  goal: GoalConfig.partial().optional(),
  // Graceful wrap-up before the hard stop. `wrap_up_minutes` /
  // `wrap_up_grace_seconds` / `wrap_up_prompt` are accepted as flat aliases for
  // the nested object.
  wrap_up: WrapUpConfig.partial().optional(),
  wrap_up_minutes: z.number().int().positive().optional(),
  wrap_up_grace_seconds: z.number().int().positive().optional(),
  wrap_up_prompt: z.string().optional(),
  enabled: z.boolean().default(true),
  timeout: z.string().optional(),
  permission: z.any().optional(),
});

export type ModelFallbackConfig = z.infer<typeof ModelFallbackConfig>;
export type ScheduleWindow = z.infer<typeof ScheduleWindow>;
export type WindowScheduleConfig = z.infer<typeof WindowScheduleConfig>;
export type ScheduleConfig = z.infer<typeof ScheduleConfig>;
export type GuardConfig = z.infer<typeof GuardConfig>;
export type BudgetConfig = z.infer<typeof BudgetConfig>;
export type FallbackConfig = z.infer<typeof FallbackConfig>;
export type GoalConfig = z.infer<typeof GoalConfig>;
export type WrapUpConfig = z.infer<typeof WrapUpConfig>;
export type RegimeConfig = z.infer<typeof RegimeConfig>;
export type TaskFrontmatter = z.infer<typeof TaskFrontmatter>;
export type TaskState = z.infer<typeof TaskState>;
