import cronParser from "cron-parser";
const { parseExpression, parseString } = cronParser as any;
import type { SevenDimConfig, TaskFrontmatter, GuardConfig, FallbackConfig, GoalConfig, LoopConfig, SpawnConfig } from "./types.js";

export const DEFAULT_TASK_TIMEOUT_MS = 60 * 60 * 1000;

export function parseTimeout(input: string): number {
  const match = input.match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid timeout format: ${input}`);
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
  return value * (multipliers[unit] ?? 1);
}

export function getNextRunTime(expression: string, after: Date = new Date()): Date {
  const expr = parseExpression(expression, { currentDate: after });
  return new Date(expr.next().toISOString());
}

export function getPreviousRunTime(expression: string, before: Date = new Date()): Date {
  const expr = parseExpression(expression, { currentDate: before });
  return new Date(expr.prev().toISOString());
}

export function isDue(expression: string, lastRunTime: string | null): boolean {
  if (!lastRunTime) {
    const prevTrigger = getPreviousRunTime(expression);
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    return prevTrigger >= twentyFourHoursAgo;
  }
  const prevTrigger = getPreviousRunTime(expression);
  const lastRun = new Date(lastRunTime);
  return prevTrigger > lastRun;
}

/**
 * 7-Dimensional Regime Evaluator
 * T (Trigger) - cron expression
 * G (Guard) - predicate that must be true at trigger
 * B (Budget) - max wall-clock duration
 * F (Fallback) - model list + 3 constants
 * J (Judge) - goal engine
 * L (Loop) - optional heartbeat
 * S (Spawn) - children + idle tasks
 */
export class RegimeEvaluator {
  private config: {
    T: { cron: string };
    G: any;
    B: any;
    F: any;
    J: any;
    L: any;
    S: any;
  };

  constructor(config: {
    T: { cron: string };
    G: any;
    B: any;
    F: any;
    J: any;
    L: any;
    S: any;
  }) {
    this.config = config;
  }

  /**
   * G (Guard) - evaluates if the current time is within allowed windows
   */
  evaluateGuard(now: Date = new Date()): boolean {
    const guard = this.config.G;
    if (!guard || (!guard.expression && !guard.allowed_windows?.length)) {
      return true; // no guard = always allowed
    }

    // Custom expression guard
    if (guard.expression) {
      try {
        const expr = parseExpression(guard.expression, { currentDate: now });
        return true; // if expression parses, it's a valid time window
      } catch {
        return false;
      }
    }

    // Window-based guard (DSI-style)
    if (guard.allowed_windows?.length) {
      const day = now.getDay(); // 0 = Sunday, 1 = Monday, etc.
      const timeStr = now.toTimeString().slice(0, 5); // HH:MM

      for (const window of guard.allowed_windows) {
        if (window.days.includes(day)) {
          if (timeStr >= window.start && timeStr < window.end) {
            return true;
          }
        }
      }
      return false;
    }

    return true;
  }

  /**
   * B (Budget) - computes remaining budget in milliseconds
   */
  getRemainingBudget(now: Date = new Date()): number {
    const budget = this.config.B;
    if (!budget || budget.type === "unlimited") return Infinity;

    if (budget.type === "fixed_minutes" && budget.max_minutes) {
      return budget.max_minutes * 60 * 1000;
    }

    if (budget.type === "until_guard_closes") {
      // Find next guard closure
      const nowMs = now.getTime();
      // Check next minute up to 24h to find when guard closes
      for (let i = 1; i <= 1440; i++) {
        const future = new Date(nowMs + i * 60 * 1000);
        if (!this.evaluateGuard(future)) {
          return i * 60 * 1000;
        }
      }
      return 24 * 60 * 60 * 1000; // fallback: 24h
    }

    return Infinity;
  }

  /**
   * F (Fallback) - returns ordered model list for fallback chain
   */
  getFallbackChain(): string[] {
    return this.config.F?.models ?? [];
  }

  /**
   * J (Judge) - goal configuration
   */
  getGoalConfig(): any {
    return this.config.J;
  }

  /**
   * L (Loop) - loop configuration
   */
  getLoopConfig(): any {
    return this.config.L;
  }

  /**
   * S (Spawn) - spawn configuration
   */
  getSpawnConfig(): any {
    return this.config.S;
  }

  /**
   * Get next trigger time for the trigger (T)
   */
  getNextTrigger(after: Date = new Date()): Date {
    return getNextRunTime(this.config.T.cron, after);
  }

  /**
   * Check if regime is currently active (guard passes)
   */
  isActive(now: Date = new Date()): boolean {
    return this.evaluateGuard(now);
  }

  /**
   * Get time until next state change (guard open/close or next trigger)
   */
  getTimeUntilNextChange(now: Date = new Date()): number {
    const nowMs = now.getTime();
    const guardOpen = this.evaluateGuard(now);

    // Check next minute up to 24h for guard change
    for (let i = 1; i <= 1440; i++) {
      const future = new Date(nowMs + i * 60 * 1000);
      if (this.evaluateGuard(future) !== guardOpen) {
        return i * 60 * 1000;
      }
    }

    // Also check next trigger
    const nextTrigger = this.getNextTrigger(now);
    const triggerMs = nextTrigger.getTime() - nowMs;
    if (triggerMs > 0 && triggerMs < 24 * 60 * 60 * 1000) {
      return Math.min(24 * 60 * 60 * 1000, triggerMs);
    }

    return 24 * 60 * 60 * 1000; // 24h default
  }
}

export function parseTaskFrontmatter(frontmatter: any): {
  T: { cron: string };
  G: any;
  B: any;
  F: any;
  J: any;
  L: any;
  S: any;
} {
  return {
    T: { cron: frontmatter.when },
    G: frontmatter.guard ?? {},
    B: frontmatter.budget ?? { type: "until_guard_closes" },
    F: frontmatter.fallback ?? { models: frontmatter.models ?? [] },
    J: frontmatter.goal ?? { enabled: false },
    L: frontmatter.loop ?? { enabled: false },
    S: frontmatter.spawn ?? { role: "worker", children: [], activation: "manual" },
  };
}