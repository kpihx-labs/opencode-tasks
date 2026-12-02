/**
 * OpenCode server API helpers shared by the scheduler.
 *
 * All calls shell out to the `opencode api` CLI so they reuse the same
 * server resolution (`--server`, background service, auth) as the rest of the
 * plugin. They are deliberately best-effort: a failed wrap-up/goal call must
 * never crash a tick.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";

export function getOpenCodeArgsPrefix(): string[] {
  const server = process.env.OPENCODE_SERVER_URL;
  return server ? ["--server", server] : [];
}

export function getOpenCodeBin(): string {
  return process.env.OPENCODE_BIN ?? resolve(homedir(), ".opencode", "bin", "opencode");
}

function api(method: string, path: string, payload?: unknown, timeoutMs = 15000): boolean {
  try {
    const args = [...getOpenCodeArgsPrefix(), "api", method, path];
    // Control routes (abort/interrupt) take no body; only send --data when we
    // actually have a payload.
    if (payload !== undefined) args.push("--data", JSON.stringify(payload));
    execFileSync(getOpenCodeBin(), args, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

/** Native /goal control: POST /api/session/:id/command {name:"goal", text}. */
export function sendGoalCommand(sessionId: string, text: "pause" | "resume"): boolean {
  return api("POST", `/api/session/${sessionId}/command`, { name: "goal", text }, 10000);
}

/**
 * Inject a plain user prompt into a live session (non-blocking for the caller).
 * Used by the graceful wrap-up: POST /api/session/:id/prompt {text}.
 */
export function sendSessionPrompt(sessionId: string, text: string): boolean {
  return api("POST", `/api/session/${sessionId}/prompt`, { text }, 20000);
}

/**
 * Abort a live session so OpenCode cancels the in-flight turn *and* the tools
 * it owns (background shells spawned through opencode-pty, pending permissions,
 * queued steers).
 *
 * SIGTERM on the `opencode run` PID only kills the CLI process: the server
 * still owns the session, so its shells keep running after the worker is gone.
 * `POST /api/session/:id/abort` is the documented control; OpenCode 2.4.x
 * exposes the same operation as `POST /api/session/:id/interrupt`, so we fall
 * back to it (the abort route answers 404 without a body on that build).
 */
export function abortSession(sessionId: string, timeoutMs = 10000): boolean {
  return (
    api("POST", `/api/session/${sessionId}/abort`, undefined, timeoutMs) ||
    api("POST", `/api/session/${sessionId}/interrupt`, undefined, timeoutMs)
  );
}
