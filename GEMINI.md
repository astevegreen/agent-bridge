# agent-bridge: rules for Antigravity

- Read `README.md` and `SECURITY.md` first; this repo has no `AGENTS.md`.
- Your role here is author: work on your own branch, open the pull request with `gh pr create --repo astevegreen/agent-bridge`, and stop. A Claude Code session reviews and merges; `main` takes only squash-merged pull requests with green `test` checks.
- The tool is frozen: bug fixes only, each with a passing `node server.cjs --selftest`.
- Never merge or pull from `upstream` (`subamanis/agent-bridge`), and never open a pull request there.
- Never test against the live `data` folder: `--selftest` makes its own temporary one; for any other run, set `AGENT_BRIDGE_DATA_DIR` to a scratch folder.
