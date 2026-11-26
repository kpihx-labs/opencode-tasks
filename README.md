# opencode-tasks

Autonomous scheduled task runner for OpenCode 2 — a fork of `jdormit/opencode-tasks` with a 6-dimensional regime (`T, G, B, F, J, S`).

## Why this fork

The upstream `opencode-tasks` is a rigid cron runner (single `model`, single `schedule`, hidden 24h catch-up, SIGKILL reaper, static `/loop` prompt repetition). This fork keeps the scheduler reliable, purges `/loop` completely in favor of OpenCode's native dynamic `/goal`, defaults task execution to `Agent`, and adds a declarative 6-dimensional regime.

## The 6-dimensional regime (T, G, B, F, J, S)

Any operating regime is expressed as one point in six orthogonal dimensions:

| Dim | Name | Meaning | Example |
|---|---|---|---|
| **T** | Trigger | cron set of candidate instants | `10 18 * * *` |
| **G** | Guard | predicate that must be true at trigger | allowed time windows (`days`, `start`, `end`, `timezone`) |
| **B** | Budget | max wall-clock duration | `until_guard_closes` |
| **F** | Fallback | ordered model list + 3 constants | see below |
| **J** | Judge | native OpenCode `/goal` injected once at launch | objective & evaluator |
| **S** | Spawn | orchestrator + idle children | task spawning |

One task definition replaces N rigid ones: a weeknight/weekend split becomes a single task with multiple guard windows.

## Why `/loop` is purged

Identical repeated `/loop` prompts cause LLMs to repeat static text answers and stop calling tools. Continuity is handled exclusively by OpenCode 2's native `/goal` judge (injected at most once at task launch, never every turn or on every LLM stop), paired with `Agent` as the default task agent running with `--auto` and V2 `permission.hook("evaluate")` enforcement.

## Fallback with 3 constants

```yaml
fallback:
  models: [opencode-go/hy4-flash-free, nvidia/nvidia/nemotron-3-ultra-550b-a55b]
  response_wait_sec: 45     # wait for a model response
  test_count: 5             # number of full sweeps
  test_interval_sec: 1800   # wait between sweeps
```

Algorithm: sweep models in priority order, skipping the last tried; on first available model, use it. After all sweeps with none available → clean stop.

## CLI (`opencode tasks` / `opencode task`)

Native OpenCode-style subcommands (actions are positional subcommands, `--flags` are options only):

```bash
opencode tasks --help
opencode tasks list [--state all|active|paused|running] [--format table|json]
opencode tasks show <name> [--format table|json]
opencode tasks create <name> [--when <cron>] [--cwd <dir>] [--prompt <text>]
opencode tasks edit <name> [--when <cron>] [--agent <name>] [--goal <text>]
opencode tasks run [<name>] [--force] [--wait] [--model <id>] [--agent <name>]
opencode tasks pause <name> [--no-kill]
opencode tasks resume <name> [--goal]
opencode tasks cancel <name> [--pause]
opencode tasks runs [<name>] [--limit N] [--status all|running|completed|failed]
opencode tasks logs <name> [--limit N]
opencode tasks status
opencode tasks doctor [--fix]
opencode tasks install [--enable]
opencode tasks uninstall
opencode tasks service <start|stop|restart|status|enable|disable>
opencode tasks remove <name> [--yes]
```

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
         "package": "file:///path/to/opencode-tasks",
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

3. **Install and enable the systemd user timer (`opencode-tasks.service` + `opencode-tasks.timer`):**

   ```bash
   bun dist/cli.js install --enable
   # or via the standalone installer script:
   ./scripts/install.sh --enable
   ```

   This writes `~/.config/systemd/user/opencode-tasks.{service,timer}` with your local `bun` and `dist/cli.js` paths, runs `systemctl --user daemon-reload`, and enables the 60-second `opencode-tasks.timer`.

## Task definition & state storage

- Task definitions are markdown files in `options.tasksDir` (default: `~/.config/opencode/tasks/*.md`, override via `OPENCODE_TASKS_DIR` or `opencode.jsonc`). Unspecified `agent` defaults to `Agent`.
- Runtime pause/resume state (`task_states`), execution attempts (`task_runs`), and persistent session mappings (`session_map`) live in `~/.config/opencode/tasks.db` (override via `OPENCODE_TASKS_DB`), so `pause`/`resume` never dirties tracked `.md` files.
