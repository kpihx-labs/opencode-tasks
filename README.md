# @kpihx/opencode-tasks

Sovereign task scheduler for OpenCode 2 — a fork of `jdormit/opencode-tasks` with total flexibility.

## Why this fork

The upstream `opencode-tasks` is a capable cron runner, but its frontmatter is rigid (single `model`, single `schedule`, hidden 24h catch-up, SIGKILL reaper, no goal, no loop, no task spawning). This fork keeps the scheduler reliable and adds a declarative, mathematically-unified regime.

## The 7-dimensional regime (T, G, B, F, J, L, S)

Any operating regime is expressed as one point in seven orthogonal dimensions:

| Dim | Name | Meaning | Example |
|---|---|---|---|
| **T** | Trigger | cron set of candidate instants | `10 18 * * *` |
| **G** | Guard | predicate that must be true at trigger | DSI allowed windows |
| **B** | Budget | max wall-clock duration | `until_guard_closes` |
| **F** | Fallback | ordered model list + 3 constants | see below |
| **J** | Judge | goal engine (states, evaluator, checkin) | gate ≥ 0.765 |
| **L** | Loop | optional heartbeat | off by default |
| **S** | Spawn | orchestrator + idle children | task spawning |

One task definition replaces N rigid ones: a weeknight/weekend split becomes a single task with three guard windows.

## Fallback with 3 constants

```yaml
fallback:
  models: [opencode-go/hy4-flash-free, nvidia/nvidia/nemotron-3-ultra-550b-a55b]
  response_wait_sec: 45     # wait for a model response
  test_count: 5             # number of full sweeps
  test_interval_sec: 1800   # wait between sweeps
```

Algorithm: sweep models in priority order, skipping the last tried; on first available model, use it. After all sweeps with none available → clean stop. No "primary" model — the ordered list IS the policy.

## Native goal judge

Reproduces OpenCode 2's `/goal` semantics in code: states `inactive | active | paused | achieved`, watchdog `checkin_minutes`, idle-reprompt justification, and artifact-based evaluation. The task's `goal:` block drives it.

## Install

```bash
bun install
bun run build
bun run dist/cli.js --status
bun run dist/cli.js --run-once
```

The plugin registers through `opencode.jsonc` via `file://…/opencode-tasks`. The systemd timer under `~/.config/systemd/user/kpihx-opencode-tasks.{service,timer}` runs `--run-once` every 60s.

## Task definition

Tasks are markdown files in `~/.config/opencode/tasks/*.md`. See the `name-that-llm.md` task for a full high-level example.

## Status

Verified live: single stable agent across timer cycles, guard evaluation, model fallback, goal judge, and session mapping all exercised. See the accompanying PR for the full validation log.
