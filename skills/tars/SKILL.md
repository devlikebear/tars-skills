---
name: tars
description: "Hand the task at hand off to TARS, which finishes it on checks (plan, build, review, pull request, CI, merge) while the developer does something else or closes the app, and later read back what happened as recorded facts. Use when the user types /tars, asks to hand off, delegate or send this to TARS, or asks what happened to a task handed to TARS (/tars status, /tars result)."
version: 0.2.0
user-invocable: true
tags:
  - tars
  - handoff
  - focus
  - pipeline
  - claude-code
---

# tars

TARS is a local server that takes a coding task, works on it in its own git
worktree, and finishes it on **facts it reads itself**: verify commands' exit
codes, CI, and `gh`. No model decides that the work is done. This skill is the
door from a Claude Code (or Claude Desktop) session into TARS, through the
`tars task` CLI. It writes nothing into this conversation's files; results
come back only when the user asks for them here.

## Before anything

- `tars` must be on PATH and the server must answer: `tars health`. If it
  does not, say so and stop. The server address comes from `TARS_SERVER_URL`
  (default `http://127.0.0.1:43180`); an auth-on server needs
  `TARS_ADMIN_API_TOKEN` in the environment. Never ask the user to paste a
  token into the conversation.
- The working folder must be a git repository with at least one commit.

## Handing a task off (`/tars <what>`)

1. **Write the brief.** It replaces the conversation: TARS sees only what you
   write, so be concrete. Write it to two files in a temporary folder (never
   inside the repository):
   - `goal.md`: the outcome and how to tell it is reached. Name the files,
     functions and behaviour. Include constraints the user stated.
   - `done.md`: what this session already did and found — changes made (they
     are carried along), decisions and why, dead ends, open questions. Keep it
     factual; a few hundred words is usually enough.
2. **Pick the checks.** Shell commands whose exit code proves the work, taken
   from the repository's own CI or preflight (README, CLAUDE.md, Makefile,
   package.json). Each one becomes a pinned check: the plan cannot drop or
   weaken it. Prefer the narrow commands that cover the change plus the
   project's required preflight. Never invent a command you have not seen in
   the repository.
3. **Uncommitted work.** It is carried as it is (`git stash create`; the
   user's tree and stash list are not touched). New files that git does not
   track are **not** carried: if the task needs them, ask the user whether to
   `git add` them first (staging is enough, no commit).
4. **Start it:**

   ```bash
   tars task start --goal-file "$TMP/goal.md" --done-file "$TMP/done.md" \
     --check 'make test' --check 'make lint' --json
   ```

   Defaults: the worktree starts from this folder's HEAD with the carried
   changes, and goal mode runs the task unattended from the start, the plan
   included, to a merged pull request; it holds and tells the user only at a
   critical stop. Use `--goal-mode after-plan` when the user wants to approve
   the plan first, `--goal-mode off` when they want to answer every gate.

   **A picture of the plan.** When the user asks to see the plan before work
   starts — a sketch of the screens, a diagram, "show me the plan" — add
   `--visual-plan wireframe` for work that changes a screen someone uses, or
   `--visual-plan diagram` for anything else. The task then waits for the
   user's approval of the plan (goal mode runs it after that), and the plan
   card in the TARS console or phone app shows the picture. Do not add
   `--goal-mode on` with it: the plan would be approved before anyone saw
   the picture. The picture is only shown; the checks stay the pinned
   commands. Needs a `tars` that knows the flag; if it answers
   "unknown flag", say so and start without it.
5. **Report the start as facts**, from the JSON: the task id, the base commit,
   whether changes were carried, the pinned checks, `goal_mode`,
   `visual_plan` when set, and any `warnings`. Say plainly: "TARS task
   `<id>`" — this line is how a later `/tars status` in this conversation
   finds the task. When `goal_mode` is `after-plan` or `off`, tell the user
   the plan waits for their approval in the TARS console
   (`/console/focus/<id>`) or the phone app; when it is `on`, that TARS
   calls them only for a critical stop. Either way they can close this app.

Do not keep polling after the start. TARS notifies the user (desktop, phone,
Telegram) when something needs them.

## Reading a task back (`/tars status`, `/tars result`)

- Find the id: the most recent "TARS task `<id>`" in this conversation. If
  there is none, run `tars task list --json` (add `--all` for finished ones)
  and ask the user which one when it is not obvious.
- `tars task status <id> --json` for where it is; `tars task result <id>
  --json` for everything recorded, including the last failure's output tail.
- Answer **only with what the JSON says**: phase and outcome (`merged`,
  `closed`), stage, the gate and cards waiting on the user, the pull request
  (number, URL, state, CI passed/failed/pending, merge commit), each check
  with its exit code, goal mode's end reason. Quote numbers exactly. Do not
  guess why something failed beyond the recorded output, and do not claim
  work is done unless `phase` is `finished`.
- After a merged result, the work is on the default branch, not in the user's
  folder: offer to fetch and update (`git fetch`, then whatever the user's
  branch needs). Changes that were carried are still uncommitted in the
  user's own tree too; point that out so they are not committed twice.

## What this skill never does

- Approve a gate, decide a card, merge or close a pull request for the user.
  Those happen in TARS (console or phone) by the user, or by goal mode.
- Start more than one task for one request, or restart a task on its own.
- Read or write TARS's workspace files directly; only the `tars task` CLI.
