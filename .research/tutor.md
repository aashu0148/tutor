# Research: tutor (local codebase tutor)

Date: 2026-12-14. Machine: macOS, Node v26.14.0, Claude Code 2.1.285, git 2.49.0, ripgrep 14.1.1.

## Git: keeping files in a repo without tracking them
- `git help gitignore`: patterns in `$GIT_DIR/info/exclude` are ignored but never committed; the docs call it the place for patterns "specific to a particular repository but which do not need to be shared" / "one user's workflow".
- `git help rev-parse`: `--git-common-dir` gives the shared git dir; in a linked worktree it points at the main repo's `.git`, so one `.tutor/` beside it serves every worktree.

## Running Claude on the user's subscription
All measured on this machine, `claude -p` (headless).

| Setup | Result |
|---|---|
| `claude -p --model haiku "say ok"` (cold, full user setup) | 10.9 s |
| `claude -p --model sonnet "say ok"` (cold, full user setup) | 8.4 s |
| `claude -p --bare ...` | 0.7 s but `Not logged in · Please run /login` (bare skips keychain reads, so no subscription) |
| Warm process, `--input-format stream-json --output-format stream-json --include-partial-messages --tools "" --strict-mcp-config --no-session-persistence --disable-slash-commands --system-prompt ...`, haiku | first token 1.54 s / 1.17 s / 0.98 s on turns 1-3 |
| Same, sonnet | first token 0.98 s / 1.12 s / 1.54 s; prompt cache hit from turn 2 (cache_read 2130, 2490) |
| Warm, Opus 5.5 (`claude-opus-5-5`, `--setting-sources ""`) | first token 0.80 s / 0.80 s / 0.82 s |

- The process can be spawned well before the first question; the start-up cost (several seconds) is hidden as long as it is spawned early.
- `--setting-sources ""` keeps the user's personal `~/.claude/CLAUDE.md` out of the model's context (verified: with `""` the model sees no Global Instructions; with `user` it quotes them). Tutor must not inherit the user's coding-agent instructions.
- `--restricted` confines file tools to the working directories and ignores settings files: suitable for the code-search worker.
- There is no `--max-turns` flag in this version; `--max-budget-usd` exists (API-key billing oriented). Long runs are bounded by a wall-clock timeout instead.
- Node 26 runs `.ts` files directly (type stripping verified with a probe): no build step needed.

## Checking remaining subscription usage
No documented flag or API in `claude --help` reports remaining subscription usage. Not used; rescans are prompted by staleness instead.

Probe script: written to the session scratchpad (`probe.mjs`), not kept in the repo.
