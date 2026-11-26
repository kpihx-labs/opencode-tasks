// OpenCode 2 native CLI styling & help formatting

const useColor = () => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR === "1") return true;
  return Boolean(process.stdout.isTTY);
};

const wrap = (code: string, text: string) => (useColor() ? `\x1b[${code}m${text}\x1b[0m` : text);

export const ui = {
  bold: (t: string) => wrap("1", t),
  dim: (t: string) => wrap("2", t),
  cyan: (t: string) => wrap("36", t),
  green: (t: string) => wrap("32", t),
  yellow: (t: string) => wrap("33", t),
  red: (t: string) => wrap("91", t),
  redBold: (t: string) => wrap("91;1", t),
  warnBold: (t: string) => wrap("93;1", t),
};

export interface HelpArg {
  name: string;
  type?: string;
  desc: string;
}

export interface HelpFlag {
  flag: string;
  type?: string;
  desc: string;
}

export interface HelpSubcommand {
  name: string;
  desc: string;
}

export interface HelpSpec {
  description: string;
  usage: string;
  args?: HelpArg[];
  flags?: HelpFlag[];
  globalFlags?: HelpFlag[];
  subcommands?: HelpSubcommand[];
}

export function formatHelp(spec: HelpSpec): string {
  const lines: string[] = [];
  lines.push(ui.bold("DESCRIPTION"));
  lines.push(`  ${spec.description}`);
  lines.push("");
  lines.push(ui.bold("USAGE"));
  lines.push(`  ${ui.cyan(spec.usage)}`);

  if (spec.args?.length) {
    lines.push("");
    lines.push(ui.bold("ARGUMENTS"));
    const rows = spec.args.map((a) => ({
      left: `${ui.green(a.name)}${a.type ? ` ${ui.dim(a.type)}` : ""}`,
      rawLen: a.name.length + (a.type ? a.type.length + 1 : 0),
      desc: a.desc,
    }));
    const maxLen = Math.max(...rows.map((r) => r.rawLen)) + 4;
    for (const r of rows) {
      lines.push(`  ${r.left}${" ".repeat(Math.max(2, maxLen - r.rawLen))}${r.desc}`);
    }
  }

  if (spec.flags?.length) {
    lines.push("");
    lines.push(ui.bold("FLAGS"));
    renderFlagRows(lines, spec.flags);
  }

  if (spec.globalFlags?.length) {
    lines.push("");
    lines.push(ui.bold("GLOBAL FLAGS"));
    renderFlagRows(lines, spec.globalFlags);
  }

  if (spec.subcommands?.length) {
    lines.push("");
    lines.push(ui.bold("SUBCOMMANDS"));
    const maxLen = Math.max(...spec.subcommands.map((s) => s.name.length)) + 4;
    for (const s of spec.subcommands) {
      lines.push(`  ${ui.cyan(s.name)}${" ".repeat(Math.max(2, maxLen - s.name.length))}${s.desc}`);
    }
  }

  return lines.join("\n");
}

function renderFlagRows(lines: string[], flags: HelpFlag[]): void {
  const rows = flags.map((f) => {
    const parts = f.flag.split(/,\s*/).map((p) => ui.green(p));
    const left = `${parts.join(", ")}${f.type ? ` ${ui.dim(f.type)}` : ""}`;
    const rawLen = f.flag.length + (f.type ? f.type.length + 1 : 0);
    return { left, rawLen, desc: f.desc };
  });
  const maxLen = Math.max(...rows.map((r) => r.rawLen)) + 4;
  for (const r of rows) {
    lines.push(`  ${r.left}${" ".repeat(Math.max(2, maxLen - r.rawLen))}${r.desc}`);
  }
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, idx) =>
    Math.max(stripAnsi(h).length, ...rows.map((r) => stripAnsi(r[idx] ?? "").length))
  );
  const padCell = (val: string, width: number) => {
    const len = stripAnsi(val).length;
    return `${val}${" ".repeat(Math.max(0, width - len))}`;
  };
  const out: string[] = [];
  out.push(headers.map((h, i) => ui.dim(padCell(h, widths[i]))).join("  "));
  for (const row of rows) {
    out.push(row.map((cell, i) => padCell(cell ?? "", widths[i])).join("  "));
  }
  return out.join("\n");
}

export function formatStateBadge(state: string): string {
  switch (state) {
    case "active":
    case "completed":
    case "open":
    case "ok":
      return ui.green(state);
    case "running":
      return ui.cyan(state);
    case "paused":
    case "closed":
    case "warn":
      return ui.yellow(state);
    case "failed":
    case "error":
      return ui.red(state);
    default:
      return ui.dim(state);
  }
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const suffix = diffSec >= 0 ? "in " : "";
  const tail = diffSec < 0 ? " ago" : "";
  if (abs < 60) return `${suffix}${abs}s${tail}`;
  if (abs < 3600) return `${suffix}${Math.round(abs / 60)}m${tail}`;
  if (abs < 86400) return `${suffix}${Math.round(abs / 3600)}h${tail}`;
  return `${suffix}${Math.round(abs / 86400)}d${tail}`;
}

export function printError(message: string): void {
  process.stderr.write(`${ui.redBold("Error:")} ${message}\n`);
}
