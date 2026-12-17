# tutor

Ask any of your codebases questions and get short, plain-English answers, like asking a senior engineer who knows the system.

- A one-time scan writes short notes about the codebase ("the head").
- Answers come from those notes, usually within about a second.
- When the notes aren't enough, tutor says "let me double-check" and searches the real code.
- Feedback ("too long", "that's wrong…", "from now on…") is remembered per project or everywhere.

It runs on your own subscription through the `claude` CLI, or the `codex` CLI when Claude isn't installed.

## Install

Needs Node 23.6+ (runs TypeScript directly, no build) and Claude Code (`claude`) or Codex (`codex`) logged in.

```bash
npm link        # puts `tutor` on your PATH (undo: npm unlink -g tutor)
```

## Use

```bash
tutor                 # in any git repo: set it up, start the server, open the browser
tutor ~/code/my-app   # same, for another path
tutor rescan          # refresh notes for changed parts (--full rebuilds everything)
tutor list            # repos tutor knows
tutor status | stop   # the background server
```

The web app lives at http://127.0.0.1:7337 and lists every repo you've set up.

You can attach up to 4 images to a question (paperclip, paste or drag and drop) and ask about them. Answer feedback (too long, lost me, wrong…) sits in the ⋯ menu under each answer. Light, dark or system theme from the top bar.

To keep the server always running, install it as a login item: `./service.sh install`. It starts at login, comes back if it crashes and reloads itself when `src/` changes (`./service.sh status | logs | restart | stop | uninstall`).

## Where things are kept

- `<repo>/.tutor/`: notes, project rules and facts. Hidden from git via `.git/info/exclude` (nothing is added to `.gitignore`).
- Worktrees: every worktree of a repo shares one copy (the main checkout's, or `<repo.git>/tutor/` for a bare repo), so nothing is lost when a worktree is deleted. Notes are always built from the main checkout (for a bare repo, the worktree on its default branch), whichever worktree you rescan from. Each worktree gets its own chat, which reads that worktree's code; pick it in the web app or run `tutor` inside it.
- `~/.tutor/`: list of repos, global rules, server log.

## Settings

| Env | Default |
|---|---|
| `TUTOR_PORT` | `7337` |
| `TUTOR_HOME` | `~/.tutor` |
| `TUTOR_MODEL` | `claude-opus-5-5` (Claude only; Codex uses its own default) |
| `TUTOR_AGENT` | `claude` if installed, else `codex`; set to force one |
| `TUTOR_NO_OPEN` | open the browser unless `1` |

## Develop

```bash
npm test              # node --test test/
```

Design: `.specs/2026-12-14-tutor.md`. Measurements behind the speed choices: `.research/tutor.md`.
