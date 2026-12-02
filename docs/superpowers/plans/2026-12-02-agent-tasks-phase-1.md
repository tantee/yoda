# Agent tasks, phase 1 and 1b: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking. Review each task (diff read, its tests, typecheck) before the
> next one.

**Spec:** `docs/design/agent-tasks-proposal.md`, approved 2026-12-02 with every recommendation except D6 (web on by
default for staff-facing AI, §6.4).

Two pull requests, each releasable alone:

- **Phase 1 — "Ask a runner"** (D16), release **1.18.0**: read-only, report-out agent tasks; free-form plus the
  built-in presets Explore code and Investigate a bug; started by staff from a work item or one of its tasks.
- **Phase 1b — Web lookup for the built-in AI** (D6), release **1.19.0**: provider-native web search, `fetch_url`
  with the SSRF guard, the query filter, switches and lists, citations, cost in the budget; `web_search` /
  `fetch_url` MCP tools for agent tasks.

## Phase 1

**Not in phase 1:** presets made by admins or PMs, the secretary's `propose_agent_task`, workflow-step agent tasks,
knowledge outputs, artifacts, repo write, web, the runner-minutes budget *enforced* (minutes are counted and shown),
a ref other than the default branch, chat entry.

### Model decisions inside the phase

- An agent task always has a work item in phase 1 (the anchor), optionally one of its tasks. The columns stay
  nullable for later anchors.
- `agent_runs` gets `agent_task_id`; `task_id` becomes nullable; exactly one is set. Claim, lease, heartbeat,
  release, expiry, revoke and the runner tools branch on it. Three failed or expired runs fail the agent task.
- A runner takes agent tasks only when it has the `agent` capability (set in the portal) **and** asks for them
  (`list_available_tasks({ agent: { repos } })`), so older runners never see a task kind they cannot parse.
  `repos` are the runner's configured repo keys; core offers a task only when every repo it reads is among them.
- Read-only is enforced by core (no merge request, no branch, no write tools for agent runs) and by the runner's
  agent profile (detached worktrees, read tools only, commands only from the runner's `agentExecTools` when the task
  allows `exec`).
- The agent ends its final message with `<!--yoda-result {...}-->` (summary, confidence, evidence); the runner
  parses it (shared helper) and submits a structured `agent` result next to the text.
- Timeout: the runner kills the agent at the task's timeout; core ends a run that is still running 10 minutes past
  it (`timeout`). The cost cap is stated to the agent and recorded; enforcement waits for runner-side budgets.
- Person-started read-only tasks queue at once in both autonomy modes (D12 only constrains the secretary).

### Tasks

- [ ] **1. Shared types** (`packages/shared/src/agent-tasks.ts`): states, permissions, outputs, presets (Explore,
  Investigate, free-form), create / view / result schemas, `splitAgentResult`. `RunnerCapability` gains `agent`;
  `AvailableTask` gains `kind`; `ListTasksInput` gains `agent`; `SubmitInput` gains `agent`; new event types and
  the `read_only_task` refusal. Unit tests for the schemas and the parser.
- [ ] **2. Migration 0034**: `agent_tasks`; `agent_runs.task_id` nullable, `agent_task_id`, the one-of check and the
  one-running index; the runner capability check with `agent`.
- [ ] **3. Core service** (`apps/core/src/agent-tasks/`): create (staff member of the project, not no-AI, active work
  item, repos linked to the project), list for a work item (with the latest run and this month's runner minutes),
  get, cancel (starter, PM, admin; ends a live run), keep / discard a submitted result. Routes and their tests.
- [ ] **4. Runner protocol**: list and claim agent tasks, the agent context pack, heartbeat (with the timeout),
  progress, submit (structured result), release, lease expiry, revoke; `open_merge_request`, `ask_human` and
  `write_knowledge` refused with `read_only_task` in phase 1. MCP tests.
- [ ] **5. Runner**: opt-in listing with its repo keys; agent runs on detached worktrees of every repo (cwd = the run
  folder); the agent prompt; the agent tool profile (Claude Code read tools, Codex `read-only`); the task's
  timeout; parse and submit the structured result. Tests with the fake executor.
- [ ] **6. Portal**: "ให้ runner ช่วย" on the work item page and the task page; the dialog (preset or free-form,
  goal, repos, commands on/off, timeout); the section with result cards (summary, report, evidence, patch,
  progress, elapsed time, cancel, keep / discard); live refresh; the runner dialog's `agent` capability; th / en.
- [ ] **7. Docs and release**: operations runbook and development guide (runner `agent` capability, the profile,
  `agentExecTools`), staff guides (th / en), `CHANGELOG.md` 1.18.0, versions 1.18.0, MCP server version.

## Phase 1b

- [ ] **1. Settings**: department switch (admin, default on), project switch (PM, default on), block and allow
  lists (department and project), optional search backend (`searxng` URL, `brave` / `tavily` key, encrypted), price
  per backend search.
- [ ] **2. `fetch_url`** in core: `GET`, `http(s)`, DNS-checked SSRF guard on every redirect, 5 MB / 15 s caps,
  HTML to text, block / allow lists, an event per URL.
- [ ] **3. Query filter**: refuse HN-like and Thai ID-like numbers, emails, private addresses and internal hosts,
  members' names; the prompt rule in every staff-facing system prompt.
- [ ] **4. Built-in AI**: the provider's native search tool where supported (Anthropic, OpenAI Responses,
  OpenRouter web plugin), else the backend as a tool; `fetch_url` as a tool; never in no-AI projects, requester
  chats or requester-visible threads; citations under answers and in knowledge drafts; search fees in `ai_calls`.
- [ ] **5. Runners**: `web_search` / `fetch_url` MCP tools for agent tasks with `web` on; the agent's own web tools
  stay denied.
- [ ] **6. Docs and release** 1.19.0.
