// Shared CLI token parsing. Kept in its own module so flag semantics can be
// unit-tested without executing the CLI entrypoint.

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export const ALIASES: Record<string, string> = {
  ls: "list",
  info: "show",
  summary: "show",
  add: "create",
  disable: "pause",
  enable: "resume",
  history: "runs",
  rm: "remove",
  delete: "remove",
};

const BASE_BOOLEAN_FLAGS = new Set([
  "help", "h", "version", "v", "force", "f", "wait", "w",
  "paused", "no-kill", "goal", "pause", "fix", "yes", "y",
  "enable", "run-once", "oneoff", "new",
]);

/**
 * `-n` is `--limit` for list/runs/logs but `--new` for run/resume. Resolve the
 * subcommand up front so the same short flag keeps both meanings without
 * stealing the task name that follows it.
 */
export function booleanFlagsForCommand(tokens: string[]): Set<string> {
  const sub = ALIASES[tokens[0]] ?? tokens[0];
  return sub === "run" || sub === "resume" ? new Set(["n"]) : new Set();
}

export function parseCliTokens(tokens: string[], extraBooleanFlags: ReadonlySet<string> = new Set()): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const booleanFlags = new Set([...BASE_BOOLEAN_FLAGS, ...extraBooleanFlags]);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        if (booleanFlags.has(key)) {
          if (key === "goal" && tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("-")) {
            // --goal can be boolean (resume) or string (create/edit)
            flags[key] = tokens[++i];
          } else {
            flags[key] = true;
          }
        } else if (tokens[i + 1] !== undefined && tokens[i + 1] !== "--") {
          flags[key] = tokens[++i];
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (tok.startsWith("-") && tok.length === 2) {
      const short = tok.slice(1);
      if (booleanFlags.has(short)) {
        flags[short] = true;
      } else if (tokens[i + 1] !== undefined && tokens[i + 1] !== "--") {
        flags[short] = tokens[++i];
      } else {
        flags[short] = true;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, flags };
}

export function strFlag(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

export function boolFlag(flags: Record<string, string | boolean>, ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true);
}
