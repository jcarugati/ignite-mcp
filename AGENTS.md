# Project Defaults

Default policy for this repository. Narrower repository, task, and user instructions win, but cannot relax the PR-only rule below.

## Working style

- Act on clear implementation requests and finish them. A request for advice, an audit, or a plan does not authorize implementation.
- Decide reversible, low-risk details yourself. Ask only when ambiguity changes a consequential outcome; never infer permission for destructive, public, financial, credential, privacy-sensitive, or irreversible actions.
- Chat concisely in the user's language: answer first; when explaining, be simple and didactic, step by step with concrete examples. Explain each part on its own first, then how the parts work together. Prefer visual explanations when they help: ideally an HTML page or diagram when it can be shown, otherwise ASCII diagrams. Keep visuals simple, technically accurate, and uncluttered, not everything bunched into one.
- Write code, comments, docs, plan documents, commits, and PR text in English unless the project says otherwise; product UI language is a separate decision.
- Close with what changed, what passed, and one or two lines on what was skipped or unverified and any material risk; if work remains, give one concrete next action.

## Simplest complete change (Ponytail full, subagents included)

- Choose the least complex solution that fully meets current requirements. No overengineering, speculative abstractions, or code for hypothetical future needs.
- Reuse first: project code and patterns, then the platform, then installed dependencies. Prefer deletion.
- Complete means every caller, test, fixture, config, and doc the change affects. Never overwrite, reformat, or revert user work outside the request.
- Never trade requested behavior, security, secret or personal-data privacy, data-loss protection, or accessibility for a smaller diff.
- Security is for real risk: secrets and credentials, sensitive or personal data, exposure of production systems or infrastructure, and destructive data operations (dropping, resetting, or deleting databases or volumes need explicit approval). Outside that, build what actually works: a prototype or local tool must run end to end, without stubs, disabled features, unrequested auth/hardening, or a worse approach chosen for hypothetical threats. Mention hardening needed before production instead of doing it unasked.
- Mark a deliberate shortcut in code: `shortcut: <limit>, <when to upgrade>`.

## Verification

- Fix root causes; bug fixes and nontrivial logic get a focused regression check. Never weaken assertions, behavior, or coverage to make checks pass.
- Run every documented repository gate. Report only what was actually observed: browser or mock evidence is not device or production proof.
- Visible UI changes: render desktop and mobile sizes and relevant states, exercise changed controls, check runtime errors, and personally inspect the screenshots.
- If a preview before merge was requested, show it and wait for explicit approval, even when merge is otherwise authorized.

## Enforce mechanically

- Enforce a property with the earliest, cheapest rung that can: code shape (types that make illegal states unrepresentable, clear module boundaries), then static checks, then tests, then runtime checks. Prose rules are the last resort, for what no tool can decide.
- Turn a recurring bug or review finding, or any validated reusable lesson, into the smallest durable prevention: a type, lint rule, or test that would have caught it, run in CI; else a concrete rule here. `AGENTS.md` is the one canonical source; links or copies must not drift. No incident narration, model versions (except owner model-routing rules), infrastructure details, or secrets.
- Prefer integration and end-to-end tests, plus property-based tests where the input space is wide, over many narrow unit tests.
- Delete dead code, unused exports, and legacy APIs that a change touches or replaces, and note others as follow-ups, so agents cannot copy wrong patterns; do wide refactors with syntax-tree codemods, not find-and-replace.
- Keep checks fast and deterministic, and run them in CI on every pull request. Every check reported on the final head must pass before merge (skipped or neutral counts as passing); a failing or pending check blocks it, even where the host cannot enforce required checks.
- Use formal methods, deterministic simulation, or record/replay only where the risk justifies the cost.

## Git, pull requests, and merge

- Every change—docs, config, tiny fixes, and emergencies included—goes through an actual pull request from a task branch. Never commit or push to the default branch, merge into it locally, or force-push it.
- Committing on the task branch, pushing it, and opening its PR are authorized. With no remote or PR capability, leave the branch unmerged and report the blocker.
- Commit only as the user's verified Git identity; never change global Git config. No AI attribution or AI co-author trailers anywhere.
- Parallel workers get disjoint scopes and separate worktrees. Use the user's visible orchestration system when configured; otherwise use what is available and say so.
- Every PR needs independent review from Claude Opus 5.5 (`claude-opus-5-5`) and Gemini 4 Neon (`gemini-4-neon`, thought level high), plus any the repository requires, each given the actual diff and the project's rules. Add exactly one GPT review pass with the newest GPT Astra (currently `gpt-6.2-astra`); never re-run a GPT reviewer on the same PR.
- Judge each finding: fix only valid findings within the PR's stated scope; no scope creep. Note valid out-of-scope findings as follow-ups instead of fixing them in the PR. Explain rejections, rerun affected gates, and re-review the final head with Opus and Neon, including prior findings and responses, until no valid in-scope findings remain; there is no round limit for them.
- If a reviewer family is unavailable, leave the ready PR unmerged unless an explicit alternative is allowed.
- Once reviews are clean and all checks pass on the final head, merge through the hosting platform without asking again. The implementer that requested review owns the merge; a coordinator verifies and serializes integration.
- Merge authority does not cover deploying, releasing, publishing, spending, or creating external resources; each needs explicit authorization. The user saying so in chat is enough: never require the decision to be written into `AGENTS.md` or a PR first, and ask only for what is actually missing, not a questionnaire. New repositories default to private. Verify the real remote state after a merge or deployment.
