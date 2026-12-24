# Workflows that fit the work: a built-in library, customization, and AI choosing the workflow (proposal)

Status: **approved 2026-12-03**: the owner approved every §12 recommendation (D1–D14) as written. **Phase A shipped
in 1.34.0**: the twelve built-in workflows, feature requests to `new-feature` and open-ended request types, AI
selection at intake and in the create dialog (high / medium / low), the policy floors (D5), the auto-apply rules
(D3), switching (D9), the OPS and OWNER roles (D11), incidents (D12) and the create dialog preselect (D14).
Notes from building it: attempts a switch leaves behind keep their workflow version (`tasks.template_id`), so the
timeline and task pages still read them; service levels are checked with the secretary's 15-minute sweep; an admin
override of a floor is not built (none is needed while the floors are the four tags). **Phase B shipped in 1.36.0**:
department and project workflows, clone to edit, the visual editor with parallel tasks (D7), skip rules, checks,
locked policy floors (D5), drafts and versions with safe moves (D8), permissions (D6), JSON import and export, the
department policy and the audit. Notes from building it: keys are unique across scopes (a clone gets a new key and
never shadows its original, unlike §6.1's same-key rule); "Original updated" takes the original's new version as a
draft or dismisses it, rather than merging (once adopted, the editor shows its changes against the published version); skip rules use five facts (request type,
priority, no repository, no test environment, intake confirmed); project workflows are offered in their project but
not in the chat secretary's request catalogue, which lists built-in and department ones. After the security review:
floor approvals count only where placed after the system-changing work, outside intake and never optional (checked
at publish and at run time); the AI never completes one; moves refuse any undone task left behind; custom keys start
with `x-`; presets a workflow cannot start are refused at publish. **Phase C shipped in 1.37.0**: adaptive steps
(D10: the AI suggests skipping an optional step or adding one from a four-step library as an item enters a step;
additions apply with a notice, skips follow the propose / auto rules, floors are never touched), learning from
corrections (D13: a project's own corrected picks as examples, never `no_ai` or `sensitive` rows) with the §9.2
calibration hold, and the workflow overview (§9.3). Notes from building it: adaptations live on the item, not in
the workflow, so items with added steps stay on their version and a switch drops them; one suggestion per item and
step; an auto skip never follows another on the same item. Phase D is next.

Owner request: "Now every job goes through the same workflow. I don't want one size fits all. Make workflows
customizable, have common templated workflows built in, and let AI determine the proper workflow."

Inputs read (main at 1.29.0):

- `apps/core/src/workflow/templates/{software-change,bug-fix,defect}.json`, `apps/core/src/workflow/seed.ts`
- `packages/shared/src/work.ts` (`WorkflowTemplateDef`, `validateTemplate`, `IntakeRequestType`)
- `apps/core/src/secretary/intake.ts` (`intakeCatalog`, `confirmIntake`, `heldReason`), `apps/core/src/secretary/tools.ts` (`propose_work_item`)
- `apps/core/src/work/engine.ts` (`progressWorkItem`, `reopenWorkItem`), `apps/core/src/work/guards.ts`, `apps/core/src/work/queries.ts` (`listTemplates`)
- `apps/portal/app/components/WorkItemCreateDialog.vue`, `apps/core/src/routes/gitlab.ts` (issue import), `apps/core/src/defects/service.ts`
- `packages/shared/src/agent-tasks.ts` (presets), `packages/shared/src/projects.ts` (roles, `autonomy`, `aiIntake`)
- `docs/design/infra-assets-proposal.md` (phase C, approval rules), PR #90 (file templates, in flight)

## Contents

1. Summary
2. Where we are today
3. Why everything ends up in the same workflow
4. Principles
5. The built-in library
6. Customization
7. AI chooses the workflow
8. Adaptive steps
9. Learning and reporting
10. Risks and guard rails
11. Phases
12. Decisions for the owner
13. Not in scope

## 1. Summary

- Ship **twelve small built-in workflows** for a hospital IT and development department, from "quick fix" to
  "incident". The current three keep their keys and behaviour.
- Let admins (department) and PMs (project) **clone a built-in and edit it** in a Thai-first visual editor, with
  versions, validation and policy floors (approvals that customization cannot remove).
- At intake and on create, **the AI proposes the workflow** with a reason and a confidence. In `propose` projects a
  person confirms it. In `auto-assign` projects it applies only when confident, never to a lighter workflow than the
  request's risk calls for, and within the existing guard rails.
- Later, the AI may **suggest skipping optional steps or adding steps**, and Yoda **learns** from corrections and
  reports cycle time per workflow.
- Phases: **A** library + AI selection, **B** editor, **C** adaptive steps and learning.

## 2. Where we are today

### 2.1 Templates

| Key | Thai name | Steps (tasks) | Offered to |
|---|---|---|---|
| `software-change` | เปลี่ยนแปลงระบบ | intake (PM accept) → ba (AI draft, requester answers, BA clarify, BA approve) → sa (agent `explore`, AI design draft, SA approve) → dev (AI `code-change`, AI test draft, DEV review) → qc (test-deployment gate, QC verify, QC approve-release held by blocking defects) → close (requester accepts, PM closes) | Create dialog, secretary, intake types `change`, `feature`, `data`, `access` |
| `bug-fix` | แก้ไขข้อผิดพลาด | intake → dev (agent `investigate`, AI `code-change`, AI test draft, DEV review) → qc (as above) → close | Create dialog, secretary, intake type `bug`, GitLab issue import default, Tester "bug fix request" |
| `defect` | รายงานข้อบกพร่อง | triage (QC) → fix (DEV fix, DEV review) → verify (requester retest, QC close) | Yoda Tester only (`EXTENSION_ONLY_TEMPLATES`) |

- Templates are JSON files in the repository. `seedTemplates` validates them at boot and inserts a new row in
  `workflow_templates` (key, version, definition) only when the definition changed. There is no editor; a change
  needs a release.
- A work item keeps the template version it started with (`work_items.template_id`). Nothing moves an item to a
  newer version or to another template.
- A template is steps in order. Tasks in a step run in parallel unless `dependsOn` names an earlier task of the
  same step. Steps never run in parallel and are never skipped by rule.
- Task types: `ai` (with a capability: `draft-text`, `analyze-repo`, `code-change`, `run-tests`, `agent` with a
  preset and goal), `human`, `review`, `approval`. Extras: `gate: test-deployment`, `heldByBlockingDefects`.
  PR #90 adds `fileTemplate` on runner-backed AI tasks.
- Roles: `PM`, `BA`, `SA`, `DEV`, `QC` and `REQUESTER`. There is no role for an infrastructure owner, a system
  owner or a data owner.
- Only two automatic skips exist: an agent step with no repository or agent runner completes with a note, and the
  test-deployment gate completes at once when the project has no test environment.

### 2.2 How a workflow is chosen today

| Entry | How the template is chosen |
|---|---|
| Secretary intake (chat) | The AI triages the message into one of five fixed request types (`bug`, `change`, `feature`, `data`, `access`). Each type maps to the one template whose `intake.types` lists it. The AI never chooses the template, only the type. |
| Secretary `propose_work_item` | The AI names any template key; a PM or the person confirms the card. |
| Create dialog (portal) | The person picks one of the templates; the dialog preselects the first one by key, which is `bug-fix`. |
| GitLab issue import | `bug-fix` unless the caller passes a key. |
| Yoda Tester | `defect`, or `bug-fix` for a "bug fix request". |

### 2.3 Modes and guard rails that already exist

- `propose` projects: every step advance is a proposal the PM confirms. `auto-assign` projects advance unless a
  guard rail trips (`requester_changes`, `rework`, `repeated_rework`, `ai_low_confidence`, `high_priority`,
  `ai_budget`, `no_assignee`), which turns the advance into the same proposal with the reason.
- `aiIntake`: in `auto-assign` projects a confirmed, complete and confident chat summary may complete the intake step.
- `noAi` projects never reach the AI.

## 3. Why everything ends up in the same workflow

1. **One template owns four of the five request types.** `software-change` serves `change`, `feature`, `data` and
   `access`. A request for a monthly Excel report or a new account runs BA requirements, SA design with a code
   exploration agent, an AI code change, a test deployment and a release approval.
2. **There are only two real choices.** `defect` is Tester-only, so people and the secretary pick between
   `software-change` and `bug-fix`.
3. **Defaults lean one way.** The create dialog preselects `bug-fix`, and GitLab issue import defaults to it. A
   person in a hurry keeps the default.
4. **No step is optional.** A one-line label change in a `change` request goes through BA and SA like a new module.
   The only skips are the two automatic ones in §2.1.
5. **The request types are a fixed enum in code.** Incidents, infrastructure changes, documents, meetings,
   research and releases have no type, so the secretary files them as `change` or `feature`.
6. **Nothing is customizable without a release.** Templates live in the repository; a PM cannot adapt one to the
   project.
7. **Requester-facing step labels are keyed by step key** (`intake`, `ba`, `sa`, `dev`, `qc`, `close` in the portal
   strings). A new step key has no requester label, which quietly discourages new templates.

Projects are **not** bound to one template: there is no template field on `projects`. The sameness comes from the
catalog and the defaults, not from a binding.

## 4. Principles

- **Small and fit for purpose.** Each built-in workflow has the fewest steps that its risk allows.
- **Policy floors, not trust.** Required approvals live in a department policy that no workflow, customization or
  AI choice can remove (§10).
- **The AI proposes; the mode decides.** The same `propose` / `auto-assign` rules and guard rails as today.
- **Never ask the team for what Yoda knows.** Selection uses the project's context (repositories, test
  environments, infrastructure assets, team, history) before asking anyone.
- **In-flight work is safe.** A work item never changes workflow or version without a person's decision.
- **Thai first.** Every name, label and instruction is `{ th, en }` and the editor shows Thai first.

## 5. The built-in library

### 5.1 Overview

Legend: ✋ human, 👁 review, ✅ approval, 🤖 AI draft, 🛠 runner agent (preset), ⚙ gate Yoda completes. Roles in
brackets. "Floor" marks an approval the department policy requires (§10.2).

| # | Key | Thai name | When | Steps | Typical size |
|---|---|---|---|---|---|
| 1 | `quick-change` | งานแก้ไขเล็กน้อย | Text, label, config value, small layout change; one system; no data change | 4 | hours |
| 2 | `bug-fix` (existing) | แก้ไขข้อผิดพลาด | A user reports something broken | 4 | days |
| 3 | `defect` (existing) | รายงานข้อบกพร่อง | A tester reports a defect (Yoda Tester) | 3 | days |
| 4 | `software-change` (existing) | เปลี่ยนแปลงระบบ | A change to how an existing system works | 6 | weeks |
| 5 | `new-feature` | พัฒนาความสามารถใหม่ | New capability, new screens or modules, several units | 7 | weeks–months |
| 6 | `data-request` | ขอข้อมูล / รายงาน | A one-off extract or a recurring report | 4 | days |
| 7 | `infra-change` | เปลี่ยนแปลงโครงสร้างพื้นฐาน | Server, container, DNS, certificate, database change | 4 | days |
| 8 | `access-request` | ขอสิทธิ์การใช้งาน | Account, role or permission in a system | 3 | hours–days |
| 9 | `document` | จัดทำเอกสาร / การประชุม | A document, deck, agenda or minutes | 3 | days |
| 10 | `research` | ศึกษา / สืบค้น | A question to investigate; output is a report, not a change | 3 | days |
| 11 | `release` | นำขึ้นระบบจริง | Deploy a tested version to production | 3 | hours–days |
| 12 | `incident` | เหตุขัดข้อง | Production is down or degraded now | 4 | hours |

`software-change` and `bug-fix` stay as they are (same keys and steps) so existing items and habits keep working.
`new-feature` is `software-change` with a separate design review and an explicit scope sign-off. Once it exists,
the `feature` request type maps to it instead.

### 5.2 Each workflow

**1. `quick-change` · งานแก้ไขเล็กน้อย**

| Step | Tasks |
|---|---|
| รับเรื่อง (intake) | ✅ PM accepts, confirming it is small (AI may complete in `auto-assign`, §2.3) |
| พัฒนา (dev) | 🤖 `code-change` [DEV] → 👁 DEV reviews |
| ทดสอบ (qc) | ⚙ test-deployment [DEV] → ✋ requester checks on test |
| ปิดงาน (close) | ✅ PM closes (floor when the system is clinical: QC approve-release, §10.2) |

Output: one merge request, merged and deployed to test. Guard: Yoda switches to `software-change` by proposal when
the change touches a migration, more than N files (default 10) or a second repository (§8).

**2. `bug-fix`** and **3. `defect`**: unchanged (§2.1).

**4. `software-change`**: unchanged, but BA and SA steps become **optional with skip rules** in phase C (§8).

**5. `new-feature` · พัฒนาความสามารถใหม่**

| Step | Tasks |
|---|---|
| รับเรื่อง | ✅ PM accepts |
| วิเคราะห์ความต้องการ | 🤖 draft requirements [BA] → ✋ requester answers → ✋ BA clarifies → ✅ **requester signs off scope** |
| ออกแบบระบบ | 🛠 `explore` [SA] → 🤖 design draft [SA] (file template, e.g. the department's design document) → 👁 DEV reviews feasibility → ✅ SA approves |
| พัฒนา | 🤖 `code-change` [DEV] ‖ 🛠 `tests` [QC] → 👁 DEV reviews |
| ทดสอบ | ⚙ test-deployment → ✋ QC verifies → ✋ requester UAT → ✅ QC approve-release (held by blocking defects) |
| นำขึ้นระบบจริง | ✋ DEV releases (or links a `release` item) |
| ปิดงาน | ✅ requester accepts → ✅ PM closes |

Outputs: requirements and design documents (kept as knowledge), merge requests, test cases.

**6. `data-request` · ขอข้อมูล / รายงาน**

| Step | Tasks |
|---|---|
| รับเรื่อง | ✅ PM accepts. **Floor:** when the request involves patient-identifiable data, ✅ a data owner approves (PDPA) before any work |
| จัดทำข้อมูล | 🛠 `analysis` or `report` [DEV] (query drafted against the project's documented schema, never run on production by the AI) → ✋ DEV runs it and attaches the result |
| ตรวจสอบ | 👁 a second DEV or QC checks numbers and de-identification |
| ส่งมอบ | ✅ requester accepts. For a recurring report: ✋ DEV schedules it and records where it runs |

Outputs: the file (xlsx, csv or pdf, from a file template when the department has one) and the query, kept as
knowledge. No code release, no test deployment.

**7. `infra-change` · เปลี่ยนแปลงโครงสร้างพื้นฐาน** (ties into infra phase C)

| Step | Tasks |
|---|---|
| รับเรื่อง | ✅ PM accepts; the AI names the affected assets from the inventory |
| วางแผน | 🛠 `infra-change` [DEV] produces an infra change plan (the existing plan card) |
| อนุมัติและดำเนินการ | ⚙ **new gate `infra-change`**: completes when the linked infra change is applied and verified. Approvals are the infra approval rules (`infra-assets-proposal.md` §6.3), not copied into the workflow, so customization cannot weaken them |
| ปิดงาน | ✋ requester confirms the effect → ✅ PM closes |

Production changes stay level C (an MR through the ops pipeline); the gate waits for the pipeline result. This
needs one link that does not exist yet: `infra_changes.work_item_id` (today it is always null).

**8. `access-request` · ขอสิทธิ์การใช้งาน**

| Step | Tasks |
|---|---|
| รับเรื่อง | ✅ **Floor:** the system owner (or PM) approves. Administrator-level access needs a second approver and an end date |
| ดำเนินการ | ✋ DEV grants it and records what was granted (never a password in Yoda) |
| ยืนยัน | ✋ requester confirms it works |

No AI step: the AI only fills the request from what Yoda knows (system, role names, the person). Output: an audit
entry. A reminder fires on the end date for temporary access.

**9. `document` · จัดทำเอกสาร / การประชุม**

| Step | Tasks |
|---|---|
| รับเรื่อง | ✅ PM accepts |
| จัดทำ | 🛠 `report`, `deck`, `agenda`, `minutes` or `translate` [BA or the assignee] with a file template → ✋ the author edits |
| ตรวจและส่งมอบ | 👁 a reviewer → ✅ requester accepts |

Output: the file, kept as knowledge.

**10. `research` · ศึกษา / สืบค้น**

| Step | Tasks |
|---|---|
| ตั้งคำถาม | ✅ PM accepts and confirms the question and the time box |
| ศึกษา | 🛠 `research` (web) or `explore` (code) [SA or DEV] → ✋ the assignee completes the findings |
| สรุปผล | 👁 a reviewer → ✅ requester accepts. Option: "create a follow-up work item" with the suggested workflow |

Output: a report with sources, kept as knowledge.

**11. `release` · นำขึ้นระบบจริง**

| Step | Tasks |
|---|---|
| เตรียม | 🤖 release notes from the merged items [DEV] → ✅ **Floor:** QC confirms every included item passed test and no blocking defect is open |
| นำขึ้น | ✅ PM approves the window → ✋ DEV deploys through the project's pipeline (Yoda never deploys, test-environments D2) |
| ตรวจหลังขึ้นระบบ | ✋ DEV or QC smoke-checks → ✅ PM closes |

Output: release notes, the list of included work items, the deployment record.

**12. `incident` · เหตุขัดข้อง**

| Step | Tasks |
|---|---|
| รับแจ้ง | ✋ on-call DEV acknowledges (SLA: 15 minutes for urgent) |
| กู้ระบบ | 🛠 `investigate` (with infra read access) ‖ ✋ DEV restores service, with a running timeline |
| ยืนยัน | ✋ requester or QC confirms service is back |
| ทบทวน | 🤖 post-incident review draft [DEV] → ✅ PM approves; follow-ups become `bug-fix` or `infra-change` items |

The intake step of an incident is never held for a proposal: in `propose` projects the PM is notified at once and
work starts (§10.3).

### 5.3 Request types

The request type enum grows to match the library: `bug`, `change`, `small-change`, `feature`, `data`, `access`,
`infra`, `document`, `research`, `release`, `incident`. Each built-in workflow declares the types it serves (and
the questions for each, as today). The secretary still triages into a type, but the type no longer fixes the
workflow on its own (§7).

### 5.4 Engine additions the library needs

| Addition | Used by |
|---|---|
| New roles: `OPS` (infrastructure), `OWNER` (system or data owner, set per project or per asset) | `infra-change`, `access-request`, `data-request` |
| Gate `infra-change` (completes on applied and verified infra change); link `infra_changes.work_item_id` | `infra-change` |
| Task `sla` (`{ respondMinutes, completeHours }`) with a reminder and an escalation to the PM | `incident`, `access-request` |
| Requester labels per step in the template (`requesterLabel: { th, en }`), with the current key-based labels as fallback | all new workflows |
| `optional` and `skipWhen` on steps and tasks | phase C (§8) |
| `policyTags` on a workflow (`clinical`, `patient-data`, `production`, `access`) | policy floors (§10.2) |

## 6. Customization

### 6.1 Scopes

| Scope | Who edits | Visible to | Notes |
|---|---|---|---|
| Built-in | Nobody (ships with Yoda) | Everyone | Updated by Yoda releases. Can be hidden per department or project |
| Department | Admins | All projects | Usually a clone of a built-in, adapted to the department |
| Project | The project's PMs and admins | That project | Clone of a built-in or department workflow, or new |

Each project has an **enabled set** (which workflows people and the AI may use there) and a **default** for each
request type. A project workflow with the same key as a department or built-in one wins in that project, the same
rule as file templates in PR #90.

### 6.2 Clone and edit

"ทำสำเนาเพื่อแก้ไข" (clone to edit) copies a workflow into the department or project scope with a new key and
`basedOn: { key, version }`. When the original gets a new version, the clone shows "ต้นฉบับมีรุ่นใหม่" with a
diff; the editor may merge it or ignore it. Clones never update by themselves.

### 6.3 The editor (Thai first)

One page per workflow, three panes:

```
┌ ขั้นตอนของงาน: งานแก้ไขเล็กน้อย (โครงการ HIS) · ร่าง รุ่น 3 ───────────── [ตรวจสอบ] [เผยแพร่] ┐
│ ขั้น                │ แผนภาพ                                          │ รายละเอียดงานย่อย         │
│ ① รับเรื่อง          │  [รับเรื่อง] → [พัฒนา] → [ทดสอบ] → [ปิดงาน]       │ ชื่อ (ไทย / อังกฤษ)        │
│ ② พัฒนา             │               ├ 🤖 แก้โค้ด                        │ ประเภท: งาน AI / คน /      │
│ ③ ทดสอบ             │               └ 👁 ตรวจโค้ด                       │   ตรวจทาน / อนุมัติ         │
│ ④ ปิดงาน            │                                                 │ บทบาท · ทำต่อจาก          │
│ [+ เพิ่มขั้น]          │  ⚠ ขั้น "ปิดงาน" ต้องมีการอนุมัติ (นโยบาย)          │ ชุดคำสั่ง AI · แม่แบบไฟล์  │
└────────────────────┴─────────────────────────────────────────────────┴──────────────────────────┘
```

| Concept | Thai label | Editor control |
|---|---|---|
| Workflow | ขั้นตอนของงาน | Name, description, request types it serves, policy tags |
| Step | ขั้น | Add, reorder, rename; requester label (ข้อความที่ผู้ขอเห็น) |
| Task | งานย่อย | Type, role, title, instructions, depends on (ทำต่อจาก) |
| Approval | การอนุมัติ | Approval task; floors shown locked 🔒 |
| Condition / skip rule | เงื่อนไขการข้าม | "ข้ามเมื่อ…" picker over known facts (§8.1) |
| Parallel | ทำพร้อมกัน | Tasks with no "ทำต่อจาก" in a step; parallel steps are D7 |
| Agent step | งาน AI (runner) | Preset (ชุดคำสั่ง AI), goal, web on or off |
| File template | แม่แบบไฟล์ | Picker over the PR #90 library |
| SLA / timeout | กำหนดเวลา (SLA) | Respond within, complete within, escalate to |
| Intake questions | คำถามตอนรับเรื่อง | Fields per request type, as in `intake.types` |

The diagram is read-only and generated from the steps; editing happens in the lists and the side panel, which
keeps the editor simple and accessible on a laptop.

### 6.4 Validation

`validateTemplate` keeps its checks and gains:

- **No dead ends:** every task can be reached and every step can complete; a `skipWhen` cannot skip the last
  remaining approval of a floor; an optional step cannot hold the only path to `close`.
- **Floors present:** each policy tag's required approvals exist, with the right roles, and are not optional.
- **Roles staffed:** a warning (not an error) when an enabled project has nobody in a role the workflow needs.
- **Runner fit:** agent and file-template tasks name presets and templates that exist in the scope.
- **Requester visible:** the last step has a requester or PM approval, so nothing closes silently.

Publishing is refused while an error remains. The editor shows problems in Thai next to the step.

### 6.5 Versions and in-flight work

- Draft, then publish. Publishing makes a new immutable version; new work items use it.
- In-flight items **stay on their version** by default (as today).
- "ย้ายงานที่ค้างอยู่ไปรุ่นใหม่" (move open items to the new version) is offered per item or in bulk, only when the
  migration is safe: the item's current step key exists in the new version, every accepted task maps by key, and no
  floor approval already given would be dropped. Unsafe items are listed with the reason and stay.
- Archiving a workflow hides it from new work; open items finish on it.

### 6.6 Permissions

| Action | Admin | PM (own project) | Others |
|---|---|---|---|
| Edit department workflows, set policy floors | ✓ | — | — |
| Clone and edit project workflows, enable or disable, set defaults | ✓ | ✓ | — |
| Move open items to a new version | ✓ | ✓ | — |
| Switch one item's workflow (§7.4) | ✓ | ✓ | Requester may ask |
| Import or export JSON | ✓ (department) | ✓ (project) | — |

Every edit is recorded in `settings_audit`.

### 6.7 Import and export

Export writes the same JSON as `templates/*.json` plus `scope`, `basedOn` and `policyTags`. Import runs the full
validation, refuses unknown presets or file templates, never imports floors that would weaken the department's, and
always lands as a draft.

## 7. AI chooses the workflow

### 7.1 Where

- **Secretary intake:** after triage and before the summary, the AI proposes the workflow. The summary card shows
  it: "ขั้นตอนที่แนะนำ: งานแก้ไขเล็กน้อย — แก้ข้อความบนหน้าจอเดียว ไม่กระทบข้อมูล (มั่นใจสูง) [เปลี่ยน]".
- **Create dialog:** the AI suggests a workflow from the title and description as the person types (debounced),
  shown as a preselected option with the reason. The `bug-fix` preselection goes away.
- **GitLab issue import, `propose_work_item`, Tester:** the same selector, with the source's own default as the
  fallback.

### 7.2 What it uses

- The request: text, type, answers, attachments' extracted text.
- What Yoda knows about the project, never asked of the team: linked repositories and their languages, test
  environments, infrastructure assets touched, the team and roles, recent similar work items and the workflow they
  used, the project's enabled set and defaults.
- Rule signals computed by code, not by the AI: mentions of production assets, patient data markers, admin access,
  more than one unit affected, urgency.

### 7.3 What it returns

```json
{ "workflow": "quick-change", "confidence": "high", "reason": { "th": "…", "en": "…" },
  "alternatives": [{ "workflow": "software-change", "reason": { "th": "…", "en": "…" } }],
  "signals": ["single-screen", "no-data-change"] }
```

Confidence is `high`, `medium` or `low` (the existing drafts use `high` / `low`). A numeric score is not shown;
LLM self-scores are poorly calibrated. Phase C calibrates the levels against corrections (§9).

### 7.4 How it applies

| Project mode | Result |
|---|---|
| `propose` | The suggestion is preselected; the requester (intake) or the PM (create, proposal) confirms or changes it. |
| `auto-assign` | Applied without asking only when all hold: confidence `high`; the workflow is enabled in the project; it is not lighter than the floor the rule signals call for (§10.1); it is not lighter than the project default for the request type unless the rule signals agree. Otherwise it becomes a proposal with the guard reason `workflow_choice`. |
| `noAi` | No AI. The project default for the request type, and the person picks. |

### 7.5 Switching later

A PM (or admin) may switch an item's workflow at any time before it is done; the requester may ask for it.

- **Finished steps are kept** in the timeline under the old workflow name.
- Accepted tasks **carry over by key** when the new workflow has a task with the same key, type and role (e.g. a
  `code-change` result). Their results become inputs of the new item's steps.
- **Approvals never carry over** to a different workflow unless the key, role and policy tag all match. A switch to
  a lighter workflow that would drop a given floor approval is refused.
- The item resumes at the first step of the new workflow whose tasks are not all carried.
- Switching records `work_item.workflow_switched` with who, from, to and why; it feeds learning (§9).

## 8. Adaptive steps

### 8.1 Optional steps and skip rules

Templates may mark a step or task `optional` with a `skipWhen` over known facts, for example:

- `software-change` ba: skip when the request already has requirements the requester confirmed in intake.
- `software-change` sa: skip when the change touches one repository, no migration and no API (from the `explore`
  report or the merge request diff).
- `new-feature` UAT: never optional (floor for `clinical`).

### 8.2 AI suggestions

At each step advance the AI may suggest "ข้ามขั้นนี้" (skip this step) or "เพิ่มขั้น" (add a step from the library,
e.g. a security review when a change touches sign-in). The same mode rules apply:

- `propose`: a proposal for the PM.
- `auto-assign`: applied only for `optional` steps whose `skipWhen` holds, never for floors, and never twice in a
  row on the same item without a person. Adding a step is always applied (it only makes the process heavier) but
  notifies the PM.
- Placement (1.117.26): an added step runs at its place in the workflow, whichever step it was suggested in. In
  `new-feature`: intake, ba, sa, **data check**, dev, **security review**, qc, **requester preview**,
  **documentation**, release, close. `libraryAnchors` (`packages/shared/src/workflow-adaptive.ts`) finds the phases from
  what the steps do; `addableSteps` offers a library step only from the step it follows until the next phase. Before,
  a step went right after the current one, so a preview could come before development; `reorderAdaptations` corrects
  those items without passing by a step they had not been through.
- `quick-change` escalation (§5.2) is an "add steps" suggestion: a switch to `software-change` that keeps the work.

**A library step that runs by itself (1.117.24).** The data impact check (`data-check`) is one `draft-text` AI task with
`runBy: "deep-or-runner"` and an `agent` block (preset `explore`, no web). `ai/drafter.ts` picks who does it;
`work/auto-check.ts` holds the runner and the person part:

1. The deep model, when the project has one that is set and usable (`AiGateway.hasDeepModel`: its own, else the
   department's). The deep job's silent fall back to the draft model does not count, and a project model whose provider is
   gone never moves to the department's. It drafts as any AI task does, on the deep job, with the agent goal as its rules.
2. A runner, when there is no deep model or the deep model failed for good (no budget, provider down after the retries).
   One `workflow` agent task per attempt, read-only by its preset. It needs a linked repository, a runner that takes agent
   tasks and runner minutes left. The result is only a report, so it is kept by itself and becomes the task's result; if a
   person took the task over meanwhile, it stays a draft beside it.
3. A person of the task's role (QC), with the reason on the task (`Task.byHandReason`): neither is possible, a "do not
   send to AI" project, or a sensitive defect. When a deep model exists but failed and no runner can help, the task is
   failed instead, so the PM can retry.

The task reads the results of every earlier step (`taskInputKeys`). A low-confidence result (something to fix, no
rollback plan, or no conclusion) trips guard G3, so auto-assign asks the PM. Added steps run as the library has them now
(`adaptDefinition`), so items that got the step earlier follow; `secretary-sweep` turns a check still waiting for QC,
which nobody began, into the automatic one. A task keeps the type it was opened with.

## 9. Learning and reporting

### 9.1 What Yoda records

A new `workflow_choices` row per decision: work item, source (intake, create, import, switch, skip), suggested
workflow and confidence, alternatives, chosen workflow, who chose it, and whether it was corrected (at creation or
later by a switch).

### 9.2 How it improves suggestions

- The selector prompt gets the project's last corrections as examples ("requests like X were moved from A to B
  because …"), scoped to the project and never from `noAi` projects or sensitive items.
- Confidence calibration: when `high` suggestions are corrected more than a threshold (e.g. 10% over 30 days) in a
  project, auto-apply in that project falls back to proposals until the rate drops. The PM sees why.
- No model training; examples and thresholds only.

### 9.3 Reports (ภาพรวมขั้นตอนงาน)

- Cycle time per workflow and per step (median, 90th percentile), with waiting time split from working time.
- Suggestion accuracy per workflow and per project; switch rate; skip suggestions accepted or rejected.
- SLA breaches per workflow (incident, access).
- Workflows never used, and steps that are always skipped (candidates for editing).

## 10. Risks and guard rails

### 10.1 The AI picks a lighter workflow to skip approvals

- **Floors are attached to the request, not to the workflow.** Code computes the rule signals (§7.2) and the
  floors they require (e.g. `production` → QC approve-release; `patient-data` → data owner approval). A workflow that
  lacks a required floor cannot be chosen, by the AI or by a person, without an admin override that is recorded.
- In `auto-assign`, a choice lighter than the project default for the request type always becomes a proposal.
- Prompt-injection guard as today: text in the request cannot set the workflow; the AI's choice is a suggestion
  that code checks.

### 10.2 Approvals customization cannot remove

Department policy (admin only) lists floors per policy tag. Proposed defaults:

| Tag | Floor |
|---|---|
| `clinical` (the system is used in patient care) | QC approve-release held by blocking defects; requester UAT for new features |
| `patient-data` | Data owner approval before work; de-identification check before delivery |
| `production` | Infra approval rules (infra-assets §6.3); never the requester alone |
| `access` | System owner approval; second approver for admin access; end date for temporary access |

Floors show as locked 🔒 in the editor and fail validation if removed.

### 10.3 Other risks

| Risk | Guard |
|---|---|
| Too many workflows confuse people | Projects enable a set; the AI suggests; reports show unused ones |
| A PM edits a workflow mid-flight and breaks items | Versions; open items stay; migration only when safe (§6.5) |
| Incidents wait for a proposal | `incident` intake never waits; the PM is notified and can stop it |
| Wrong suggestions erode trust | Reason shown; one-click change; auto-apply falls back when the correction rate is high (§9.2) |
| Clones drift from improved built-ins | "ต้นฉบับมีรุ่นใหม่" notice with a diff |
| Imported JSON smuggles a weaker process | Import validates floors and lands as a draft |
| Access requests leak secrets | No password fields; the grant is described, never the credential |

## 11. Phases

| Phase | Scope | Release size |
|---|---|---|
| **A** Library + AI selection | The nine new built-in workflows as JSON; new request types; roles `OPS` and `OWNER`; `requesterLabel`; SLA reminders; project enabled set and defaults (simple settings list); the workflow selector at intake, create, import and `propose_work_item`; floors and rule signals in code; `workflow_choices` recorded; switch workflow (§7.5); `infra-change` gate and `infra_changes.work_item_id`. | Large |
| **B** Editor | Department and project scopes; clone, edit, validate, publish; versions and safe migration; import and export; policy floors editable by admins; audit. | Large |
| **C** Adaptive and learning | `optional` / `skipWhen`; AI skip and add suggestions; `quick-change` escalation; calibration and project examples; reports. | Medium |

Phase A alone answers most of the request: the library plus AI selection ends "one size fits all" without an editor.

## 12. Decisions for the owner

All approved by the owner on 2026-12-03, as recommended.

| # | Decision | Options | Recommendation |
|---|---|---|---|
| **D1** | Which built-in workflows ship in phase A | All twelve / a core six (quick change, bug fix, defect, software change, data request, access request) first | **All twelve**: each is small, and incidents, releases and infrastructure are where the current workflow fits worst. |
| **D2** | Keep the current three unchanged | Keep as is / fold `software-change` into `new-feature` | **Keep them unchanged**, keys and steps; `feature` requests move to `new-feature`. |
| **D3** | How the AI's choice applies in `auto-assign` | Never auto / auto at `high` within floors / always auto | **Auto at `high` confidence, within floors, never lighter than the project default without a proposal.** |
| **D4** | How confidence is expressed | high / medium / low / a numeric score and threshold | **high / medium / low**, calibrated from corrections in phase C; no numeric score in the UI. |
| **D5** | Policy floors | The four tags in §10.2 / a different set / none (trust PMs) | **The four tags as proposed**, admin-editable, locked in project workflows. |
| **D6** | Who edits workflows | Admins only / admins (department) and PMs (project) | **Admins for department, PMs and admins for their project.** |
| **D7** | Parallel steps | Tasks in parallel within a step only (today) / parallel steps too | **Within a step only**; it covers the library and keeps the engine and editor simple. |
| **D8** | In-flight items when a workflow changes | Stay on their version / move automatically / move when safe, on request | **Stay; move on request when safe** (§6.5). |
| **D9** | Switching an item's workflow | PM and admin / also the requester / nobody after the first step | **PM and admin; the requester may ask.** Approvals never carry to a different workflow. |
| **D10** | AI step suggestions (skip / add) | Off / propose only / same rules as workflow choice | **Same rules: propose, or auto only for `optional` steps whose rule holds; adding always applies with a notice.** |
| **D11** | New roles | `OPS` and `OWNER` / reuse PM and DEV / named people per workflow | **Add `OPS` and `OWNER`**, assigned per project (and per asset for infrastructure). |
| **D12** | Incident intake | Starts at once with a PM notice / waits for the PM like other work | **Starts at once** with a PM notice, even in `propose` projects. |
| **D13** | Learning from corrections | Off / project examples and calibration / also across projects | **Project examples and calibration only**; no cross-project sharing, nothing from `noAi` or sensitive items. |
| **D14** | Create dialog default | AI suggestion / project default / no preselection | **AI suggestion, falling back to the project default** for the request type; no fixed `bug-fix`. |

## 13. Not in scope

- Free-form state machines or loops beyond today's reopen and rework.
- Automatic deployment to production by Yoda (unchanged: project CI only).
- Training or fine-tuning models.
- Workflows for work outside the department (clinical processes, purchasing).
