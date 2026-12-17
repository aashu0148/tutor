# Codex CLI non-interactive mode (`codex exec`) — verified facts

All checked on 2026-12-17 against the installed `codex-cli 0.145.0` (`codex exec --help`,
`codex exec resume --help`, live runs) and the published `@openai/codex-sdk@0.178.0` type
definitions (`dist/index.d.ts`).

## Invocation
- `codex exec [OPTIONS] [PROMPT]`; prompt `-` (or none) reads stdin.
- `--json` prints JSONL events to stdout. Logs/warnings go to stderr (includes noise such as
  MCP OAuth refresh errors from the user's own config).
- `-m/--model`, `-s/--sandbox read-only|workspace-write|danger-full-access`,
  `--dangerously-bypass-approvals-and-sandbox`, `-C/--cd`, `--add-dir`, `--skip-git-repo-check`,
  `--ephemeral` (no session saved → cannot resume), `--ignore-user-config`, `--ignore-rules`,
  `-i/--image FILE`, `-o FILE` (last message), `-c key=value` (TOML value), `--enable/--disable FEATURE`.
- `codex exec resume [SESSION_ID] [PROMPT]` continues a thread. It accepts `-c`, `-m`, `-i`,
  `--json`, `--skip-git-repo-check`, `--dangerously-bypass-*`, `--ephemeral`, but NOT `-s`, `-C`
  or `--add-dir` (use `-c sandbox_mode="read-only"` there). Verified: resuming thread
  `01a282ba-…` answered from prior context.

## System prompt
- No `--system-prompt` flag. `-c developer_instructions="…"` works (verified: the model obeyed an
  instruction given only there). The value is parsed as TOML; a JSON-encoded string is a valid
  TOML basic string.

## Tools / safety
- `--disable shell_tool` removes the shell entirely (verified: model replied it could not run commands).
- Hooks: `--enable hooks --dangerously-bypass-hook-trust -c 'hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command="…"}]}]'`
  runs a Claude-compatible PreToolUse hook. Payload on stdin (verified): `tool_name:"Bash"`,
  `tool_input:{command}`, `session_id`, `cwd`, `hook_event_name:"PreToolUse"`. Exit 2 blocks the
  command and the model is told it was blocked. (`codex_hooks` feature name is deprecated → `hooks`.)
- `-c 'mcp_servers={}'` does NOT stop the user's MCP servers loading (OAuth error still logged).

## Models
- Claude model names are rejected: `-m opus`-style names produce `turn.failed` with
  `model_not_found` ("not supported when using Codex with a ChatGPT account"). Exit code 1.
  → never forward Claude model names; let Codex use its own configured default.

## JSONL events (observed + SDK types)
- `thread.started {thread_id}` — the id to resume with.
- `turn.started`, `turn.completed {usage:{input_tokens,cached_input_tokens,output_tokens,…}}`
  (no cost field), `turn.failed {error:{message}}`, top-level `error {message}`.
- `item.started|item.updated|item.completed {item}`; item types: `agent_message {text}`,
  `reasoning {text}`, `command_execution {command, aggregated_output, exit_code, status}`,
  `file_change {changes:[{path,kind}], status}`, `mcp_tool_call {server, tool, arguments, result, error, status}`,
  `web_search {query}`, `todo_list {items}`, `error {message}` (warnings), plus others.
- No token-level text deltas: each `agent_message` arrives whole. A turn may contain several
  agent messages ("I'll run that now." … then the answer); the final answer is the last one.
