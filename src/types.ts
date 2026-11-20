import { z } from "zod";

export const ModelFallbackConfig = z.object({
  response_wait_sec: z.number().int().positive().default(45),
  test_count: z.number().int().positive().default(5),
  test_interval_sec: z.number().int().positive().default(1800),
});

export const GuardConfig = z.object({
  expression: z.string().optional(),
  allowed_windows: z.array(z.object({
    days: z.array(z.number().int().min(0).max(6)),
    start: z.string().regex(/^\d{2}:\d{2}$/),
    end: z.string().regex(/^\d{2}:\d{2}$/),
  })).optional(),
  timezone: z.string().default("CET"),
});

export const BudgetConfig = z.object({
  type: z.enum(["until_guard_closes", "fixed_minutes", "unlimited"]).default("until_guard_closes"),
  max_minutes: z.number().int().positive().optional(),
});

export const FallbackConfig = z.object({
  models: z.array(z.string()).min(1),
  response_wait_sec: z.number().int().positive().default(45),
  test_count: z.number().int().positive().default(5),
  test_interval_sec: z.number().int().positive().default(1800),
});

export const GoalConfig = z.object({
  enabled: z.boolean().default(false),
  objective: z.string().optional(),
  checkin_minutes: z.number().int().positive().default(30),
  evaluator: z.enum(["k2_crossfit", "custom"]).default("k2_crossfit"),
  target_score: z.number().min(0).max(1).optional(),
});

export const LoopConfig = z.object({
  enabled: z.boolean().default(false),
  interval_sec: z.number().int().positive().default(1200),
  prompt: z.string().optional(),
});

export const SpawnRole = z.enum(["orchestrator", "worker", "idle"]);
export const TaskState = z.enum(["idle", "running", "paused", "completed", "failed"]);

export const SpawnConfig = z.object({
  role: SpawnRole.default("worker"),
  children: z.array(z.string()).default([]),
  activation: z.enum(["manual", "auto", "scheduled"]).default("manual"),
});

export const SevenDimConfig = z.object({
  T: z.object({ cron: z.string() }),
  G: GuardConfig,
  B: BudgetConfig,
  F: FallbackConfig,
  J: GoalConfig,
  L: LoopConfig,
  S: SpawnConfig,
});

export const TaskFrontmatter = z.object({
  description: z.string(),
  cwd: z.string(),
  session_name: z.string().optional(),
  agent: z.string().optional(),
  when: z.string(),
  guard: GuardConfig.optional(),
  budget: BudgetConfig.optional(),
  models: z.array(z.string()).min(1).optional(),
  fallback: FallbackConfig.partial().optional(),
  goal: GoalConfig.partial().optional(),
  loop: LoopConfig.partial().optional(),
  spawn: SpawnConfig.partial().optional(),
  enabled: z.boolean().default(true),
  timeout: z.string().optional(),
  permission: z.any().optional(),
});

export type ModelFallbackConfig = z.infer<typeof ModelFallbackConfig>;
export type GuardConfig = z.infer<typeof GuardConfig>;
export type BudgetConfig = z.infer<typeof BudgetConfig>;
export type FallbackConfig = z.infer<typeof FallbackConfig>;
export type GoalConfig = z.infer<typeof GoalConfig>;
export type LoopConfig = z.infer<typeof LoopConfig>;
export type SpawnConfig = z.infer<typeof SpawnConfig>;
export type SevenDimConfig = z.infer<typeof SevenDimConfig>;
export type TaskFrontmatter = z.infer<typeof TaskFrontmatter>;
export type SpawnRole = z.infer<typeof SpawnRole>;
export type TaskState = z.infer<typeof TaskState>;