# Work across projects: relations, requirements to another project, waiting on it, and asking it (proposal)

Status: **approved 2026-12-19 (D1–D14 as recommended, option a). Phase A built in 1.104.0** (relations, the surface, suggestions from the repositories, the project directory, `find_projects`). **Phase B built in 1.109.0** (requests to another project, `cross_dependencies` with the four conditions, `waiting_on_project` holds and resume, the delivered card, reminders and the cycle check). **Phase C built in 1.112.0** (cross talk: the published surface for people and `project_surface`, `ask_project` and `xp_questions`, shared knowledge, the D9 thread rule and the runner's contract checkout; D7's full read for a runner is not built). Based on main at 1.100.3.

Owner request (2026-12-19): "Now in one project we can have multiple repos, that makes sense for frontend and backend.
But library/package projects we build to share among projects, like @ramathibodi/nuxt-commons and rama-spring-boot,
should be listed as separate projects. So if there is a requirement, a project should be able to post a
task/requirement to another project. Also, in some situations frontend and backend may be registered separately; they
should be able to find each other and cross talk."

Inputs read: `projects` and `project_repos` (`apps/core/src/db/schema.ts`; the repo link is unique per project and
connection, so two projects may link the same repository, and `work_item_repos.imported_repo_key` already keys a branch
across projects); [request-triage.md](request-triage.md) (approved D1–D17; phase A shipped in 1.90.0 as
`apps/core/src/requests/`, with merge, split and *move to another project* planned for phase C and not built yet);
`project-bots/service.ts` (a bot "only ever works in that project") and the secretary's `requireInScope` /
`OUT_OF_SCOPE` refusal in `secretary/tools.ts`; the `project_context` tool and `ai/project-context.ts`;
`knowledge/search.ts` (a project's entries plus department entries; scope `department | project | work_item`);
[multi-repo-work.md](multi-repo-work.md) and [repo-order-and-mr-watch.md](repo-order-and-mr-watch.md) (one phase per
repository, `dependsOn`, readiness, the runner's `upstream` checkout of contract files and codegen);
[phase-coordinator-proposal.md](phase-coordinator-proposal.md) and `coordinator/act.ts` (phase holds: `hold_at`,
`hold_by`, `hold_reason`); `releases` and `release_trains` (per project, tags per repo, Thai and English changelogs);
[agent-tasks-proposal.md](agent-tasks-proposal.md) §5–§6 (effective permissions, `noAi`, a run sees what its starter
sees); [design-api-kinds.md](design-api-kinds.md) (GraphQL, REST, gRPC, events, WebSocket as API elements);
`canSeeProject` in `work/queries.ts` (members and admins only); project roles (`PM`, `BA`, `SA`, `DEV`, `QC`, `OPS`,
`OWNER`, `MEMBER`) and the `propose` / `auto-assign` autonomy; [language-settings.md](language-settings.md).

All names, packages and numbers in the examples are made up, apart from the two library names the owner gave.

## 1. Summary

- **Projects stay separate and sovereign.** A library such as `@ramathibodi/nuxt-commons` or `rama-spring-boot` is its
  own project with its own team, inbox, releases and AI rules. A frontend and a backend may be one project with two
  repositories (as today) or two projects. Nothing in this proposal lets one project change another's work without
  that project's people agreeing.
- **Relations (ความเชื่อมโยง)** record how projects depend on each other: **uses a library** (A uses B's package),
  **calls an API** (A's frontend calls B's backend; shown as a frontend–backend pair), or **related** (a loose link
  for finding each other). Yoda **suggests** relations from what it finds in the linked repositories (package
  manifests, GraphQL and OpenAPI codegen settings, two projects linking one repository). Plain code does the matching,
  not AI. A PM confirms each suggestion; Yoda never creates a relation by itself (§4).
- **Each project publishes a surface (ส่วนที่เปิดให้โครงการอื่น):** the packages it publishes, its API contracts
  (GraphQL schema, OpenAPI, proto, event schemas), its release notes, and knowledge entries it marks as shared. This
  is what other projects, their people and their AI may read. They never read B's internal discussion, work items,
  comments or unshared knowledge (§7).
- **A requirement from A to B is a request in B's inbox** (source `project`). It carries the requester, the project
  it comes from, the reason, the A work it blocks, a date it is needed by, and optionally the proposed interface. B's
  triagers handle it like any request: accept (make work), reject with a reason, merge or attach to existing work,
  ask back, or say it already exists in a version (§5).
- **A waits on B visibly.** A's work item or phase gets a **dependency** on B's request. It shows "รอโครงการ
  nuxt-commons" with B's plain state, and the phase is held so no runner starts it. It resumes when the condition is
  met. For a library the condition is **B released a version that contains the work** (for example 2.4.0); for an
  API it is **B's change merged**, or deployed to a test environment. Then Yoda tells A and can add an upgrade step
  (§6).
- **Cross talk:** A's people or AI ask B in chat. The secretary answers first from B's published surface, with
  sources. When the surface does not answer, the question goes to B's contact people as a **question from another
  project**. The answer returns to the chat and B may save it as shared knowledge. B's `noAi` setting and its
  "do not send to AI" entries are respected throughout: B's content never reaches an AI when B says no (§7).
- **Finding each other:** a **project directory** for staff (name, description, PM, what it publishes), search by
  package or API name, and a `find_projects` tool in chat. Frontend and backend registered apart find each other by
  the suggestions in §4.4 (§8).
- **A phase plan that needs a library change** gets an **external phase** (เฟสของโครงการอื่น): it is planned like any
  phase, a person in A confirms sending it, it becomes a request in B, and A's later phases wait for it. An upgrade
  phase is added once B releases (§9).
- **UI:** a relations tab on the project page, incoming and outgoing panels, a dependency chip on phases, and chat
  cards for sending, answering and "B released" (§10). **Permissions and audit** in §11.
- **Four phases** (§14) and **14 decisions** for the owner (§16), each with a recommended option.

## 2. Where we are

| Area | Today | What it means here |
|---|---|---|
| Projects and repositories | A project links any number of repositories (`project_repos`, with a `role` in the person's words). Two projects may link the same repository. | Frontend and backend in one project already works (1.67.0). Two projects on one repository give no hint that they are related. |
| Work across repositories | Inside one project: one phase per repository, `dependsOn`, readiness (1.79.0), the runner checks out the upstream merge request read-only and runs codegen. | None of this crosses a project boundary. A frontend project cannot wait for a backend project's merge request. |
| Request inbox | Per project and across projects (`/inbox`, 1.90.0). Any staff member may file a request in any active project. Merge, split and **move to another project** are planned for triage phase C. | Posting to B is already possible by hand, but nothing records that A asked or that A's work depends on it, and A's people cannot follow it. |
| Project bots and project threads | Refuse anything outside their project (`OUT_OF_SCOPE`: "In this thread I can only work on the thread's own project"). | Keep that. Cross talk starts in the personal chat or in a staff-only project thread, through the tools in §7. |
| Main chat | `project_context` and the repository tools work for projects the person is a member of (`seeProject`). | A member of A who is not a member of B gets nothing about B today, not even its published API. |
| Knowledge | Scope `department`, `project` or `work_item`. A project's AI sees its own entries plus department entries. `noAi` entries never reach a model. | There is no way to share one entry with related projects only. The only choice is to make it department-wide or keep it private. |
| Phases and holds | Phases have `dependsOn` (phase ids of the same item) and holds with a reason (coordinator phase B). | An external dependency fits as a hold with a new reason (`waiting_on_project`), not as a new engine. |
| Releases | Per project, tagged per repository, with Thai and English changelogs. | The natural "B released" signal and the release notes A may read. |
| Visibility | `canSeeProject`: members and admins only. Requesters never see projects. | Anything A sees of B is new, so it must be narrow and listed (§7.2). |

## 3. Principles

1. **B decides B's work.** A asks; B's triagers accept, reject or ask back. No relation, role or autonomy mode lets A
   create work in B directly, and no AI posts a request to another project without a person in A pressing send.
2. **Share the contract, not the conversation.** Other projects see what B publishes: packages, API contracts,
   release notes and knowledge B marked as shared. They never see B's discussion, comments, other work items or
   private knowledge.
3. **A relation grants reading the surface, nothing more.** It never adds a person to B, never gives repository write,
   and never widens what a runner may do.
4. **The stricter project wins on AI.** If either side is `noAi`, the content of that side never reaches a model.
   "Do not send to AI" entries stay private wherever they are linked.
5. **Suggestions come from evidence and need a person.** Relations are suggested from manifests and settings found in
   the repositories, with the file and line as evidence. A PM confirms each one.
6. **Waiting is visible on both sides.** A sees what it waits for and B's plain state. B sees who waits and since when.
7. **The AI works in English; people read Thai.** The working text of a cross-project request is English; titles,
   reasons, cards and notifications are in each side's team language (Thai first, per the language settings).
8. **Everything is an event.** Relations, requests, questions, answers, holds and releases across projects are
   recorded on both projects' timelines and in the audit log.

## 4. Relations between projects

### 4.1 Kinds

| Kind | Thai | Meaning | Example | Direction |
|---|---|---|---|---|
| `uses_library` | ใช้ไลบรารี | A builds with a package that B publishes. | his-portal uses `@ramathibodi/nuxt-commons` | A → B |
| `calls_api` | เรียก API | A calls an API that B serves: frontend to backend, or service to service. Two projects with `calls_api` between them are shown as a **frontend–backend pair** (คู่ระบบ) when one is a UI. | his-portal calls his-service's GraphQL | A → B |
| `related` | เกี่ยวข้อง | A loose link so people find each other (same domain, same users), with no dependency. | the pharmacy and the ward projects | both |

A relation has one **provider** (B) and one **consumer** (A), except `related`. A project may have many of each.

### 4.2 What a relation records

- The two projects and the kind.
- **What is used:** for `uses_library`, B's published package (`@ramathibodi/nuxt-commons`,
  `th.ac.mahidol.rama:rama-spring-boot-starter`) and the version range A's manifests ask for and the version they
  resolve to, per repository of A. For `calls_api`, which of B's API contracts (its GraphQL schema, an OpenAPI file)
  and, when known, the endpoint or codegen source in A.
- **Contacts** on B's side for questions from A (default: B's PMs, then its SAs). B's PM can name others.
- **State:** `suggested` (found by Yoda, waiting for A's PM), `proposed` (A declared it, waiting for B), `active`,
  `ended` (with who and why). Only `active` relations open B's published surface to A's AI (§7). A `proposed` relation
  already shows A's people the surface on the page, because the directory shows it to all staff anyway (§8).
- **Evidence:** for a suggestion, the files and lines it came from (`apps/web/package.json:23`), refreshed on push.

### 4.3 Who declares and who confirms (D2)

- **A's PM** declares a relation from A's relations tab, or confirms one Yoda suggested. It becomes `proposed`.
- **B's PM** is told and accepts, which makes it `active`, or declines with a reason. A relation B never answers stays
  `proposed`. A can still post requests to B, but A's AI does not read B's surface.
- Recommended alternative for libraries (D2): a project can mark itself **open to consumers**. Then any `uses_library`
  relation to it is `active` as soon as A's PM confirms, because a library that publishes a package expects consumers.
  Both libraries the owner named would be set this way.
- Either side may end a relation. Open requests and dependencies stay, and they are listed so nobody loses track.

### 4.4 Suggested from the repositories (D3)

A job reads the **manifests and codegen settings** of every linked repository. It runs when a repository is linked,
when a push touches one of these files, and once a week. Plain code does the matching; no AI is involved.

| Evidence in A's repository | Matched against | Suggests |
|---|---|---|
| `package.json` dependencies (`@ramathibodi/nuxt-commons: ^2.3.0`) | the `name` of `package.json` files in other projects' repositories | `uses_library` |
| `pom.xml` / `build.gradle` dependencies (`groupId:artifactId`) | `groupId:artifactId` that other projects' repositories build | `uses_library` |
| GraphQL codegen config (`codegen.ts`, `.graphqlrc`) whose `schema` is a path, git URL or URL | another project's repository, its contract files, or an endpoint of its infrastructure assets | `calls_api` |
| OpenAPI or gRPC client generator configs (`openapi-generator`, `buf.gen.yaml`) pointing at a spec | the same | `calls_api` |
| API base URLs in `.env.example`, `nuxt.config.*`, `application.yml` (`NUXT_PUBLIC_GRAPHQL_URL=https://his-service.test…`) | hostnames in other projects' infrastructure assets and test environments | `calls_api` |
| The same repository linked by two projects | — | `related`, with a note that one of them may be a duplicate project |

Rules:

- Secret-looking files are never read (the same list as the chat repository tools). Only the files above are read,
  and only their dependency names, versions and URLs are kept.
- A suggestion names the evidence and is shown to **A's PM only**. It reveals that project B exists and what it
  publishes, which the directory already shows to staff (§8). If B is **unlisted** (§8.1), no suggestion is made.
- A dismissed suggestion is remembered with its evidence and comes back only when the evidence changes, for example a
  new package.
- Versions: the relation keeps the version each repository of A resolves to, read from the lock file when present.
  The relations tab compares it with B's latest release ("ใช้ 2.1.0 · ล่าสุด 2.4.0").

### 4.5 Library projects

Nothing new is needed to register a library: it is a project with its repository. Three optional settings help:

- **Published packages (แพ็กเกจที่เผยแพร่):** filled from the repository's manifest, editable. This is what §4.4
  matches against, and what the directory lists.
- **Open to consumers:** relations from consumers are `active` without B's confirmation (D2).
- **Contract files (ไฟล์สัญญา):** globs of files that make up the public API (`src/runtime/components/**/*.vue` props,
  `*.d.ts`, `src/main/resources/graphql/*.graphqls`, `openapi.yaml`). They default to the contract patterns the runner
  already recognises (`*.graphql(s)`, `*.gql`, `schema.json`, OpenAPI/Swagger), plus `*.d.ts` and `README.md` for a
  package.

## 5. Posting a requirement from A to B

### 5.1 Where it starts

| Start | How |
|---|---|
| Chat (main way in) | "ขอให้ทีม nuxt-commons เพิ่ม prop `clearable` ให้ FormDate" in the personal chat, or in a staff-only thread of A's work item. The secretary finds the project (`find_projects`, §8.2), drafts the requirement in English with a Thai summary, and shows the **send card** (§10.4). |
| A's work item | **ขอจากโครงการอื่น** on the item or on a phase. The form is prefilled from the item. |
| A's phase plan | An external phase (§9). Confirming the plan prepares the request. A person sends it. |
| A runner's `ask_human` | When a run finds it needs a change in a library (for example a missing component prop), its question offers **ส่งคำขอไปยังโครงการ nuxt-commons** with the run's English description as the draft. |
| B's project page | **ส่งคำขอ** on the directory card or B's relations tab, for anyone on staff. |

**Who may send (D4).** Any staff member of A may draft a request. Sending one that **blocks A's work** (creates a
dependency) needs a PM, SA or DEV of A, the same people who may plan repositories today. Without a dependency it is
an ordinary request, which any staff member may already file in any active project.

### 5.2 What it carries

| Field | Notes |
|---|---|
| Title (team language) and summary | What is needed, in B's team language. The AI's English working text is kept for B's AI. |
| From project, requester, filed by | The person who asked, and A. Shown to B as "จาก his-portal · คุณ…". |
| Reason | Why A needs it, in A's words. Required. |
| Blocks | The A work item or phase that waits, if any. B sees its number, title and target date. B does not see its content. |
| Needed by | A date. Optional. It drives the reminders in §6.4. |
| Proposed interface | Optional. One or more API elements from the design model (§3.2 of the requirements workspace, the API kinds of 1.100.0): a component prop, a GraphQL field, a REST endpoint. B sees it as a readable card. |
| Acceptance | What "done" means to A ("FormDate accepts `clearable`; documented in the README"). |
| Condition | When A counts it as delivered: `released` (default for `uses_library`), `merged` or `deployed` (§6.2). |

It files a **request in B** with `source: project` and `sourceRef: { fromProjectId, fromWorkItemId, fromPhaseId,
relationId }`, through the existing `fileRequest`, so B's triage settings, SLAs and the AI suggestion apply as for any
request. A request is never filed in B's shared space (งานส่วนกลาง) from another project; the sender must pick a
project.

### 5.3 What B can do

B's triagers see it in B's inbox with a **จากโครงการอื่น** badge, and on a filter of the same name. The actions are
the inbox's own, with A kept informed:

| B's action | What A sees | A's dependency |
|---|---|---|
| **Accept** (convert to a work item in B, or attach to B's existing work item) | "รับเรื่องแล้ว: W-2210 (กำลังออกแบบ)", then the plain state of B's work item as it moves, and its target release. | Stays waiting. Now on B's work item. |
| **Merge** into another request (triage phase C) | "รวมกับคำขอ R-1188 ของโครงการ nuxt-commons". Several projects asking for the same thing become co-requesting projects. | Moves to the merged request. |
| **Already available** (a reject reason with a version) | "มีอยู่แล้วในรุ่น 2.3.0". | Met at once if A can move to that version. A's PM confirms. |
| **Ask back** (needs info) | A question on the requester's **คำถามถึงฉัน** and in A's outgoing panel. Any PM, SA or DEV of A may answer for A. | Waiting, with "โครงการ nuxt-commons ถามกลับ". |
| **Defer** to a date | "เลื่อนไว้ถึง 15 ม.ค. · reason". | Waiting. A's PM is told, because the date may be past A's needed-by date. |
| **Reject** with a reason | "ไม่ดำเนินการ · reason". | **Blocked**: A's PM decides: a workaround in A, a re-plan, or a talk with B (§6.3). |

- B's **AI suggestion** for the request (category, impact, urgency, duplicates) runs as for any request. One input is
  new: the number of projects and work items waiting on it. "3 projects wait for this" raises the impact suggestion.
- B's **internal note** stays internal. A reads only the reason written for the requester.
- **Moving a request** that came from A to another project (triage phase C) keeps the dependency and tells A.

## 6. Tracking the dependency

### 6.1 The dependency record

A **cross-project dependency** (การรอโครงการอื่น) links:

- **the waiting side:** A's work item, or one phase of it;
- **the provider side:** B's request. Once converted, it follows B's work item. Once that work is released, it follows
  B's release;
- **the condition** (§6.2) and the **needed-by** date.

One A item may wait on several projects. One B request may have several waiting projects.

### 6.2 Conditions

| Condition | Met when | Default for |
|---|---|---|
| `released` | B's work item is in a B release that is `released`, and the release's version satisfies A's range (for example `>= 2.4.0`). | `uses_library` |
| `merged` | B's work item's merge requests are merged into the default branch (or the release branch). | `calls_api`, when A only needs the contract to build against |
| `deployed` | B's change runs in a test environment A uses (from the test environments proposal). Until that exists, a person marks it. | `calls_api`, when A's tests call B for real |
| `done` | B's work item is done. Use this for work that ships no code (a decision, a document). | `related` |

A person in A may also mark a dependency **met by hand**, with a reason. Typical reasons: B shipped it outside Yoda,
or A found a workaround.

### 6.3 What happens to A's work

- **While waiting**, the phase (or the item's code step when it has no phases) is **held** with the new hold reason
  `waiting_on_project`. This reuses the coordinator's phase holds: no runner claims its tasks. Other phases of A that
  do not depend on it go on. The phase list shows a chip: **รอ nuxt-commons ≥ 2.4.0 · R-1203 กำลังพัฒนา**.
- **When the condition is met**, Yoda records `dependency.met` on both sides. It tells A's requester, the PM and the
  people on the waiting phase. It shows B's release notes for that version (the release's changelog in A's team
  language) and releases the hold:
  - where A's coordinator is on, it starts the phase, and for `uses_library` first adds or runs an **upgrade step**:
    a code task that bumps the dependency in A's manifests and lock files to the released version and runs codegen
    and tests (§9.3);
  - where it is off, the PM gets **เริ่มเฟสต่อ** with the same upgrade offer.
- **When B rejects**, the dependency becomes `blocked`. The hold stays with B's reason shown. A's PM chooses
  **ทำทางเลี่ยงในโครงการนี้** (re-plan without B: the coordinator's re-plan, or a person's edit), **ส่งคำขอใหม่**
  (with more context), or **ยกเลิกการรอ** (drop the dependency and release the hold).
- **When A no longer needs it** (A's item cancelled, or the phase removed), A's people are asked whether to withdraw
  the request in B. B's triagers see "ผู้ขอไม่ต้องการแล้ว" either way. Nothing in B is cancelled by A.

### 6.4 Dates and reminders

- When B's work item has a target date or target release, A sees it. If it is after A's needed-by date, both PMs are
  told once ("nuxt-commons วางแผนไว้รุ่น 2.5 (28 ก.พ.) แต่ his-portal ต้องการภายใน 15 ก.พ.").
- A needed-by date that passes with the dependency unmet is recorded once and sent to both PMs. Reminders go no
  further: B's own SLAs and triage rules decide B's pace.
- The dependency graph refuses a **cycle** (A waits on B, which waits on A), with both items named.

### 6.5 When the provider releases: who is affected

B's release page gains **โครงการที่ใช้** (consumers): every `active` relation to B, with the version each consumer
resolves to and the dependencies the release meets. For a release marked **breaking** (major version, the large
projects D7 flag), B's PM may send an **upgrade notice** to each consumer. It files a request of type `upgrade` in
each consumer's inbox, with the release notes and the migration notes. Each consumer triages it like any request.

## 7. Cross talk: asking another project

### 7.1 How a question flows

```
A's person or AI asks about B
        │
        ▼
1. Answer from B's published surface (contracts, release notes, shared knowledge, package README)
   ── found ─▶ answer in chat with sources (file @ tag, release 2.4.0, entry K-…)
        │ not found, or the person wants a human answer
        ▼
2. Question to B's contacts (คำถามจากโครงการอื่น), shown in B's incoming panel and on their คำถามถึงฉัน
        │ answered by a person in B
        ▼
3. Answer back in A's chat and on A's item. B's person may tick "บันทึกเป็นความรู้ที่แชร์" to save it as shared knowledge.
```

- **Tools in the secretary:** `find_projects` (§8.2), `project_surface` (read B's published surface: packages,
  versions, contract files at the latest release tag or default branch, release notes, shared knowledge), and
  `ask_project` (step 2: posts a question; the person confirms the card before it is sent).
- **Runners:** an agent task or code run of A may read B's **contract files** at a tag. This is the same read-only
  checkout the runner already does for upstream repositories, limited to B's contract globs (§4.5). It needs an
  `active` relation. The checkout goes through the code host connection that links B's repository; A's run never gets
  B's whole repository unless B's PM allows it for that relation (D7).
- **A question is not a request.** It creates no work in B and has no SLA. B's contacts see a count on their panel.
  A question unanswered after 3 business days is shown to B's PM once. If it turns out to need work, B's person
  presses **เปลี่ยนเป็นคำขอ** and it becomes a request in B's inbox with A as requester (§5).
- **Bots and project threads** keep refusing other projects for work. In staff-only threads (not LINE or Telegram
  groups a requester may read), they gain read access to the published surface of `active` related projects and the
  `ask_project` card (D9). The refusal message names the personal chat for anything else.

### 7.2 What A may see of B

| B's data | A's people | A's AI and runners | Notes |
|---|---|---|---|
| Name, description, PMs and contacts, directory card | ✓ all staff | ✓ | Unless B is unlisted (§8.1). |
| Published packages and versions, release dates | ✓ | ✓ | |
| Contract files at a release tag or the default branch | ✓ (rendered as API cards) | ✓ with an `active` relation | Secret-looking files never; secrets masked as in the repository tools. |
| Release notes (changelogs) of released versions | ✓ | ✓ | Planned, unreleased releases are not shown. |
| Knowledge B marked **shared with related projects** or **department** | ✓ | ✓ unless the entry is `noAi` | New share level (§12). |
| Requests A filed in B, and B's work items made from them | Number, title, plain state, target release, B's reason to the requester | ✓ | Not B's internal notes, assignees beyond the contact, or comments. |
| Questions A asked and B's answers | ✓ | ✓ | |
| B's other work items, discussions, meetings, comments, worklogs, unshared knowledge, infrastructure, runners, budgets | ✗ | ✗ | Only B's members see these, as today. |
| B's full repository | ✗ (unless a member, or the code host grants it) | ✗ unless B's PM allows it per relation (D7) | Code host rights are not widened by Yoda. |

### 7.3 Privacy and "do not send to AI"

- **B is `noAi`:** B's surface is still shown to A's people on the page, but `project_surface` and the runner
  checkout refuse it for A's AI. The secretary says plainly that project B does not allow AI ("โครงการ … ไม่อนุญาต
  ให้ส่งข้อมูลให้ AI"). A request to B carries no AI processing in B (already true for a `noAi` project's inbox).
  A's AI may still draft the request text from A's own content.
- **A is `noAi`:** A's content (the item it blocks, its description) is never put into B's AI suggestion. The
  request is marked `noAi` and B's inbox shows it without AI suggestions. The text a person writes in the request is
  B's to read.
- **`noAi` knowledge entries** are never shared to another project's AI, even if marked shared.
- **Restricted and clinical content:** a request or question marked restricted (patient data, sensitive defects)
  cannot be sent across projects. The sender is told to remove the sensitive part. A `clinical` B keeps its policy
  floors on whatever work B makes from A's request.
- **Requesters** (non-staff) never see relations, other projects or cross-project questions. A requester's own
  request filed in A and later passed on to B by A's triager stays visible to them on My requests as one request,
  with B's plain state.

## 8. Finding related projects

### 8.1 The project directory (ทำเนียบโครงการ, D5)

A new staff page lists every active project: its name, description, aliases, PMs, the packages it publishes, its API
kinds (GraphQL, REST, ...), and its relations. Search covers names, aliases, package names, and GraphQL type and field
names from contract files. A PM may mark a project **unlisted**. It then appears only to its members and admins, is
never suggested, and can still receive a request from someone who knows it (through an admin or a member).

Today staff see only projects they belong to. The directory is the one new place where staff see a project they are
not in, and it shows only the card.

### 8.2 In chat

- `find_projects(query)`: the secretary looks up a project by name, alias, package or API name ("โครงการไหนดูแล
  GraphQL type `PatientAllergy`"). It returns directory cards only. It uses the existing full-text and trigram search
  on names and package names; GraphQL names come from an index built from contract files when the relation job runs.
- When someone in a project chat or work item names a package or API that a **listed project publishes**, and no
  relation exists, the secretary offers one line: "his-portal ใช้ `@ramathibodi/nuxt-commons` ซึ่งเป็นโครงการ
  nuxt-commons ต้องการเชื่อมโยงไหมครับ" with **เชื่อมโยง** for a PM.

### 8.3 Frontend and backend registered apart

A frontend project and a backend project find each other through the evidence in §4.4: the frontend's codegen
points at the backend's schema or endpoint, or both projects link the same repository. Once a `calls_api` relation is
active, the backend's GraphQL schema becomes A's **upstream contract**. A's design AI and runners read it as they read
an upstream repository of the same project today. A's phase plan can then wait on B (§9).

## 9. A phase plan that spans projects

### 9.1 External phases

When A's design or phase-plan AI finds that the change needs something in a related project, it plans an
**external phase** (เฟสของโครงการอื่น). Typical findings: a design API element `extends` a type that lives in B's
contract, a needed component prop is missing in the library, or a run's `ask_human` asks for one.

- `work_item_phases` gains `kind: 'external'` and `external_project_id`. An external phase has a title, a scope in
  English, an acceptance, a condition (§6.2), and no repository of A. A's runners never claim it.
- A's later phases `dependsOn` it as usual: the backend contract first, the consumer after, as within one project.
- **Confirming the plan does not send anything.** A person in A presses **ส่งคำขอไปยัง nuxt-commons** on the
  external phase (or on the plan confirm dialog, which lists each external phase with a checkbox). This holds in
  auto-assign projects too: the coordinator may draft, but only a person sends to another project (D8).
- The external phase's state follows the dependency: `planned` (not sent), `running` (sent and waiting), `done`
  (condition met), `cancelled` (dependency dropped). A rejection holds the dependants with B's reason and asks A's
  PM, as in §6.3.

### 9.2 When A's people may write B's code (D10)

Some teams write the library change themselves. Two options:

- **(a) Contribution:** B's PM allows contributions from a related project. A's external phase then has a repository
  (B's) and A's runner opens a merge request in **B's** repository on a `yoda/xp-<id>` branch. The request in B is
  still filed. B's people review and merge, and B releases. A gets no other right in B.
- **(b) Request only:** A always asks and B always builds. Simpler; slower when B is a small team.

### 9.3 After B delivers

For `uses_library`, the phase after an external phase starts with an **upgrade step**. It bumps the version in A's
manifests and lock files, runs the codegen the runner already finds, builds and tests. It needs no new runner
feature: it is an ordinary code task with the release notes and migration notes in its pack. For `calls_api` with
`merged`, the runner's existing upstream checkout reads B's contract at the merged commit.

### 9.4 Example

```
his-portal W-3105 "เตือนแพ้ยาในหน้าคัดกรอง"
  P1  external → his-service (calls_api, merged)    "GraphQL: allergyAlerts(patientId) query"   R-1210 in his-service
  P2  external → nuxt-commons (uses_library, released ≥ 2.4.0)  "AlertBanner: dismissible + severity"  R-1211
  P3  his-portal/web  depends on P1, P2              upgrade nuxt-commons to 2.4.0, codegen, build the screen
```

P3 is held as **รอ his-service, nuxt-commons**. It starts when his-service merges the query and nuxt-commons
releases 2.4.0.

## 10. UI

Built with Vuetify and the design-refresh tokens: a clean enterprise look in blue, dark blue and gray. Primary
actions are blue. Waiting states are a muted amber chip; blocked is red text with an outline, never a full red fill.
Thai strings first, English strings in `i18n/`.

### 10.1 Project page: relations tab (ความเชื่อมโยง)

```
┌ his-portal ─ ภาพรวม · งาน · คำขอ · ความเชื่อมโยง · ตั้งค่า ─────────────────────────────┐
│ ใช้ (โครงการที่เราพึ่ง)                                                              │
│  ● nuxt-commons      ใช้ไลบรารี  @ramathibodi/nuxt-commons   ใช้ 2.1.0 · ล่าสุด 2.4.0  [ดูสิ่งที่เปิดให้] │
│  ● his-service       เรียก API   GraphQL (42 types)           คู่ระบบ                  [ถามโครงการ]   │
│ ถูกใช้โดย                                                                            │
│  – ไม่มี                                                                             │
│ Yoda แนะนำ (2)                                                                       │
│  ○ rama-spring-boot  พบใน his-batch/pom.xml:31   [เชื่อมโยง] [ไม่ใช่]                     │
│ สิ่งที่โครงการนี้เปิดให้โครงการอื่น   แพ็กเกจ · ไฟล์สัญญา · บันทึกรุ่น · ความรู้ที่แชร์  [แก้ไข]       │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

### 10.2 Incoming and outgoing panel (คำขอระหว่างโครงการ)

On the project's **คำขอ** tab and on `/inbox`, a second panel with two lists:

- **ขาเข้า (incoming):** requests and questions from other projects. Columns: from project, title, blocks (A's item
  and needed-by), state, age. The panel sorts by the number of projects waiting.
- **ขาออก (outgoing):** what this project asked of others: to project, title, B's plain state, the A work waiting,
  needed-by, and B's target release. Rows that B asked back on come first.

### 10.3 Work item and phases

A dependency chip on the phase list and the item header: **รอ nuxt-commons ≥ 2.4.0 · R-1211 กำลังพัฒนา (รุ่น 2.4
· 12 ก.พ.)**. Clicking it opens a side panel with B's plain history of the request, the questions, and the actions
(mark met by hand, drop the wait, send again).

### 10.4 Chat cards

- **Send card** (ส่งคำขอไปยังโครงการอื่น): to project (with its PM), title and summary in Thai, reason, blocks, needed
  by, the proposed interface as an API card, the condition. Buttons **ส่งคำขอ**, **แก้ไข**, **ยกเลิก**. Nothing is sent
  before the button.
- **Answer card:** the secretary's answer from B's surface, with source chips (`schema.graphqls @ v2.4.0`, `บันทึกรุ่น
  2.4.0`, `ความรู้ K-88`). Then **ถามทีม nuxt-commons โดยตรง** if it is not enough.
- **Question card** (to B's contacts): the question, who asks, for which A item. Buttons **ตอบ**, **เปลี่ยนเป็นคำขอ**.
- **Delivered card** (to A): "nuxt-commons 2.4.0 ออกแล้ว มี AlertBanner แบบปิดได้ตามที่ขอ" with release notes and
  **เริ่มเฟสต่อ (อัปเกรดเป็น 2.4.0)**.

## 11. Permissions and audit

| Action | Staff of A | PM / SA / DEV of A | PM of A | Triager of B | PM of B | Admin |
|---|---|---|---|---|---|---|
| See the directory and B's card and surface | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Declare or confirm a relation from A | – | – | ✓ | – | – | ✓ |
| Accept or decline a relation to B; set B's surface, contacts, open-to-consumers, unlisted | – | – | – | – | ✓ | ✓ |
| Ask B a question (`ask_project`) | ✓ | ✓ | ✓ | | | ✓ |
| File a request in B (no dependency) | ✓ | ✓ | ✓ | | | ✓ |
| File a request that blocks A's work; mark a dependency met; drop a wait | – | ✓ | ✓ | | | ✓ |
| Send an external phase | – | ✓ | ✓ | | | ✓ |
| Triage, accept, reject, merge, ask back on the request in B | | | | ✓ (per triage D4) | ✓ | ✓ |
| Answer a question from A | | | | B's contacts and members | ✓ | ✓ |
| Allow contributions or full-repository read for a relation (D7, D10) | | | | | ✓ | ✓ |

- **The AI acts with the person's rights** (as today) and never more. No AI action sends anything to another project
  without a person's button press.
- **Every step is an event on both projects**: `relation.suggested | proposed | activated | declined | ended`,
  `xp_request.sent`, `request.*` (as today, in B), `dependency.created | met | blocked | dropped`,
  `xp_question.asked | answered | converted`, `surface.read` (who, which project, which files, never the content;
  like `chat_repo_reads`). Settings changes go to the audit log with the actor.
- **Rate limits:** at most 20 cross-project questions per person a day and 50 requests per project a day, so a
  runaway coordinator or script cannot flood another team. Both are department settings.

## 12. Data model

```ts
project_relations: {
  id uuid pk
  consumerProjectId uuid → projects, providerProjectId uuid → projects   // for `related`, the lower id first
  kind text                     // uses_library | calls_api | related
  state text                    // suggested | proposed | active | ended
  what jsonb                    // { packages: [{ name, range, resolved, repoId }], contracts: [{ repoId, path, style }], endpoints: [] }
  evidence jsonb                // [{ repoId, path, line, text }] for suggestions
  contacts uuid[]               // B's contacts for this relation; empty = B's defaults
  allowFullRead boolean, allowContrib boolean   // D7, D10, set by B's PM
  createdBy, confirmedBy, endedBy, endedReason, createdAt, updatedAt
  unique (consumerProjectId, providerProjectId, kind)
}
project_surface: {              // one row per project (or columns on projects)
  projectId pk → projects
  packages jsonb                // [{ ecosystem: npm | maven | ..., name, repoId }]
  contractGlobs jsonb           // per repo
  openToConsumers boolean, unlisted boolean
  defaultContacts uuid[]
}
cross_dependencies: {
  id uuid pk
  waitingWorkItemId uuid → work_items, waitingPhaseId uuid null → work_item_phases
  providerProjectId uuid → projects
  requestId uuid → requests     // follows to the work item and release through the request
  condition text                // released | merged | deployed | done
  versionRange text null        // for released
  neededBy date null
  state text                    // waiting | met | blocked | dropped
  metAt, metBy (null = Yoda), metReason, createdBy, createdAt
}
xp_questions: {
  id uuid pk
  fromProjectId, toProjectId, fromWorkItemId null, askedBy
  question text, workingText text   // team language, English
  answer text null, answeredBy, answeredAt, savedEntryId null, convertedRequestId null
  state text                    // open | answered | converted | withdrawn
}
```

Changes to existing tables:

- `requests.source` gains `project`. `RequestSourceRef` gains `fromProjectId`, `fromPhaseId` and `relationId`
  (`fromWorkItemId` exists). Requests gain `no_ai` and `restricted` (planned in the triage design §14.1, not built yet),
  needed here for §7.3.
- `work_item_phases.kind` (`repo` default | `external`) and `external_project_id`. A hold reason
  `waiting_on_project`.
- `knowledge_entries.share` (`none` default | `related` | `department`). A `related` entry is readable by projects with an `active`
  relation to its project; `department` makes a project entry readable department-wide without moving it to the
  department scope.
- `releases.breaking boolean` (from its items' D7 flag) for the upgrade notice (§6.5).
- `events.project_id` already scopes timelines; cross-project events are written once per side.

## 13. Code

- A new `apps/core/src/relations/` module: `service.ts` (relations, surface settings), `detect.ts` (the manifest
  and codegen matcher of §4.4: plain parsers for `package.json`, lock files, `pom.xml`, `build.gradle(.kts)`, codegen
  and generator configs; no AI), `surface.ts` (reading contract files at a tag through the code host connection, with
  the chat repository tools' secret filter and masking), `dependencies.ts` (conditions, the met check on release,
  merge and done events, holds), `questions.ts`.
- `requests/service.ts`: `fileRequest` accepts `source: 'project'` with the dependency in the same transaction.
  The existing state changes notify the waiting side through one hook (`onRequestState`).
- The release service calls `dependencies.onReleased(releaseId)`. The merge request watch calls `onMerged`. The work
  engine calls `onDone`.
- The coordinator: the hold reason `waiting_on_project`; external phases are skipped by runner offers; the re-plan
  understands `external` phases.
- The secretary: tools `find_projects`, `project_surface`, `ask_project` and `propose_xp_request` (the send card).
  `requireInScope` gains one exception: the read-only surface of an `active` related project in staff-only threads
  (D9).
- The runner: the existing upstream checkout gains a source type "another project's contract files at a tag", sent
  by core in the pack. No new runner capability.
- Portal: `pages/projects/[id]/relations.vue`, `pages/directory/index.vue`, `components/xp/` (relation list,
  surface editor, incoming and outgoing panel, dependency chip and panel, chat cards).

## 14. Phases

| Phase | Scope |
|---|---|
| **A. Relations and the directory** | `project_relations`, `project_surface`, the relations tab, the directory, manifest detection and suggestions (§4.4), versions in use against latest, `find_projects`. |
| **B. Requests across projects and waiting** | Send card and form, `source: project`, incoming and outgoing panels, `cross_dependencies` with all four conditions, holds and resume, delivered card, reminders, cycle check. |
| **C. Cross talk** | Published surface reading for people and AI, `project_surface` and `ask_project` tools, `xp_questions`, shared knowledge level, `noAi` and restricted rules, staff-thread exception for bots (D9), runner contract checkout. |
| **D. Plans across projects** | External phases, the send step at plan confirm, upgrade step, consumers list and upgrade notice on releases, contributions (if D10 is (a)). |

Phase B works before triage phase C ships: a request from A is a new request, and only **merge** of cross-project
requests waits for triage phase C. Each phase is a release on its own, with `docs/guides/staff.md` and the Thai guide
updated in the same release.

**AI cost.** Detection and the dependency checks use no AI. Drafting a send card and answering from the surface are
one secretary turn each, as any chat turn (about $0.01–0.03 with the draft model). B's AI suggestion on an incoming
request is the inbox's existing call. Contract files are capped per answer as the repository tools are (12 calls, 16k
characters per call), so a large schema is searched, not sent whole.

## 15. Out of scope

- Shared work items owned by two projects. A dependency links two items; each project owns its own.
- Package registry integration (reading npm or Maven registries for versions). Versions come from B's Yoda releases
  and tags. A registry reader can come later.
- Automatic upgrades of every consumer when a library releases. The upgrade notice files requests; each consumer
  decides.
- Cross-department relations. All projects are in one Yoda department today.
- Merging two projects that turn out to be the same (§4.4 only points it out).

## 16. Decisions for the owner

| # | Decision | Options | Recommended |
|---|---|---|---|
| D1 | Relation kinds | (a) `uses_library`, `calls_api` (shown as a frontend–backend pair), `related`; (b) one generic "depends on" | **(a)**: the kind sets the default condition (released or merged) and what A may read. |
| D2 | Who confirms a relation | (a) A's PM declares, B's PM accepts; a project marked **open to consumers** accepts library consumers without asking; (b) B's PM always accepts; (c) A alone | **(a)**: libraries are made to be used; services keep control. |
| D3 | Suggesting relations | (a) from manifests, codegen and generator configs, env examples, shared repositories, with plain code; a PM confirms; (b) also by AI reading the code; (c) no suggestions | **(a)**: deterministic, cheap, with evidence; AI can come later for the leftovers. |
| D4 | Who may send a request to another project | (a) any staff member of A may file one; one that **blocks A's work** needs a PM, SA or DEV of A; (b) PMs only; (c) anyone, including requesters | **(a)**: matches who may plan repositories today. |
| D5 | Project directory | (a) visible to all staff with a card only; PMs may mark a project unlisted; (b) members only, as today (find by asking an admin) | **(a)**: without it, separately registered frontend and backend cannot find each other. |
| D6 | Default condition for "delivered" | (a) `released` for libraries, `merged` for APIs, `done` for related; changeable per request; (b) always `done` | **(a)** |
| D7 | What A's AI and runners may read of B | (a) the published surface (contracts at a tag, release notes, shared knowledge) with an `active` relation; the whole repository only if B's PM allows it per relation; (b) the surface only, never the repository; (c) everything a code host token can read | **(a)** |
| D8 | Can an AI send to another project | (a) never: the AI drafts, a person in A sends, also in auto-assign projects; (b) the coordinator may send in auto-assign projects | **(a)**: another team's inbox is not ours to fill. |
| D9 | Project bots and project threads | (a) still refuse other projects' work; in staff-only threads they may read related projects' surface and show the ask/send cards; LINE and Telegram groups unchanged; (b) unchanged: refer everything to the personal chat | **(a)** |
| D10 | A writing B's code | (a) allowed when B's PM enables contributions for the relation: A's runner opens a merge request in B's repository, B reviews and releases; (b) never: always a request | **(a)**, off by default. |
| D11 | Shared knowledge | (a) a new share level "related projects" besides project and department; `noAi` entries never reach another project's AI; (b) department only | **(a)** |
| D12 | Breaking releases | (a) B's PM may send an upgrade notice that files an `upgrade` request in each consumer's inbox; (b) only show consumers on the release page | **(a)** |
| D13 | Questions to another project | (a) answered from the surface first, then to B's contacts with no SLA, shown to B's PM after 3 business days, convertible to a request; (b) always a request | **(a)**: most questions are about the contract and need no work. |
| D14 | Limits | (a) 20 cross-project questions per person a day, 50 requests per project a day (department settings); (b) none | **(a)** |

## 17. Related

- [request-triage.md](request-triage.md): the inbox, triage roles, states, merge and move (phase C).
- [multi-repo-work.md](multi-repo-work.md) and [repo-order-and-mr-watch.md](repo-order-and-mr-watch.md): order and
  readiness across repositories inside one project, which §6 and §9 extend across projects.
- [phase-coordinator-proposal.md](phase-coordinator-proposal.md): holds and re-plans.
- [agent-tasks-proposal.md](agent-tasks-proposal.md) §6: effective permissions and `noAi`.
- [large-project-proposal.md](large-project-proposal.md): releases, release trains, the breaking-change flag.
- [design-api-kinds.md](design-api-kinds.md): the API cards used for the proposed interface.
- [language-settings.md](language-settings.md): working and team languages.
