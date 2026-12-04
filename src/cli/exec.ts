import { homedir } from "node:os";
import { resolve } from "node:path";
import { TaskDatabase } from "../db.js";
import { DEFAULT_TASK_AGENT } from "../types.js";
import { RESUME_PROMPT, type PromptMode } from "./launch-guard.js";
import { readNativeGoalState } from "./list.js";
import { sendGoalCommand } from "./opencode-api.js";
import { readAllTasks, readOpencodeTasksOptions } from "./read.js";

export async function execTask(runId: string, isOneoff: boolean): Promise<void> {
  const db = new TaskDatabase();
  const options = readOpencodeTasksOptions();
  try {
    let config: any;
    let promptMode: PromptMode = "full";

    if (isOneoff) {
      const task = db.getOneoffTask(runId);
      if (!task) throw new Error(`One-off task not found: ${runId}`);
      config = {
        name: `oneoff-${task.id.slice(0, 8)}`,
        prompt: task.prompt,
        cwd: task.cwd,
        session_name: task.session_name,
        model: task.model,
        agent: task.agent || options.configFlags.defaultAgent || DEFAULT_TASK_AGENT,
        permission: task.permission ? JSON.parse(task.permission) : undefined,
        timeoutMs: 3600000,
        G: {},
        B: { type: "until_guard_closes" },
        F: { models: task.model ? [task.model] : [] },
        J: { enabled: false },
      };
    } else {
      const run = db.getRunningTaskRuns().find((r) => r.id === runId);
      if (!run) throw new Error(`Task run not found: ${runId}`);
      const { tasks } = readAllTasks();
      const task = tasks.find((t) => t.name === run.task_name);
      if (!task) throw new Error(`Task not found: ${run.task_name}`);
      config = task;
      promptMode = run.prompt_mode === "resume" ? "resume" : "full";
    }

    await executeWorker(config, db, runId, promptMode);
    db.completeTaskRun(runId, "completed");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Task execution failed: ${message}`);
    try { db.completeTaskRun(runId, "failed", message); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

async function executeWorker(config: any, db: TaskDatabase, runId: string, promptMode: PromptMode): Promise<void> {
  const { spawn } = require("node:child_process");

  // Resolve model via 3-constant fallback
  const models: string[] = process.env.OPENCODE_TASKS_OVERRIDE_MODEL
    ? [process.env.OPENCODE_TASKS_OVERRIDE_MODEL]
    : (config.F?.models ?? (config.model ? [config.model] : []));
  const responseWait = config.F?.response_wait_sec ?? 45;
  const testCount = config.F?.test_count ?? 5;
  const testInterval = config.F?.test_interval_sec ?? 1800;

  let selected: string | null = null;
  for (let attempt = 1; attempt <= testCount; attempt++) {
    for (const model of models) {
      const available = await probeModel(model, responseWait);
      if (available) { selected = model; break; }
    }
    if (selected) break;
    if (attempt < testCount) await new Promise((r) => setTimeout(r, Math.min(testInterval, 5000)));
  }
  if (!selected) {
    console.log(`[${config.name}] No model available after ${testCount} sweeps — clean stop`);
    return;
  }

  const agent = process.env.OPENCODE_TASKS_OVERRIDE_AGENT || config.agent || DEFAULT_TASK_AGENT;

  // Resolve session via session_name map or create new.
  // Pass --auto so non-interactive permissions not explicitly denied (edit, Write,
  // shell mv/sed/kill/rm, subagents) are auto-approved rather than failing closed;
  // explicit task/global `deny` rules are enforced by opencode-task's
  // V2 `permission.hook("evaluate")`.
  const args = [...getOpenCodeArgsPrefix(), "run", "--auto", "--format", "json", "--model", selected, "--agent", agent];
  if (config.session_name) {
    const mapping = db.getSessionMapping(config.session_name);
    if (mapping) {
      args.push("--session", mapping.session_id);
    } else {
      args.push("--title", config.session_name);
    }
  } else {
    args.push("--title", `${config.name} - ${new Date().toISOString()}`);
  }

  const goalObjective: string | undefined = config.J?.enabled ? config.J?.objective : undefined;
  let goalHandled = false;
  // A resume launch follows a crashed worker. It must never re-send the full
  // (multi-KB) task brief into the same session — only a short nudge that lets
  // the existing /goal and session state carry the continuity.
  const prompt = promptMode === "resume" ? RESUME_PROMPT : config.prompt;
  console.log(`[${config.name}] prompt mode: ${promptMode} (${prompt.length} chars)`);
  // timeout is enforced by the scheduler's SIGKILL reaper, not by `opencode run`.
  // `--` prevents prompts starting with `-` (e.g. markdown bullets) from being parsed as flags.
  args.push("--", prompt);

  const cwd = expandPath(config.cwd);

  // Continuity is driven exclusively by OpenCode's native dynamic /goal judge
  // (never static /loop). We inject /goal AT MOST ONCE at task launch, and skip
  // injection if this session already has an active goal for the same objective.
  const child = spawn(getOpenCodeBin(), args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  let stderrBuf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        const sid = ev.sessionID ?? ev.properties?.sessionID ?? ev.properties?.info?.id;
        if (sid?.startsWith?.("ses_")) {
          if (config.session_name) {
            db.upsertSessionMapping(config.session_name, sid, config.name);
          }
          db.setTaskRunSessionId(runId, sid);
          if (!goalHandled && goalObjective) {
            goalHandled = true;
            if (hasActiveNativeGoal(sid, goalObjective)) {
              console.log(`[${config.name}] native /goal already active in ${sid} — skipping duplicate launch injection`);
            } else if (hasPausedNativeGoal(sid, goalObjective)) {
              // A bounded recovery resumes the existing goal instead of
              // re-injecting the whole objective (which resets its rounds).
              if (sendGoalCommand(sid, "resume")) {
                console.log(`[${config.name}] resumed paused /goal in ${sid}`);
              } else {
                console.error(`[${config.name}] FAILED to resume paused /goal in ${sid}`);
              }
            } else {
              // On a bounded recovery the goal may have been lost with the
              // crashed server; re-arm it once, never on every tick.
              setNativeGoal(sid, goalObjective, config.name);
            }
          }
        }
      } catch {}
    }
  });
  child.stderr.on("data", (d: Buffer) => {
    const text = d.toString();
    stderrBuf += text;
    console.error(`[${config.name}] ${text}`);
  });
  const exitCode = await new Promise<number | null>((resolvePromise) => child.on("close", (code: number | null) => resolvePromise(code)));
  if (exitCode !== 0) {
    throw new Error(`opencode run exited with code ${exitCode}${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 200)}` : ""}`);
  }
}

function getOpenCodeArgsPrefix(): string[] {
  const server = process.env.OPENCODE_SERVER_URL;
  return server ? ["--server", server] : [];
}

function getOpenCodeBin(): string {
  return process.env.OPENCODE_BIN ?? resolve(homedir(), ".opencode", "bin", "opencode");
}

function hasActiveNativeGoal(sessionId: string, objective: string): boolean {
  const goal = readNativeGoalState(sessionId);
  return !!goal && goal.status === "active" && (!objective || goal.objective === objective);
}

/** A paused goal for the same objective is resumed, never duplicated. */
function hasPausedNativeGoal(sessionId: string, objective: string): boolean {
  const goal = readNativeGoalState(sessionId);
  return !!goal && goal.status === "paused" && (!objective || goal.objective === objective);
}

/**
 * Inject the NATIVE OpenCode /goal into a session once at task launch via
 * POST /api/session/:id/command {name:"goal", text}.
 */
function setNativeGoal(sessionId: string, objective: string, taskName: string): void {
  try {
    const payload = JSON.stringify({ name: "goal", text: objective });
    require("node:child_process").execFileSync(
      getOpenCodeBin(),
      [...getOpenCodeArgsPrefix(), "api", "POST", `/api/session/${sessionId}/command`, "--data", payload],
      { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }
    );
    console.log(`[${taskName}] native /goal injected once at launch into ${sessionId}`);
  } catch (err: any) {
    const detail = err?.stderr?.toString?.()?.slice(0, 200) ?? String(err).slice(0, 200);
    console.error(`[${taskName}] FAILED to inject native /goal: ${detail}`);
  }
}

function expandPath(p: string): string {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

async function probeModel(model: string, timeoutSec: number): Promise<boolean> {
  try {
    const result = require("node:child_process").execFileSync(
      getOpenCodeBin(), [...getOpenCodeArgsPrefix(), "models"], { encoding: "utf8", timeout: timeoutSec * 1000 }
    );
    return result.includes(model);
  } catch {
    return false;
  }
}
