# agent-bridge

Local-first MCP bridge between **Antigravity** and **Claude Code** for low-friction collaborative planning reviews and Markdown plan exports, with an opt-in live ping-pong debate mode.

> Based on [`subamanis/agent-bridge`](https://github.com/subamanis/agent-bridge) (MIT License, Copyright (c) 2026 Petros Papatheodorou).

## Why This Exists

When planning a project or feature, having both Antigravity and Claude Code review and critique each other's architecture produces a stronger build plan—without requiring complex synchronous multi-agent orchestration.

## Key Features

- **Async-First Mailbox (`peer_exchange` + `peer_inbox`)**: `peer_exchange` defaults to `wait_for_reply: false` so messages queue immediately without blocking your chat turn. Switch to the other harness whenever you're ready and call `peer_inbox()` to read unread proposals or critiques.
- **Project-Scoped Rooms (`project_path`)**: Pass your workspace path to automatically walk up to the nearest `.git` root and derive a deterministic room ID (`<repo-slug>-<hash6>`). Both harnesses land in the exact same room even if one passes a subdirectory or a git worktree of the repo, while state stays neatly in the central `data/` directory.
- **On-Demand Markdown Export (`peer_export`)**: Export the plan (`mode: "plan"`) or the plan + critique transcript (`mode: "full"`) to `<project_path>/PLAN.md` or any `.md` path. The plan is the newest `propose`, or the newest message sent with `full_plan: true`; critiques sent after it are named in the result, so nothing passes for merged that isn't. An existing file is replaced only with `overwrite: true`.
- **No Silent Loss**: A new session never hides unread messages. Yours are shown before you send, the peer's are delivered on its next read, and a reset stops if the old session can't be archived.
- **Opt-In Live Debate (`wait_for_reply: true` / `peer_wait`)**: Need a live back-and-forth ping-pong debate? Pass `wait_for_reply: true` to `peer_exchange` or call `peer_wait()`—including heartbeat renewals, unread-inbox guards, wrong-turn protection, and standby background listener support.
- **Zero Dependencies**: Pure Node.js (`server.cjs`, `setup.cjs`), cross-platform (Windows & Linux/macOS).

## Installation

Register `agent-bridge` in both `~/.gemini/config/mcp_config.json` (Antigravity) and `~/.claude.json` (Claude Code):

```bash
node setup.cjs
node setup.cjs --check
```

Other CLI commands:

```bash
node server.cjs --selftest              # Run full automated test suite
node server.cjs --rooms                 # List all active project rooms
node server.cjs --status --project .    # Inspect room state for a repo
node server.cjs --reset --project .     # Archive & reset planning messages (unread ones are still delivered)
node setup.cjs --uninstall              # Remove from Antigravity & Claude Code configs
```

## MCP Tools

All tools accept optional `project_path` (recommended) or explicit `room` to scope discussions per repository.

| Tool | Purpose |
| :--- | :--- |
| `peer_exchange` | Send a `propose`, `critique`, or `agreed` message. Non-blocking by default (`wait_for_reply: false`); pass `wait_for_reply: true` for live debate, and `full_plan: true` when the message holds the whole merged plan. |
| `peer_inbox` | Instantly check and consume unread peer messages without blocking. |
| `peer_export` | Write Markdown (`mode: "plan" \| "full"`) to `PLAN.md` or a custom `.md` path and return the path. `plan_seq` picks another message, `overwrite: true` replaces a file, `write: false` returns the text instead. It writes only inside the project or `C:\Antigravity`. |
| `peer_wait` | Opt-in blocking wait for live ping-pong debates (with `timeout_sec` and `standby` support). |
| `peer_status` | See the last few messages (`status`, with `tail` for more or `seq` for one in full), list all rooms (`list_rooms`), or archive & reset planning messages (`reset`). |

## Typical Workflow

1. In **Antigravity**: *"Draft a build plan for this repo and send it to Claude via `peer_exchange` with `project_path`."*
2. In **Claude Code**: *"Check `peer_inbox` for this repo, critique the plan against the codebase, and reply via `peer_exchange`."*
3. If critiques changed the plan, have one agent send the whole merged plan with `full_plan: true`.
4. Repeat until one agent sends `stance: "agreed"`.
5. Run `peer_export(mode: "plan")` (or `mode: "full"`) to write the plan into the repo.

All Claude Code sessions in a repo share one inbox, and so do all Antigravity sessions: the first to read a message takes it. Use one session of each per repo for planning.

See [docs/agent-workflows.md](docs/agent-workflows.md) for copy-ready instruction snippets you can paste into `CLAUDE.md` and Antigravity rules.

## Upgrading From 2.x

`peer_handoff` and `peer_export(mode: "handoff")` were removed in 3.0.0. Old notes stay in the `handoffs` field of `data/room-<name>.json`.

- **Restart every open Antigravity and Claude Code session.** A 2.x server keeps running until then: its resets still drop unread messages, and it doesn't show the ones a 3.x server carried over.
- **Rooms opened from a git worktree moved.** 2.x gave each worktree its own room. Nothing is deleted: `peer_status(action: "list_rooms")` shows such a room, and `room: "<name>"` reads it.

## Environment Variables

- `AGENT_BRIDGE_DATA_DIR`: Override the room state directory (default: `./data`).
- `AGENT_BRIDGE_ROLE`: Default agent identity (`antigravity` | `claude`).
- `ANTIGRAVITY_CONFIG_DIR`: Override `~/.gemini/config` path in `setup.cjs`.
- `CLAUDE_CONFIG_FILE`: Override `~/.claude.json` path in `setup.cjs`.

## License

MIT License — see [LICENSE](LICENSE). Originally created by Petros Papatheodorou (`subamanis/agent-bridge`), customized by `astevegreen`.
