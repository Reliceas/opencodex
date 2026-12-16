# OpenCodex

**A fork of [opencode](https://github.com/sst/opencode) — the open-source AI coding agent — extended with remote control from Telegram, a signature theme and an autonomous coding-workflow harness.**

OpenCodex keeps everything upstream opencode does (TUI, agents, LSP, MCP, 75+ providers) and adds:

## ✨ Fork features

### 📱 Telegram remote control (built-in plugin)

`opencodex.telegram` is bundled and always loaded — activate it with two environment variables:

```bash
export TELEGRAM_BOT_TOKEN=<token from @BotFather>
export TELEGRAM_CHAT_ID=<your chat id>   # optional: first chat to message the bot is adopted
```

What it does:

| From Telegram you can…            | How                                                 |
| --------------------------------- | --------------------------------------------------- |
| Approve tool/permission prompts   | Inline buttons: ✅ Once / 🔁 Always / ❌ Reject     |
| Get notified when a turn finishes | Auto message `Turn finished: <session title>`       |
| Send the next prompt              | Just type text — it goes to the selected session (default: most recent) |
| Switch the target session         | `/use N` from `/status`, or `/use <sessionID>`      |
| List sessions                     | `/status` — numbered roots, 🎯 marks the current target |

An explicit `/use` choice is sticky: permission prompts and turn-finished notifications never retarget your next message. When a different session finishes, the notification hints to check `/status`.

Implementation: `packages/plugins/telegram` (public plugin API, ~300 lines, zero upstream patches needed) wired into the internal plugin set at `packages/core/src/plugin/telegram.ts`.

### 🎨 `opencodex` theme

Signature dusk-violet theme (`packages/tui/src/theme/assets/opencodex.json`), dark + light variants, selected as the default fallback theme. Also available in the theme picker alongside all upstream themes.

### 🤖 Autonomous coding harness

`packages/harness` adds repeatable multi-stage coding workflows on top of OpenCodex sessions: declarative JSON/YAML `plan → implement → review` runs, per-role permission presets, optional human-approved tool permissions through the TUI or Telegram, quality gates, self-healing repair attempts with failure feedback, output validation contracts, review-driven repair loops, cost/token budgets with live interruption, stage and workflow execution timeouts, cost/token metrics, artifact dashboards, regression comparisons, safe artifact retention cleanup and durable evidence (`workflow.json`, `run.json`, `run.md`, stage outputs and event traces).

```bash
bun run --cwd packages/harness demo:self-healing   # deterministic repair artifact demo, no provider keys needed
bun run --cwd packages/harness demo:review-loop    # deterministic review-loop artifact demo
bun run --cwd packages/harness demo:dashboard      # two scripted demos plus a self-contained HTML report
opencode harness validate packages/harness/examples/autonomous-feature.json
opencode harness report .opencode-harness --format html --output harness-dashboard.html
opencode harness compare baseline-run candidate-run --format html --output harness-comparison.html
opencode harness clean .opencode-harness --keep 10 --dry-run --format json
opencode harness run packages/harness/examples/autonomous-feature.json \
  --task "add a small utility and tests" \
  --directory /path/to/project
```

![OpenCodex harness dashboard](.github/assets/harness-dashboard.png)

See [`packages/harness`](./packages/harness) for the workflow contract, API, artifact layout and roadmap.

### 🖼 Branding

ASCII logo renders `OPEN CODEX`; terminal title, update and crash screens say OpenCodex.

## Development

```bash
bun install
bun run dev           # TUI
bun run --cwd packages/cli src/index.ts serve --port 4199   # headless server
bun run check         # lint + typecheck
```

## Upstream

Synced from [`sst/opencode`](https://github.com/sst/opencode) (MIT). All credit for the agent, TUI and protocol goes to the opencode authors; see `LICENSE`.
