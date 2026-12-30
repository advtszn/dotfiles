---
name: subagents
description: Plan and run a task with pi-subagents child agents (scout, researcher, evidence-auditor, worker, reviewer, oracle, delegate). Use when the user says to use subagents, delegate, parallelize, fan out, get a second opinion or review, or gives a large task that splits into independent parts. Covers which agent to pick, what runs in parallel, background runs and Rex tabs, and what stays with the main session.
---

# Running a task with subagents

The main session (you) plans, decides and writes the final answer. Subagents do bounded pieces of
work in their own context and hand back a short report. Delegate to keep your context small and to
run independent work at the same time, not to avoid thinking.

## 1. Plan before launching

Before the first launch, write the plan in two to five lines:
- the goal and what "done" means
- the pieces, which can run in parallel and which depend on another
- the agent for each piece

If the task is a quick lookup in one file or a one-line edit, do it yourself and don't delegate.

## 2. Pick the agent

| Piece of work | Agent | Model |
|---|---|---|
| Find where something lives, map a flow, list files to change | `scout` | Sonnet (cheap) |
| Facts from the web, docs, releases, prices | `researcher` | Sonnet (cheap) |
| Check whether important research claims hold up | `evidence-auditor` | main model |
| Implement a change across several files | `worker` | main model |
| Review a diff for correctness, tests, simplicity | `reviewer` | main model |
| A second opinion on a plan or a risky decision | `oracle` | main model |
| Anything else that behaves like you | `delegate` | main model |

The cheap models follow the session's account automatically (settings.json
`subagents.agentOverridesByProvider`). On Codex the cheap tier is `gpt-6.2-sol`.

## 3. Write each task so a fresh agent can do it

A child doesn't see this conversation unless launched with `context: "fork"`. Give it:
- the exact question or change, and the paths, symbols or URLs to start from
- constraints (don't edit X, keep the API, stay within N searches)
- the output you want back (file and line ranges, a table, a yes or no with evidence)

Use `context: "fork"` only when the child really needs the conversation so far. It costs the whole
context again.

## 4. Run independent pieces together

- Several independent pieces: one `subagent` call with `tasks: [...]`, launched in parallel.
- Steps that depend on each other: run them in order, passing the report on: scout, then worker,
  then reviewer.
- Long work the user doesn't need to wait on: `async: true` (background). The session is woken when
  it finishes. Check progress with `subagent_status`, redirect with `subagent_steer`.
- When the user wants to watch a child, run it in a Rex tab: `options: { machine: "local" }`. The tab
  stays open after it finishes; close it with `subagent_dismiss` once the work is accepted.

Common shapes:
- **Change something:** scout, then worker with the scout's report, then reviewer on the diff, then
  worker again on the review findings if needed.
- **Research a decision:** researcher (two to four angles in parallel), then evidence-auditor on the
  claims that would change the answer, then decide yourself.
- **Review:** reviewers in parallel, one each for correctness, tests and unnecessary complexity.
- **Hard call:** oracle with the plan and the alternatives, before acting.

## 5. Use the reports, don't redo them

- Read only the lines a report cites. Don't repeat a child's search or reread every file it read.
- If a report is thin or contradicts itself, steer or resume that child with a sharper task rather
  than doing the work again yourself.
- Anything that sends, publishes, deletes, pushes or pays stays with you and the user, never a child.

## 6. Mind the plan limits

Every child uses the same account's limits. Before a large fan-out (more than about four children,
or long workers), check `/usage` or tell the user roughly what you're about to launch. Prefer cheap
agents for legwork and keep the count proportionate to the task.

## 7. Report back

End with the answer or the change, which children ran and on what, and anything a child couldn't
confirm. Don't paste children's full reports.
