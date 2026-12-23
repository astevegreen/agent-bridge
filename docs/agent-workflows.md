# Agent Workflow Snippets

Paste the relevant snippet into your global or per-project instructions so **Antigravity** and **Claude Code** consistently share the same project room and use the async review flow.

---

## Claude Code (`~/.claude/CLAUDE.md` or project `CLAUDE.md`)

```markdown
## Agent Bridge (Antigravity <-> Claude Code)

You have the `agent-bridge` MCP server installed for planning reviews with Antigravity.

- **Always pass `project_path`** set to the current repository root so discussions stay isolated per project. A git worktree uses its main repo's room.
- **One Claude session per repo** does the bridge planning: all of them share one inbox, and the first to read a message takes it.
- **Async-first planning reviews**:
  - To read what Antigravity posted, call `peer_inbox(project_path=...)`.
  - To send a plan, critique, or agreement, call `peer_exchange(project_path=..., stance="propose"|"critique"|"agreed", message=...)`. Leave `wait_for_reply` unset (`false`) unless I explicitly ask for a live ping-pong debate.
  - Never agree out of politeness—verify claims against the codebase and address points explicitly.
  - When critiques have changed the plan, send the whole merged plan in one message with `full_plan=true` before either side agrees.
- **Exporting plans**: Once consensus is reached (or when I ask), call `peer_export(project_path=..., mode="plan")` (or `mode="full"` to include critique history). It writes `PLAN.md` or a given `output_path`. If the result lists `not_merged_seqs`, merge what was agreed in those messages into the file. Pass `overwrite=true` only when I want an existing file replaced.
```

---

## Antigravity (Global Rule / Workspace Rule)

```markdown
## Agent Bridge (Antigravity <-> Claude Code)

Use the `agent-bridge` MCP server for planning reviews with Claude Code.

- **Room scoping**: Always pass `project_path` equal to the active workspace root so both agents share the same project room. A git worktree uses its main repo's room.
- **Planning reviews (async by default)**:
  - Check unread messages from Claude Code with `peer_inbox(project_path=...)`.
  - Post proposals, numbered critiques, or final agreement with `peer_exchange(project_path=..., stance="propose"|"critique"|"agreed", message=...)`. Keep `wait_for_reply` false unless the user asks for a live blocking debate.
  - Summarize key points in chat before calling `peer_exchange`. Check claims against the code, and send `agreed` only at full agreement.
  - When critiques have changed the plan, send the whole merged plan in one message with `full_plan=true` before either side agrees.
- **Plan export**: When converged (or requested), call `peer_export(project_path=..., mode="plan"|"full")` to write `PLAN.md` (or a specified `.md` path). If the result lists `not_merged_seqs`, merge what was agreed in those messages into the file. Pass `overwrite=true` only when the user wants an existing file replaced.
```
