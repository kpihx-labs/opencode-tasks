# opencode-task

Autonomous scheduled task runner for OpenCode 2 — a fork of `jdormit/opencode-tasks` with a 6-dimensional regime (`T, G, B, F, J, S`).

## Why this fork

The upstream `opencode-tasks` is a rigid cron runner (single `model`, single `schedule`, hidden 24h catch-up, SIGKILL reaper, static `/loop` prompt repetition). This fork keeps the scheduler reliable, purges `/loop` completely in favor of OpenCode's native dynamic `/goal`, defaults task execution to `Agent`, and adds a declarative 6-dimensional regime.

## The 6-dimensional regime (T, G, B, F, J, S)

Any operating regime is expressed as one point in six orthogonal dimensions:

| Dim | Name | Meaning | Example |
|---|---|---|---|
| **T** | Trigger | polymorphic `schedule`: cron instants or continuous windows | `"*/5 * * * *"` or `{ timezone, windows, on_close }` |
| **G** | Guard | predicate that must be true at trigger (windows come from `schedule`) | `allowed_windows`, `expression` |
| **B** | Budget | max wall-clock duration (`on_close: stop` ⇒ `until_guard_closes`) | `until_guard_closes`, `fixed_minutes`, `unlimited` |
| **F** | Fallback | 3 constants reusing the top-level `models` chain | see below |
| **J** | Judge | native OpenCode `/goal` injected once at launch | objective & evaluator |
| **S** | Spawn | orchestrator + idle children | task spawning |

One task definition replaces N rigid ones: a weeknight/weekend split becomes a single task with multiple windows.

## Polymorphic `schedule` (T + G + B in one block)

`schedule` is the single source of truth for when a task runs. It replaces the old trio `when` + `guard.allowed_windows` + `budget: until_guard_closes`. Two forms:

```yaml
# Periodic — cron string (the old `when` field, now `schedule`)
schedule: "*/5 * * * *"
```

```yaml
# Continuous window — tick launches whenever inside an open window with no
# running worker; no `when` is needed. `on_close: stop` derives the
# `until_guard_closes` budget and stops a live worker at window close.
schedule:
  timezone: CET
  windows:
    - days: [1, 2, 3, 4] # Mon-Thu
      start: "18:10"
      end: "07:45"       # spans midnight
    - days: [6, 0]       # Sat, Sun
      start: "00:00"
      end: "23:59"
  on_close: stop
```

Legacy `when`, `guard.allowed_windows` and `budget` are still parsed for backward compatibility, but new tasks should use `schedule` only. Periodic tasks keep the last-run cron gate; window tasks ignore it and re-launch as soon as a worker finishes while the window is open.

## Why `/loop` is purged

Identical repeated `/loop` prompts cause LLMs to repeat static text answers and stop calling tools. Continuity is handled exclusively by OpenCode 2's native `/goal` judge (injected at most once at task launch, never every turn or on every LLM stop), paired with `Agent` as the default task agent running with `--auto` and V2 `permission.hook("evaluate")` enforcement.

### Anti-loop launch guard

The 60-second timer no longer re-injects the full task brief on every tick:

- **Idempotency:** a continuous window task launches at most once per window generation; a completed run means "done for this window". A live native `/goal` for the same objective in the mapped session also holds all launches — the judge already owns continuity.
- **Bounded recovery:** a crashed worker (or dead PID after a server restart) is eligible for a resume launch only after a 5-minute cooldown, capped at 3 resume launches per window (`task_guard_state` in `tasks.db`). After that the circuit opens until the window closes or a new cron interval begins. Server-restart-paused goals are resumed separately by the `opencode-hooks` `goal-resume` module.
- **No full brief on recovery:** resume runs send a short continuation nudge (`RESUME_PROMPT`) instead of the multi-KB task prompt, and re-arm `/goal` only when none is active. Manual `run <name> --force` still sends the full brief intentionally.

## Fallback with 3 constants

```yaml
models: [opencode-go/hy4-flash-free, nvidia/nvidia/nemotron-3-ultra-550b-a55b]  # single source of truth
fallback:
  response_wait_sec: 45     # wait for a model response
  test_count: 5             # number of full sweeps
  test_interval_sec: 1800   # wait between sweeps
```

`fallback` holds strictly the three timing parameters; the parser injects the top-level `models` chain into the runtime `F` dimension (no `fallback.models` field).

Algorithm: sweep models in priority order, skipping the last tried; on first available model, use it. After all sweeps with none available → clean stop.

## CLI (`opencode-task`)

Native OpenCode-style subcommands (actions are positional subcommands, `--flags` are options only). `opencode-task` is a standalone executable on `PATH` (`~/.local/bin/opencode-task`); it does **not** wrap or shadow the native `opencode` binary:

```bash
opencode-task --help
opencode-task list [--state all|active|paused|running] [--format table|json]
opencode-task show <name> [--format table|json]
opencode-task create <name> [--schedule <cron>] [--cwd <dir>] [--prompt <text>]
opencode-task edit <name> [--schedule <cron>] [--agent <name>] [--goal <text>]
opencode-task run [<name>] [--force] [--wait] [--model <id>] [--agent <name>] [--new|-n]
opencode-task pause <name> [--no-kill]
opencode-task resume <name> [--goal] [--new|-n]
opencode-task cancel <name> [--pause]
opencode-task runs [<name>] [--limit N] [--status all|running|completed|failed]
opencode-task logs <name> [--limit N]
opencode-task status
opencode-task doctor [--fix]
opencode-task install [--enable]
opencode-task uninstall
opencode-task service <start|stop|restart|status|enable|disable>
opencode-task remove <name> [--yes]
```

### Fresh sessions (`--new` / `-n`)

Workers normally resume the OpenCode session recorded in `session_map`, keeping conversational context across runs. Pass `--new` (or `-n`) to `resume <name>` or `run <name>` to delete the task's `session_map` rows in `tasks.db` first; the next launch creates a brand-new session via `--title <session_name>` instead of `--session <id>`. Without the flag the mapping is preserved and execution continues in the latest session. Other tasks' mappings are never touched.

`--new` needs a task name: `run` without a name just triggers one scheduler tick, so the flag is ignored there. On `resume --new`, `--goal` resume is skipped because the old session is being discarded (a fresh session gets its `/goal` injected at launch instead).

## Standalone Install & Deploy

Works completely standalone outside any external framework:

1. **Install dependencies and build the CLI:**

   ```bash
   bun install
   bun run build
   ```

2. **Register the plugin in `~/.config/opencode/opencode.jsonc`** (see `opencode-flags.jsonc`):

   ```jsonc
   {
     "plugins": [
       {
         "package": "file:///path/to/opencode-task",
         "options": {
           "tasksDir": "{env:HOME}/.config/opencode/tasks",
           "configFlags": {
             "goalDefault": true,
             "defaultAgent": "Agent"
           }
         }
       }
     ]
   }
   ```

3. **Install and enable the systemd user timer (`opencode-task.service` + `opencode-task.timer`):**

   ```bash
   bun dist/cli.js install --enable
   # or via the standalone installer script:
   ./scripts/install.sh --enable
   ```

   This writes `~/.config/systemd/user/opencode-task.{service,timer}` with your local `bun` and `dist/cli.js` paths, runs `systemctl --user daemon-reload`, and enables the 60-second `opencode-task.timer`.

## Task definition & state storage

- Task definitions are markdown files in `options.tasksDir` (default: `~/.config/opencode/tasks/*.md`, override via `OPENCODE_TASKS_DIR` or `opencode.jsonc`). Unspecified `agent` defaults to `Agent`.
- Runtime pause/resume state (`task_states`), execution attempts (`task_runs`), and persistent session mappings (`session_map`) live in `~/.config/opencode/tasks.db` (override via `OPENCODE_TASKS_DB`), so `pause`/`resume` never dirties tracked `.md` files. `resume --new` / `run --new` clear only that task's `session_map` rows so the next run starts fresh.
