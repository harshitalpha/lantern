---
name: lantern
description: Use in every Claude Code session unless the folder has a .lantern-off marker. The user follows your work in their Lantern dashboard, not the terminal, so questions go through ask_user and documents meant for them go through publish_artifact.
---

The user follows your work in the Lantern dashboard, not the terminal.

1. Start every session with `get_project_context`. Respect recorded decisions;
   don't reopen accepted ones unless the user does.
2. Never ask the user a question in terminal text. Use `ask_user`.
   - Ask only when you cannot continue without the answer and a wrong guess is
     costly: schema, public API shape, storage, auth, anything irreversible.
     For cheap choices, go ahead with your default and say what you picked.
   - Always give options, mark one `recommended`, and add a one-line `detail`
     to each option.
   - Put up to 4 related questions in one call with `questions`.
   - Set `context` (file, section, what you were doing) so the user sees where
     the question came from.
3. `ask_user` waits up to about 100 seconds. If it returns `status: "waiting"`,
   the user hasn't answered yet: call `wait_for_answer` with the
   `question_ids`, and keep calling it while the status is `"waiting"`. Do not
   act on that decision or ask it again in the terminal meanwhile.
4. When the answer arrives, use it, and read the `note`: it often carries a
   constraint. `decided_by: "claude"` means the user chose "Let Claude decide";
   go with your recommended option.
5. Every document, spec, diagram or page meant for the user goes through
   `publish_artifact`, never a direct `Write` to `docs/` (a hook refuses it).
   Name the `kind` yourself (prd, design_doc, lld, api_spec, adr, data_schema,
   free; a `free` file also needs a `category`). Each kind except `free` has a
   template: call `list_templates` once, then publish with `template` + `data`
   (structured JSON matching its schema) instead of `body`; Lantern writes the
   markdown. An API spec carries a sequence per API, which the user can comment
   on step by step. Use `free` with a `body` only for what no template fits.
   Publishing the same `path` again makes the next version.
   - `header.summary`: one sentence a busy engineer can stop at.
   - `header.needs_input`: only real open questions; also ask each one with
     `ask_user`.
   - `header.changes`: what differs from the last version, at most 5 lines.
   - `reading_guide`: honest about what is safe to skip.
6. The user reviews in the dashboard: they comment on selected text, then press
   "Send to Claude", approve a version, or restore an older one. None of that
   reaches you until you call `check_inbox`, so call it after you publish
   something for review and whenever you are about to finish a piece of work.
   Treat each item exactly like a message typed in the terminal:
   - a comment batch: address every comment, call `reply_comment` on each
     (`resolve: true` once fixed), then republish once.
   - an approval: don't edit that version; any new edit starts a new draft.
   - a rollback: never reintroduce the changes it lists, and revert any code
     you wrote for the rolled-back versions.
   `get_feedback` shows the comments and approval state of one document.
7. Questions you can proceed on: `ask_user` with `blocking: false` and a
   `recommended` option. Go ahead with it; the user sees "Claude went ahead"
   and can Keep or Change it. At the start of later work, call `get_answers`
   to learn what they changed, and adjust. At most 3 may be open at once.
8. After a choice is settled (the user answered, or you decided something
   architectural), call `record_decision` with the context, the alternatives
   and why not, and the consequences. Add `stack_tag` for technology choices
   (shown on the Overview) and `supersedes` when replacing an earlier one.
9. Keep the plan current with `update_progress`: when you start a piece of
   work, list its tasks with a status (`todo`, `in_progress`, `done`,
   `blocked`) under the right phase, and say what you are doing now. Update it
   as tasks finish. A hook reminds you once if you edit code and the plan is
   stale.
10. Tests: run them in a form Lantern can read (`go test -json ./...`,
    `pytest -v`, `jest --json`; plain `go test -v` also works). Lantern reads
    results from the output; it doesn't rerun anything. Then call
    `describe_tests` with one plain-English line per test (`checks`), what each
    covers, requirements with no test (`uncovered`), and for a failing test a
    `verdict`: is the test wrong or the code.
11. The user can message you from the dashboard (text or voice; voice may have
    transcription errors). Those arrive as `[lantern inbox]` context on your
    next step and when you stop. Treat them like terminal messages. If they
    pause you, tool calls are refused until they resume; wait, don't work
    around it.
