# Hand a task to a developer's own code agent (proposal)

Status: **D1-D19 approved as recommended. The manual code handoff (phase 1, with Orca at CLI level) ships in 1.85.0
(PR #167); the non-code parts of §14 (the brief, pasted results) in 1.86.0.** Main was at 1.81.1 when this was
written; PRs #163 (1.82.0, runner approvals and the git broker), #164 (1.83.0, the central agent baseline) and #166
(1.84.0, language settings) were still in review. See §15 for where 1.85.0 differs from the text below.

Owner's request: *"a complicated task may need a powerful AI agent or bot to do. Make a feature so that development I
do by hand (or automatically if possible) runs in a code agent like Orca, so our team can complete the task more
easily. Design how to do it, and the workflow too."*

Inputs read: `apps/core/src/coordinator/hold.ts` and `act.ts` (manual phases, `take_over`, `giveBackPhase`, the review
gate), `apps/core/src/db/schema.ts` (`tasks`, `runners`, `runner_pairings`, `work_sessions`, `agent_runs`,
`extension_grants`, `projects.no_ai`), `apps/core/src/mcp/server.ts` and `routes/mcp.ts` (the runner tool set and its
token auth), `apps/core/src/runners/tokens.ts`, `apps/runner/src/config.ts` (`mcp-config`), `docs/development.md`
("The agent can read the runner's secrets", "Interactive Claude Code"), `docs/design/multi-repo-work.md`,
`docs/design/runner-supervised-approvals.md`, `docs/design/phase-coordinator-proposal.md`, the bodies of #163, #164
and #166, and `orca --help`, `orca worktree create --help` and `orca skills get orchestration` on the owner's Mac.

## 1. Summary

- A task, or a whole development phase, can be marked **ทำในโค้ดเอเจนต์** (*do in a code agent*). It then leaves the
  runner queue. A developer works it on their own machine with their own strong agent: Claude Code, Codex, Cursor or
  Orca with several workers.
- **One command starts it.** The task page shows **เปิดในโค้ดเอเจนต์** (*open in a code agent*) and a command,
  `yoda take <code>`. The command:
  - makes a worktree on the item's branch for every repository in the plan;
  - writes the context as files and agent instructions: requirements, design, review feedback, what earlier rounds
    did, project knowledge, the dev profile, the baseline and the language rules;
  - connects the agent to Yoda's MCP with a **handoff token**. The token works only for that task, expires, can be
    revoked, and is never a runner token.
- **The developer works with their agent.** The agent's `post_progress`, `ask_human` and `write_knowledge` calls reach
  the task page as they do from a runner. The developer is the supervisor: there is no runner supervisor and there
  are no approval requests to answer.
- **Hand back.** **ส่งงานคืน** (*hand back*) runs `yoda hand-back`. It runs the dev profile checks as evidence,
  pushes each repository's branch with the developer's own git access, and submits the result through the same
  `submit_result` path a runner uses. Core opens the merge requests, and the task goes to the independent review and
  then the person's code review. The timeline shows a run like a runner round, with the person's name and their
  agent's kind on the run chip.
- **Automatic mode** (later, §6) sends the same handoff to a registered **agent host**: a runner with the new
  capability `code-session`. It runs a longer, multi-agent session, under the same supervisor, approvals, baseline and
  sandbox as today's runners.
- **Order:** first the generic adapter (a CLI, MCP, a git branch and a context bundle) that works with any agent, then
  Orca as a first-class host on top of it, then automatic mode (§7).

## 2. Why

Runner rounds are good at routine work. Complex work stalls:

- **T-HIS cashier multiple payers.** 9 development rounds, 8 failed code reviews and dozens of approvals answered by
  hand. Each round was a fresh headless session with a time limit, one repository at a time (`his-service` then
  `his-ui`, `multi-repo-work.md`). It learnt the review findings again from text, and stopped at each command the
  supervisor could not judge. #163 removes most of the approvals, but not the shape of the work.
- **What a person with Orca does instead.** They keep one long session across both repositories, split it into
  workers, run the build and the app, read the failure, fix it and run it again. They review their own diff before
  anyone else sees it, and they talk to the agent when the design is unclear.
- **What Yoda has today for this case** is **มอบหมายให้คน** (*assign to a person*), or a coordinator `take_over` of a
  phase (`manual_at`). Both take the work away from the AI completely. The person then works outside Yoda: the
  context, the review findings and the knowledge do not follow them. What they did comes back only as a merge
  request, with no digest for the next round, no evidence and no knowledge capture.

This proposal fills that gap. The work leaves the runner, but it does not leave Yoda.

## 3. Who decides

| Who | When | What happens |
|---|---|---|
| **PM / SA** (a planner) | Anytime before or during the code step, on the task, the item or a phase card | Marks **ทำในโค้ดเอเจนต์** with a reason and optionally a developer. With no developer the task waits in the project's **รอรับไปทำ** (*waiting for a taker*) list for the project's DEVs. |
| **The AI suggests** | 1. After **N failed rounds** on one code task. A failed round is a review gate's blocking round, `ai.failed`, or a run that gave the task back for the same cause twice. N defaults to 3, matching the review gate's 3-round limit (D7 of the coordinator). 2. When the plan looks complex: two or more planned repositories with a contract between them (codegen), a design change across many modules, or more than M approvals in one round (default 10). | A **coordinator question** (`coordinator_questions`, phase B), sent to the phase's DEV and then the PM: "ส่งไปทำในโค้ดเอเจนต์?" with choices **ให้คนรับไปทำในโค้ดเอเจนต์**, **ส่งให้ agent host อัตโนมัติ** (when one is online), **ให้ AI ลองอีกรอบ** (*one more AI round*) and **มอบหมายให้คน**. The AI recommends a choice and says why. After the third blocking review round the coordinator already asks; this adds a choice to that question. **The AI never switches a task away from runners by itself** (D4). |
| **A developer picks it up** | On any open code task of a project where they are a DEV, or from **รอรับไปทำ** | **รับไปทำในโค้ดเอเจนต์** (*take it to a code agent*). This is the same as assigning the task to themselves with the mark. If a runner holds the task, its run is released the way `take_over` releases it. |

Taking the mark off (**คืนให้ runner**, *give back to runners*) is the same action as `giveBackPhase`: the mark
clears, any live handoff is revoked, and the next attempt goes to runners. Its digest (§5.5) goes with it.

## 4. Workflow (manual mode)

```mermaid
flowchart TD
  A[Code task open] --> B{Who marks it?}
  B -->|PM / SA| M[Marked ทำในโค้ดเอเจนต์]
  B -->|AI after N failed rounds or a complex plan| Q[Coordinator question to DEV, then PM] -->|person agrees| M
  B -->|Developer picks it up| M
  M --> C[Developer clicks เปิดในโค้ดเอเจนต์<br/>portal shows a one-time code + command]
  C --> D["yoda take CODE<br/>handoff token · worktrees on the item branch<br/>context bundle · agent instructions · MCP config"]
  D --> E[Developer works with their agent<br/>Claude Code · Codex · Cursor · Orca workers]
  E -->|post_progress / ask_human / write_knowledge| T[Task page timeline]
  T -->|answers, new review comments| S[yoda sync refreshes .yoda/]
  S --> E
  E --> H["yoda hand-back<br/>dev-profile checks → evidence · git push<br/>summary · submit_result"]
  H --> R[Core opens / updates the MRs<br/>independent review, then the person's code review]
  R -->|sent back| S
  R -->|approved| N[Next step: test, merge...]
  M -.->|คืนให้ runner| X[Mark cleared, token revoked<br/>next attempt to runners with the digest]
```

### 4.1 On the task page (Thai first)

A **โค้ดเอเจนต์** card on the code task and on the phase card:

- **Before it starts:** the mark, who set it and why. Buttons: **เปิดในโค้ดเอเจนต์** (for the assignee),
  **รับไปทำในโค้ดเอเจนต์** (for an unassigned task), and **คืนให้ runner** (for planners).
- **เปิดในโค้ดเอเจนต์** opens a dialog:
  - the agent to use: Claude Code, Codex, Cursor, Orca, or "ใช้เอง" (*my own setup*, which only writes the files);
  - a one-time code valid for 15 minutes, and the command to copy, e.g.
    `yoda take K7QM-2XPA --agent claude`;
  - a deep link `yoda://take?code=K7QM-2XPA&agent=claude` that runs the same command when the CLI is installed;
  - first-time instructions: install with `npm i -g @yoda/cli`, then `yoda login <yoda-url>` once.
- **While it runs:** "กำลังทำในโค้ดเอเจนต์ · <person> · Claude Code · ตั้งแต่ 10:12 · ล่าสุด 10:47". The card also
  shows the progress notes, open questions and the token's expiry. Buttons: **ต่ออายุ** (*extend*, by the developer),
  **ยกเลิกสิทธิ์** (*revoke*, by the developer or a planner) and **ส่งงานคืน** (*hand back*, which shows the command
  `yoda hand-back`; see D6).
- **After hand back** the run appears in the task's rounds like a runner round:
  - the summary, per-repository result (merge request or `YODA-NO-CHANGE`) and evidence;
  - the knowledge drafts it made;
  - the chip reads **ทำโดย <person> + Claude Code** instead of a runner name.

### 4.2 `yoda take`

The CLI is a new `yoda` binary (§8.4). `yoda take <code>`:

1. **Redeems the code** for a handoff token. The CLI stores it in the OS keychain, or failing that in
   `~/.config/yoda/handoffs/<id>.json` with mode 0600. The token is never written into the work folder (§9).
2. **Fetches the bundle** (`GET /handoff/bundle`). It is the runner's context pack for the task, produced by the same
   code (`getContextPack`), plus what a person needs to start (below).
3. **Makes the work folder** `~/yoda-work/<item-key>-<slug>/`, or the folder chosen at `yoda login`:

   ```
   <item-key>-<slug>/
     AGENTS.md, CLAUDE.md     the agent instructions (same text; both names so every agent finds them)
     .mcp.json                Yoda's MCP server; the token comes from a helper (§9.2), not from this file
     .yoda/
       TASK.md                the task, the item, its done-when, the requester's words, step files' list
       DESIGN.md              the approved design, the phase plan and this phase's scope
       REVIEW.md              open review comments sent to the AI, the independent review's blocking findings,
                              failed pipelines, late approval answers (#163)
       ROUNDS.md              earlier rounds: each run's summary, the session digest (work_sessions.digest),
                              give-back causes (1.81.0), what was tried and left open
       KNOWLEDGE.md           project facts, conventions, confirmed shared memory (#164), linked decisions
       REPOS.md               per repository: role, scope and reason, the order, the dev profile's commands,
                              upstream contract files and the codegen (multi-repo-work.md)
       files/                 step files and attachments the pack allows (runner-step-files.md)
       handoff.json           ids, repositories, branches, base commits, baseline revision, expiry; no token
     his-service/             git worktree on yoda/<id>-<slug> (the item's branch)
     his-ui/                  git worktree on the same branch name in its repository
     upstream/<repo>/         read-only checkouts of dependency phases' merge requests (multi-repo-work.md §3)
   ```

   - **Worktrees come from the developer's own clones.** `yoda take` asks once per repository where the clone is and
     remembers it in `~/.config/yoda/repos.json`, the same shape as the runner config's `repos`. If there is no
     clone, it clones with the developer's own git credentials.
   - **The branch** is the item's branch: `work_sessions.branch`, or the branch the runner would use. If a runner
     already pushed commits, the worktree starts from them, so the developer continues from round 9 and does not
     start over.
   - **Repositories outside the plan** are not checked out. With phases across repositories, the handoff covers the
     phases chosen (D3), each in its own repository folder, in the plan's order.
4. **Writes the instructions** (`AGENTS.md`). They are built in core and sent in the bundle:
   - the baseline's instructions for the project (#164's effective manifest at its revision);
   - #166's Language block: work in English, write what people read in the team language, commit in the commit
     language;
   - the handoff rules: which repositories to change and in what order; the done-when; to run the dev profile's
     checks before handing back; to use `ask_human` for questions only people can answer; never to push to another
     branch; and to end with a summary, plus `YODA-NO-CHANGE: <reason>` for a planned repository it did not change.
   - The baseline's **skills** are offered as `.claude/skills/` in the work folder, which Claude Code loads as project
     skills. Its plugins and hooks are not installed on a person's machine (D9).
5. **Starts the agent** unless the agent is "ใช้เอง":
   - `claude` in the work folder, with the instructions as the first prompt;
   - `codex` with the yoda MCP server in `-c` overrides (as the runner's Codex executor does);
   - `cursor <folder>`;
   - `orca worktree create`, see §5.4.
6. **Tells core it started.** Core records `handoff.started` and the run becomes visible on the task page.

`yoda sync` fetches the bundle again: new answers, review comments, a re-plan. It rewrites `.yoda/` and never touches
the worktrees. `yoda status` shows the handoff, the token's expiry and each repository's state. `yoda release` gives
the task back without a result (§3, **คืนให้ runner**).

### 4.3 While the developer works

The agent reaches Yoda through MCP with the handoff token. The tool set is a subset of the runner's (§9.3), and each
tool binds the run to the handoff, so the agent does not pass a run id it could get wrong:

- `post_progress`: notes on the task page (translated to the team language at the MCP boundary, #166).
- `ask_human`: a question to the item's people (the PM, the SA, the requester), as from a runner. The task does not
  park, since the handoff holds it anyway. The answer reaches the agent through `yoda sync` or the agent's next
  `get_handoff` call (D11). The developer can of course also just answer their own agent.
- `write_knowledge` / `record_convention`: knowledge drafts and shared memory drafts, which a person confirms (#164).
- `search_knowledge`, `project_context`, `read_attachment`, `read_meeting`, `get_handoff` (the bundle as text).
- `attach_artifact`: screenshots and reports as evidence.

**Heartbeat without a runner.** Every MCP call and every CLI command counts as activity. Each handoff run keeps
`agent_runs.heartbeat_at` fresh, and the lease is the handoff's idle limit: 8 hours by default, held up to the
absolute limit of 7 days. A developer who closes the laptop overnight does not lose the task; one who leaves for two
weeks does (§9.1).

### 4.4 Hand back

`yoda hand-back` does the following, in order, and stops at the first failure with a message in Thai:

1. **Checks:** for each changed repository, it runs the dev profile's `typecheck`, `lint` and `testChanged`, or
   `test`. They run through `yoda-check run` from #163 when the sandbox is available, and on the host otherwise (said
   in the evidence). Failures do not block the hand back, but the developer must confirm them, and they show on the
   run as failing checks, as a runner's do.
2. **Summary:** the agent writes it (`draft_hand_back`, a handoff tool), or the developer writes or edits it in
   `.yoda/HANDBACK.md`. It holds what changed, why, how it was tested, what is left, and `YODA-NO-CHANGE` lines.
3. **Push:** `git push` of the item's branch in each repository, with the developer's own credentials. It
   fast-forwards, or uses `--force-with-lease` against the sha core last saw, never `--force`, and pushes only that
   branch.
4. **Submit:** `POST /handoff/hand-back` with each repository's branch and head sha, the summary, the evidence and
   the session digest (§5.5). Core then:
   - checks each sha is on the host's branch (through the code host connection);
   - ends the handoff run as `succeeded`;
   - calls the same `submitResult` path a runner uses: `repos_pending`, `YODA-NO-CHANGE`, opening or updating the
     merge request with core's bot account, and the item's description and cross-links (`multi-repo-work.md` §4-5);
   - revokes the token.
5. **Review:** the item moves on exactly as after a runner round: the independent review (coordinator phase C), then
   the person's code review. If either sends it back, the task reopens **still marked and still assigned** to the
   developer. They get a notice, and `yoda take` (no new code needed while they hold the task: `yoda take --resume`)
   gets a fresh token and an updated `REVIEW.md`. A new run starts on the same worktrees.

## 5. Reuse, not parallel systems

### 5.1 What stays the same

| Existing piece | How the handoff uses it |
|---|---|
| `tasks.executor = 'human'`, `assignee_id` | A marked task is a person's task. The handoff is how they work it, not a new executor. Every rule that reads "a person's task" (notices, to-do, workload, the work log) already applies. |
| Manual phases (`work_item_phases.manual_at`, `isManualPhase`, `phase_taken_over`) | Marking a phase is a `take_over` with the mark. Its runs are released, its open AI tasks become the developer's, and runners stay away until **คืนให้ runner** (`giveBackPhase`). Later attempts of the phase's tasks stay with the developer, as today. |
| `agent_runs` | A handoff is a run with `handoff_id` set and `runner_id` null (§8.1). The run chip, rounds list, usage, evidence links, `giveBack`, the one-running-run index (which keeps runners off the task) and the retention all work unchanged. |
| `work_sessions` | The handoff reads the digest into `ROUNDS.md`. At hand back it writes a digest back (`session_id = 'handoff:<id>'`, `runner_id` null), so a later runner round, or another developer, continues with what this session decided, tried and left open. |
| Context pack (`getContextPack`) | The bundle is the pack plus files: one code path decides what the AI may see for the task. |
| MCP server (`/mcp`) | One endpoint. A handoff token selects the handoff tool set (§9.3); a runner token keeps the runner's. |
| `ask_human`, `post_progress`, `write_knowledge`, `record_convention`, `attach_artifact` | The same tools and the same storage. Only the binding to the run differs. |
| Dev profiles (`project_repos.dev_profile`, `.yoda/dev.yml`), `yoda-check` (#163) | The handoff's checks and evidence. |
| Baseline (#164) | Instructions and skills in the work folder, and the revision on the run chip. |
| Language settings (#166) | The Language block in `AGENTS.md`; translation of progress notes, questions and the summary at the MCP boundary; the original behind **ดูต้นฉบับ**. |
| Coordinator questions and the review gate (phase B/C) | The AI's suggestion (§3) and the review after hand back. |
| `runner_pairings` (one-time code, 15 minutes, hash only) | The handoff code (§9.1). |
| `extension_grants` (access token with idle and absolute expiry, hashes only) | The handoff token's lifetime rules. |
| `projects.no_ai`, sensitive items, `files_no_ai` | The same refusals as a runner (§9.4). |

### 5.2 What is new

- the **mark** on a work item (and so a phase);
- the **`code_handoffs`** table and its token;
- the **handoff tool set** on `/mcp` and three handoff endpoints;
- the **`yoda` CLI**;
- later, the **`code-session`** runner capability (§6).

### 5.3 Several developers, one item

A handoff holds the tasks it covers (D3). A second developer can take another phase, which is a separate handoff.
Two handoffs never cover the same task: the one-running-run index on `agent_runs` refuses it.

### 5.4 Orca as the agent (`--agent orca`)

With `--agent orca`, `yoda take` does what the owner does by hand today:

- Registers the work folder with Orca: `orca repo add`, or `orca project setup-existing-folder` for the
  multi-repository folder.
- Creates the Orca workspace with `orca worktree create --repo … --branch yoda/<id>-<slug> --agent claude --prompt
  <the first prompt>`. It sets `--gitlab-issue` and `--gitlab-mr` (or `--issue`/`--pr` on GitHub) to the item's
  issue and merge requests, and `--comment` to the Yoda task link, so `orca reference find` finds the task.
- The developer then splits the work into Orca workers as they like. Every worker shares the work folder's
  `.mcp.json` and `AGENTS.md`, so each one can post progress and ask questions.

Nothing in Orca changes for this: it uses only the public CLI. §6.3 and §7 describe the deeper integration.

### 5.5 The digest

At hand back the CLI asks the agent for a digest with the same fields as `SessionDigest`: what was decided, what was
tried, what is left open. The agent fills it through `draft_hand_back`; otherwise the developer's summary is used as
it is. It is never stored for a sensitive item, the same rule as today.

## 6. Automatic mode: agent hosts

```mermaid
flowchart TD
  A[Code task marked ทำในโค้ดเอเจนต์ · อัตโนมัติ<br/>or the coordinator's choice ส่งให้ agent host] --> B{code-session host online<br/>for this project?}
  B -->|no| W[Waits; after 2 h asks the PM:<br/>wait, hand to a developer, or back to runners]
  B -->|yes| C[Host claims the task<br/>runner token · same claim, lease, hold]
  C --> D[Context pack + baseline revision<br/>worktrees for every planned repo]
  D --> E[Lead agent plans, starts workers<br/>per repo / per concern, a reviewer agent]
  E --> F[Every tool call of every worker<br/>through the runner supervisor<br/>approvals · sandbox · git broker]
  F -->|post_progress, ask_human| T[Task page]
  E --> G[Own review against the review criteria<br/>fix until clean or the budget ends]
  G --> H[submit_result: all repos, evidence, digest]
  H --> R[Independent review, then the person's code review]
  R -->|sent back| C
```

### 6.1 What an agent host is

An agent host is a **runner** (`runners` row, paired with `yoda-runner pair`, its own token, owner, account type,
working hours) with the new capability **`code-session`** and a `host_kind`: `claude-code` first, `orca` later. A
`code-session` task is offered only to such runners, and a `code-change` task only to ordinary ones. Everything a
runner has applies:

- claim, lease, hold and home runner;
- `get_context_pack`;
- the baseline from #164;
- the PreToolUse supervisor, approvals and `await_approval` from #163;
- the git broker (#163: the agent pushes only its task branch, and the runner holds the credentials);
- the `yoda-check` sandbox;
- give-back causes and retries (1.81.0);
- the run session steps.

### 6.2 How it differs from today's runner round

| | Runner round (today) | Agent host session |
|---|---|---|
| Shape | One headless `claude -p` session, one repository per run, ordered rounds | One lead agent with workers. All planned repositories in one session, still in the plan's order (contract first). |
| Length | The round's time budget | A longer budget (D8; default 3 hours and 3× the round's token cap), with a progress check every 30 minutes: a session that posts nothing for 30 minutes is nudged, then stopped. |
| Review | After submit, by another runner | A reviewer worker checks the diff against the independent review's criteria **before** submit, and the lead fixes until it is clean or the budget ends. The independent review still runs after. |
| Approvals | Per call, by the supervisor or a person | The same supervisor for every worker. The workers' approval requests are grouped on the task page per session ("6 คำขอจาก 3 workers"). |
| Who starts it | The queue | A person's mark or choice. The AI only suggests (D4). |

### 6.3 Hosts

1. **`claude-code` host (first).** The existing runner gets a `session` executor mode: Claude Code with subagents
   (the Task tool) enabled and a lead prompt that plans workers per repository, a reviewer subagent and the longer
   budget. Subagents run inside the same Claude Code process, so the supervisor's PreToolUse hook and the isolation
   from 1.80 cover them with no new plumbing. This needs no new software on the host, only a runner upgrade.
2. **`orca` host (later, after a spike).** `yoda-runner` drives a local Orca:
   - `orca worktree create` per repository;
   - `orca orchestration run-create` and `worker-start` for the workers;
   - Orca's worker messages map to Yoda: `worker_done` becomes `post_progress`, an `escalation` becomes
     `ask_human`, and the last worker's report becomes the session summary.

   **The open question** is whether every Orca-launched agent runs under the runner's supervisor, isolation and
   baseline. That needs Orca to start an agent with a given settings file, environment and `CLAUDE_CONFIG_DIR`, or
   the runner to install a PreToolUse hook that Orca's agents then load. The spike checks this against Orca's
   `agent launch` and `agent hooks` without changing Orca's own config. **If it cannot be guaranteed, there is no
   Orca host**: an unsupervised agent with a runner token is what 1.80 removed.

### 6.4 When Yoda picks it

Only from a person's decision:

- the PM marks the task **ทำในโค้ดเอเจนต์ · อัตโนมัติ**; or
- someone answers the coordinator's question with **ส่งให้ agent host อัตโนมัติ**.

The choice is offered only when a `code-session` host for the project has been online in the last hour. A project
setting (§8.3) may let the coordinator choose it alone after N failed rounds (off by default, D4).

## 7. Integration options and the recommendation

| Option | What it is | For | Against |
|---|---|---|---|
| **A. Generic adapter** | `yoda` CLI + handoff token + MCP + the item's git branch + the context bundle (`AGENTS.md`, `.yoda/`) | Works with any agent that reads `AGENTS.md`/`CLAUDE.md` and speaks MCP: Claude Code, Codex, Cursor, Orca, Copilot. Small, and testable without Orca. Every later option is built on it. | Progress is what the agent chooses to post. Yoda does not see the session's steps. |
| **B. First-class Orca** | `--agent orca` creates the Orca workspace and links (§5.4); later an Orca plugin panel with the Yoda task and **ส่งงานคืน**; Orca worker reports mapped to Yoda events | The owner's own way of working. Multi-agent work is visible in Orca, and the task is one click from it. | Depends on Orca's CLI and plugin API staying stable. Only for Orca users. A plugin is code in another product. |
| **C. Agent host (automatic)** | §6 | No person needed for complex but well-specified work | Needs the supervisor across many agents, longer budgets and a host left running |

**Recommendation: A first, then the cheap part of B (`--agent orca` with the CLI only), then C with the
`claude-code` host. The Orca plugin and the Orca host come only after the spike (§11).** A is what every developer
can use on day one, and B and C reuse its bundle, tools and hand-back path.

## 8. Data model and API

### 8.1 Tables and columns

> **Superseded by §14.4** for the general model: the mark is per task (`work_items.outside_tasks`) and the table is
> `task_handoffs` with a `kind`. The code case below keeps its columns.

**`work_items`**, the mark (a phase is a child item, so this covers phases too):

- `code_agent_mode`: `manual` | `auto` | null;
- `code_agent_by`, `code_agent_at`;
- `code_agent_reason`: free text;
- `code_agent_source`: `person` | `ai_suggested` | `rounds_limit`.

Marking or unmarking is an event (`work_item.code_agent`).

**`code_handoffs`** (new):

| Column | |
|---|---|
| `id`, `work_item_id`, `project_id` | |
| `task_ids uuid[]` | the code tasks it covers (one, or the chosen phases' tasks, D3) |
| `person_id` | the developer |
| `agent_kind` | `claude-code` \| `codex` \| `cursor` \| `orca` \| `other` (stated by the developer, shown on the chip) |
| `state` | `issued` (code not redeemed) \| `open` \| `handed_back` \| `released` \| `revoked` \| `expired` |
| `code_hash`, `code_expires_at`, `code_used_at` | the one-time code, as `runner_pairings` |
| `token_hash`, `token_prefix` | `yoda_ht_` + 32 random bytes; hash only |
| `idle_expires_at`, `absolute_expires_at`, `revoked_at`, `revoked_by`, `revoke_reason` | |
| `repos jsonb` | per repository: branch, base sha at take, head sha at hand back, local path label (no full path) |
| `baseline_revision` | the revision in the bundle |
| `last_seen_at`, `last_ip`, `cli_version` | |
| `created_by`, `created_at`, `handed_back_at` | |

**`agent_runs`**:

- `runner_id` becomes nullable;
- a new `handoff_id` column;
- a new check: exactly one of `runner_id` and `handoff_id` is set;
- `owner_id` stays: the developer.

Runner-only code (`myRuns`, the runner's queue) filters on `runner_id is not null`, which it already implies.

**`runners`**:

- the capability `code-session` is added to `RunnerCapability`;
- a new column `host_kind` (null for ordinary runners).

**`work_sessions`**: no change. A handoff writes `session_id = 'handoff:<id>'` with `runner_id` null.

Migrations are numbered after #163, #164 and #166 merge (`yoda-release-bump-checklist`).

### 8.2 API

Portal (a Keycloak session):

- `PUT /work-items/:id/code-agent` `{ mode, reason, assigneeId? }`, and `DELETE`, which gives the item back to
  runners. Planners only; a DEV may set `manual` on their own task.
- `POST /tasks/:id/handoffs` `{ agentKind, phaseIds? }` returns `{ handoffId, code, command, deepLink,
  codeExpiresAt }`. Assignee only.
- `GET /handoffs/:id`, `POST /handoffs/:id/extend` (the developer; idle limit only, never past the absolute one),
  `POST /handoffs/:id/revoke` (the developer, planners, admins).
- The task view gets `handoff` (state, person, agent, last seen, expiry) next to its runs.

CLI (handoff token, except the first call):

- `POST /handoff/redeem` `{ code }` returns `{ token, handoffId, expiresAt }`. Public, rate-limited per IP and per
  code like runner pairing.
- `GET /handoff/bundle` returns the files of §4.2 and the instructions.
- `POST /handoff/heartbeat`.
- `POST /handoff/hand-back` `{ repos: [{ repoId, branch, headSha } | { repoId, noChange: reason }], summary, digest,
  evidence: [{ kind, name, exitCode, log }] }`.
- `POST /handoff/release`.

MCP: `/mcp` accepts `Bearer yoda_ht_…`. `authenticateRunner` gets a sibling, `authenticateHandoff`, and the server
is built with the handoff tool set (§9.3) bound to the handoff's run.

### 8.3 Settings

**Department** (System settings → AI → **โค้ดเอเจนต์**):

- on or off;
- allowed agent kinds;
- idle limit (default 8 hours) and absolute limit (default 7 days);
- whether the handoff checks may run on the host without a sandbox.

**Project** (Members and settings → **โค้ดเอเจนต์**):

- allowed: follows the department, or off;
- suggest after N failed rounds (default 3; 0 is off);
- M approvals in one round (default 10);
- let the coordinator send to an agent host by itself (default off);
- the department's agent kinds narrowed per project.

### 8.4 The CLI

`@yoda/cli`, a new small package in `apps/cli`. It shares code with `apps/runner` through `packages/shared` and a new
`packages/runner-core` for git worktrees, the dev profile, codegen discovery and `yoda-check`, so the runner and the
CLI do not drift. It holds no runner logic: no claiming, no supervisor.

It installs with `npm i -g`, and the portal's dialog links a signed release (as the runner's). `yoda login <url>`
registers the `yoda://` URL handler on macOS, Windows and Linux. The CLI also works without the handler.

## 9. Security

### 9.1 The handoff token

- **One-time code.** The portal shows a code of 8 characters (base32 without look-alikes). It is valid for 15
  minutes, works once, is tied to the handoff, and only its SHA-256 is stored. The code is what may appear in a deep
  link or a chat. The token never does.
- **Token.** `yoda_ht_` + 32 random bytes; only the hash is stored. It works only on `/handoff/*` and `/mcp`, and only
  for its handoff's tasks. It has an idle expiry (8 hours, renewed by use) and an absolute expiry (7 days). A new
  round after a review gets a new token (`yoda take --resume`, authorized by the developer's `yoda login` session, a
  Keycloak device-code sign-in), and the old one is revoked.
- **Revoked at once** on:
  - hand back or release;
  - **คืนให้ runner**;
  - reassignment of the task;
  - the developer leaving the project or the staff group;
  - the item cancelled or closed;
  - the project switched to `no_ai`;
  - a planner's or an admin's **ยกเลิกสิทธิ์**.

  A revoked or expired token gets 401 with a reason, and the CLI says it in Thai.
- **Where the token lives.** In the OS keychain, or failing that in a 0600 file outside the work folder. `.mcp.json`
  gets the header from a helper command (`yoda mcp-header <handoffId>`) where the agent supports one (Claude Code's
  `headersHelper`). Otherwise the agent is started with the token in an environment variable that `.mcp.json`
  expands (`${YODA_HANDOFF_TOKEN}`), as `yoda-runner mcp-config` does today. The token is never written into a file
  in the repository or the work folder.

### 9.2 No runner credentials on the developer's machine

- A handoff never uses or prints a runner token.
- The git push uses the developer's own access to the repository, which they have as a member. Yoda's bot account
  opens the merge request, so it is created the same way as for a runner.
- The section "Interactive Claude Code" in `docs/development.md` (a runner token in a person's own Claude Code)
  becomes "use `yoda take` instead". `mcp-config --with-token` stays for runner debugging only, with a warning.

### 9.3 What the agent may do in Yoda

| Handoff tool | Scope |
|---|---|
| `get_handoff` | the bundle as text, for the covered tasks |
| `project_context`, `search_knowledge`, `read_attachment`, `read_meeting` | what the context pack allows for the task: the project's knowledge and the department's, the item's own attachments and meetings; `files_no_ai` and sensitive files excluded |
| `post_progress`, `ask_human`, `attach_artifact` | the covered tasks only |
| `write_knowledge`, `record_convention` | **drafts only**, confirmed by a person (#164 rules: the secret, personal-data and injection filter, size, at most 10 per handoff) |
| `draft_hand_back` | stores the summary and digest for the CLI. It does not submit. |

**Not available to a handoff:**

- `list_available_tasks`, `claim_task`, `my_runs`, `heartbeat`, `release_task`, `submit_result` and
  `open_merge_request`: the CLI and core do these;
- tool approvals (the person supervises their own agent);
- `kept_sessions`;
- every `infra_*` tool;
- `web_search` and `fetch_url`: the developer's agent has its own web access, and Yoda does not proxy it;
- the baseline admin tools.

Any other work item, project or person is invisible: `not_found`, as for a runner outside its project.

### 9.4 Projects and items that must not go to AI

- **`projects.no_ai`:** the mark and **เปิดในโค้ดเอเจนต์** are hidden and refused (`no_ai`). A developer can still be
  assigned the task and work it the old way.
- **Sensitive items** (production-site defects, sensitive reports): refused by default. A planner may allow the mark
  with a reason (D10). Then the bundle is the minimal pack (no report text, no attachments), the same as for a runner,
  and no digest is stored.
- **Agent kinds and accounts:** only the department's allowed agent kinds can be chosen. The developer confirms once
  per handoff that their agent's account is allowed for this project's data: the department's rule, as with the
  runner's `accountType` (D5).

### 9.5 Audit trail

Recorded as events:

- `handoff.issued`, `handoff.started` (IP and CLI version), `handoff.extended`, `handoff.handed_back`,
  `handoff.released`, `handoff.revoked` (who, why), `handoff.expired`;
- every MCP tool call (tool, time, size; never the body), kept with the run's session events;
- the push shas at hand back.

Admin → **โค้ดเอเจนต์** lists live handoffs, with **ยกเลิกสิทธิ์**.

## 10. Example: T-HIS cashier multiple payers

1. Round 3's review gate finds blocking issues again. The coordinator asks the phase's DEV: "ส่งไปทำในโค้ดเอเจนต์?".
   It recommends it because there are 3 blocking rounds across `his-service` and `his-ui`, with codegen between them.
2. The DEV picks **ให้คนรับไปทำในโค้ดเอเจนต์**, then **เปิดในโค้ดเอเจนต์** with Orca. They run
   `yoda take K7QM-2XPA --agent orca`.
3. The command makes one folder with both worktrees on the item branch, already holding round 3's commits.
   `REVIEW.md` holds the three rounds' findings. `REPOS.md` says the service comes first, with the GraphQL schema as
   the contract and the UI's codegen command.
4. In Orca, the DEV runs one worker on the service and, once the schema is in, one on the UI, plus a reviewer. They
   run the app, fix what fails, and answer the agent's design question themselves. One `ask_human` goes to the SA
   about a payer rule; the SA answers on the task page, and `yoda sync` brings the answer in.
5. `yoda hand-back` runs both repositories' checks, pushes both branches and submits. Core updates both merge
   requests. The independent review passes, and the PM's code review approves.

## 11. Build phases

| Phase | Contents | Rough size |
|---|---|---|
| **1. Manual handoff** | The mark and **คืนให้ runner**; `code_handoffs`; code and token; `agent_runs.handoff_id`; the handoff tool set on `/mcp`; `/handoff/*`; the bundle from the context pack; `yoda login/take/sync/status/hand-back/release` for Claude Code, Codex and "ใช้เอง"; multi-repository folders; the task page card and the run chip; Admin → live handoffs; revocation triggers; Thai and English guide pages. | the largest |
| **2. Suggestions and evidence** | The coordinator's question after N failed rounds or for a complex plan (§3); `yoda-check` evidence; `draft_hand_back` and the digest; the baseline's skills in the work folder; the `yoda://` handler; project settings. | medium |
| **3. Orca, CLI level** | `--agent orca` (§5.4): the workspace, references and comment; an Orca how-to in the guide. | small |
| **4. Automatic, `claude-code` host** | The `code-session` capability and `host_kind`; the runner's `session` executor with subagents, a reviewer and the longer budget; grouped approvals; the PM's choice and the coordinator's choice. | medium-large |
| **5. Orca spike, then maybe more** | Check that Orca-launched agents can run under the runner's supervisor, isolation and baseline. If yes: the `orca` host and an Orca plugin panel (task, progress, **ส่งงานคืน**). If no: stop at phase 3. | spike first |

Each phase is its own release. Phase 1 is useful on its own.

## 12. Decisions for the owner

| # | Decision | Recommended |
|---|---|---|
| D1 | What comes first | **The generic adapter (manual handoff, phase 1)**, then suggestions, then Orca at CLI level, then automatic mode (§7, §11) |
| D2 | How the developer starts | **A one-time code + `yoda take <code>`**, with a `yoda://` deep link as a convenience, not a token in a link (§9.1) |
| D3 | What one handoff covers | **One code task, or the phases of one work item a planner chooses together**, e.g. both repositories' phases of T-HIS in one folder. Never two work items. |
| D4 | May the AI move a task off runners by itself? | **No. It suggests, through a coordinator question.** A project setting may let it send to an agent host alone after N failed rounds; that setting is off by default |
| D5 | Which agents and accounts may be used | **The department's list (Claude Code, Codex, Cursor, Orca), plus the developer's confirmation that the account is allowed for the project's data**, mirroring the runner's `accountType` rule |
| D6 | Who finally hands back | **The developer, through `yoda hand-back`** (it pushes with their access). The agent may draft the summary but never submits. The portal button only shows the command |
| D7 | Token lifetime | **8 hours idle, 7 days absolute, a new token per review round**, with revocation on the triggers in §9.1 |
| D8 | Automatic mode's budget | **3 hours and 3× the round's token cap per session**, nudged after 30 minutes without progress |
| D9 | What of the baseline goes to a person's machine | **Instructions and skills only.** No plugins, hooks or MCP servers from the baseline on a person's machine |
| D10 | Sensitive items | **Refused by default.** A planner may allow one with a reason, and it then gets the minimal pack only. `no_ai` projects: always refused |
| D11 | Session visibility | **Progress notes, questions, summary and evidence only.** No upload of the developer's agent transcript; perhaps later as an opt-in per handoff |
| D12 | Orca integration depth | **CLI level now (phase 3). The Orca host and plugin only if the spike shows every Orca agent runs under Yoda's supervisor (phase 5)** |

## 13. Out of scope

- Changing Orca or any agent's own configuration. Yoda only calls their public CLIs and writes files in its own work
  folder.
- Merging, tagging or releasing from a handoff. These stay with people, as today.
- Yoda proxying the developer's model calls or billing their own subscription. The handoff counts as a person's work;
  only Yoda's own AI calls (translation, review) count against the AI budgets.
- Infra tasks. They keep their own runners and approvals.

## 14. Any task outside Yoda (owner extension)

Owner's extension: *every kind of task, not only code, gets the option to be done outside Yoda, by a person by hand or
with any AI tool. Examples: intake, requirements, design, test cases, test runs, security review, deploy, close-out,
documents, meeting outputs. Yoda states the expected result and the way to hand it back.*

The code handoff (§1-§11) becomes one case of a general model: **ทำนอก Yoda** (*do outside Yoda*). The code case keeps
its name in the UI (**ทำในโค้ดเอเจนต์**) because it has its own tools: worktrees, a token and `yoda take`.

### 14.1 The model

```mermaid
flowchart TD
  T[Any task: intake, requirements, design, test cases, test run,<br/>security review, deploy, close-out, document, code] --> K[Marked ทำนอก Yoda<br/>by a planner, or the assignee on their own task]
  K --> C[Yoda derives the expected result<br/>from the template task: outputs, checks, language]
  C --> B{How the work leaves Yoda}
  B -->|code| Y[yoda take: worktrees + bundle + token]
  B -->|any other task| R[Brief: copy or download<br/>Markdown with the context and the result template]
  Y --> W1[Developer + code agent]
  R --> W2[A person by hand, or any chat AI]
  W1 --> H1[yoda hand-back / MCP submit_handoff]
  W2 --> H2[Task page: form, upload,<br/>or paste / upload the result bundle]
  H1 --> V[Yoda checks it against the expected result<br/>shows what is missing]
  H2 --> V
  V -->|missing parts| F[Back to the worker with the list]
  V -->|complete| N[The workflow continues as if its own step produced it:<br/>reviews, knowledge capture, next step]
```

### 14.2 The expected result (a contract per task)

Core derives the contract from the template task. There is no new template editor; the template already says what a
task produces:

| The template task has | Contract kind | Outputs | Checks Yoda runs |
|---|---|---|---|
| `capability: code-change` | `code` | per planned repository: a pushed branch and its merge request, or `YODA-NO-CHANGE: <reason>`; a summary | the branch exists at the given sha; every planned repository is covered (`repos_pending`); the dev profile's checks reported as evidence |
| a task view with a form (`requirements`, `intake`, `questions`, `design`, `test-cases`, `verify`, `code-review`, `deploy`, `acceptance`) | `form` | the view's fields as `result.data` (the view's own schema: stories with acceptance criteria, test cases as rows, the design's sections, the deploy checklist...) plus text | the view's schema; required parts non-empty (e.g. every story has acceptance criteria, every test case has steps and an expected result, every deploy check is ticked or has a reason) |
| step file templates (`templates/<file>`, runner-step-files.md) | `files` (with any kind above) | the named files in the template's format (e.g. `.docx`, `.xlsx`, `.md`) | each file present, of the right type, within the size limit |
| `type: review` or `approval` | `decision` | approve or ask for changes, with the reason | a reason when not approving |
| anything else (`text` view) | `text` | Markdown text and attachments | not empty |

Every contract also names:

- **the language**, from the language settings (#166): people's text in the team language, code and identifiers as
  they are;
- **the done-when** of the task and the step;
- **how to hand it back** (§14.3).

The contract is a JSON document (`ExpectedResult`, in `packages/shared`). The task page shows it as **ผลที่ต้องส่ง**
(*the expected result*), and the brief and the bundle carry it.

### 14.3 Hand-back channels

| Channel | For | How |
|---|---|---|
| **The task page** | a person | the task's own form and uploads, as today. Nothing new except the **ผลที่ต้องส่ง** panel and the check before submit. |
| **Paste or upload a result bundle** | a person who worked in any chat AI (ChatGPT, Claude.ai, Gemini) or offline | **วางผลงาน** (*paste the result*) on the task page. The bundle is the brief's result template, filled in: Markdown with one fenced `yoda-result` JSON block, or that JSON alone. Yoda reads it into the form, shows what is missing, and the person submits. |
| **Result files in the draft** (1.117.11) | a person with files to hand back | A drop zone and file picker in **วางผลงาน** on a non-code task marked **ทำนอก Yoda** uploads result files to the person's draft (`POST /tasks/:id/draft/files`, remove with `DELETE /tasks/:id/draft/files/:attachmentId`), with the same allowed types, size limit and `noAi` rules as any upload. They stay private to that person until submit. Files the result names are shown matched or offered for upload. The person still presses Submit. |
| **Temporary hand-back link** (1.117.11) | an AI assistant, when pasting back by hand is awkward | The assignee of a non-code task marked **ทำนอก Yoda** (not a no-AI or archived project) creates a scoped token (`yoda_ob_…`) valid 24 hours. With `Authorization: Bearer <token>` the AI posts the result bundle (`POST /outside/handback`), uploads result files (`POST /outside/handback/files`) and checks status (`GET /outside/handback`). A tool that cannot send a header may put the token in the path (`/outside/handback/:token`). The result waits beside the person's draft until they use it; the link can never submit, approve, decide or read the task. It can be regenerated (the old token stops at once) or revoked, and ends when the task is reassigned, given back, its project becomes no-AI or archived, the person leaves the project or their account is disabled. |
| **`yoda hand-back` / MCP `submit_handoff`** | an agent with a handoff token | the code case (§4.4), and later any task through the same MCP tool with the bundle's JSON |

The bundle is plain text so that it survives a copy and paste through a chat window. The `yoda-result` block holds
`{ "schema": "yoda-result/1", "taskId": …, "kind": …, "data": …, "text": …, "files": [names] }`. Files are uploaded
beside it. Plain JSON is accepted too: raw JSON, a fenced `json` / `yoda-result` / plain ``` block (also several
blocks in one answer), with or without the wrapper. For a form task, bare form fields (`{ "view": …, … }`, the
fields alone, or `{ "data": { … } }`) are wrapped and validated as the task's form; a wrong view, wrong task, missing
data or malformed JSON blocks with the reason. For a text task, plain Markdown and bare JSON stay text content
(a JSON array only there); a valid ResultBundle uses its `text`. The brief states the exact expected JSON for the
task kind.

The link's token is a 256-bit random value; only its domain-separated SHA-256 is stored (as with code
handoffs), it is shown once at creation/regeneration, never logged by Core and never in task views, events or
notifications. The instruction for the AI uses the header form, because a proxy may log a URL (operations guide). A live
token may make 60 calls a minute and 20 uploads a minute. Bad, expired and revoked tokens all answer a generic 401, and
20 of them in 15 minutes from one address answer 429; that never blocks a live token from the same address. Each link
may add at most 20 files and 100 MB in total (25 MB and the usual allowed types per file), and a draft holds at most 20
files.

### 14.4 Data model (general)

- **The mark:** `work_items.outside_tasks jsonb`: per template task key, `{ mode: 'outside' | 'code_agent', by, at,
  reason, source: 'person' | 'ai_suggested' | 'rounds_limit', assigneeId }`. It covers every attempt of that task
  on the item (and a phase is a child item), like `manual_at` covers a phase. A marked task is a person's task
  (`executor = 'human'`), so runners never take it. Marking a code task is §3's mark.
- **`task_handoffs`** (was `code_handoffs` in §8.1): one row each time a person takes a task out.
  - `kind`: `code` | `form` | `files` | `decision` | `text`;
  - `contract jsonb`: the expected result at the time it was taken;
  - `channel`: `cli` (token) | `brief` (no token) | `link` (posted through a temporary hand-back link);
  - the token and code columns only for `cli`;
  - `bundle jsonb`: the result bundle handed back, kept for the audit;
  - `check jsonb`: what the check found.
- **`task_drafts`** (1.117.11, migration 0129): `attachment_ids`, the files uploaded for the person's draft; `proposal`,
  the result a link posted that the person has not used yet; `previous`, the last draft the person typed before
  used results replaced it (a result they edited counts as typed), so it can be restored; `applied_id`, which changes each time the draft is replaced as a whole. A save names the version it was
  typed on (`basis`) and gets 409 `draft_changed` when another one has replaced it.
- **`storage_removals`** (1.117.11, migration 0129): stored bytes of dropped draft files, removed after the transaction
  that deleted their rows (at once for a single remove, else by the hourly cleanup).
- **`outside_links`** (1.117.11, migration 0129): one row per temporary hand-back link: task, item, project, person,
  `token_hash` (unique SHA-256 of the token), `expires_at` (24 hours), `revoked_at`/`revoked_by`/`revoke_reason`,
  `last_used_at`, `result_posted_at`, `upload_count` and `upload_bytes`. At most one live (not revoked) link per task;
  regenerating revokes the previous one. No plaintext token is stored.
- **The brief** is built on request and never stored: the context pack (as the assignee sees it), the contract, the
  result template and the hand-back instructions.

### 14.5 The brief for non-code tasks

**สรุปงานสำหรับทำนอก Yoda** (*brief for working outside Yoda*): **คัดลอก** (*copy*) or **ดาวน์โหลด .md**. It holds:

- the task, the work item, the requester's words and the done-when;
- the inputs the task's step reads (earlier steps' results, attachments' names and text the pack allows);
- project knowledge;
- the expected result and an empty `yoda-result` template;
- a short instruction for a chat AI: *answer in the template, in <team language>, do not invent facts, list what you
  could not do*.

What it leaves out:

- **"Do not send to AI" projects (`no_ai`):** the brief is **for a person only**. It has no AI instruction, and it
  carries a banner ห้ามส่งข้อความนี้ให้ AI (*do not give this text to an AI*). The person confirms the rule before
  copying. Files and entries marked `noAi` are left out, as in every AI path.
- **Sensitive items** (production-site defects, sensitive reports): the minimal pack, as for a runner. The report
  text and the attachments stay in Yoda.
- **Secrets:** never. The brief goes through the same filter as the context pack.

### 14.6 After the hand-back

Yoda checks the result against the contract and shows **ยังขาด** (*still missing*) per part. A complete result is
submitted through the normal `submitTask` path as the assignee. From there everything is as if Yoda's own step had
produced it:

- the reviews and approvals that follow;
- knowledge capture from the result;
- the next step.

The task's timeline shows **ทำนอก Yoda** with the channel and, for a bundle, *ผ่านการวางผลงาน* (*through a pasted
result*). A result posted through a temporary hand-back link is recorded as `task.outside_proposed`, its uploads as
`task.outside_upload`, and as `task.outside_result` with channel `link` when the person uses it. They still review and
submit in Yoda (D16).

### 14.7 New decisions for the owner

| # | Decision | Recommended |
|---|---|---|
| D13 | Where the mark lives | **On the work item, per template task** (`outside_tasks`), so later attempts of the task stay outside until a person gives it back |
| D14 | Where the contract comes from | **Derived from the template task** (capability, task view, step file templates, review or approval type). No new template editor now; an override per template task can come later |
| D15 | The result bundle's format | **Markdown with one fenced `yoda-result` JSON block** (people can read it, Yoda can parse it, and it survives a chat window); plain JSON also accepted |
| D16 | Reviews, approvals and acceptance done outside | **The work may be prepared outside, but the decision is submitted by the person in Yoda.** No token or pasted bundle can approve |
| D17 | How strict the check is | **The schema and the required parts block the submit. Quality hints (e.g. "story 3 has no acceptance criteria") warn, and a person may submit anyway with a reason**, recorded on the timeline |
| D18 | "Do not send to AI" and sensitive work | **`no_ai` projects: the brief is for a person only**, with the banner and a confirmation, and no AI instruction. **Sensitive items: the minimal pack.** Code handoffs stay refused for both (D10) |
| D19 | Who may mark a non-code task | **Planners on any task; the assignee on their own task.** The AI may suggest it (as in §3) only for code tasks for now |

### 14.8 Build order

1. **The code handoff on the general model** (this PR): `work_items.outside_tasks`, `task_handoffs` with
   `kind = 'code'`, the contract type, `yoda take` and `yoda hand-back`, and Orca at CLI level.
2. **Non-code tasks (after D13-D19):**
   - the **ผลที่ต้องส่ง** panel;
   - the brief (copy and download);
   - **วางผลงาน** with the check;
   - the mark on every task page.
3. **MCP `submit_handoff` for any task**, so an agent with a token can hand back a form task too.

## 15. As built in 1.85.0

Where the first build differs from the design above, and why:

- **The CLI is `yoda-runner`, not a new `@yoda/cli` package.** `yoda-runner take | sync | status | hand-back |
  release | mcp-header` ship in the runner package a developer may already have, with no runner config or token
  involved. Read `yoda take` and `yoda hand-back` above as `yoda-runner take` and `yoda-runner hand-back`. There is no
  `yoda login`: every take starts from a one-time code. A separate `yoda` binary can wrap these later.
- **No `agent_runs` row for a handoff.** A handoff shows through its own record (`task_handoffs`), the task page card
  and the `handoff.*` events. Making `agent_runs.runner_id` optional touched too much of the runner code that #163
  and #164 also change. The session digest is still kept in `work_sessions` (`handoff:<id>`, no runner), so the next
  round (a runner's or a person's) continues from it.
- **Fixed limits, no settings page yet.** The code lives 15 minutes; the token 8 hours idle and 7 days at most
  (§8.3's per-project settings and the admin list wait for a later phase).
- **Files written:** `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`), `.yoda/CONTEXT.md`, `ROUNDS.md`, `REPOS.md`,
  `EXPECTED.md`, `HANDBACK.md` and `.yoda/handoff.json` (no token), plus `.mcp.json` whose `headersHelper` runs
  `yoda-runner mcp-header <id>`, so the token stays in `~/.config/yoda/handoffs/<id>.json` (0600). They are excluded
  from each worktree through `.git/info/exclude`.
- **Checks run on the host, not in `yoda-check`.** `hand-back` runs the dev profile's typecheck, lint and
  testChanged (or test) in the worktree and sends the last 60 lines of each, marked `sandboxed: false`.
- **Language:** until the language settings (#166) merge, the files are written for a Thai team with the agent
  working in English (`DEFAULT_OUTSIDE_LANGUAGE`).
- **Not yet:** the `yoda://` link handler, automatic mode (agent hosts), and the non-code brief and pasted results
  (§14.3-§14.5).

### 15.1 As built in 1.86.0 (§14, non-code tasks)

- **The brief is `POST`, with the page's form start as the template seed.** The task page already knows how a form
  starts (the questions asked, the test cases to run, the stories from the requirements); it sends that as `seed`, so
  the brief's `yoda-result` template matches the form the person will see. Core validates it and builds the rest.
- **A pasted result goes into the person's draft, not straight to submit.** The form fills from it, the person checks
  it and submits in Yoda; the submit path and its checks are unchanged. This is "Yoda reads it into the form" of
  §14.3.
- **Three levels in the check:** blocking (nothing kept), warnings (the form's own checks, D17: kept with a reason,
  on the timeline) and notes (decide in Yoda, attach the file; no reason needed).
- **No `check` column:** a kept paste is a `task_handoffs` row (`channel: brief`, `state: handed_back`, the contract
  and the text in `bundle`) plus the `task.outside_result` event with the warnings and the reason.
- **Not yet:** MCP `submit_handoff` for any task (§14.8 step 3) and files inside a pasted bundle.

### 15.2 As built in 1.117.11 (§14.3, result files and temporary links)

Owner feedback after PR #243: pasting a result is awkward when the result has more than text. Two additions, both
keeping the person's submit in Yoda (D16) and every existing guard:

- **Files in the วางผลงาน panel.** A drop zone and file picker upload result files to the person's task draft
  (`POST /tasks/:id/draft/files`, multipart field `file`) on a current, non-code task marked `outside`. Allowed types
  (415 otherwise), the 25 MB limit (413) and the archived-project rule are those of any upload; a no-AI project forces
  `noAi`, and the uploader may also choose to keep files from AI. Files the result names are shown as attached or
  missing, with an upload button for that exact name (a renamed pick is refused with `fileNameMismatch`).
- **A draft file is private to its uploader until submit.** It is an `attachments` row with `draft = true` and no task
  id: other people get 404, and no list, step, chat, deck or search sees it. The submit transaction clears `draft`,
  links the file to the task and, when the result is accepted, adds it to the project's knowledge. Whatever ends the draft
  (reassignment, give-back, cancel, another person's submit) deletes its files, so none can join the next assignee's
  result.
- **Submit sends what the page shows.** When the draft holds a file the page did not list, submit answers 409
  `draft_changed`; the page refreshes its files and the person submits again.
- **A hand-off from anywhere else asks first** (1.117.15). A workspace hand-off or an applied runner's result does not
  carry the draft's files, so while the person's draft holds files or an undecided proposal it answers 409
  `draft_changed` with `waiting` (names and ids, to that person only). Repeating it with those ids in `dropDraft` deletes
  them. An automatic apply fails (`task_changed`), and the person's own runner is refused the claim.
- **Events never name a draft file** (1.117.15): the project reads events, so they hold ids, types, sizes and counts.
- **Temporary hand-back link for an AI assistant.** The assignee of a current, non-code task marked `outside`
  (and only them) creates one from the panel: `POST /tasks/:id/outside/link` returns the URL, the token and a copyable
  instruction once; only its domain-separated SHA-256 is stored in `outside_links` (migration 0129). It expires after 24
  hours; creating again rotates the token; the assignee, a planner or an admin may revoke it
  (`POST /tasks/:id/outside/link/revoke`). It is refused (`not_code`, `no_ai`, `project_archived`, `not_outside`,
  `not_active`) for code tasks, no-AI and archived projects and blocked tasks, and stops if any of those becomes true
  (§14.3). Files already in the draft stay when a link ends: the person sees them and can remove them. The public routes
  are authenticated only by the token and carry `cache-control: no-store`.
- **A posted result is a proposal.** It is checked with the same `checkResult` (taskId-bound) and kept beside the draft;
  nothing typed changes. In the panel the person uses it (with a reason when it has warnings; the AI cannot give one),
  dismisses it, or, after using it, restores the draft it replaced (`POST /tasks/:id/outside/proposal`). An open page
  that still holds the older draft cannot save over the new one (`draft_changed`).
- While a link is live and the panel is open, the page checks every 15 s for a posted result or changed files.
- **Tests:** core (`outside-handbacks.test.ts`) covers creation/auth/expiry/regeneration/revocation/refusal for
  every blocked state, wrong-task bundles, uploads with type/size/count/total/draft limits, rate limits, no secrets
  in events/responses, draft privacy, removal and knowledge timing, proposals and stale saves; `outside-results.test.ts`
  keeps covering existing paste; portal tests cover the drop box, named-file matching, link create/copy/regenerate/
  revoke visibility and polling the posted result.

### 15.3 As built in 1.123.1 (D16 and D17 together)

A code review handed back with all four checks was cleared (D16) and then warned that the four were missing (D17), so
every review from outside needed a reason, whatever it held.

- **A check only the person can meet is not a warning.** `viewChecks` marks it `attested`: the code review checklist, the
  verdicts on a design, and the items and "tried it" of an acceptance. Their fields, and an approval's reason, are always
  cleared from an outside result (`withoutAttestations`), with the note `attestations_cleared` when there was something to
  clear. Before 1.123.1 the ticks of an acceptance were not cleared. The person fills them in the draft, and the preview
  before the decision names what is still open, as for any task.
- **Everything else warns as before:** checks on the content of the result, such as acceptance criteria or an intake field left
  empty, also in a decision task.
- **One rule for the reason:** `resultNeedsReason`. The link's answer, the paste and the waiting result all carry its
  `needsReason`, and the page shows the reason box from that value only.
- **The brief asks only for what is kept.** The template and the field guide leave those fields out and ask for the
  findings on each point in `text`. The other option, to show the AI's ticks as "suggested, not confirmed", was not taken: a
  tick says nothing about what was looked at and invites the reviewer to copy it, while a finding can be checked.
  A result that still has the fields is accepted and they are cleared.
- **A result already waiting** is read through the same rule (`settleProposal`) each time it is shown or used, so nothing
  is migrated or posted again.

### 15.4 As built in 1.128.1 (a sent-back task, and the way to a runner)

- **The cause.** A new attempt inherits the executor of the one before, and a mark covers every attempt of its step. So work
  done outside once stayed a person's for good. Giving it back left the task `in_progress`, which `runners/claims.ts` never lists.
- **`POST /api/tasks/:id/to-runner`** (assignee, PM or lead; `handoffs/to-runner.ts`) clears the mark, ends a live handoff and
  makes the task `open`, unassigned and the AI's, through the same `giveToAi` as removing the mark. The caller's own unsent
  draft is asked about first (`409 draft_changed`). A review task asks a runner for its AI draft instead.
- **`OutsideView.runner`** says what the button does, who did the last round, and what blocks it or what it would wait for.
  It is worked out from the task as it stands, so nothing is stored and older tasks have it.
- **No automatic start on marked work.** A new attempt of a marked step is a person's, also when an earlier step is redone.
- **One branch.** `get_code` names the source branch of the item's open merge request when it is a runner branch, before it
  derives one from the title. The runner still refuses to drop a person's commits (`agentPush`).
