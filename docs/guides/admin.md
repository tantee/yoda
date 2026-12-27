# Admin guide

[All guides](../README.md)

This guide is for Yoda administrators. It covers the pages under **System** in the side menu (**People**,
**AI budget**, **System settings**) and the admin parts of other pages. For host-side work (install, upgrades,
backups, rotating secrets, troubleshooting) see the [install guide](install.md) and the
[operations runbook](../operations.md).

- [Who is an admin](#who-is-an-admin)
- [System settings](#system-settings)
  - [Secrets](#secrets)
  - [Settings set by the environment](#settings-set-by-the-environment)
  - [Signing in again before sensitive changes](#signing-in-again-before-sensitive-changes)
  - [Change log](#change-log)
- [AI providers and the AI budget](#ai-providers-and-the-ai-budget)
- [Notification channels: email, LINE, Telegram](#notification-channels-email-line-telegram)
  - [Chatting with the assistant from LINE and Telegram](#chatting-with-the-assistant-from-line-and-telegram)
- [GitLab](#gitlab)
- [Runners](#runners)
- [Fun touches (the "Jedi" switch)](#fun-touches-the-jedi-switch)
- [People and admins](#people-and-admins)
- [Recovery overview](#recovery-overview)

## Who is an admin

The first admin is the person who claims the install at the end of the setup wizard. After that an admin grants
admin rights to others on **People**. Staff are the members of the Keycloak staff group (`/it-dev` by default,
**System settings → Sign-in**); everyone else who signs in is a requester. If no admin can sign in any more, the
break-glass account can grant admin at `/recovery` ([below](#recovery-overview)).

## System settings

**System → System settings** holds every setting that used to be an environment variable, in categories:
**General**, **Sign-in**, **AI**, **GitLab**, **Notification channels**, **Runners**, **Backups**, **Storage and
database**, **Security** and **Change log**.

![System settings: the General category, with the recent changes on the right](../images/admin-settings-general.webp)

- Each card says when a change applies: *Applies at once*, *Reconnects automatically*, *Applies within a minute*
  or *Needs a restart* (then run `dc up -d --no-build` on the host).
- **Test** buttons (SMTP, LINE, Telegram, GitLab, AI, sign-in, storage, backups) try the values on the form,
  saved or not, and say what failed in plain words.
- **Save** writes the category; **Cancel** drops your edits. Leaving with unsaved edits asks first. If someone
  else saved the same setting meanwhile, the page says so and offers to reload their value.
- **Recent changes** (right) shows who changed what in this category; **Change log** shows everything.
- Sign-in settings that could lock everyone out (issuer, client, JWKS URL) are changed only from `/recovery`, after
  a test sign-in passes. The database and storage values are set at install and shown read-only.

### Secrets

API keys, tokens, passwords and webhook secrets are stored encrypted with the install's master key. After saving,
a secret shows only as **Set** with its last four characters; nobody can read it back, admins included.

- **Replace** types a new value; **Clear** removes it (saved on **Save**).
- **Generate** (webhook secrets) creates a random value and shows it once, with a copy button, so you can paste
  it into GitLab or Telegram.
- Some secrets are tied to an address: changing the SMTP server, the GitLab URL or the AI base URL clears the
  stored secret unless you type it again, so a key is never sent to a new address by mistake.

### Settings set by the environment

A value set in the host's `.env` wins over the database. Such a field shows a lock chip
**Set by environment · NAME** and cannot be edited here; focus the chip for how to change it.

![A setting locked by the environment, with its tooltip](../images/admin-settings-env-lock.webp)

To manage it in the UI instead, delete the line from `.env` on the host and run `dc up -d --no-build`; the current
value is kept. An upgrade from an env-based install imports every value and shows them locked until you do this
([runbook, section 3](../operations.md#3-settings)).

### Signing in again before sensitive changes

Saving a secret, a sign-in setting or the public address needs a sign-in within the last 10 minutes. When yours is
older, Yoda asks you to **Sign in again**: Keycloak asks for your password, and you come back to the same page with
your edits restored. Secrets you typed are not kept across the round trip; the page asks you to type them again.

![Confirm your identity before saving a secret](../images/admin-settings-reauth.webp)

### Change log

**Change log** lists every change, test and import: who, when, from where (UI, CLI, environment import, the
system), the old and new value for plain settings, and only a short fingerprint for secrets. Filter by category or
setting.

![The change log](../images/admin-settings-audit.webp)

## AI providers and the AI budget

**System settings → AI** sets the providers and which model each job uses.

**Providers.** Three provider cards, each ready on its own, so more than one can be set up at once:

- **Anthropic API**: the key only. Anthropic has no embeddings API, so embeddings come from another provider or
  stay off.
- **Main provider (OpenAI or compatible)** and **Extra provider (OpenAI-compatible)**: pick a provider type and the
  card fills in the rest:

  | Type | Base URL | Key | Notes |
  | --- | --- | --- | --- |
  | OpenAI API | none needed (`https://api.openai.com/v1`) | required | embeddings: `text-embedding-3-small` |
  | Ollama | `http://<host>:11434/v1` | none | **self-hosted, data stays in the hospital**; on the Ollama machine set `OLLAMA_HOST=0.0.0.0:11434` so the LAN reaches it; embeddings: `bge-m3`, `qwen3-embedding:0.6b` |
  | vLLM | `http://<host>:8000/v1` | only if it runs with `--api-key` | **self-hosted, data stays in the hospital**; embeddings: `BAAI/bge-m3` |
  | Typhoon (SCB 10X) | `https://api.opentyphoon.ai/v1` | required | Thai LLM; 5 requests/s, 200/min |
  | OpenRouter | `https://openrouter.ai/api/v1` | required | model IDs are `vendor/model` |
  | DeepSeek | `https://api.deepseek.com` | required | no embeddings |
  | Groq | `https://api.groq.com/openai/v1` | required | no embeddings |
  | Together AI | `https://api.together.ai/v1` | required | no serverless embeddings |
  | Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | required | through Gemini's OpenAI-compatible endpoint |
  | Other | type it | if the server needs one | any OpenAI-compatible gateway |

  Each card says whether prompts leave the hospital (cloud) or stay in it (self-hosted). Calls to a self-hosted
  provider cost nothing: they count as 0 against budgets, so a project with a budget can use them. Choosing
  another cloud type writes that provider's address, and the saved key is cleared, so a key is never sent to
  another provider: enter the new provider's key in the same save.
- **Test connection** on each card lists the provider's models (they then show in the model lists), asks one tiny
  question with the model a role chose on it (fast, then draft), and makes one embedding when it serves the
  embedding role, which must come back 1024 wide. It costs a few tokens. A model list that cannot be read (a
  catalog over 16 MB, an error from the provider) is a warning, not a failure: the other steps still run, and the
  result reads *Passed, with warnings*. A configured model the list does not show is a warning too. When no role
  uses the provider yet (since 1.87.1), the question goes to a model the server lists: the type's suggestion when it
  is listed, else, on a self-hosted type or *Other*, the first listed model that is not an embedding model; a cloud
  type keeps its suggestion, and so does a server with no list. The result names the model it tried and asks you to choose a model for a role. It goes through the same address checks as
  the other tests: hospital addresses (10/8, 172.16/12, 192.168/16) are allowed, the server itself and cloud
  metadata addresses are not. The **Test** button under the cards checks every provider in use without spending
  tokens.

**Models per role.** For **Drafting** (defaults to Anthropic `claude-opus-5-5`), **Fast jobs** (Anthropic
`claude-haiku-5-5`), **Deep work** (since 1.91.0; not set by default) and **Embeddings**, pick the provider and the
model: from the list (the type's suggestions and
what the test listed) or type a model ID. Embeddings can be **Off**: knowledge search is then by keyword (trigram)
only. Changing the embedding model means the knowledge already embedded no longer matches: the save warns, and
**Re-embed all knowledge now** queues it again in the background (billed as usual). A job whose provider is not set
up is unavailable; the portal says "AI is not configured" on such tasks.

**Deep work** (1.91.0) is for heavy one-shot generation: the system design an AI drafts in the SA step
(`draft-design`), the introduction of the SRS a workspace writes, and the mock UI sketches and design documents of
the requirements workspace as they arrive. Give it your strongest model (the suggestions list the strongest first,
for Anthropic `claude-opus-5-5`). Left at **Same as drafting**, these jobs run on the drafting model, as before.
Chat turns (the secretary, the workspace chat) stay on the drafting or fast model. Deep calls are billed at the deep
model's own prices and count against the same budgets; a deep model missing from the price list is refused for
projects with a budget, like any other. The provider **Test** also sends one tiny completion to the deep model when
that provider serves it and it is not the model already tried (it is usually the costly one, and a key may not reach
it).

A project can have its **own deep model**: on the project's **Settings → AI & budget** tab an admin types `provider:model` under
**Deep model** (empty means the department's). Only admins change it, as with the budget and "no AI", and only
admins and the project's PMs see it. The provider must be one in the list and usable (switched on, with its URL and
key). A model with no price in Yoda's price list is saved with a warning: its calls count as $0 in the usage figures,
and a project with a budget refuses them. While a project uses a provider this way, System settings → AI refuses to
remove it, switch it off, remove its key or change its type or URL: change or clear the project's model first. If the provider still stops
working, the project's deep calls fail and show in the AI error log under the project's model; they never move to
another provider. Each change is in the settings audit (`project.ai_model_deep`).

Which role a call used shows in the **AI error log** (*Model role*) and, per role, under the project's AI usage this
month (drafting, fast, deep, embeddings, runners, web search).

**AI jobs at once** needs a restart; every other AI setting applies at once. **Monthly budget (USD)** is for the
whole department; empty means no limit.

Under the hood the settings keep their names (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`,
`AI_MODEL_DRAFT`, `AI_MODEL_FAST`, `AI_MODEL_DEEP`, `AI_EMBEDDING_MODEL`); the extra provider adds `AI_CUSTOM_PRESET`,
`AI_CUSTOM_BASE_URL` and `AI_CUSTOM_API_KEY`, and models on it are written `custom:<model>`. An install from before
provider presets keeps its values: its provider type is worked out from `OPENAI_BASE_URL` (an Ollama address shows as Ollama).
A value set in the host's `.env` stays locked in the app, as for every setting.

![AI provider cards, models per role, the monthly budget and the fun switch](../images/admin-settings-ai.webp)

**System → AI budget** shows this month's spend against the department budget and per project.

![AI spend this month, per project](../images/admin-ai-budget.webp)

Each project's budget, or its "no AI" flag, is set by an admin on the project's **Settings → AI & budget** tab. A project that uses
up its budget stops getting AI drafts until next month (people can still do the work), and the people who chose
**AI budget alerts** are notified. A model missing from the price list is refused for projects with a budget. Set
a spending limit in the provider's console as well.

### Web search and page reading

Since 1.20.0 the secretary (in staff threads) and runner agent tasks may search the web and read public pages, and
list the pages they used under the answer. It is on by default. In **System settings → AI → Web search and page
reading** you can turn it off for the department, choose the search backend (the AI provider's own search, or a
SearXNG server, Brave or Tavily), and block or allow sites. It is never used for requesters or for projects marked
"Do not send to AI", and PMs can turn it off for their project. Queries may hold public terms only: Yoda refuses
one with patient numbers, email addresses, people's or project names, or internal hosts. Every lookup is logged and
searches count toward the AI budget. Details: [operations guide, section 8a](../operations.md#8a-web-lookup-for-the-ai-1200).

### Runner minutes and knowledge refresh

Runner agent tasks use runner minutes, with two limits a month. Only an admin changes them:

| Limit | Where | To start |
|---|---|---|
| Per project | **System settings → AI → Runner minutes → Per project per month (default)** | 3,000 minutes |
| All projects together | the same card, **Department total per month** | empty: no limit |

![The runner minutes card in the AI settings](../images/runner-minutes-department.webp)

- **A project follows the default** and changes with it. In the project's **Settings → AI & budget** you can give it its own
  number or **No limit**, and go back to the default later. The card says which of the three applies now.
- **Both limits apply; the one reached first stops the work.** A project stops at its own limit. When the department total is
  used up, every project stops, also one with no limit. The settings page warns when the default is above the total.
- **At 80%** the project's PMs (for the department total, the admins) get one notification a month for each limit. **At 100%**
  no new agent run starts and a running one stops; its card says how much of which limit was used, with a link to
  the setting for an admin.
- **A change works at once**, with no restart: waiting tasks start by themselves, and a run that is going continues under the
  new limit. A run that has already stopped does not start again by itself: ask for it again.
- **What to enter:** whole minutes from 0 to 45,000 (one runner, day and night, for a month). 0 means no agent work. Every
  change is in **System settings → Change log** with the old and the new value.
- One run may go on for up to 8 hours (since 1.117.38), so it alone can use 480 minutes.

![The runner minutes of a project](../images/runner-minutes-project.webp)

![Tasks that stopped or wait because the minutes are used up](../images/runner-minutes-used-up.webp)

On a phone: [the department's card](../images/runner-minutes-department-mobile.webp), [a project](../images/runner-minutes-project-mobile.webp),
[used up](../images/runner-minutes-used-up-mobile.webp).

Before 1.122.3 the limit of a project was 600 to start. A project still at 600 now follows the default; if you had chosen 600
yourself, set it again. The cap of 600 runner minutes **per item** of the coordinator is another setting (below).

Runner agents also refresh knowledge that may be out of date, up to 10 entries per project a
day, on in auto-assign projects and opt-in in propose projects; people confirm every change. Details:
[operations guide, section 8](../operations.md#8-runners).

### Knowledge from code (1.117.13)

Linking a repository to a project starts onboarding: Yoda queues a read-only runner task (preset **เริ่มความรู้จากโค้ด** / `codebase-onboarding`) that reads the linked repositories and drafts the project's knowledge — what the system is,
architecture and modules, key flows, APIs and data, conventions, build and test commands and configuration quirks —
as draft entries with their sources (repository, file, commit). People confirm, edit or discard each draft under
**Needs review**; the agent never confirms knowledge or shares memory.

- **Automatic and coalesced.** `POST /projects/:id/repos` queues the `knowledge-onboarding` job. A project has at most
  one live onboarding task: repositories linked while it is still queued join it (up to 10 repositories per task); a
  repository linked while a run is running is covered by a follow-up task when that run is handed in. Repositories and
  default branches already covered by a submitted or accepted task are not redone: a new repository or a changed
  default branch gets its own later task. No task is queued for a no-AI or archived project, with no linked
  repository, or over the project's or department's runner-minutes budget.
- **Reading again (1.118.0).** Staff who can see the project start a read from the Knowledge tab's **ความรู้จากโค้ด** card
  (`POST /projects/:id/knowledge/onboarding`): they pick repositories and topics (overview, design system, API, data
  model, conventions), whether to check existing knowledge, and an optional note. A read still queued takes the request
  in. The API answers 409 with `no_ai`, `project_archived`, `budget_exceeded`, `repo_not_linked`, `too_many_repos` or
  `knowledge_read_running` when a guard applies. How it works: [design](../design/knowledge-refresh.md). Task creation is recorded on the project timeline (`agent_task.created`) with
  the trigger (`auto` or `manual`), automatic/rerun flag and repository ids.
- **Secrets and personal data.** Onboarding instructions forbid copying passwords, tokens, `.env` values, personal or
  patient data and production identifiers into knowledge or the report. Draft knowledge writes and submitted reports
  are screened with the secret/personal-data filter; a hit is refused (`knowledge_refused` / `report_refused`) before
  anything is stored.
- **Limits.** An onboarding task reads code only: no commands and no web, at most 10 repositories and 60
  existing entries to check; the card shows how many entries are left for the next read. Its cost guide is 2 USD, and
  1 USD more for each topic beyond the first: the agent is told the amount, and it does not stop a run. Time follows the
  rule for every agent task (60 minutes of silence, 8 hours in all). Its runs show on the Knowledge tab card and the project's
  task list; it is not offered in the generic agent-task dialog and never runs on the built-in AI gateway.

### Step-by-step drafting (1.63)

Since 1.63.0 the AI prepares task drafts and discussion briefs step by step, like a careful colleague: it plans,
looks things up (the project's knowledge and earlier decisions, related work items and topics, the linked
repositories and the web, all read-only), drafts, checks the draft against the task's done criteria, and revises.
For heavy work it may ask a runner (exploring a whole repository, trying something out) and continue when the runner
hands in. Quality comes before cost: in **System settings → AI → Step-by-step drafting** each step has a switch and
limits (task drafts: 40 steps, 15 minutes, 1,000,000 tokens and 3 check rounds; briefs: 30, 10, 800,000 and 3). You
may raise or lower them; a PM may only turn a step off or lower it for the project. At a limit the AI hands in its
best draft and says what is unfinished; it takes the quick one-call draft only when the AI budget left cannot cover
the work, when the step is off, or when the model cannot call tools (Yoda notices and says so on the card; saving
the settings lets it try again). Runner help is on by default and can be switched off for the department or a
project; a runner only reads repositories, and a step whose result a requester reads never asks one. Work logs are
kept 180 days by default (30 to 730), then only their numbers. Details:
[operations guide, section 8c](../operations.md#8e-step-by-step-drafting-1630).

### The AI coordinator (1.57)

The AI coordinator watches items developed in phases and tells the PMs and SAs when something is stuck. The
[staff guide](staff.md#the-ai-coordinator-watching-phases-157) covers what it watches. In 1.57 it only
observed; since 1.59 it also acts and asks (below).

- **Switching it on.** It is off in every project. A project's PM (or an admin) switches it on in the project's **AI**
  tab.
- **Department settings.** Under **Settings → AI → ผู้ประสานงาน AI**:
  - **Spending caps per item.** The defaults are 15 USD of AI and 600 runner minutes, counted over the item and its
    phases. AI calls about the item with no task, such as phase planning, count too. A project can set lower caps,
    never higher. A department cap of 0 means no cap; a project can then set any cap, or 0. A cap warns at 80%, and
    again when it is reached; since 1.59 a reached cap also stops the coordinator's actions and questions.
  - **Kill switch (ปิดทุกโครงการ).** Stops the coordinator in every project at once: no checks, no notifications, no
    digest. Projects keep their own switch, so turning the kill switch off brings them back as they were. The planners
    of each watched item then get one summary of what is open, not a message per problem.
- **Who is told.** Notifications and the digest go only to staff who can see the project. Someone who left the
  project or stopped being staff gets nothing. The same warning on the same phase is sent at most once every 6 hours.
- **Audit.** Every change to the department or project settings is in the settings audit, as
  `coordinator.department_changed` or `coordinator.project_changed`. Project changes are also on the project's timeline,
  and pauses and resumes are on the item's.
- **Jobs.** The coordinator adds three scheduled jobs:
  - `coordinator-sweep` checks every watched item every 10 minutes.
  - `coordinator-tick` checks one item when its phases change.
  - `coordinator-digest` sends the daily digest at 17:30 Bangkok time, like the other scheduled jobs.

### The AI coordinator acts and asks (1.59)

Since 1.59 the coordinator also acts within limits and asks people; the
[staff guide](staff.md#the-ai-coordinator-acting-and-asking-159) describes what it does.

- **Limits (fixed).** 2 re-queues per phase in 24 hours, 2 runner moves per phase, 2 re-plans (splits) per item, and at
  most 5 open questions per item. A question reminds after 24 hours and moves to the PM after 48; it never answers
  itself.
- **Autonomy.** A project's autonomy setting decides moves: **auto-assign** moves work off a runner that is gone; **propose**
  asks the PM first. Splits and send-backs are always asked. Merge, release and tag are never done by the coordinator.
- **What stops it.** The kill switch, a pause on the item, and a reached spending cap all stop every action and
  question. With a cap reached it keeps watching and reporting. Answers are refused while the kill switch is on. When
  the kill switch goes on, a project turns it off, or an item closes or is no longer watched, its open questions are
  withdrawn and its phase holds and hand-overs end (at once on the switch, otherwise at the next 10-minute sweep, which
  runs even while it is stopped), so no phase stays closed to runners.
- **AI.** Only a stuck phase's recommendation (and a split draft) uses the AI, through the gateway as the `coordinator`
  feature, billed to the item. The AI can only pick one of the offered choices; the server checks it and otherwise uses
  the rules. Projects marked **do not send to AI** get the rules only. Sensitive items are never watched.
- **Holds.** A held phase's tasks are not offered to runners and cannot be claimed (`phase_on_hold`). A phase a person
  took over is closed to other runners the same way (`phase_taken_over`) until a PM, SA or the stream lead gives it back.
- **Audit.** Actions and answers are in the coordinator's log and on the item's timeline as
  `work_item.coordinator_acted`, `work_item.coordinator_asked` and `work_item.coordinator_answered`. Runs it released
  carry the reason `coordinator_retry` or `coordinator_move`.

### The AI coordinator's independent review (1.60)

Since 1.60 the coordinator has another AI review each phase's merge request before the person's code review; the
[staff guide](staff.md#the-ai-coordinator-the-independent-review-160) describes it.

- **On a runner.** Each round is an agent task with the built-in **Independent review** preset (`independent-review`;
  reads the code, no commands, no web, a cost guide of 2 USD). People cannot start it. A runner that ran the phase's code
  tasks may not list or claim it (`runner_wrote_code`), so a project needs a second runner with repository access for
  reviews to run. It never approves and never counts as the person's code review.
- **The gate (D3).** While the coordinator watches an item, a phase's code review task opens only after the independent
  review of the AI's latest code attempt (state in `work_item_phases.review_gate_*`). It opens without waiting on a
  planner's skip (`POST /work-items/:id/coordinator/phases/:phaseId/review-gate/skip` with a reason), when no reviewer
  runner takes the review within 2 hours, in a noAi project, when the review cannot run, or when the coordinator is
  paused, capped or stopped (the sweep opens any gate it left held). Every opening is logged (`review_gate`) and on the
  item's timeline (`work_item.coordinator_review_gate`). It never stays held more than 2 hours with no round running
  for the attempt (`timeout`, the PMs are told), except while a person answers the after-the-last-round question. A fix
  attempt at a commit already reviewed opens it (`unchanged`); once open for an attempt, no further round starts for it,
  and a round that ends blocking after that attaches its findings to the open review instead of sending the code back.
  The reviewer runner also excludes the writer's owner's other runners when another owner's runner could take it.
- **Limits (fixed).** 3 review rounds per phase; after the third with blocking findings, a question (reason
  `review_limit`) goes to the phase's developer, then the PM after 48 hours: the person's review decides, one extra fix
  round (once per phase), split, or a person takes it over. A failed round is tried once more on the same commit; up to
  200 files and 60,000 characters of changes are sent, and the files left out are named.
- **Spending.** Each round counts toward the item's caps: its AI cost (`ai_calls` on the item) and its runner minutes. A
  round that would go over the AI cap is skipped. Pause, the kill switch and a reached cap start nothing, and a stop
  or a new commit ends a round under way (a queued run is cancelled; a running one's result is ignored).
- **noAi and sensitive.** Projects marked **do not send to AI** get no AI review (the panel says so). Sensitive items are
  never watched, so never reviewed.
- **Audit.** Rounds are kept in `coordinator_reviews` (migration `0075_coordinator_review`), with the commit, the
  findings, the writer and reviewer runners and models. Every round, verdict and skip is in the decision log and on the
  item's timeline (`work_item.coordinator_review_started`, `work_item.coordinator_review_done`,
  `work_item.coordinator_review_skipped`); a fix sent back is `work_item.coordinator_acted`.

### The AI coordinator's re-plan, merge order and release (1.61)

Since 1.61 the coordinator proposes plan changes, a merge order and a release plan. The
[staff guide](staff.md#the-ai-coordinator-re-plan-merge-order-and-release-161) describes them.

- **Re-plan.**
  - **Triggers.** A split, a `work_item.sent_back` on a phase item, or an accepted AI code task with a result. Each is
    looked at once and recorded in `coordinator_replans` with its outcome: `proposed`, `none`, `invalid`, `skipped`
    (`limit`, `no_ai`, `no_one`), `applied`, `kept` or `moot`.
  - **The AI's draft.** It is checked against the plan's rules before anyone is asked. Started phases are kept and stay
    in order, dependencies stay earlier, and phases that ship alone build only on others that ship alone.
  - **The question.** It goes to the PM (`reason: replan`). Applying it calls `savePhasePlan` with an audited reason, PM
    or SA only. The limit is 2 per item, counting splits (`409 replan_limit`).
  - **Off.** noAi projects get none. A sensitive parent or phase item never feeds the AI.
- **Merge order.** It is computed on each panel load from the phases' merge requests: dependencies, stacking (a target
  branch that is another open request's source), checks, conflicts, `behind_by`, and migration-number collisions among
  changed files. It is logged (`merge_order`) when it changes.
  - In **auto-assign** projects the coordinator calls the host's branch update only when `behind` is a request's one
    need (no open person or AI review, checks, conflict, migration clash or earlier request), no run is working on the
    phase, and the branch is the phase's own (`yoda/<item id>-…`, not imported, not used by another item). That is once
    per head commit, under a per-merge-request advisory lock, with pause and the kill switch checked right before the
    call. It always records `code.branch_updated` or `code.branch_update_failed` after the call and queues a branch
    health check.
  - Any branch update, a person's included, works only on the item's own branch (`409 branch_not_owned`), runs one
    at a time per merge request (`409 update_running`), and is made against the head Yoda read. If the branch moved
    meanwhile, nothing changes (`moved`).
  - In **propose** projects it only recommends. Merging stays with people (D2).
- **Release plan.** It uses the item's unreleased release or the project's next release in `planning`. Blockers are:
  - approvals on the item or on a phase that ships alone
  - branch health
  - no merge request
  - no release
  - a flag phase that depends on one not done

  It is logged (`release_plan`) when it changes. Draft notes are plain text. Tagging and releasing stay with people.
- **Phase C changes.**
  - Sensitive phase items get no review rounds, and their findings stay off the parent's panel.
  - Only reviewer runners that are not paused and were seen in the last 24 hours count as alternatives to the writer's
    owner's other runners.
  - A `review_limit` question holds the gate at most 72 hours from when the gate was first held
    (`review_gate_held_at`; reminders, hand-ons and moves to the PM do not extend it). After that the gate opens as
    `timeout` and the planners are told.
- **Audit.** Migration `0076_coordinator_release`. Every proposal, answer and branch update is in the decision log and on
  the item's timeline.

### When a run is stopped (1.117.38)

A runner stops an agent after 60 minutes with no output and no tool call, or after 8 hours in all; time spent waiting for
an approval does not count. This holds for workflow tasks and for every agent task and preset, which no longer have a
time limit of their own. The rule is the runner's: **update the runners**, since one older than 1.117.38 still stops an agent
after 60 minutes. For the cost, know what each amount does:

- **The amount on a preset or task** is a guide the agent is told about. It does not stop a run.
- **The project's AI budget** keeps new runs from starting. It does not stop a run that is going, and a run's cost counts
  only when it ends (Codex reports none).
- **The runner minutes budget** (above) stops a running agent task.

### Agent presets

Since 1.22.0 admins add **department agent presets** in **AI** (below the usage): a task template with a goal that
uses a few form boxes, instructions for the agent, whether it reads the code, may propose a patch, run commands or
use the web, a cost guide, and who may start it (any staff, PMs, developers, the assistant, workflow
steps). PMs add their project's own in **Settings → General**. A preset never goes beyond a project's settings: a
project preset that asks for commands or the web the project turned off is refused, and a department preset is
narrowed per project. PMs can now turn commands off for agent tasks of their project (**Runner commands** in **Settings → AI & budget**). Edits
make a new version; tasks keep the version they started with. Details:
[operations guide, section 8](../operations.md#8-runners).

### Files from runners

Since 1.24.0 runner agents also hand back files: meeting agendas and minutes, slide decks, reports and diagrams,
translations, document reviews and data analyses. Presets (yours and the built-in ones) may offer file formats; Word,
PowerPoint, Excel and PDF need a runner with the `office` tool tag, data analysis needs `python`. Since 1.99.0 runners
find their tool tags themselves when they are set up ([install guide, Tool tags](install.md#tool-tags-199)) and turn
on only those whose commands run in their sandbox container (Docker or Podman, no network, only the task's folder);
a `python` the owner turns on by hand on the machine itself runs as that person, so the runner gives it only to
projects that allow agent commands. A waiting task's card says which tag no runner has and what to run.
The files stay drafts until someone keeps the result, and are never shown to requesters. Minutes never record a
decision themselves: keeping them proposes each decision on its discussion for a PM to record. Details:
[operations guide, section 8](../operations.md#8-runners).

**UI mockups (1.52).** The **ออกแบบหน้าจอ (UI mockup)** preset (DEV, SA and PM of a project, and workflow steps) hands
back screenshots, a prototype zip, a video and a design note. It runs on runners 1.52+ whose owner declared the
`browser` tool tag and Docker or Podman (since 1.99.0 the runner tests the engine and turns the tag on itself:
`yoda-runner tools`; on a Mac or a Linux server, rootless engines and arm64 included): the runner renders the pages in its
checks sandbox (`verifySandbox`, `verifyMemory`, `verifyCpus`) from the `mockupImage` image (default
`mcr.microsoft.com/playwright:v1.49.1-noble`, pinned by digest), with the network only to install Playwright (`verifyInstallNetwork`)
and never while rendering. A revision round (*แก้ตามคอมเมนต์*) goes to the runner of the earlier round first, for the
runner-affinity window (**Runners → settings**), which keeps that folder and agent session for 7 days.

### Why an agent task waits (1.99)

A runner task that waits in the queue says why on its card, in the team's language, the way a runner's claim would
decide it: *no online runner has the browser tool ("ออกแบบหน้าจอ" needs it)*, *the online runners are older than
1.52.0*, or, with several runners, the reason of the one closest to taking it (a busy runner before one without a
tool, before one whose owner is not in the project) and a link to the rest in the runner queue. Under it is what to do
and, when it is a command on the runner machine, the command (`yoda-runner tools enable browser`,
`yoda-runner upgrade`, `yoda-runner setup` for a missing repository). Nothing shows while some runner may take it.

Since 1.117.20 the background service adds a newly linked repository by itself within about 5 minutes, so a missing
repository usually solves itself. When it stays, the runner is older, its owner turned that off (`autoRepos`,
`autoReposOff`) or cannot see the project, or the service is not running. An admin's runner picks up the repositories of
every active, AI-enabled project; its owner can limit that with the same settings
([install guide](install.md#install-a-runner)).

Since 1.117.16 a runner that runs as the background service on a staff machine updates itself when it is idle, so
**Update available** on the Runners page usually goes away within a few hours of a release. When it stays, the runner is
older than 1.117.16 (run `yoda-runner upgrade` on it once), always busy, or its owner turned automatic updates off;
`yoda-runner doctor` on the machine says which. See [Upgrade a runner](install.md#upgrade-a-runner).

Since 1.124.0 an infra runner updates itself too, and the Runners page shows below its version whether that is on, when it
last checked and how it went. **Update available** on it shows the command for that machine: `sudo yoda-runner-infra update`,
or, on an infra runner installed before 1.124.0 (*Auto-update not set up*), the installer to run there once:
`curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh`. Run that when no server
operation runs; it asks whether the runner may update itself from then on. *The runner stayed busy* means that a check
waited 3 hours without a free moment: nothing was interrupted, and the next check tries again. *Its timer is stopped* or *no
check for over a day*: run `sudo yoda-runner-infra auto-update on` there and look at `sudo yoda-runner-infra doctor`. Run the
installer and other `sudo` work for an infra runner from an account that runs no AI agent. `sudo yoda-runner-infra` on
the machine is the runner's menu.

The AI's draft of a code review needs a runner from 1.122.2 on that has every repository of the merge requests, with an
account that can read them. An older runner still does the other tasks, but a code review is never given to it. Without a
fitting runner the project's deep AI model reads the diff; without that model the task's card says what is missing.


Since 1.30.0 **AI** has a **template library** (แม่แบบไฟล์ของแผนก): upload a file once with a name, a key and a
description (Markdown, HTML, SVG, Mermaid, CSV, PDF, Word, PowerPoint or Excel, up to 20 MB). A workflow step
(`"fileTemplate": "<key>"` in the workflow template) or an agent preset (**File template**) that names it gives the
runner a copy in `in/templates/` to fill, keeping its layout. PMs keep their project's own in **Members &
settings**; a project template with the same key wins. Editing keeps the key; a new file makes a new version.
**Do not send to AI** keeps a template from runners (a step naming it runs without it).
Steps with files need runners 1.30.0 or later: [operations guide, section 8](../operations.md#8-runners).

### Runner code changes

Since 1.27.0 agent tasks may change code, but only in repositories a PM lists in the project's **Settings →
AI & budget → Runner code changes** (none by default). Such a task (the **Write tests** preset) pushes a
`yoda/agent-…` branch and opens a merge request; nothing is merged by Yoda. A DEV or PM of the project starts or
approves each one; the assistant, schedules and workflow steps cannot. On **Runners**, give the *Agent tasks that
change code* capability only to runners whose owner set `"agentWrite": true` in the runner config and that may
push to those repositories; a runner takes write tasks only from projects where its owner is a DEV or PM. **Before
allowing a repository, protect its branches on the code host** (default and release branches: maintainers only;
runner accounts: `yoda/*` branches only): the commands a task runs (its tests) run on the runner's machine, and
only the code host can stop them pushing elsewhere. Details: [operations guide, section 8](../operations.md#8-runners)
and [install guide, A runner that changes code](install.md#a-runner-that-changes-code-1270).

### Follow-ups on the same runner (1.44)

**Runners → settings** (admins) has two settings for code follow-ups:

- **Follow-ups stay with their runner** (minutes, default 10, 0 turns it off): a follow-up on a code task (review
  comments a member sent, a change request, a failed pipeline, an answer to the AI's question) is offered only to
  the runner that holds its agent session for this long, while that runner could take it now: online (seen in the
  last 2 minutes), unattended, with the *code-change* capability, its owner still a member of the project, a free
  slot, within its working hours and not paused. Otherwise any runner may take it at once.
  That runner resumes the same Claude Code session in the worktree it kept. Afterwards, or when it is offline, any
  runner takes it with a digest of the last session. Runners before 1.44.0 never keep sessions and are not waited for.
- **AI fixes failed pipelines** (on by default): a failed pipeline on an item's open merge request sends the code
  task back to the AI with the failed jobs' log tails (redacted), once per pipeline and at most twice per item per
  day (Bangkok time). It needs a project that allows AI and a code task the AI does. For a sensitive defect the logs
  are not read or sent; the AI gets only the failure.

Merge request comments are stored for each item but reach the AI only when a DEV, PM or the reviewer sends them
([staff guide](staff.md#review-comments-and-follow-ups-144)). Each runner keeps worktrees for follow-ups (up to 10 GB
by default, `keepWorktreesGb` in the runner config; [development guide](../development.md#runners)).

### Streams and releases (1.45)

Streams and releases are per project and need no setup ([staff guide](staff.md#streams-and-releases-145)). What an
admin checks:

- **The code host token can write.** Yoda now merges, updates branches, creates `stream/<key>` and `release/x.y`
  branches, tags and creates host releases when a person confirms it. A GitLab connection needs the `api` scope with
  **Developer** access, no more: never give Yoda's bot Maintainer to get past a protected branch or tag. Where the
  default or release branch is protected for Maintainers, a person merges or tags on the host (mark the item *done on
  the host*; record the tag by hand) and the host's own rules hold the line. Yoda merges only the commits a PM
  confirmed (the host's sha-pinned merge) and tags the exact commit of the release's last merge. A GitHub App asks for
  `contents: write` only on these calls, for one repository at a time (the Yoda App manifest already grants it; an
  App made by hand needs **Contents: Read and write**). A GitHub token needs **Contents** and **Pull requests** write.
  Without it the action stops with *the code host refused* and nothing else changes.
- **Cancelled work is cleaned up on the code host** (1.110). When a work item or a phase is cancelled, Yoda closes the
  open merge requests (pull requests) it opened itself (a person's merge request linked to the item is left open) and
  deletes the `yoda/…` branches it made for that work, with the same token or App permissions as above (GitLab `api`
  and Developer; GitHub **Contents** and **Pull requests** write). A branch is
  deleted only when Yoda recorded making it (a runner's push created it, since 1.110) and it is still at the commit
  Yoda last pushed; protected, default, imported and otherwise used branches are never deleted. The work item's timeline
  records each close, deletion and kept branch with the reason. Before deleting, Yoda asks the host for open merge
  requests from or into the branch (also ones Yoda never heard of) and keeps the branch if there are any. A host that
  cannot be reached is retried by the `work-cleanup` job and the hourly `work-cleanup-sweep` (least recently tried
  first) for two weeks; then the item's timeline records `work_item.cleanup_abandoned` and nothing more is tried. An
  "update from main" on GitLab moves the recorded commit to the merge commit GitLab reports; on GitHub the update runs
  in the background, so a branch updated from main there is kept as *moved* when its work is cancelled. Runners from
  1.110 report the commit they push and ask core before every push (not only to imported branches), so a run stopped
  by the cancel pushes nothing more; an older runner's branches are never recorded and so are kept.
- **Production gate for release merges.** Before Yoda merges into a production-bound branch (the branch a
  repository's production readiness check names, or the default branch of a production workflow such as bug-fix)
  the readiness check (**Infrastructure → production readiness**, phase D) must have passed for that branch, and two
  people must stand behind the merge: the code reviewer and the PM confirming. Run the check per repository before
  the first release.
- **Release branches.** A project's **Settings → General** has **ตัดสาขา release/x.y ตอนล็อกรุ่น** (off: trunk-based, every
  release ships from the default branch). A PM sets it.
- **Runners 1.45 for stream branches.** Items in a stream that uses its own branch are offered only to runners 1.45.0
  or later; an older runner never sees them. Trunk-based items run on any runner.
- **Branch health** is refreshed from webhooks and by a nightly sweep (04:45, `code-mr-health-sweep`); without
  webhooks it is at most a day old. Since 1.79.2 a sweep every 10 minutes (`code-mr-pipeline-sweep`) also reads the
  head pipeline of work items' open merge requests whose pipeline is not known or not settled.
  Since 1.128.5 the same sweep also asks whether a merge request that something waits for has merged or closed, so work
  goes on without webhooks: about every 10 minutes while it holds the next phase (hourly after a day, every 6 hours after
  a week), hourly for other work in progress (every 6 hours after a day), at most 200 a run.

### Conflict resolution and release trains (1.46)

Both need no setup beyond the runners ([staff guide](staff.md#conflict-resolution-and-release-trains-146)). What an
admin checks:

- **Runners 1.46 with agent write.** *ให้ AI แก้ conflict* is offered only to runners 1.46.0 or later whose config
  has `agentWrite` on, as for infrastructure tasks, and only for a repository on the project's agent-write list
  (**Settings → AI & budget → Runner code changes**), like any write task. The runner needs git 2.38 or later (`git merge-tree --write-tree`) to
  compute the resolution delta; without it the page falls back to the host's compare and the review never carries. The agent merges the target into a copy of the item's branch
  (`yoda/<id>-resolve-<n>`), resolves the conflicted files and opens a merge request into the item's branch, never
  into `main`. A repository whose git config defines a custom merge driver is refused.
- **Sandboxed checks.** A person can confirm a resolution only when the repository's dev-profile checks passed in a
  sandbox at the commit shown. Set `verify` and `verifySandbox` (container) on those runners; host checks count
  only when **Admin → Runners** allows unsandboxed checks. Without either the resolution stays *needs a person*.
- **Who confirms.** Not the person who wrote the item's code, nor the requester on a policy workflow, nor whoever
  asked for the latest checks, pushed an edit to the resolve branch (matched by the commits' author and committer
  emails to people's emails; an unmatched commit blocks confirm) or owns a runner that made or checked it; into a production-bound branch only a PM or stream lead, and only after the
  production readiness check passed. The confirmation is bound to both branches' commits and expires after an
  hour; Yoda merges the resolution's merge request pinned to that commit with the same host token as release
  merges (Developer, `contents: write`).
- **Release trains** are set by PMs (or a stream lead for their stream) on the **รุ่น** tab. The
  `release-train-tick` job runs every 15 minutes; a train never merges or tags by itself.

### Importing a branch or merge request (1.47)

DEVs and PMs import work started outside Yoda into a work item ([staff guide](staff.md#importing-a-branch-or-merge-request-147)).
What an admin checks:

- **Runners 1.47.** Code tasks of an item with an imported branch are offered only to runners 1.47.0 or later; an
  older runner never sees them. The runner pushes to the imported branch only when its repository is on the project's
  agent-write list (**Settings → AI & budget → Runner code changes**); otherwise the import still tracks the branch and its request, and people push.
- **The host token reads more.** The preview reads the merge/pull request, its notes or reviews, the branch (with its
  protection) and the compare against the target, with the project's existing code-host connection; nothing is
  written to the host by an import or an unlink.
- **Guards.** Only repositories linked to the project; never a fork, the default, a protected, a `release/` or a
  `stream/` branch, a merged or closed request, or a branch another item has, in this project or any other linking the
  same repository (one imported branch per item and per code-host repository branch, enforced by the database).
  Before each push the runner asks core whether the run is live, the branch still imported and the repository still
  on the agent-write list, then reads the branch on the server: when someone pushed after it fetched, it pushes
  nothing and asks a person (`code.push_held` on the timeline). It never force-pushes. Unlinking releases a run under
  way.
- **Required approvals.** Starting an import past a required review or approval not yet done needs a PM of the
  project or an admin and a reason; the timeline records each one as waived (`work_item.approval_waived`), and the
  merge gate counts it as waived, never done. Policy floors are never passed.
- **Writers, not names.** The branch's writers are matched to people by commit email or code-host login: a person's
  email in Yoda (from Keycloak) and their username should match their code-host account for the independence rule to
  recognise them. A writer nobody matches is flagged on the Code card, and the importer then counts as a writer.
- **Audit.** `code.branch_imported` and `code.branch_unlinked` events record who, which branch and request, its head
  and its writers.

### Images in the chat

The secretary sends images people attach in the chat to its model (the *Fast jobs* role) when the provider's chat
models read images: Anthropic, OpenAI, OpenRouter and Gemini. For self-hosted servers (Ollama, vLLM) and other
types it cannot know, it names the images instead, and the chat says so under the thumbnails; if a model refuses
images, the turn is retried once without them. At most four images (5 MB each) go with one message; documents go
as their extracted text. Files marked "do not send to AI" and "do not send to AI" projects never reach the model.

### AI error log

**Admin → AI → AI error log** (`/admin/ai-errors`, since 1.40) lists AI calls that failed or were refused, newest
first: when, the feature that called (team chat, the assistant, intake, adaptive steps, a discussion brief,
drafting, knowledge indexing, web search, …), the project, provider and model, the error class (timeout, rate
limited, overloaded, key or permission invalid, network, provider error, budget exhausted, "do not send to AI",
tool error, …), the provider's one-line message, the latency and the **request id**. Filter by feature and class,
or search the message, model, project or a request id. Keys, tokens, URL credentials and long opaque strings are
redacted from the message, and nothing sent to the AI is stored. Entries are kept 30 days (the nightly sweep
removes older ones). When the assistant cannot answer in a chat, admins see **ดูบันทึกข้อผิดพลาด** under the
message, which opens its entry; other people see only the reason category.

Since 1.50.1 the log also holds unexpected server errors (feature **ข้อผิดพลาดของเซิร์ฟเวอร์ (API)**, class
`internal`): the route (`GET /tasks/:id`) and the error's one-line message, under the request id the server
answered with. When a page or one of its panels fails with a server error, admins see that **รหัสคำขอ** (request id)
in the error box, linked to its entry here; other people see only "try again".

![The AI error log](../images/admin-ai-errors.webp)

### The assistant's thinking and multi-step work (1.41)

For a non-trivial question the secretary plans, works through several tool steps, checks what it found and then
answers; people watch its progress in the chat. Three settings bound it:

- **Per provider: the most reasoning allowed** (*System settings → AI*, each provider's editor, **การคิดก่อนตอบ
  (reasoning) สูงสุด**): off, low, medium or high (default high, that is no extra cap). It applies to Anthropic
  (extended or adaptive thinking with a thinking budget, Claude 3.7 Sonnet and Claude 4 or later) and OpenAI
  (reasoning effort, o-series and GPT-5 or later, through the Responses API with nothing stored at OpenAI and a
  reasoning summary). Other provider types and older models ignore it: Yoda never sends them reasoning parameters.
- **Department limits** (*System settings → AI*, card **ผู้ช่วย: การคิดและทำงานหลายขั้น**): the most tool steps
  (1-60, default 30), seconds (20-420, default 240) and tokens (20,000-2,000,000, default 200,000: input plus output
  of every step, the cost ceiling of one answer) per reply, and the reasoning level the secretary asks for (default
  medium; never above the provider's setting). Seven minutes is the most: with the 90-second hard stop and time to
  post the reply, a reply always ends inside the job queue's 10 minutes.
- **Project limits** (project → **Settings → AI & budget**, its PM or an admin): lower values for one project; empty uses the
  department's. Values above the department's are refused.

![The assistant's limits card in System settings → AI](../images/admin-chat-agent.webp)

Before each step the secretary checks the limits against the next step's estimated size (the last step's tokens and
cost, since each step resends the conversation): the step limit, the time limit, the token limit, and the project's
or department's remaining AI budget, read again from the AI call log and less what other replies running at the
same time have spent so far. When one would be passed, the last step runs with tools off and the secretary answers
with what it has, says it is incomplete and lists what is left. Earlier tool results are trimmed in later steps, so
a long run does not resend them in full. A reply still running 90 seconds past its time limit is stopped; the
person gets what is left from the plan instead of an error. Changes the run had prepared (notes, proposals) are
applied only with the model's final answer, never after a stop or a failed last step.

Every reply's model steps, wall-clock time and stop reason are kept on its `ai_calls` row (`steps`, `duration_ms`,
`stop_reason`), next to its tokens and cost. A reply that ends without its answer (the hard stop, a failed last
step, a provider error mid-run) also has an entry in the **AI error log** with its steps and stop reason. Since
1.117.22 a reply goes on when the person leaves the conversation or closes the portal, within the limits above and the
AI budget; only **Stop**, taking the prompt back, or those limits end it early.

## Notification channels: email, LINE, Telegram

**System settings → Notification channels** has one card per channel. Turn a channel on with its switch once its
test passes; people then link their own accounts in their notification settings.

![Email, LINE and Telegram settings](../images/admin-settings-channels.webp)

- **Email (SMTP)**: server, port, TLS, user, password and sender. **Test connection**, then **Send a test email to
  me**.
- **LINE Official Account**: the channel access token and channel secret from LINE Developers, and the add-friend
  link shown to people when they link. Copy the **Webhook URL** into LINE Developers.
- **Telegram**: the bot token from BotFather (the bot's name fills in by itself), then choose **How messages
  arrive**:
  - **Webhook** (the default): Telegram calls Yoda. It needs a public HTTPS address with a trusted certificate.
    Generate a webhook secret (**Generate**), then **Register webhook** points Telegram at Yoda.
  - **Long polling**: Yoda asks Telegram for new messages itself, over an outbound connection to
    `api.telegram.org`. Use it when Yoda runs on a hospital LAN that Telegram cannot reach, or has no trusted
    certificate. **Switch to long polling** deletes the webhook at Telegram first (Telegram refuses long polling
    while one is set) and Yoda starts polling within seconds; no webhook secret is needed. **Register webhook**
    switches back.

  The card suggests long polling when the public URL is not https or points to an internal address. It shows the
  mode in effect, when the last message arrived, whether polling is running and the poller's last error: a
  *conflict* means a webhook is still set (switch to long polling again) or something else polls the same bot
  (another Yoda or a script with the same token; only one may); a rejected token means the token above is wrong.
  Tick **Drop pending updates** with either button to discard what queued at Telegram meanwhile.
- **LINE has no polling**: LINE only delivers to a webhook, so it always needs a public HTTPS address (or a relay
  that forwards LINE's calls to Yoda). Without one, people cannot link their LINE accounts (the link code arrives
  through the webhook), so on a closed LAN use Telegram with long polling instead.

Step-by-step provider setup is in the [runbook, section 9](../operations.md#9-email-line-and-telegram).

### Chatting with the assistant from LINE and Telegram

The LINE and Telegram cards also have **Chat with the assistant**: linked people can then talk to the AI
secretary there, not only receive notifications. It needs the channel switched on first.

![Chat settings on the LINE card](../images/admin-settings-channel-chat.webp)

- **Who may chat**: staff, requesters, or both. Everyone gets the assistant of their own role, with the same
  permissions as in the web chat; someone outside the chosen group is told to use the web chat.
- **Wait after the last message** and **Longest wait** (seconds): messages sent in a row are answered together,
  once the person pauses or at the latest after the longest wait. LINE shows a loading animation and Telegram
  "typing…" meanwhile.
- Conversations appear in the person's own chats on the web, each message marked LINE or Telegram, with any
  images, files or voice messages listed and downloadable. Messages go to the person's current conversation;
  `/new` starts a new one and `/chats` lists recent ones with a button each to switch.
- AI use counts against the department AI budget, as in the web chat. Rate limits and a used-up LINE push quota
  are recorded in the change log.
- Telegram installs set up before this release: press **Register webhook** again so the confirm / dismiss buttons
  work.
- **Project bots (1.72)**: with LINE or Telegram chat on, project managers can bind groups (where the Yoda account
  or bot is a member) to their project from the project's **Project bot** tab. Connecting the project's own LINE
  Official Account or Telegram bot is an **administrator's** job (the PM sees its status): whoever holds an OA's
  channel secret can sign events for any LINE user, so people link to a project OA through that OA only, never
  through their main Yoda link; keep the OA's channel in LINE Developers with Yoda admins only, since anyone who can
  read its channel secret there holds the same power. A Telegram bot is one project's only, and never the main Yoda
  bot (the main bot's token is refused if a project already uses that bot). In a group the
  bot answers as for a shared audience (no tools, no personal or confidential data). Their secrets and tokens are sealed with the master key like the
  other secrets (rotation rewraps them; a reset clears them, to be entered again). Turning LINE or Telegram chat off
  here stops the project accounts of that channel too. A project's own Telegram bot always uses a webhook (Yoda
  registers it), so the portal must be reachable over HTTPS even when the main bot long-polls. See the
  [staff guide](staff.md#project-bots-172).

Details and limits: [runbook, section 9.4](../operations.md#94-chatting-with-the-assistant-from-line-and-telegram).

### Request intake by the AI secretary

New requests in a person's own chat (web, LINE or Telegram, one conversation) go through an intake: the secretary
triages the message, asks one question at a time for the fields the request type needs, shows a summary, and only
the person's **ยืนยันส่ง** (*Confirm and send*) creates anything.

- **What is asked** comes from the workflow templates: each template's `intake` block lists the request types it
  serves and their fields. Since 1.34 every built-in request type has its own workflow: `bug` → bug-fix,
  `small-change` → quick-change, `change` → software-change, `feature` → new-feature, `data` → data-request,
  `access` → access-request, `infra` → infra-change, `document`, `research`, `release`, `incident`. Request types
  are open-ended (lowercase keys), so a department workflow can add its own. A field may be required or optional, have suggested answers, be the urgency (it becomes the work item's
  priority once confirmed) or be satisfied by attached files. At most six questions per request.
- **Who decides intake**: per project, *AI intake* in **Settings → General** (PM or admin). Only `auto-assign`
  projects can let the AI complete intake (on by default there); `propose` projects always leave it to the PM, with
  the summary pre-filled. Even when allowed, high or urgent requests, incomplete summaries and summaries the AI is
  unsure of go to the PM, and the usual guard rails apply when the work item moves on.
- **Which projects**: the secretary matches the system the person names against every active project's name,
  other names (aliases, set by a PM in **Settings → General**) and linked repository paths (directory
  information only), asks with buttons when several match, and asks or offers to propose a new project when none
  does. Anyone may send a request to any project, member or not: it goes to that project's PM (a non-member's is
  never auto-accepted). A new project is only **proposed** in the chat; an administrator accepts it from the to-do
  list and becomes its PM (never the person who proposed it). "Do not send to AI" projects are left out of the
  directory: never matched, offered or set as a conversation's focus. An alias equal to another project's name or
  alias (ignoring case, spaces and `-_.`) is refused.
- **Several conversations**: each person may keep several own conversations (new, rename, pin, archive, search),
  with an AI title and a rolling AI summary of older messages (*สรุปก่อนหน้า*), which a request carries in its description
  only when it goes to the conversation's focus project, the person can see that project and it is not "do not
  send to AI". No title or summary is made while the conversation's focus project is
  "do not send to AI".
- **Reading code**: in a staff member's own conversation the secretary can list, read and search the linked
  GitLab / GitHub repositories of projects that person can see, read-only, through the existing code host
  connections (no runner). Limits: 12 reads per answer, files up to 256 KB, 200 lines and 16,000 characters per
  read. Files that look like secrets (`.env`, keys, certificates, credential files, `secrets/` folders) are refused,
  secrets in content are masked, "do not send to AI" projects are refused, the content is fenced as untrusted data,
  and every read is recorded (table `chat_repo_reads`: person, project, repository, path or query, size, outcome,
  masked count). Deeper work goes to an agent task, whose result is posted back into the conversation.
- **What is not asked**: what Yoda already knows. For staff, the secretary, the AI drafts and runners get a short
  *project context*: the linked repositories (address, default branch, connection), members and roles, who
  approves and verifies in each workflow, how knowledge is stored and verified, the project mode and AI intake, and
  the runners that can read the code. Defaults (level of detail, no deadline unless urgent) are stated as
  assumptions the person can change. Access, tokens and tooling are never asked: when something is missing
  (no runner for the repositories, a connection off or failing its test, a workflow role nobody holds) the AI
  notes it for an administrator instead. Requesters never see this context.
- **Safety**: the AI budget, "do not send to AI" and the requester / staff scope are as for the rest of the chat.
  The person's answers are quoted verbatim in the summary and the work item description; the secretary cannot
  confirm, set priority or assign anyone, and text in messages or files is treated as data, not instructions.

### Request labels and duplicates (1.111)

**Admin** → **Request labels** holds the department's request labels (Thai and English name, colour; archived, not
deleted, so old requests keep them) and the duplicate search's thresholds: from **Likely the same** (default 0.88) a
pair is shown as a possible duplicate, from **Similar from** (default 0.78) as similar. Both run from 0.5 to 1, and
*similar* cannot be above *likely the same*.

- **Embeddings.** New requests are embedded when they arrive, work items every 30 minutes (job `work-item-embed`),
  with the department's embedding model and against the AI budget. Without an embedding model, or when the budget
  refuses, the search falls back to title matching (`pg_trgm`). Projects marked "do not send to AI" are never
  embedded, suggested or compared.
- **The AI check.** The five closest matches are checked by the fast model (*same*, *related* or *different*);
  *different* pairs are not shown.
- **Skip rules.** In auto-assign projects the AI does not take a request on itself when it may be a duplicate
  (`possible_duplicate`), its category is one the PM always reviews (`triage_category`), more work waits in the first
  step than the PM's limit (`triage_capacity`), or the AI budget is above 80 % (`ai_budget`). The PM sets the first
  two limits in **Settings → General** → **Triage rules and labels**.
- **Agreement.** `GET /api/projects/:id/requests/agreement` reports, per suggested field, how often the team kept
  the AI's suggestion over the last 90 days.

### Workflow library and policy floors (1.34)

- **Twelve built-in workflows** are seeded and versioned on start; a work item keeps the version it started on.
  Projects choose which they use and a default per request type (*Settings → General → Project workflows*, PMs and
  admins). Only admins set **clinical system** on a project.
- **Policy floors** are fixed in code and cannot be removed by customization: `clinical` (QC approval held by
  blocking defects), `patient-data` and `access` (an OWNER approval in the first step), `production` (QC and PM
  approvals, or an infrastructure-change gate). Which floors a request needs comes from its type and its words
  (patient identifiers with a data request, a production deploy, administrator access), never from the AI. A
  workflow missing one is refused with `policy_floor`.
- **AI choice**: the secretary and the create dialog ask the `fast` AI role for a workflow with high, medium or low
  confidence. It applies by itself only at high confidence, within the floors, and never lighter than the project
  default; otherwise a PM confirms. "Do not send to AI" projects use the project default. Every suggestion and the
  final choice is recorded (`workflow_choices`) for learning per project.
- **Roles**: OPS (operations) and OWNER (system owner) join PM, BA, SA, DEV and QC. Only admins give the OWNER role
  (each grant and removal is in the settings audit, `project.owner_granted` / `project.owner_removed`). Give it to the
  system owner in projects that hold patient data or grant access; an OWNER approval is refused to the item's
  requester, creator and owner.
- **Incidents** confirmed as such start at once and tell the PMs (`work_item.fast_tracked` on the timeline), with a PM
  review in the restore step; service levels on tasks are checked with the secretary's sweep (every 15 minutes),
  once per task.
- **Learning data**: `workflow_choices` rows of "do not send to AI" projects and of requests needing the patient-data
  or access floor are marked (`no_ai`, `sensitive`) and never read for learning.

### Department workflows and policy (1.36)

- **Workflows** in the rail lists built-in, department and project workflows. Admins clone a built-in one into the
  department or any project, edit department workflows, and publish them; a project's PMs edit that project's own
  (D6). Keys are unique across all scopes and custom ones start with `x-`, so a clone never shadows a built-in one
  and a release always installs its built-in workflows.
- **Department workflow policy** (on the Workflows page, admins only): extra policy floors per request type, on top of
  the ones Yoda ships (those are locked and can only be added to), and built-in workflows the department does not
  use (hidden from every project; work already on them carries on). It warns when no workflow serving a request type
  has the floors set for it.
- Every publish, archive, restore, import, adopted original update, move of open items and policy change is in the
  settings audit (*Change log*, source *workflows*).
- Floor approvals (QC and PM for `production`, the held QC approval for `clinical`) count only after every task that
  changes the system, outside the first step and never optional; the AI never completes one. Checked when publishing
  and when a workflow is chosen for a request.
- Publishing makes a new version; open items stay on theirs unless a PM or admin moves the safe ones (D8). Optional
  steps and tasks are skipped by their rules (`work_item.step_skipped`, a task closed with "Skipped by rule").
- Upgrading runs migration `0051_workflow_editor` (the workflow registry, drafts and the department policy);
  existing workflows are registered as built-in.

### Adaptive steps, learning and the overview (1.37)

- **Adaptive steps** (`step-suggest` job, `fast` AI role): as an item enters a step, the AI may suggest skipping an
  optional step ahead (with no floor approval in it) or adding a library step (security review, data impact check,
  requester preview, documentation: people's tasks and reviews only). Additions apply with a notice to the PMs
  (`work_item.step_added`); a skip is an `adapt_steps` proposal, applied by itself only in auto-assign projects when
  the step's skip rule holds, the item's previous AI skip was not also automatic, and the calibration hold (below) is
  off. Such an automatic skip is checked again when the item reaches the step (the rule must still hold and the hold
  still be off); otherwise the step runs. The timeline records who agreed to the skip (`by: pm` or
  `by: auto-assign`). An AI answer of "no change" is recorded too, so a step entry is never asked twice. Adaptations live on the item
  (`work_items.adaptations`), never in the workflow; the adapted definition is checked to keep every floor before it
  is stored. "Do not send to AI" projects get none.
- **Where an added step runs** (1.117.26) comes from the workflow, not from the step the item was in: the data impact
  check after the design step (else just before development); the security review after development; the requester
  preview, then documentation, after testing and before the release or the closing step. Steps are recognized by what
  they do (a code change, a design workspace, a verify or UAT task, a production deployment) as well as their usual
  keys, so department and project workflows work too; a workflow without one of these phases uses the nearest step
  before the next one, and the last step always stays last. A library step is offered only from the step it follows
  until the next phase. In a workflow whose design step is its first (bug fix, quick change), the data impact check
  is therefore never suggested: suggestions start when an item enters its second step.
- **Items with steps added before 1.117.26** are put in order when core starts (`work_item.steps_reordered` on the
  timeline). An item that had reached an added step too early goes on at the first step it had not been through; the
  early step's open task is closed and opens again in its turn. Finished steps stay finished. A step whose place
  the item had already passed runs right after the step the item is at. Later starts change nothing.
- **Learning stays inside a project** (D13): the workflow suggestion sees up to eight of the project's own corrected
  picks, and the step suggestion up to eight of its own decided step suggestions; rows marked `no_ai` or `sensitive`
  are never read.
- **Calibration**: while more than 10% of a project's `high` picks decided in the last 30 days were corrected (at
  least 10 decided), auto-apply holds and a PM confirms (*ช่วงนี้ทีมแก้ขั้นตอนที่ AI เลือกบ่อย*). The hold covers the
  workflow pick and the AI's automatic step skips (1.37.1).
- Whether an item is sensitive is checked again when its decided step suggestions are read as examples, so an item
  whose text later names patient data or access is left out from then on.
- **Overview** (`GET /workflows/report?projectId=&days=`, admins for all projects, PMs for theirs): cycle and step
  times, skips, corrected picks, switches, SLA breaches, step-suggestion outcomes, unused workflows and steps skipped
  every time. Numbers only, no request text.
- Upgrading runs migration `0052_workflow_adaptive` (`work_items.adaptations`, `step_suggestions`).

## Code hosts (GitLab and GitHub)

**System settings → Code hosts** lists every GitLab Yoda is connected to: the hospital's own, gitlab.com, or two
tokens on one GitLab (one group access token per group). Each connection shows whether it works, its bot user,
how many repositories are linked through it and the last webhook received, with **Test**, **Webhook**, **Edit**,
**Make default**, **Disable** and **Delete** (only once no repository uses it).

**Add GitLab** asks for a name, a short name, the GitLab URL, an access token (scope `api`, role Developer on the
repositories it should reach) and a webhook secret (**Generate** makes one; copy it into GitLab). Tokens and
secrets are stored encrypted and never shown again. The first GitLab, from before 1.9, keeps its URL, token and
webhook secret in the GitLab settings card under the list.

In GitLab, add a webhook on each group (or project) with the connection's **Webhook URL**, its webhook secret as
*Secret token*, and the **Merge request**, **Pipeline**, **Comments**, **Deployment** and **Push** events (push
events, 1.21, mark knowledge that cites a changed file "may be out of date"). Projects link
their repositories on their **Repository** tab: pick the connection, then search, type a path or paste the
repository's URL.

A connection that has linked repositories and has never received a webhook says so on its row (1.128.5). Yoda then finds
merges only by asking the host, which is later than a webhook, and comments and deployments do not arrive at all.

**GitHub** (1.14): **Add code host → GitHub App** creates an App on GitHub for an organisation (you confirm on
GitHub, then **Install the App** and choose its repositories; one App can be installed on several organisations),
and **GitHub token** takes a personal access token for a personal account (then add a webhook on the repository
or organisation, as the connection's **Webhook** panel lists). Details: [runbook, section 7](../operations.md#7-gitlab-and-github-integration-code-hosts).

## Yoda Tester (browser extension)

Yoda Tester lets staff report a defect from the page they test, with a screenshot or short video and the
browser's logs. The runbook ([operations section 7a](../operations.md#7a-yoda-tester-browser-extension)) has
the details; in the portal:

- **System settings → Yoda Tester** turns it on or off, sets token lifetimes, the longest video and how long
  files are kept. **Allowed extension IDs** adds IDs besides the official one (for example a copy built
  locally); removing an ID disconnects its browsers at once. **Chrome Web Store page** and **Edge Add-ons page**
  hold the extension's store listings ([docs/store](../store/README.md)): the **Yoda Tester** page then shows **Install Yoda
  Reporter** (one click from the store) instead of the zip steps, and the store copy, which has its own ID, may
  connect.
- **System → Connected browsers** lists everyone's connected browsers. Revoke one when a computer is lost, or
  **Revoke all** (type REVOKE) if you suspect tokens leaked; everyone then connects again.
- Each project's PM sets **App URLs** (project → App URLs): where the project's application runs, so the
  extension picks the project by itself, and which sites are production (no video there, logs off by default).
  GitLab environments of linked repos count too; add **Deployment events** to the GitLab webhook.
- The PM may also set the project's **Test environment** (project → App URLs): the shared address its CI
  deploys to for testers. Yoda tracks the GitLab environment or GitHub deployment at that address and opens testing
  once a work item's merged changes are deployed there ([staff guide](staff.md#test-environments)). GitHub repos
  need the **Deployment statuses** webhook event.
- Nothing is masked automatically: testers use mosaic, blur or redact in the extension. Since 1.30.0 media and logs
  may go to AI (logs redacted), except from a production site or a sensitive report, or when a file or the
  project is "do not send to AI". Yoda treats a page as production when the tester says so **or** it matches a
  project's application URL marked production (or a production-tier environment), so mark production URLs before
  upgrading. Testers must use mock data: names of patients cannot be detected.

## Runners

**System settings → Runners** holds the runner lease time, **how long a run waits for its runner** (24 hours by
default: a run whose runner went offline, asleep or restarted is kept for that runner and continued when it is
back; 0 turns it off), the switch for core's MCP endpoint (which runners
use; needs a restart), and **Core URL for runners** (`RUNNER_CORE_URL`): the address a runner is handed when it pairs.
Leave it empty when runners reach core through the portal (`https://<portal>/api/mcp`); set it when runners use a
separate core address (e.g. a proxy site serving only `/mcp`, [runbook, section 8](../operations.md#8-runners)).

![Runner settings](../images/admin-settings-runners.webp)

On the **Runners** page admins also see **All runners**, can add server runners for a chosen staff owner, and
can pause or revoke any runner. **Add runner** shows a one-time pairing code (15 minutes, once) and the command
that installs and pairs the runner on the machine; turn on **Show the token instead of a pairing code** only for
a runner configured by hand (the server runner container). **Pair a machine…** on an existing runner makes a new
code: redeeming it replaces the runner's token, so use it for a replaced machine or a lost token. The admin section **Runner settings (admin)** there has **Pause all runners**
(no runner claims new tasks), **Allow personal subscriptions unattended**: turn it on only after checking the provider's current terms,
and **Allow runners to check code without a sandbox** (1.42, off): a runner's checks (install, tests) run the code
an agent wrote, normally in a throwaway container with none of the machine's files or logins; with this on, runners
whose owner set `"verifySandbox": "none"` run them directly on their machine, where that code could read the owner's
files and credentials. Turn it on only when those runners' machines are set aside for runner work. Since 1.70 the
same switch also lets the agent of a code run build and test the repository itself on those same machines (the
runners with `"verifySandbox": "none"`; `./mvnw`, `mvn`, the package manager's test, …; runner setting
`codeBuildTools`, default `auto`), with no SSH agent, tokens or other secrets in its environment. Runners that check
code in a container are not affected. While it is off, such a run's result says which commands were refused and how
to allow them, and a runner's owner can still choose `"codeBuildTools": "on"` for their own machine.
Since 1.79 an agent on any runner may also run the repository's own checks through `yoda-check` (install, typecheck,
lint, test). The commands are fixed from the dev profile or the default branch's build files, and they run where that
runner's checks run: in the sandbox container for most runners, and on the machine only where this switch and
`"verifySandbox": "none"` already allow it. `"codeBuildTools": "off"` turns `yoda-check` off. See
[repository order and merge request watch](../design/repo-order-and-mr-watch.md).
Since 1.117 a runner's coding agent is Claude Code, Codex or OpenCode (the runner's owner picks it in
`yoda-runner setup`, and can switch it later with `yoda-runner agent` or the `yoda-runner tui` menu); all three
work every kind of runner task under the same rules, approvals and agent baseline,
with the few differences listed in [coding agents parity](../design/coding-agents-parity.md) (no cost figure for
Codex, Claude Code's auto mode only for Claude Code).
Since 1.80 a runner's coding agent runs with Yoda's settings, not its owner's Claude Code settings or hooks, and asks
before running anything beyond git and reading in its own worktree. Yoda's AI answers low-risk requests. The rest
come to the project's PMs, the item's lead and the runner's owner as a notification, and are answered on the task
page under **คำสั่งที่ AI ขอรัน** (*Commands the AI asked to run*): approve once, always for this project, or
refuse. The network, secrets, containers, installs and publishing are always approved one at a time. A PM can take
an "always" approval back on the same panel. See [runner supervised approvals](../design/runner-supervised-approvals.md).
Since 1.83 every runner's agent gets the same **agent baseline** (*ชุดตั้งค่าเอเจนต์*, **Admin → Agent baseline**):
organisation instructions, skills, agents and plugins that Yoda keeps and publishes in revisions. **Start from the
recommended set** fetches the Nuxt, Vue, Vitest and Vuetify skills, superpowers, frontend-design and the language
server plugins from GitHub, each pinned to a commit and cleaned (no hooks, MCP servers or frontmatter that
pre-approves tools). Nothing changes on runners until you **Publish**; **History** republishes an earlier revision.
The baseline reaches Codex and OpenCode too: instructions and shared memory, skills and agents in each agent's own
format. **Import from a runner's machine** lists a runner's own Claude Code setup (names, descriptions, sources and sizes only) when its owner allowed it:
on that machine, `yoda-runner baseline allow on` (runner 1.117.33 or later; it restarts the runner's service), or
**Setup scan** in `yoda-runner tui`. On an older runner, set `"allowSetupScan": true` in
`~/.config/yoda-runner/config.json` and run `yoda-runner service restart`. The page shows these steps, and shows them
again, with a button to scan again, when a runner refuses. `yoda-runner baseline scan` lists the setup on the machine itself and
sends nothing. In an import, picked skills from GitHub are fetched by core, picked local text is uploaded through the
secret and personal-data filter, and memory notes become drafts; imported items land switched off until you read
them and switch them on. Fetching from GitHub, re-pinning (check what changes first, then pin that commit), the
recommended set and a scan's picks ask you to sign in again if your sign-in is older than 10 minutes. **Shared memory** lists the notes runner agents shared
with `write_knowledge` (department-wide ones for you, project ones for the project's PMs): nothing reaches other
runs until a person confirms it. A project's PMs edit the project's own instructions and switch organisation items
off on the project's **Agent baseline** tab. Each run's timeline shows the revision it worked with. See
[a central agent setup](../design/runner-agent-baseline.md).
Installing a runner (`install-runner.sh`, `yoda-runner setup`, `doctor`, the background service): [development
guide, Runners](../development.md#runners).

The **Runner queue** (`/runner-queue`, since 1.40) shows admins every waiting and running runner task, why each
waits (worked out with the claim's own rules: capabilities, the repository keys a runner last polled with, versions,
approval, budgets, pauses, working hours, capacity) and every runner's version, capabilities and last poll. Core
records what a runner asks for on each poll (at most once a minute unless it changes), so reasons that depend on a
runner's repositories or tools appear after its first poll on 1.40.

Admins can **Edit** any runner (since 1.41.1): name, capabilities, mode and maximum concurrency, with the same
rules as on create (an infra runner keeps *infra*; no other runner gets the infra capabilities). Every create, edit
and revoke is recorded in the runner's change history (`GET /runners/:id/changes`) with who changed which field.

## Infrastructure sources

**Infrastructure → Infrastructure sources** (`/infra/sources`) lists where asset facts come from, each with its
last run, counts and error. **Add a source**: a compose file in a linked repository or the repositories'
environments (core reads them itself), or Proxmox, the infra-control-panel, DNS or TLS (read by an **infra runner**:
a runner of kind *Infra runner* added on the Runners page). Pick the project the assets it finds belong to (empty:
only admins see them until someone adopts them), how often it runs, and for runner sources the runner and the
**name** of the credential in that runner's config, never the credential itself (a secret-looking setting is
refused). The runner sends a credential only over HTTPS to the hosts its config lists for it, so a new address needs
the runner's config changed too. DNS and TLS sources check the names or addresses you list; **When none are listed,
use this project's records** (off by default) checks the DNS records, certificates and HTTPS endpoints of the
source's project instead, never other projects'. **Collect again** runs it at the next poll. Deleting a source keeps its assets as hand-entered ones.

New things a collector finds show as **ไม่มีที่มา** (unmanaged) in `/infra?drift=unmanaged` and notify the admins:
adopt them (the asset's page, **รับเป็นของโครงการ**) or retire them. Setting up the infra runner, its credentials
and the Proxmox token: [runbook, section 8b](../operations.md#8b-infrastructure-assets-1280).

### Server credential vault

From 1.101.0 Yoda's infra runners can reach servers over SSH, read only for now
([runbook, section 8l](../operations.md#8l-server-operations-over-ssh-11010)). **Infrastructure → คลังกุญแจเซิร์ฟเวอร์**
(`/infra/vault`):

- **Setting up an infra runner (1.114.0):** **Runners → Add runner**, an **Infra** runner with **Server operations
  over SSH** (or a task runner with **Also server operations over SSH on this machine**), then the one-liner on a
  Linux machine in the servers' network ([install guide](install.md#server-operations-over-ssh-11140)). Your pairing
  code confirms the runner's sealing key, and the runner joins the site you picked or a new site named after its
  network, with its address for `from=`: no site to create and no fingerprint to type. Keys confirmed this way show
  "confirmed by the pairing code". Only an admin's code confirms a key. The companion runner of a task runner's code
  is owned by you (not the task runner's owner) and gets **infra-apply** only when you switch on **It may also run
  approved changes** for that code. Only admins add or remove the infra abilities of any runner. **Pair again**
  cancels a code that was seen, its infra half included.
- **Adding a server (1.120.0):** **Infrastructure → Add server** (admins and infra operators) is one short form:
  site, address and port, an account that may sudo and its password, and the owner project (the rest under **More
  options**). A runner of the site reads the host key and the login methods, trusts the key on first contact and pins
  it before any password is used (patient-data servers need one *trust this server* click), creates `yoda-ops` with the
  site key limited by `from=`, checks its own work and shows the result. A failure keeps the form for a retry. A
  server that takes keys only gets one command to run. Retired servers can be restored or deleted for good, and
  `yoda-ops` removed from them. See [Adding a server](infra-add-server.md) ([ภาษาไทย](infra-add-server.th.md)),
  including [what first-contact trust does not protect against](infra-add-server.md#what-first-contact-trust-does-not-protect-against).
- **ไซต์และรันเนอร์**: rename the sites and check their addresses here. The manual path stays: create a site per
  server room or network and confirm each infra runner's sealing key there by typing the fingerprint the runner logs
  at start, read on the runner machine itself (Yoda does not show a pending key's fingerprint). The runner also needs **Server operations over SSH** (`infra-ssh`) on the Runners page,
  `"ssh": true` in its config, its own OS user or machine, and, with several runners in a site, the other runners as
  its peers. Since 1.116.0 a second runner joins with the **peer invite**: make its pairing code with the site picked,
  run `sudo yoda-runner-infra ssh invite` on a runner already in the site, and paste the invite when the installer of
  the new one asks (or `sudo yoda-runner-infra ssh join` later, pasting it when asked; never on a command line). Each runner key shows the site's runners it does
  not seal to yet. **Remove key** deletes what was sealed to that runner and lists the credentials to rotate; the
  site's other runners drop it from their peers by themselves (runners older than 1.116.0: delete it from
  `infra.sshPeers` by hand). The first
  time your browser seals for a site, compare each runner fingerprint it shows with that runner's log.
- **กุญแจและรหัสผ่าน**: **สร้างกุญแจใหม่** (recommended: the runner makes the key, nobody holds it; install the
  `authorized_keys` line it shows) or **นำเข้า** (sealed in your browser before it is sent). Nobody can view a value
  afterwards, admins included: replace, re-seal or revoke instead. Admins can let others manage the vault with
  **Infra operator** on Admin → People.
- **Passwords go to named hosts only.** An imported password or sudo password is sealed for no host. After attaching
  it to hosts and confirming their host keys, open the credential and use **อนุญาตเครื่อง**: tick each host and type
  the password again. Nothing is ticked for you, because the list (address, port, user, fingerprint) comes from Yoda's
  server: check the address and compare the fingerprint with the server itself (`ssh-keygen -lf
  /etc/ssh/ssh_host_ed25519_key.pub` on its console) before ticking, above all when a host asks to be authorized again
  after a change. A host new to your browser, or changed since you last sealed, is marked and needs your explicit
  check. Runners refuse to send a password anywhere else. Unticking a host does not withdraw it for certain: change
  the password on the servers and replace it. Prefer generated keys: a password still reaches whoever is root on the
  hosts it is for, and a server taken over at the time you authorize could get it as the runbook (section 8l)
  describes.
- **On a server's page**, only admins and infra operators attach a credential or set scope tags, confirm a host key
  that changed, and confirm the key of a host that logs in with a password. The host's OPS members may set its
  address; doing so takes its credential off until you attach it again.
- **บันทึกการใช้งาน**: every vault, host key and run action, with a CSV export for change records.

### Server plans and runs

From 1.103.0 the assistant can change servers through a plan people approve, production and shared servers too
from 1.107.0 ([runbook, section 8l](../operations.md#8l-server-operations-over-ssh-11010)). Update the infra runners
to 1.107.0 first (1.103.1 still runs plans without the phase 3 steps). In the chat, ask for the change ("update the packages on the dev servers of project X"); the assistant finds
the servers, reads fresh facts and proposes a plan card with the steps, their risk and a dry run of every server.
From 1.125.0 **ขอเปลี่ยนแปลง** on a server's page starts the same thing: it sends the request to the person's own chat, and
says first who can approve and which maintenance window comes next.

- **Have enough approvers.** Production, shared and patient-data servers, and the first run on any server, need two people
  other than the requester. With one administrator and no OPS, PM or DEV on the project, such a plan cannot be approved: add
  people to the project first. The request dialog and the plan name who is missing.
- **Only one admin?** From 1.126.0 **System settings → ความปลอดภัย** has *One admin approves server plans alone*, off by default.
  While it is on, an admin may approve a server plan they asked for: they open it with its dry-run log, tick what it touches,
  tick each command, SSH, firewall and code step as read, write a reason and have signed in within the last 10 minutes.
  Nobody else checks then, the same admin can also start it outside the maintenance window, and one stolen admin account is enough
  to change the servers. Leave it off when two people can approve, and turn on two-step sign-in for the admin. Two people still
  approve for servers with patient data (or with a marked asset on them), formatting a disk, archive storage on production or
  shared servers, and production changes as code. The plan, the run and the audit log say *approved alone*, and every admin is told
  each time and when the setting changes. Turning it off ends such approvals for good
  ([details](../operations.md#production-shared-servers-and-the-phase-3-steps-11070)).
- **Letting the AI look at servers** (since 1.127.0): **System settings → ความปลอดภัย** has *The AI looks at servers*, off by default. A person
  then asks about one server, and the AI reads it step by step and explains; it changes nothing. Before you turn it on:
  1. **Ask your data protection officer** whether server logs may go to your AI provider, and write the answer down. Logs hold staff names, logins and addresses.
  2. Choose how far it goes: *Yoda's readers only*, or *Readers and commands the AI writes* (in a closed box on the server that is checked before each command). Start with the readers, and read [which servers should stay on them](../operations.md#the-ai-looks-at-servers-11270).
  3. Enter how a patient number looks here, for example `HN######`. An output with one is not sent, and the look ends. A form with digits only (`#######`) also matches other numbers of that length in logs and command output, so some looks stop by mistake; the page says so. If you have no such number, tick that; only Thai ID numbers then end a look, and your answer is in the log.
  4. Update the infra runner to 1.127.0, and have the person who runs it set `infra.look.mode` in its config file: it is off there too, and the lower of the two counts
     ([how](../operations.md#the-ai-looks-at-servers-11270)).

  More than before needs a sign-in within the last 10 minutes, and every admin is told. Turning it off ends running looks at once. Servers with patient data are never looked at;
  for each other server a person first says that it holds none. If a secret did reach the provider, follow
  [these steps](../operations.md#the-ai-looks-at-servers-11270): change the secret first.
- **Letting the AI write cleanup plans** (since 1.128.0): the same card has *After a look, the AI may also write a plan*, off by default. Before you turn it on:
  1. Update the infra runners to 1.128.0.
  2. Set the environment of your servers. One that still says *shared* counts as production, so its rules are stricter.
  3. Know who approves. On production a command the AI wrote always needs two people other than the requester, also while *One admin approves server plans alone* is on. With fewer people such a plan cannot run.
  4. Know what *One admin approves server plans alone* still allows on production: files, folders, images and packages listed by name. The AI chose them, and the page says so to the admin who approves.

  Yoda's own steps never delete sign-in and audit logs on production, also not inside a folder. For a command the AI wrote Yoda cannot promise that, so two people read it. The system journal there loses only entries older than 90 days, with two approvers. Turning this off also stops plans that wait
  ([details](../operations.md#cleanup-plans-after-a-look-11280)).
- **Who approves:** low risk, the requester confirms; medium, one DEV, OPS, PM or OWNER of the servers' projects (or
  an admin); high, two people other than the requester, one of them OPS or PM, an OWNER for a server with patient
  data, and an OWNER or an admin for a high-criticality server. Approve on the plan page (the chat card links there):
  it shows each step's exact file path and content, command, packages and unit, and the dry-run log; the step titles
  and reasons are the assistant's words. A plan that changed after you opened it is refused.
- **What plans may touch:** files only under `/etc/nginx`, `/etc/caddy`, `/etc/haproxy`, `/etc/apache2` and
  `/etc/httpd` (always high risk, two approvers), never through a symbolic link, and without log, pid or served paths
  outside the web server's own folders; no SSH, network, firewall or power services. The run fails with "base changed"
  when a file or the package set is not as the dry run saw it: dry run again.
- **Running:** **เริ่มรัน** runs the canary first and pauses for **ทำต่อ** (the requester, an approver or an admin)
  unless the whole plan is low risk; then batches of up to 5. The first failure stops the run, and so does a server
  that changed since approval (moved to production, now holding patient data…). **หยุด** stops at the next step.
- **A secret in the log:** vault managers and admins can hide a log row's output for good (**ซ่อนผลลัพธ์นี้**); it is
  audited.
- **งานบนเครื่อง** (`/infra/ops`) lists plans; a run's page has the log of every step per server and the AI summary.
  Config files are backed up on the server under `/var/backups/yoda/` before they change.
- **Production and shared servers (1.107.0):** set **ช่วงเวลาบำรุงรักษา** on `/infra/ops` first (per environment, or
  per group tag such as `group:pacs`, Bangkok time); without one their plans are refused. A start outside the window
  waits for it. A PM of the servers' projects or an admin can **เริ่มทันที (เร่งด่วน)** with a reason, which is kept
  and audited. Plans on these servers always need two approvers; on a shared server infra operators count as OPS, and
  the PMs of every project on it are told.
- **New steps (1.107.0):** docker compose upgrades with pinned images (a database dump, and a VM snapshot on Proxmox,
  first; the previous images back if the new ones are not healthy), mounting NFS/SMB/disk storage, formatting an empty
  disk (approvers type its serial), sshd and firewall changes under a lock-out guard that puts them back by itself if
  a new login fails, and adding dcm4chee archive storage. On patient-data servers only health, C-ECHO and version
  checks run, and nothing reads or moves studies. For VM snapshots give the infra runner a Proxmox token with
  `VM.Snapshot` (`infra.proxmoxSnapshot`, runbook 8l).

### Infrastructure changes

From 1.29.0 the AI can plan changes to test, preview and dev environments that people approve before they apply
([runbook, section 8c](../operations.md#8c-infrastructure-changes-1290)). Admins:

- **Direct changes through infra-control-panel**: edit its source and set **CI credential name** (a CI-scoped
  token's name in the infra runner's config) and **This host holds synthetic data only**, only once the panel runs
  with `SYNTHETIC_DATA_ONLY=true`. Give the infra runner **Apply approved changes to test environments**
  (`infra-apply`) on the Runners page and `"apply": true` in its config. Without these, only changes as code (MRs)
  are offered.
- **Change policy** (the project's Infrastructure tab): a project's PM sets how far each environment may be changed
  (read only, as code, or also directly); only an admin lists the routine actions approved automatically on dev and
  preview (restart, update an image, reseed; each only when the panel's dry run shows nothing else, and extending a
  preview or renewing a certificate always waits for a person). Test always waits for a person, and production is
  never auto-approved.
- **Files a change as code may touch** (same dialog, admins only): glob patterns per linked repository and
  environment, such as `envs/test/**` or `envs/prod/**`. A change as code needs them, and an MR that touches any
  other file cannot be approved. Keep the CI file out and keep each environment's paths to that environment: test-like
  paths that overlap production's are refused (the dialog warns), and a test change touching a production file cannot
  be approved.
- **Production readiness** (same dialog, admins only): **Check in GitLab/GitHub** per repository verifies that the
  deploy branch is protected and the production environment requires an approval. Production paths, production
  changes and their approvals need a passing check. **Create gate token** gives the production deploy job a token to
  ask Yoda whether its commit has two approvals ([runbook 8d](../operations.md#8d-production-changes-1320) has the CI
  snippet); it is shown once.
- **Change windows** (same dialog, admins only): the days and hours (Asia/Bangkok) when changes of an environment may
  be approved and merged. Production needs at least one before anyone can ask for a production change; a change
  marked urgent (with why) may go outside it. Only a PM or an admin marks a change urgent; the **Infrastructure** page
  shows admins the urgent count, merges without approval and reviews due per project (30 days).
- **Production changes** ([runbook 8d](../operations.md#8d-production-changes-1320)): as code only; two people approve,
  the project's PM and an owner of each asset (or an admin; a patient-data asset only its own owner), neither the
  person who asked nor anyone who revised the plan. Yoda never approves a production MR in GitLab/GitHub: the code
  host's protected environment is the second gate.
- **Merged without approval**: an MR merged before Yoda's full approval, with other commits, or outside the window
  is never marked done; it waits for a PM or an admin to review it after the fact, and every admin is alerted.
- **Emergency records**: a PM or an admin other than the person who recorded a break-glass change reviews it on its
  card. Reviews still due are reminded daily to PMs and owners, and to every admin after three days.
- **Asset owners and the patient-data flag**: only an asset's owner or an admin changes its owners or turns the flag
  off; each change is in the asset's audit.
  From 1.126.0 turning the flag off needs a reason and a sign-in within the last 10 minutes, every admin is told, and for 7 days
  nobody can approve a plan on that server alone. An import keeps the flag. A server whose link to a flagged asset is removed waits
  the same 7 days, and every admin is told.

## Fun touches (the "Jedi" switch)

The portal has a few light, original touches that fit the name: a light-blade "Y" mark with a star, an extra line
on some empty pages and loading screens, and a hidden keyboard easter egg. They never appear in work data, tables,
notifications or email. They are on by default.

![The fun-touches switch, turned off](../images/admin-fun-switch.webp)

- **Portal:** **System settings → AI**, card **Fun touches**, switch **Playful touches in the portal**. The change
  applies at once for everyone.
- **Sign-in page:** Keycloak has its own switch: set `YODA_LOGIN_FUN_MODE=false` on the Keycloak server, or use
  the `yoda-plain` login theme ([runbook, section 2](../operations.md#login-theme-optional)).

What each touch is and why it is original: [jedi-touch.md](../design/jedi-touch.md).

**Badges and streaks (1.56).** The same card has **Badges and streaks**, off by default. When on, each person's
**My progress** page also shows their badges and weekly streak. Only the person sees their own; there is no
ranking, they are not in reports, and no API returns another person's. Turning it off hides them again.

## Shared work (งานส่วนกลาง) (1.43)

Every install has one **Shared work** space (*งานส่วนกลาง*) for work that belongs to no project
([staff guide](staff.md#shared-work-งานส่วนกลาง-142)). Yoda creates it on upgrade and at every start when it is
missing; it cannot be deleted or archived.

- **Members.** Every staff member joins it on their next request; people who were staff at the upgrade are added
  at once. Administrators start as its **coordinators** (its PMs, *ผู้ดูแลงานส่วนกลาง*), who receive its requests
  and triage them. Make someone else a coordinator with **Edit roles → PM** on its **Settings → Members** tab; keep
  at least one. A coordinator, like any PM, also sees the department's proposals that have no project yet. Staff
  cannot be removed from it.
- **Only staff, kept in step.** Yoda re-checks each person's membership on their requests, at every start, and when
  you change their staff status or admin right on **People**. Someone who is no longer staff leaves it and their
  tasks there go back to the coordinators. Granting the admin right makes a person a coordinator; removing it steps
  them down to member, unless you made them a coordinator by hand with **Edit roles** (that stays while they are
  staff).
- **Settings.** It is a project in every other way: set its monthly **AI budget** and **runner minutes**, "do not send
  to AI" and web lookup on **Settings → AI & budget**, and autonomy and the workflows it offers on **Settings → General**. Code
  workflows start turned off; link a repository first if it should take code work.
- **Moving work out.** Coordinators move items into a project (and administrators into a new project made from
  them) with **Move to a project**; see the staff guide. If Shared work is set to "do not send to AI", only an
  administrator can move its items into a project that uses AI; the move is recorded in the audit log and the moved
  files and knowledge stay "do not send to AI".

## Timesheet (1.66)

Staff record their time on **Timesheet** (บันทึกงาน); the staff guide describes it. As an admin you:

- **See everyone's rows** on **Timesheet → Team timesheet** and can export them (Excel or CSV). Private notes are
  never shown or exported. PMs and stream leads see only their projects' and streams' rows; a PM role in the shared
  space opens no one's rows. Every view or export of someone else's rows (by an admin, a PM or a lead) is recorded per
  person, and each person sees it listed on their own timesheet (D12). A team export that would hold more than 5,000
  rows is refused: pick a shorter range or add filters.
- **Correct a row** for someone, even outside the edit window: the pencil on a row of the Team timesheet. The change
  is recorded and shown to that person. Links are checked as that person sees them, and a private note is never
  written by an admin.
- **Set the department defaults** at the bottom of the Team timesheet page: whether the evening reminder is on for
  people who never chose (on by default), and the edit window (35 days by default, 1 to 365): older rows can no
  longer be changed by their owner.

Reminders run every 15 minutes (`timesheet-reminders` job) and go out as the *Timesheet reminders* notification kind
on the channels each person chose. Chat logging follows the project's AI switch: the assistant never reads or writes
time on a project where AI is off, or on a meeting with a topic of such a project. There is no approval of timesheets.

## Meetings and the calendar (1.68)

Staff book meetings on **Meetings** and see them on **Calendar**; the staff guide describes both. As an admin you see
every meeting, private ones included, and can edit or cancel any of them. Besides admins, only a meeting's
organiser, its chair and the PMs of its project edit it; a PM of another project does not. Others see a private
meeting only as *busy* unless they are invited or organised it, and a project meeting's place, link, description and
minutes only when they are invited or on the project. The AI never reads the title of a meeting of a project with AI turned off.

Invitations go out by email with an `.ics` attachment (`METHOD:REQUEST`, updates with a higher `SEQUENCE`, and
`METHOD:CANCEL`), so the department's mail server must deliver `text/calendar` attachments. The organiser in the file
is the sending address. Reminders and the morning digest run every 5 minutes (`meeting-reminders` job) and go out as
the *Meetings* notification kind on the channels each person chose; the email channel is on for it by default.

## Working hours, holidays and calendar links (1.69)

**System settings → Working hours and holidays** (เวลาทำงานและวันหยุด) holds three things:

- **Working hours**: the days and hours (with an optional lunch break) that **Find a time** looks in, and the days of
  an "every working day" series. The default is Monday to Friday, 08:30–16:30, lunch 12:00–13:00.
- **Holidays** per year. **Load public holidays** adds Thailand's fixed-date public holidays for the year (New Year,
  Chakri, Songkran, Labour Day, Coronation, the King's and Queens' birthdays, Chulalongkorn, Father's Day,
  Constitution Day, New Year's Eve); add the Buddhist holidays (Makha, Visakha, Asarnha Bucha, Khao Phansa) and any
  substitution days by hand, then **Save**. Holidays are shaded on calendars, never offered as free time, have no
  timesheet reminder, and recurring meetings skip them. Meetings of a series already on the calendar (the next 12
  weeks) that fall on a holiday you add are cancelled when you save, and their attendees told; the page says how many.
  A meeting someone moved to another day stays.
- **Calendar links**: every secret calendar link people made for other calendar apps, with when it was last used.
  **Revoke** one that leaked or whose owner left. A link stops answering by itself when its owner is no longer staff,
  or no longer on the project of a project link.

Away days (ไม่อยู่) are each person's own planning marker, not leave requests; you see their kind and note on calendars,
others see only *Away*. A link carries meeting titles, times and links, never descriptions, places or minutes; private
meetings appear only in the links of the people in them, even for an admin.

## People and admins

**System → People** lists everyone who has signed in, and the people an admin added here (marked *not signed in
yet* until their first sign-in). Names and usernames come from Keycloak; here you edit skills, staff status and the
admin right, and, with the built-in Keycloak, add people and manage their accounts (1.105, below).

![People: staff, requesters and admins](../images/admin-people.webp)

- **Skills** help the AI propose the right assignee.
- **Admin**: grant or remove the admin right. Keep at least two admins.
- **Add a person (built-in Keycloak, 1.105).** **Add person** (เพิ่มบุคลากร, top right) opens a form: username
  (lower-case letters, digits and `. _ -`; an employee ID such as `014281` is fine), first and last name, optional
  email, **IT staff** or **Requester**, and the first password: a **temporary password** you type or **Generate**
  (each rule of the realm's password policy turns green as it is met), or an **invite email** when Keycloak's email
  is set up. Yoda passes the password straight to Keycloak and never keeps it: copy it from the last screen and give
  it to the person by a safe channel; they choose their own at the first sign-in. **Add to Yoda's people list now**
  (on by default) shows them here at once, so you can assign them work before they sign in. If you are also an HR
  admin, **Also make the staff record** adds their employee ID, position and unit to the staff directory.
  It works from anywhere the portal opens, unlike the Keycloak admin console (local network only). Yoda asks you to
  sign in again first when your last sign-in is older than 10 minutes. HR admins who are not Yoda admins do not add
  accounts. A username pre-granted admin at `/recovery` (or in `BOOTSTRAP_ADMINS`) is not added here: add it in the
  Keycloak console with the invite email, so the person sets their own password.
  Someone you add, or set a temporary password for, does not approve production infra changes or server plans,
  review emergency changes, verify HR certifications or become HR admin for 7 days, so one admin can never be both
  of the people a two-person rule needs. For people who approve, send the password email instead of typing one.
- **Turn an account off or on, new password.** The ⋮ menu on a row: **Turn account off** (they cannot sign in and are
  signed out at once; their Yoda Reporter connections, calendar links, code-agent handoffs and LINE/Telegram chat
  stop working; their work in Yoda stays), **Turn account on**, and **Set a temporary password** (or email a password
  link). Not for your own account, nor for another Yoda admin or (unless you are an HR admin) a person with HR
  rights: for them only the password email, which goes to their own address. If Keycloak does not answer when you
  turn an account off, Yoda refuses the person anyway and the row says **Off in Yoda only**: choose **Turn off in
  Keycloak too** to finish it. A directory (AD/LDAP) account changes its password in AD. Each change is in
  **System settings → Audit** (Sign-in), without passwords.
- **With AD/LDAP connected**, people in the directory need no adding: they sign in with their organisation account and
  are imported at their first sign-in. **Add person** is for local accounts (contractors, test accounts).
- **Your organisation's Keycloak.** When Yoda signs in with your organisation's Keycloak, the page says so and keeps
  the link to that Keycloak's console instead of the form.
- **Accounts live in Keycloak.** **Add user in Keycloak** (เพิ่มผู้ใช้ใน Keycloak, top right, organisation Keycloak) opens the Keycloak admin
  console's **Add user** page for Yoda's realm in a new tab; **Edit in Keycloak** (แก้ไขใน Keycloak) on each row, and
  the link in the edit dialog, open that person's page there (name, email, password, enabled, groups). Keycloak asks
  you to sign in with a Keycloak admin account: with the built-in Keycloak, a master-realm admin (the first is
  `yoda-admin`, see below), from the local network: from elsewhere the page hides these links and says why. Someone
  you add in Keycloak appears in this list after their first sign-in to Yoda; **Refresh** reloads it.

  ![People: Add user in Keycloak, Refresh, and Edit in Keycloak on a row](../images/admin-people-keycloak.webp)

- **Where the console is:** with the built-in Keycloak, its own; otherwise Yoda guesses the master realm's console on
  your issuer's Keycloak (`https://<keycloak>/admin/master/console/`). If your Keycloak admins sign in to another
  realm, or the console has another address, set **System settings → Sign-in → Keycloak admin console** (for example
  `https://sso.example.org/admin/hospital/console/`). With an issuer that is not a Keycloak realm and nothing set,
  the page has no links and says so.
- Project membership and roles are set on each project's **Settings → Members** tab (a project keeps at least
  one PM).

### Archiving a project (1.117.6)

A project's PM or an admin archives it with **Archive project** (เก็บโครงการเข้า Archive) at the bottom of the project's
**Settings → General**, and restores it with **Restore project** (กู้คืนโครงการ) at the top of its page. Each asks for confirmation and accepts an optional reason,
kept on the project's timeline (`project.archived` / `project.restored`, with who and when).

- **What archiving does.** The project becomes read-only: it leaves active project lists, the project directory,
  search and every project picker, and takes no new work items, requests, agent tasks, chat messages, project-bot
  changes, runner task claims or edits. Its members, roles, linked repositories, knowledge and history stay, and the
  project page keeps showing them with a banner; work already under way can still record its results.
- **Restoring.** An admin or the project's PM restores it from the archived project's page; it returns to the active
  lists and takes new work again. Archiving and restoring are recorded on the project's history; repeating either
  changes nothing and records nothing new.
- **Shared work (งานส่วนกลาง)** can never be archived. Its settings have no Archive action, and the API refuses it with
  409 `shared_space_not_archivable`.
- **Projects page.** The **Active** and **Archived** tabs are always shown on the Projects page; archived projects
  are listed under **Archived** and open read-only with the Restore action for admins and the project's PMs.
- **API.** `POST /projects/:id/archive` and `POST /projects/:id/restore` (project PM or admin; optional
  `{ "reason": "…" }`) return the updated project detail with `status` and `archivedAt`.

## Staff directory (1.73)

The staff directory (บุคลากร) keeps each staff member's employee ID, position, unit and direct supervisor (with dates),
for HR and for supervisors, with a record of who read or changed what. It is **off by default** and is personal
data under PDPA: who sees what is decided on the server, and a Yoda administrator **does not** see it by being
administrator (decision D4 of the [proposal](../design/staff-management-proposal.md)).

**As a Yoda administrator** you open **System → People → HR roles** (สิทธิ์ HR):

1. **Name the first directory admin** (ผู้ดูแลทะเบียน, `hr_admin`): pick a staff member and a reason. You can do
   this only while nobody holds the role. In a small team you may pick yourself. From then on, only directory admins
   grant and revoke HR roles, nobody grants a role to themselves, and every grant and revoke is recorded and sent as
   a notification to the directory admins. Ask them for a second directory admin; the last one cannot be removed.
2. **Switch the staff directory on** (เปิดใช้ทะเบียนบุคลากร). Every staff member then sees **บุคลากร → ข้อมูลของฉัน**
   (my record) in the menu, and supervisors also **ทีมของฉัน** (my team). Switching it off hides the menu and pages
   from everyone and keeps the data.
   ![HR roles: the module switch and who holds a role, as a Yoda administrator who is also a directory admin sees it](../images/hr-roles.webp)

3. As administrator you see no HR data, not even who holds an HR role. If you need to read the directory, ask a
   directory admin for *directory reader*. The grant is recorded and the other directory admins are told. Then the
   **Accounts** tab (บัญชีผู้ใช้, the list above) also shows an **HR roles** column.
4. If a directory admin leaves, marking them *left* removes their HR roles. The last directory admin cannot be
   marked *left* until there is another. When you name the first directory admin, the other administrators are
   notified.

**As a directory admin** (who need not be a Yoda administrator) you open **บุคลากร → ทะเบียนบุคลากร**, which is the
same page with these tabs:

![The staff directory as a directory admin sees it](../images/hr-directory.webp)

- **ทะเบียนบุคลากร** (directory): search by name, employee ID, username or position; filter by unit and status.
  **Edit** opens a record: employee ID, name, position, unit, status (leaving ends their reporting lines that day), the
  direct supervisor *from a date* (the current line ends the day before), the supervisor history (revoke a line
  entered by mistake, with a reason), and a reason for the change. A change made by someone else meanwhile is refused
  ("someone changed this record first"); open it again.
- **นำเข้า CSV** (import): start from **ส่งออก CSV** (export) for the columns (`employee_id, display_name, username,
  position, unit_code, unit_name, supervisor_employee_id, supervisor_from, employment, left_on`). An empty cell means
  "no change"; a new unit code with a unit name creates the unit; `username` links the record to a person who has
  signed in to Yoda. **ตรวจไฟล์** (check) shows every row's changes and errors; nothing is written until you press
  **บันทึก** (write), and a file with any error row is not written at all.

  ![CSV import: the check before anything is written](../images/hr-import.webp)
- **รอลงทะเบียน** (awaiting enrolment): staff who signed in but have no record. **ลงทะเบียน** (enrol) creates their
  record linked to their account.
- **หน่วยงาน** (units): codes, Thai and English names, parent unit; close a unit that is no longer used.
- **สิทธิ์ HR** (HR roles): grant and revoke roles for other staff (never for yourself). Every change is sent as a
  notification to all directory admins. Marking someone *left* removes their roles.
- **ประวัติการเข้าถึง** (access history): every change, and every time someone viewed or exported another person's
  data. Opening the access history or the role list, and checking an import file, are recorded too. One list view
  is one entry that names every record shown. Nobody can edit or delete the history, not even in the database.

A *directory reader* (ผู้อ่านทะเบียน, `hr_viewer`) sees the directory, units and enrolment list, and exports; they
change nothing. Opening the directory or a record is recorded in the access history of the people shown, and each
person sees it on their own **ข้อมูลของฉัน** page.

**Linking by employee ID.** If Keycloak gives each person an `employee_id` (from AD, or typed in Keycloak), a record
with the same employee ID is linked to the person when they next sign in, and they no longer wait for enrolment.
Such a link is marked **ผูกจากรหัสพนักงาน** (linked by employee ID) in the directory, and every directory admin
gets a notification; unlink it if it is wrong. A record that has direct reports is **not** linked automatically:
it shows **รอยืนยันการผูกบัญชี** (link awaiting approval), and a directory admin approves or rejects the link in the
record (only directory admins see who is waiting). The same applies to a record with a supervisor line that starts
later. The link can only be trusted while people cannot edit their own `employee_id` in Keycloak. The built-in
Keycloak keeps that attribute admin-only. If it lets users edit attributes the user profile does not declare, a
warning appears on this page and in sign-in settings. Filling the attribute from AD takes one LDAP mapper
([operations guide, section 4c](../operations.md#4c-built-in-keycloak)).

### The unit that owns each project (1.108)

Each project names the unit that owns it, from the units above (`projects.owner_unit_id`). A new project gets its
creator's unit; when you create one, the dialog starts on your own unit and you can pick another. You and the project's
PMs change it from the chip in the project header; the change is recorded in the project's history
(`project.owner_unit_changed`). Closing a unit keeps it on the projects that name it (shown as closed) but it is no
longer offered; deleting a unit in the database leaves those projects without one.

Units come from the staff directory, so they are used only while the staff module (บุคลากร) is on: with it off, no
unit is offered in the picker or the filters, a new project gets no unit by default, and the upgrade fills in none.
With it on, every staff member sees unit codes and names (on the chips and in the filters), never who is in which
unit. A PM may file their project under any open unit, not only their own; the change is on the project's history,
and a unit's people see the project when they filter by their unit. That is accepted: the directory card was
already visible to all staff.

**After the upgrade to 1.108** the migration fills in the unit of every project whose PMs all have a staff record in
the same open unit and still work here (a PM who has left counts as one without a record), and only when the staff
module is on. Any other project (PMs in different units, a PM without a record, no PM) stays empty, and its PMs
and you see a note on the project page asking to set it. To find them, open the project list with no unit filter and
look for rows without a unit chip.

**Adding a unit from a project (1.113.6).** You (with or without a staff record of your own) and HR admins see
**เพิ่มหน่วยงานใหม่** in the owning-unit picker: a name, a code (letters, digits, `.`, `_`, `-`; it cannot change later)
and an optional parent. The unit goes into the staff directory's tree like one added on People → *หน่วยงาน*: the same
checks (a code used once, a parent that exists) and the same entry in the HR access history (`unit_create`), and it is
selected for the project. Rename, move or close units on People → *หน่วยงาน* (HR admins). A PM without these rights is
told that an admin or an HR admin can add units, with the HR admins' names. With the staff directory off, nothing can
be added.

**If the project list shows no unit (1.113.4).** The list has a **หน่วยงานเจ้าของ** column: each project's unit, or
*ยังไม่ระบุหน่วยงาน* (none), with **ระบุหน่วยงานเจ้าของ** (set) for you and the project's PMs. The **หน่วยงาน** filter stays
at the top even when there is nothing to pick, greyed out with the reason. A note above the list says what to do:

- *the staff directory is off*: units come from it, so nothing shows. Turn it on (People → *สิทธิ์ HR*, the staff
  directory switch); switching it on fills the projects without a unit from their PMs' unit, as the upgrade would have.
- *no units yet*: press **ระบุหน่วยงานเจ้าของ** on any project and add the first unit right in the picker (1.113.6), or
  an HR admin adds the units and each staff member's unit (People → *หน่วยงาน*).
- *N projects have no owning unit*: **เติมจาก PM** (fill from PMs) fills every project without a unit whose PMs all have
  an active staff record in the same open unit (`POST /org-units/backfill`; each fill is on the project's history,
  and a unit already set is never changed). Set the rest one by one from the column.

## Competencies, skills and cycles (1.74)

Phase 2 of the [proposal](../design/staff-management-proposal.md) adds the competency catalogue, one skill registry
for the department, and the yearly assessment cycle with its timeline and frozen skill set. It needs the staff
directory on (section above) and uses the same HR roles. The catalogue content is your organisation's own: Yoda
ships none, and nothing in the registry is personal data.

**Who does what**

| | Staff | Supervisor | Directory reader | Directory admin |
|---|---|---|---|---|
| Approved skills, catalogue, published cycles, skill sets | read | read | read | read |
| Skill drafts and history | | read | read | read |
| Add, revise, approve or cancel skill drafts | | during the skill revision phase; not their own draft | | any time |
| Retire or merge skills | | | | yes |
| Draft cycles, draft rubric versions, catalogue export | | | read | read |
| Catalogue, rubrics, policies, cycles, timelines, skill sets | | | | manage |

Every write is recorded in the access history (ประวัติการเข้าถึง) with who, when and the reason.

**The catalogue** (บุคลากร → สมรรถนะและสายงาน):

![The catalogue: rubric versions](../images/hr-rubrics.webp)

- **Competencies** and **career tracks**: codes, Thai and English names, the track group (tracks of one group share
  a committee) and the highest level. Codes cannot be reused; a competency or track no longer used is set *not in
  use*, never deleted.
- **Import / Export JSON.** One JSON file with any of `competencies`, `tracks`, `rubric`, `policy` and `skills`
  (the export's format is the reference; start from an export). **Import** checks the whole file first and shows
  per section what would be created or changed and every error row; nothing is written until you press **Import**,
  and a file with any error writes nothing. A retried import writes once (the same person and the same file). At
  most 5,000 rows a section, 8 MB.
- **Rubric versions** (track requirements, criteria, pass thresholds) come in by import as a *draft*. **Approve**
  makes one usable by a cycle; an approved version never changes, even in the database, and a change is a new
  version. **Retire** an old one.
- **Certification policies** are versions too: validity per level (a number of fiscal years, or continuing), whether
  a continuing certification needs renewing after a major catalogue update, whether a fail steps the level down
  the next year, and whether people who did not sit must sit next year. A cycle names the version it uses.

**The skill registry** (บุคลากร → ทะเบียนทักษะ): see the [staff guide](staff.md#skills-competencies-and-assessment-cycles-174)
for adding and revising. As directory admin you can also add, revise and approve outside the skill revision phase,
**retire** a skill (it stays in earlier skill sets) and **merge** a duplicate into the skill that stays (its names
become earlier names of that skill, so search still finds them; its history stays).

**Cycles** (บุคลากร → รอบประเมิน):

![A cycle: its timeline, the timeline publishes and the frozen skill set](../images/hr-cycles.webp)

1. **New cycle**: a name, the assessment and certification fiscal years (Buddhist era on screen), the certification
   policy and an approved rubric version. A new cycle is a draft that only directory admins and readers see.
2. **Publish timeline**: the dates of the phases the cycle uses (skill revision, supervisor planning, portfolio,
   submission, supervisor review, committee review, exam registration, exams, results, certification takes
   effect). The first publish publishes the cycle: staff see it, the dates appear on their calendars, and reminders
   start. A later change needs a reason; every publish is kept.
3. **Freeze skill set**: stores the current revision of every approved skill for this cycle and compares it with
   the previous cycle's set (new, updated, unchanged, retired). Once per cycle; it never changes.
4. **Start the cycle**, then **Close** it when it is over (its timeline is then final) and **Archive** it. Reopening
   a closed cycle needs a reason.

**HR AI.** As Yoda administrator you open **System → People → HR roles**: the **HR AI** card switches the AI buttons
of the registry (draft a skill, compare similar skills) on or off. It is **off by default**. On, it uses **self-hosted
models only** unless you choose the department's draft model, which may be a cloud service; choosing that notifies
every directory admin. Only skill and competency texts are sent, never names, employee IDs or units, and the cost is
logged as `hr-*` against the department's AI budget. With HR AI off, everything works by hand.

The card shows the draft model and the host it runs on. "Self-hosted" means its address is local or private
(localhost, 10.x, 172.16–31.x, 192.168.x, IPv6 fc00::/7), or a host you list under **Hosts also counted as
self-hosted**. A vLLM or Ollama provider that points at a public address doesn't count, and neither does an Ollama
cloud model (a tag such as `:cloud`). While HR AI is on, any change of the draft provider or model in the AI settings
is recorded in the access history and sent to the directory admins.

## Planning, IDPs and certification (1.75)

Phase 3 of the [proposal](../design/staff-management-proposal.md): team plans, expectations, IDPs, personal goals,
certification status, and the one-off cut-over import from the former system (D19). It needs phases 1 and 2 (the
directory, the catalogue and a cycle with an approved rubric version and a *supervisor planning* phase).

**Who does what**

| | Staff | Supervisor | Directory reader | Directory admin |
|---|---|---|---|---|
| Own certification, expectation, IDP (after approval), goal | read; set own goal; comment on IDP | | | |
| Own team's plan, expectations and IDPs | | write in the planning window | | |
| Every team plan | | | read (recorded) | read; approve, return, reset, reopen; set expectations any time |
| Certifications | own | own team | read (recorded) | record, verify |
| Minimum skills per competency, cut-over import | | | | yes |

**Plans** (บุคลากร → แผนทีม): choose the cycle; the list shows each supervisor's plan, its state and how many people
have a level set. Open one to see it as the supervisor does.

- **Approve** a submitted plan: it locks, and its members see their expected level, skills and IDP. You may approve
  your own plan as a supervisor; the history marks it.
- **Return** sends a submitted plan back to draft, with your reason.
- **Reset to draft** takes an approved plan back to draft, with your reason; its members stop seeing it until it is
  approved again.
- **Reopen** one person of an approved plan, with a reason: the supervisor may set that person's level again, and
  you **Approve** again to lock it.
- **Minimum skills per competency** (default 2) applies to every plan.

**Certifications**: from a member's row, **Certifications** shows their history (the read is recorded). **Add
certification** records an exam result or a maintained level from a date; the end date comes from the cycle
policy's validity for the level (fiscal years, October to September), unless continuing. A new or imported
certification is *waiting for verification* and counts only once a directory admin presses **Verify**. Four eyes:
nobody records or verifies a certification about themselves, and the admin who recorded or imported one does not
verify it; another directory admin does. Nor do you link or unlink your own staff record, by hand or by a CSV row
with your username: another directory admin does (recording a record yourself, in a CSV import say, is fine). A
record carrying a certification its person recorded or verified is linked only by another directory admin, with a
reason; a sign-in claim on it waits for that admin. While linked, such a certification shows *needs
re-verification* and does not count until another directory admin (not who recorded it) presses **Verify again**
with a reason. When the whole Yoda
has a single directory admin (no other directory admin role active in the last 30 days), that admin may verify their
own entry with a reason of at least 10 characters, and the certification (shown as *verified by who recorded it*)
and the access history are marked. Certification facts never change: a correction is a new certification. At
go-live, have a second directory admin verify the cut-over certifications, or have someone outside the role check
every *verified by who recorded it* badge afterwards (operations guide, section 8i).

With only two directory admins, a third person with the directory admin role (for example the HR head) is needed
for the directory admins' own certifications: neither records or verifies their own, and the one who records the
other's cannot verify it. A **Verify again** is never by the person who recorded the certification or who first
verified it.

**HR AI** (the IDP draft) follows the HR AI card of 1.74: off by default, self-hosted models only unless you chose
the department's draft model. Only the track, levels, competency and skill texts are sent.

**Cut-over import** (directory admins, once, at the end of phase 3): bring the former system's plans, expected
levels, IDPs, certifications and exam history in after the staff CSV, the catalogue JSON and the cycles.

1. Prepare one JSON file in the generic `yoda-staff-bundle` format (below), converted from the former system's export
   by your own script. People are matched by employee ID, tracks and competencies by code, cycles by label and skills
   by approved title or earlier name.
2. **แผนทีม → นำเข้าข้อมูลจากระบบเดิม**: the check shows per section what would be created, what is unchanged, what is
   kept because Yoda already holds something else (never overwritten), and every error row. Nothing is written
   while any row has an error.
3. **Import**. A retried import writes once; running the same file again adds nothing. Every imported item is
   recorded in the access history (reason `cut-over import`). An imported *approved* plan must be complete, as when
   approving in Yoda (every member has a level, enough skills per competency), and records you as its approver
   (marked if it is your own team's). Then have another directory admin verify the imported certifications (you
   imported them).

Skill history, access requests and the former system's audit history are not imported: keep it archived, read-only.

```json
{
  "format": "yoda-staff-bundle",
  "version": 1,
  "certifications": [{ "sourceRef": "C-1", "employeeId": "000123", "trackCode": "T-DEV", "level": 2, "effectiveFrom": "2025-10-01" }],
  "legacyResults": [{ "sourceRef": "L-1", "employeeId": "000123", "trackCode": "T-DEV", "requestedLevel": 3, "resultLevel": 2, "score": 71.5, "examDate": "2025-08-01", "documentStatus": "passed" }],
  "expectations": [{ "sourceRef": "E-1", "cycleLabel": "Cycle 2027", "employeeId": "000123", "trackCode": "T-DEV", "expectedLevel": 2 }],
  "idps": [{ "sourceRef": "I-1", "expectationRef": "E-1", "text": "Quarter 1: write tests for the main module" }],
  "plans": [{ "sourceRef": "P-1", "cycleLabel": "Cycle 2027", "supervisorEmployeeId": "000100", "state": "approved",
              "basket": ["REST API design"], "skills": [{ "trackCode": "T-DEV", "competencyCode": "DEMO-C2", "skillTitle": "Automated tests" }] }]
}
```

`expiresOn` on a certification is optional (omitted: from the policy; `null`: continuing); `conditional` marks a
conditional pass. Every section is optional, at most 5,000 rows each, 16 MB in all. Every `sourceRef` is unique in
its section.

## Portfolios and evidence (1.76)

Phase 4 of the [proposal](../design/staff-management-proposal.md): portfolios, evidence files and Yoda work as
evidence, links to the rubric's criteria and the plan's skills, the coverage checklist and its gaps, stale evidence,
the countdown to the cut-off, and the AI reading of evidence. It needs a cycle with an approved rubric version and a
*portfolio* phase in its timeline. Phase 5 (submission, review, scoring) comes later: nothing here scores anyone.

**Who does what**

| | Staff | Supervisor today | Directory reader | Directory admin |
|---|---|---|---|---|
| Own portfolio: open, add, link, remove, ask AI to read | until the cut-off | | | |
| Team's portfolios and files | | read | | |
| Every portfolio and file | | | read (recorded) | read (recorded) |
| Evidence retention | | | | set |

Nobody but the person writes their portfolio; a supervisor whose line ended loses access at once. Directory
readers' reads (a portfolio, the list, a file download) are recorded in each person's access history.

**The rules are data** (D10): the checklist comes from the cycle's rubric version.

- A criterion's `rule` may hold `minEvidence` (1 to 20, default 1): how many distinct pieces of current evidence it
  needs. One document linked twice counts once. For example, in the catalogue JSON:
  `{ "competencyCode": "DEMO-C2", "level": 2, "code": "K2-1", "title": "...", "rule": { "minEvidence": 2 } }`.
- Criteria at the required level of each competency count; with several variants, the default one (no variant)
  is used. `manualReview` criteria stay in the checklist (and its denominator), marked as checked by the committee.
- A competency *reaches the threshold* when its covered share is `>` or `>=` the rubric's `minPercent` for that
  level. No rounding, no stars, no score.
- The certification policy's `evidenceMaxAgeMonths` (1 to 120; leave it out for no limit) makes evidence older
  than that many months before the cut-off **stale**: shown, not counted. The person may also set a *counts until*
  date on an item.
- The countdown is the last day of the cycle's *portfolio* phase (Asia/Bangkok), from the latest timeline revision.

**AI reading of evidence** follows the HR AI card of 1.74: off by default, self-hosted models only unless you chose
the department's draft model, limited to 10 a minute and 60 an hour per person. The person asks for it per
document. The name and employee ID are taken out of the text; criteria and skills go as opaque keys. The answer is
checked: a page that does not exist, a quote not found on its page or a key that was not sent is dropped. It
suggests links with a page and a quote and flags personal data and text that reads like instructions to an AI; it
gives no score and links nothing. A file, the whole portfolio or a "do not send to AI" project keeps evidence away
from the AI. Pictures and scans are not read (no OCR).

**Retention** (D17): on **แฟ้มผลงานของทีม**, *Keep evidence of leavers* (default 2 fiscal years). A daily job
removes the evidence files and the extracted text, titles and AI readings of people who left once that many fiscal
years have passed after the fiscal year they left. The links, the coverage counts and the access history stay.
It only trusts a leaving date recorded in the directory at least 30 days earlier, and notifies the directory
admins with the list at least 14 days before removing anything: correct a wrong leaving date before then.

## Assessment, exams and results (1.77)

Phase 5, the last, of the [proposal](../design/staff-management-proposal.md): submission, the supervisor and
committee reviews, the rule-based scorer and manual scores, exam groups and scores, publication, corrections,
rollover, the compensation eligibility list and the skill dashboard. Nobody takes an exam in Yoda and no AI scores
anyone (D12, D13): the committee enters the scores of exams held as usual.

**Who does what**

| | Staff | Supervisor today | Committee (per track group) | Directory reader | Directory admin |
|---|---|---|---|---|---|
| Submit, withdraw own application | until the last day | | | | |
| Approve or return the team's applications | | ✓ | | | |
| Read applications, evidence, scorer | own | team | own groups (recorded) | all (recorded) | all (recorded) |
| Manual scores, document pass or fail | | | own groups | | |
| Exam groups, rules, sessions, candidates | | | read own groups | | ✓ |
| Exam scores (drafts, finalize) | | | own groups | | |
| Publish results, corrections, rollover | | | | | ✓ |
| Eligibility list (recorded as an export) | | | | ✓ | ✓ |
| Skill dashboard | | team | own groups | all | all |

**What each sees when.** The committee reads an application only once the supervisor approved it. The person and
their supervisor see the committee's steps as *In review* until the result is published, and the exam once a session
is set. Values with more than two decimals (scores, weights, maximums, pass totals, thresholds) are refused, never
rounded; a component's maximum is at least 0.01.

**Dual roles.** Nobody reviews, scores, examines, publishes, rolls over or corrects their own application, or one
about themselves (the server answers `own_application`). A committee member who applies in their own group is a
candidate there, not a member. The publisher becomes the certifications' `created_by`, so the four-eyes rule of
1.75 applies: another directory admin verifies them. A committee member who is also the person's supervisor of record
may act; their committee reads are recorded and their committee steps are marked *Also the supervisor*.

**Committee grants.** On **People → HR grants**, the *committee* grant takes a **track group** (the `groupCode` of
the career tracks in the catalogue); give one grant per group. Grants without a group are refused, and the group
must exist. Committee members do not need any other grant.

**The rules are data** (D10), versioned per cycle. Enter or confirm all of these before the first cycle:

- **Rubric bands**: a criterion's `rule` may hold `bands`, for example
  `{ "bands": [ { "minEvidence": 1, "points": 2 }, { "minEvidence": 3, "points": 4 } ] }`: the highest band whose
  `minEvidence` the distinct evidence reaches. Without bands a criterion scores `points` (1 to 100, default 1) once
  it has `minEvidence` pieces. `manualReview` criteria are scored by the committee (0 to 100 points, with a reason).
- **Thresholds**: a competency passes when points over maximum points, as an exact fraction, is `>` or `>=` the
  rubric's `minPercent` for the level. Every criterion of the level is in the denominator, one document counts once
  per criterion, and nothing is rounded across the threshold.
- **Exam rules** per exam group (on **การสอบ**): components with a maximum, a weight (weights total exactly 100) and
  an optional minimum percentage, and a pass total (`>` or `>=`) for each target level. Prepare a draft, then
  **Publish**: a published version never changes; prepare a new version to change it (candidates already finalized
  keep theirs).
- **Certification policy**: `validityYears` per level, `failStepDown` (a fail steps a held level of 2 or more down
  one at rollover; level 1 is kept), `mandatorySitting` (people carried forward must sit the next cycle) and
  `evidenceMaxAgeMonths`.
- **Timeline phases**: *submission* (its last day is when open portfolios are submitted for the person),
  *supervisor_review* (how long a returned portfolio stays open; else 14 days) and *certification_effective* (when
  published certifications take effect; else 1 October, the start of the certification fiscal year).

**Flow.** Submitted → approved by the supervisor (or returned) → documents passed or not by the committee → exam
(assign every passed application to an exam group and session; the committee enters drafts and finalizes) →
**ผลการประเมิน**: publish the ready results citing the committee meeting that approved them (it must have started,
not be cancelled, be held no earlier than the latest submission it approves, and not be cited by another cycle). Results never change: **Correct** makes a new publication with a reason, and the outcome is
worked out again from the published rules; its meeting is held no earlier than the one it corrects, and a correction
that changes an outcome or level notifies every other directory admin. Absent and document-failed count as fails.

**Rollover**, on **ผลการประเมิน**, once every application of the cycle is published: preview it, choose the next
cycle and run it with a reason. A pass is certified; a level held without a new result is carried forward (and on
the mandatory list when the policy says so); a fail keeps the level, or steps it down one when `failStepDown` is
on, as a `step_down` certification another directory admin verifies. It runs once per cycle, and not by someone it
changes.

**Reports.** The **eligibility list** is who passed or maintained a level in the cycle's current results, with the
level, why, and whether the certification is verified yet: no amounts (D14). Each opening or CSV export is recorded in every listed person's access history.
The **skill dashboard** counts people at or above their track's expected level; cells under five are hidden from
everyone but directory admins.

## The built-in Keycloak

On an install made with `install.sh --with-keycloak`, people sign in to Yoda's own Keycloak at
`https://<public name>/auth`. Yoda keeps its realm (`yoda`) in step with the public URL by itself; you manage the
accounts in Keycloak's **admin console**, `https://<public name>/auth/admin/`, which opens only from the local
network by default. The operations guide, [section 4c](../operations.md#4c-built-in-keycloak), has the details; in
short:

- **Sign in to the admin console** with a master-realm administrator. The first one, `yoda-admin`, has a generated
  password the host administrator reads on the server; replace it with personal admin accounts (with an
  authenticator app) and delete it. Keep master-realm accounts for Keycloak administrators only.
- **Add a user:** **People → Add person** (1.105; from anywhere, no admin console needed), or in the console realm
  **yoda** → **Users → Add user**, then **Credentials → Set password** (temporary, so they choose their own). New
  users join the staff group by themselves; choose **Requester** (or take someone out of the group in the console) if
  they should only file requests. Make people Yoda admins here in **People**, as usual.
- **Connect AD or LDAP:** **System settings → Sign-in → Directory (AD/LDAP)**: the connection, **Test
  connection** and **Test sign-in**, **Save**. People sign in with their sign-in name (`sAMAccountName`, such as
  `014281`), never the bind DN, and are imported at their first sign-in only (1.91.1, the default); **Sync all users**
  imports everyone in the users DN ahead of time, if you want that. Passwords stay in AD. Optional: staff by an
  AD group, the employee ID from the directory, and your organisation's CA (with a Keycloak restart). The admin
  console (realm **yoda** → **User federation**) still works for anything the card does not cover.
- **Password policy, lockouts, email:** **Realm settings** (Yoda sets a 12-character minimum and brute-force
  protection once; your changes are kept).
- **System settings → Sign-in** shows that sign-in uses the built-in Keycloak. Changing the public name in
  **Network / HTTPS** updates Keycloak by itself; everyone signs in again once.

## Recovery overview

Yoda keeps a way in when Keycloak sign-in fails (a wrong issuer, Keycloak down, no admin left):

- The **break-glass account**, created in the setup wizard, signs in at `/recovery` with its password and an
  authenticator code (or a recovery code from the recovery kit). Every use notifies all admins and is logged.
- At `/recovery` it can stage, test and apply a new sign-in configuration (with a 7-day rollback), grant admin to a
  username, and manage its own password, authenticator and recovery codes. It cannot see any work data.
- The **recovery kit** (downloaded once at setup) holds the master key, the break-glass recovery codes and the
  bootstrap values. Keep it off the server and apart from the backups.
- On the host, `yoda-admin` covers the rest: a new setup token, a reset of the break-glass account, master key
  rotation, a new recovery kit and a maintenance lock-down.

How to use each of these: [install guide, recovery](install.md#recovery). Troubleshooting:
[runbook, section 11](../operations.md#11-troubleshooting).
