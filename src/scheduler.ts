import cronParser from "cron-parser";
const { parseExpression } = cronParser as any;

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

export function isDue(expression: string, lastRunTime: string | null | undefined): boolean {
  if (!lastRunTime) {
    const prevTrigger = getPreviousRunTime(expression);
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    return prevTrigger >= twentyFourHoursAgo;
  }
  const prevTrigger = getPreviousRunTime(expression);
  const lastRun = new Date(lastRunTime);
  if (Number.isNaN(lastRun.getTime())) {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    return prevTrigger >= twentyFourHoursAgo;
  }
  return prevTrigger > lastRun;
}

/**
 * 6-Dimensional Regime Evaluator (T, G, B, F, J, S)
 * T (Trigger)  - cron expression
 * G (Guard)    - predicate that must be true at trigger
 * B (Budget)   - max wall-clock duration
 * F (Fallback) - model list + 3 constants
 * J (Judge)    - native OpenCode /goal objective
 * S (Spawn)    - children + idle tasks
 */
export class RegimeEvaluator {
  private config: {
    T: { cron: string };
    G: any;
    B: any;
    F: any;
    J: any;
    S: any;
  };

  constructor(config: {
    T: { cron: string };
    G: any;
    B: any;
    F: any;
    J: any;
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
      return true;
    }

    if (guard.expression) {
      try {
        parseExpression(guard.expression, { currentDate: now });
        return true;
      } catch {
        return false;
      }
    }

    if (guard.allowed_windows?.length) {
      const day = now.getDay();
      const timeStr = now.toTimeString().slice(0, 5);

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
      const nowMs = now.getTime();
      for (let i = 1; i <= 1440; i++) {
        const future = new Date(nowMs + i * 60 * 1000);
        if (!this.evaluateGuard(future)) {
          return i * 60 * 1000;
        }
      }
      return 24 * 60 * 60 * 1000;
    }

    return Infinity;
  }

  getFallbackChain(): string[] {
    return this.config.F?.models ?? [];
  }

  getGoalConfig(): any {
    return this.config.J;
  }

  getSpawnConfig(): any {
    return this.config.S;
  }

  getNextTrigger(after: Date = new Date()): Date {
    return getNextRunTime(this.config.T.cron, after);
  }

  isActive(now: Date = new Date()): boolean {
    return this.evaluateGuard(now);
  }

  getTimeUntilNextChange(now: Date = new Date()): number {
    const nowMs = now.getTime();
    const guardOpen = this.evaluateGuard(now);

    for (let i = 1; i <= 1440; i++) {
      const future = new Date(nowMs + i * 60 * 1000);
      if (this.evaluateGuard(future) !== guardOpen) {
        return i * 60 * 1000;
      }
    }

    const nextTrigger = this.getNextTrigger(now);
    const triggerMs = nextTrigger.getTime() - nowMs;
    if (triggerMs > 0 && triggerMs < 24 * 60 * 60 * 1000) {
      return Math.min(24 * 60 * 60 * 1000, triggerMs);
    }

    return 24 * 60 * 60 * 1000;
  }
}

export function parseTaskFrontmatter(frontmatter: any): {
  T: { cron: string };
  G: any;
  B: any;
  F: any;
  J: any;
  S: any;
} {
  return {
    T: { cron: frontmatter.when ?? frontmatter.schedule },
    G: frontmatter.guard ?? {},
    B: frontmatter.budget ?? { type: "until_guard_closes" },
    F: frontmatter.fallback ?? { models: frontmatter.models ?? [] },
    J: frontmatter.goal ?? { enabled: false },
    S: frontmatter.spawn ?? { role: "worker", children: [], activation: "manual" },
  };
}
