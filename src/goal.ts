import type { GoalConfig } from "./types.js";
import { TaskDatabase } from "./db.js";

export type GoalState = "inactive" | "active" | "paused" | "achieved";

export interface GoalEvaluatorResult {
  decision: "continue" | "pause" | "achieved";
  evidence: string;
  score?: number;
  next_checkin_ms: number;
}

export interface GoalStateRecord {
  id: string;
  session_id: string;
  objective: string | null;
  state: GoalState;
  checkin_minutes: number;
  last_checkin: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Native Goal Judge - replicates OpenCode's native /goal semantics
 * 
 * States: inactive | active | paused | achieved
 * Commands: /goal <objective> | pause | resume | clear
 * Watchdog: CLAUDE_CODE_GOAL_CHECKIN_MINUTES (default 30 min)
 * Events: active_goal, pendingGoalIdleCheckin, pendingGoalReprompt, goalInterruptionStreak
 */
export class GoalJudge {
  private db: TaskDatabase;
  private sessionId: string;
  private config: GoalConfig;
  private state: GoalState = "inactive";
  private objective: string | null = null;
  private checkinMinutes: number = 30;
  private lastCheckin: Date | null = null;
  private targetScore: number | undefined;
  private evaluator: "k2_crossfit" | "custom" = "k2_crossfit";
  private goalId: string | null = null;

  constructor(db: TaskDatabase, sessionId: string, config: GoalConfig) {
    this.db = db;
    this.sessionId = sessionId;
    this.config = config;
    this.loadOrInitialize();
  }

  private loadOrInitialize(): void {
    const existing = this.db.getGoalState(this.sessionId);
    if (existing) {
      this.goalId = existing.id;
      this.state = existing.state as GoalState;
      this.objective = existing.objective;
      this.checkinMinutes = existing.checkin_minutes;
      this.lastCheckin = existing.last_checkin ? new Date(existing.last_checkin) : null;
    } else if (this.config.enabled && this.config.objective) {
      this.objective = this.config.objective;
      this.checkinMinutes = this.config.checkin_minutes ?? 30;
      this.targetScore = this.config.target_score;
      this.evaluator = this.config.evaluator ?? "k2_crossfit";
      this.activate();
    }
  }

  /**
   * Activate the goal (equivalent to `/goal <objective>`)
   */
  activate(objective?: string): void {
    if (objective) this.objective = objective;
    if (!this.objective) throw new Error("Goal requires an objective");
    
    this.state = "active";
    this.goalId = this.db.upsertGoalState(this.sessionId, this.objective, this.checkinMinutes);
    this.lastCheckin = new Date();
    this.db.updateGoalState(this.sessionId, { state: "active", last_checkin: new Date().toISOString() });
    this.emitEvent("active_goal", { objective: this.objective, state: "active" });
  }

  /**
   * Pause the goal (equivalent to `/goal pause`)
   */
  pause(): void {
    if (this.state === "active") {
      this.state = "paused";
      this.db.updateGoalState(this.sessionId, { state: "paused" });
      this.emitEvent("goal_paused", { reason: "user_pause" });
    }
  }

  /**
   * Resume the goal (equivalent to `/goal resume`)
   */
  resume(): void {
    if (this.state === "paused") {
      this.state = "active";
      this.lastCheckin = new Date();
      this.db.updateGoalState(this.sessionId, { state: "active", last_checkin: new Date().toISOString() });
      this.emitEvent("goal_resumed", {});
    }
  }

  /**
   * Clear the goal (equivalent to `/goal clear`)
   */
  clear(): void {
    this.state = "inactive";
    this.db.updateGoalState(this.sessionId, { state: "inactive" });
    this.emitEvent("goal_cleared", {});
  }

  /**
   * Evaluate the goal - returns decision and evidence
   * This is the core "judge" function
   */
  async evaluate(): Promise<GoalEvaluatorResult> {
    if (this.state !== "active" || !this.objective) {
      return { decision: "pause", evidence: "Goal not active", next_checkin_ms: this.checkinMinutes * 60 * 1000 };
    }

    // Check if we should check in
    const now = new Date();
    if (this.lastCheckin) {
      const minutesSinceCheckin = (Date.now() - this.lastCheckin.getTime()) / 60000;
      if (minutesSinceCheckin < (this.checkinMinutes * 0.9)) {
        // Not yet time for check-in
        return { 
          decision: "continue", 
          evidence: `Next checkin in ${Math.ceil(this.checkinMinutes - minutesSinceCheckin)} minutes`,
          next_checkin_ms: (this.checkinMinutes - minutesSinceCheckin) * 60 * 1000
        };
      }
    }

    // Perform evaluation based on evaluator type
    let decision: "continue" | "pause" | "achieved" = "continue";
    let evidence = "";
    let score: number | undefined;

    if (this.evaluator === "k2_crossfit") {
      const result = await this.evaluateK2Crossfit();
      decision = result.decision;
      evidence = result.evidence;
      score = result.score;
    } else {
      // Custom evaluator - would be plugin-extensible
      const result = await this.evaluateCustom();
      decision = result.decision;
      evidence = result.evidence;
      score = result.score;
    }

    // Apply decision
    switch (decision) {
      case "achieved":
        this.state = "achieved";
        this.emitEvent("goal_achieved", { objective: this.objective, score });
        break;
      case "pause":
        this.pause();
        break;
      case "continue":
        this.lastCheckin = new Date();
        break;
    }

    const nextCheckinMs = this.checkinMinutes * 60 * 1000;
    return { decision, evidence, score, next_checkin_ms: nextCheckinMs };
  }

  /**
   * Evaluate using k=2 cross-fitted balanced accuracy
   * Checks assets/outputs/*_meta.json for gate_k2 score
   */
  private async evaluateK2Crossfit(): Promise<GoalEvaluatorResult> {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    
    try {
      const outputsDir = path.resolve(process.cwd(), "assets", "outputs");
      const files = await fs.readdir(outputsDir);
      const metaFiles = files.filter(f => f.endsWith("_meta.json"));
      
      let bestScore = 0;
      let bestFile = "";
      
      for (const file of metaFiles) {
        const content = await fs.readFile(path.join(outputsDir, file), "utf-8");
        const meta = JSON.parse(content);
        
        // Look for gate_k2 or with_ts14b etc.
        if (meta.by_subset) {
          for (const [subset, data] of Object.entries(meta.by_subset)) {
            const gateK2 = (data as any).gate_k2;
            if (typeof gateK2 === "number" && gateK2 > bestScore) {
              bestScore = gateK2;
              bestFile = file;
            }
          }
        }
        if (meta.base && meta.with_ts14b && meta.with_ts14b > bestScore) {
          bestScore = meta.with_ts14b;
          bestFile = file;
        }
      }

      const targetScore = this.targetScore ?? 0.765;
      const achieved = bestScore >= targetScore;
      
      return {
        decision: achieved ? "achieved" : "continue",
        evidence: `Best gate_k2: ${bestScore.toFixed(6)} from ${bestFile} (target: ${targetScore})`,
        score: bestScore,
        next_checkin_ms: 30 * 60 * 1000,
      };
    } catch (error) {
      return {
        decision: "continue",
        evidence: `Evaluation error: ${error instanceof Error ? error.message : String(error)}`,
        next_checkin_ms: 30 * 60 * 1000,
      };
    }
  }

  private async evaluateCustom(): Promise<GoalEvaluatorResult> {
    // Placeholder for custom evaluator - would be plugin-extensible
    return {
      decision: "continue",
      evidence: "Custom evaluator not implemented",
      next_checkin_ms: this.checkinMinutes * 60 * 1000,
    };
  }

  /**
   * Check if goal should pause due to inactivity (watchdog)
   */
  checkInactivity(): { shouldPause: boolean; reason: string } {
    if (this.state !== "active" || !this.lastCheckin) return { shouldPause: false, reason: "" };
    
    const minutesSince = (Date.now() - this.lastCheckin.getTime()) / 60000;
    if (minutesSince >= this.checkinMinutes) {
      return { shouldPause: true, reason: `Nothing ran for ${Math.floor(minutesSince)} minutes while the goal waited on background work` };
    }
    return { shouldPause: false, reason: "" };
  }

  /**
   * Handle inactivity pause (called by watchdog)
   */
  handleInactivityPause(): void {
    const check = this.checkInactivity();
    if (check.shouldPause) {
      this.state = "paused";
      this.db.updateGoalState(this.sessionId, { state: "paused" });
      this.emitEvent("goal_paused", { reason: check.reason, auto: true });
    }
  }

  getState(): { state: GoalState; objective: string | null; checkinMinutes: number; lastCheckin: Date | null } {
    return {
      state: this.state,
      objective: this.objective,
      checkinMinutes: this.checkinMinutes,
      lastCheckin: this.lastCheckin,
    };
  }

  private emitEvent(type: string, data: any): void {
    // In a real implementation, this would emit to OpenCode's event system
    // For now, we log to the kernel trace
    console.log(`[GoalJudge] ${type}:`, data);
  }
}

/**
 * Create GoalJudge from task frontmatter
 */
export function createGoalJudge(db: TaskDatabase, sessionId: string, frontmatter: any): GoalJudge | null {
  const goalConfig = frontmatter.goal ?? {};
  if (!goalConfig.enabled || !goalConfig.objective) return null;
  
  return new GoalJudge(db, sessionId, goalConfig);
}

export { GoalConfig } from "./types.js";