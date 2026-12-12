# Staff and competency: บุคลากรและสมรรถนะ (proposal)

Status: **approved by the owner on 2026-12-11**: all twenty decisions (§13) as recommended. Phase 1 (§11) is next.
Based on main at 1.69.1. Source studied: the RAMA FC competency platform (a separate private system, ASP.NET + SQL
Server + Dify). This document describes what that system does in Yoda's own words; it copies none of its code, SQL,
prompts, data, names or deployment details, and none of its organisation's catalogue content goes into this
repository.

Mockup: [staff-competency.html](mockups/staff-competency.html) (สมรรถนะของฉัน and ทีมของฉัน).

## สรุปสำหรับเจ้าของระบบ (ภาษาไทย)

**เป้าหมาย:** ย้ายความสามารถของระบบ RAMA FC (ประเมินสมรรถนะตามสายงาน Functional Competency และทักษะของบุคลากร)
เข้ามาอยู่ใน Yoda เป็นเมนู **"บุคลากรและสมรรถนะ"** ให้ Yoda ทำหน้าที่คล้าย HRM สำหรับฝ่าย IT: ทะเบียนบุคลากร
โครงสร้างหน่วยงาน สายบังคับบัญชา ทะเบียนทักษะกลาง แผนรายปีของหัวหน้า แผนพัฒนารายบุคคล (IDP) แฟ้มผลงาน
การประเมินรายปี ผลสอบ และสถานะการรับรอง

**สิ่งที่ RAMA FC ทำได้แล้ว** (ข้อมูล ณ ธ.ค. 2569): ข้อมูลของฉัน สถานะการรับรอง หน้าอธิบาย FC ทีมของฉัน
การจัดการบุคลากร/บทบาท/หัวหน้าพร้อม audit ทะเบียนทักษะกลางที่มีรุ่น ร่าง-อนุมัติ-เลิกใช้ และชุดทักษะที่ตรึงรายรอบ
กำหนดการรอบปีที่ admin เผยแพร่ การวางแผนของหัวหน้า (ตะกร้าทักษะ ความคาดหวังรายคน) พร้อม AI ร่าง IDP
คำขอเข้าใช้ระบบ และรายงานเบื้องต้น **สิ่งที่ยังไม่ได้ทำ:** แฟ้มผลงานและการแนบเอกสารจริง AI อ่านเอกสาร
(มีแค่ต้นแบบ) การส่ง/อนุมัติของหัวหน้าและกรรมการ การสอบ การประกาศผล การยกยอดรอบปี

**ข้อเสนอหลัก:**

1. **ทำเป็นโมดูลใน Yoda เอง** (ไม่ใช่แอปแยก) ปิดไว้เป็นค่าเริ่มต้น เปิดได้ที่ตั้งค่าระบบ ใช้ Keycloak, ไฟล์,
   แจ้งเตือน, ปฏิทิน, งบ AI และ audit ที่ Yoda มีอยู่แล้ว ไม่ใช้ Dify (ใช้ AI gateway ของ Yoda แทน)
2. **ข้อมูลบุคคลเป็นข้อมูลส่วนบุคคลตาม PDPA:** สิทธิ์แยกจากผู้ดูแลระบบ Yoda (ผู้ดูแลระบบไม่เห็นข้อมูลบุคลากร
   โดยอัตโนมัติ ต้องได้สิทธิ์ "ผู้ดูแลบุคลากร") หัวหน้าเห็นเฉพาะลูกทีมตามสายบังคับบัญชาที่มีวันเริ่ม/สิ้นสุด
   ทุกการเปิดดูข้อมูลคนอื่นและทุกการแก้ไขบันทึก audit ไม่มีเงินเดือนหรือเลขบัตรประชาชนในระบบ
3. **AI ช่วยร่างเท่านั้น ไม่ตัดสิน:** ร่างคำอธิบายทักษะและระดับ ตรวจทักษะซ้ำ อ่านเอกสารผลงานแล้วเสนอว่าตรง FC/ทักษะ/
   เกณฑ์ใดพร้อมอ้างหน้า วิเคราะห์ช่องว่างทักษะ และร่าง IDP คะแนนคำนวณด้วยกฎที่แน่นอนจากเกณฑ์ที่อนุมัติ
   ไม่ส่งชื่อหรือรหัสพนักงานให้ AI และแนะนำให้งาน AI ด้านบุคลากรใช้โมเดลที่ติดตั้งในองค์กร
4. **ย้ายข้อมูลเดิม** ด้วยไฟล์ส่งออกจาก RAMA FC แล้วนำเข้าแบบทดลองก่อน (dry-run) มีรายงานกระทบยอด รันซ้ำไม่ซ้ำ
   ข้อมูลจริงไม่อยู่ใน repository
5. **ทยอยส่งมอบ 5 รุ่น:** (1) ทะเบียนบุคลากรและสายบังคับบัญชา (2) คลังสมรรถนะและทะเบียนทักษะ + รอบปี
   (3) แผนหัวหน้า ความคาดหวัง และ IDP + นำเข้าข้อมูลเดิม (4) แฟ้มผลงานและ AI อ่านเอกสาร (5) การประเมินรายปี
   การสอบ ประกาศผล การรับรอง และรายงาน

**การตัดสินใจของเจ้าของ:** อนุมัติทั้ง 20 ข้อใน §13 ตามคำแนะนำ เมื่อ 11 ธ.ค. 2569 เริ่มทำระยะที่ 1 (ทะเบียนบุคลากร)

## 1. Summary

- **One module inside Yoda, off by default.** A new area **บุคลากรและสมรรถนะ / Staff & competency** behind a
  department switch (Yoda is a public product; most installs will not want HR data in it). It reuses Keycloak sign-in,
  the people table, attachments and extraction, notifications, the calendar, the AI gateway and budgets, the settings
  registry and the audit conventions. No Dify, no SQL Server, no second sign-in.
- **Two kinds of roles, kept apart.** Project roles (PM, BA, SA, DEV, QC, OPS) stay about work. HR roles are new:
  every staff member (self), **supervisor** (derived from a dated reporting line, never chosen), **competency
  committee** (assigned per career group), **HR admin** (a grant separate from Yoda admin) and an optional read-only
  **HR viewer**. A Yoda admin does not see HR data by being admin.
- **Versioned everything that people decide on.** Skills have revisions and an approve / obsolete lifecycle; each
  cycle freezes a skill release; a supervisor's approved plan, a submitted portfolio and a published result are
  immutable snapshots. Corrections are new versions with a reason, never silent edits.
- **AI drafts, people decide, code scores.** Skill drafting and duplicate checks, evidence reading with page
  citations, skill-gap summaries and IDP drafts are proposals a person accepts. Scores come from deterministic rules
  over an approved rubric version. Names and employee IDs never go to the AI; HR jobs can be pinned to a self-hosted
  model.
- **Yoda's own work becomes evidence.** A portfolio can cite a merged MR, a delivered work item, a confirmed
  knowledge entry or a decision record, with no upload: something a standalone HR system cannot do.
- **Five releases** (§11), each useful alone: staff directory and reporting lines; competency catalogue, skill
  registry and cycles; supervisor planning and IDP (with the RAMA FC import); portfolio and AI evidence reading;
  annual assessment, exams, results, certification and reports.
- **Out of scope:** payroll and salary, leave approval, attendance, recruitment, benefits, compensation amounts,
  online exam taking. Leave stays the existing "ไม่อยู่" planning marker.

This reverses one earlier stance on purpose: the timesheet proposal said "Yoda is not an HR system" (its D5). That
still holds for time: timesheets get no approval step and are not read by this module (§8, D15).

## 2. What RAMA FC does (feature inventory)

Read from its requirements, concept, architecture, phase specs, change requests, contracts and domain model, as of
early December 2026. "Done" means built and tested in its own repository, not necessarily deployed or accepted.

### 2.1 Entities

| Area | What it keeps | State |
| --- | --- | --- |
| Staff profile | Employee ID (string, leading zeros kept), name, position, department, unit, career track, active flag, a link to the directory identity (nullable until verified), import provenance. | Done |
| Roles | Several per person: staff, supervisor, competency committee, admin. Last admin cannot be removed. | Done |
| Reporting lines | Supervisor ↔ staff assignments with from/to dates, revisions (revoking writes a new revision), a demo flag for imported guesses. Scope is only exact, current, dated, same-unit assignments; anything ambiguous grants nothing. | Done |
| Competency catalogue | 12 functional competencies (FC), 15 career tracks, which FCs each track needs and at which level (by rubric version), track maximum level, four levels (Basic, Intermediate, Advanced, Expert; 0 = none). | Imported, read-only |
| Rubric | Versioned document criteria per FC / variant / level, pass thresholds (minimum average %), criteria needing manual review. | Imported, not approved for a new cycle |
| Skill registry | One shared registry (not per supervisor): stable skill ID, Hard / Soft, description, FC mappings with rationale, expectations per level, evidence examples. Append-only revisions and decisions (draft, approve, obsolete, cancel draft), cross-creator confirmation, command receipts for idempotency, a current projection, merge with aliases kept. Imported skills start as *Proposed*. | Done (merge partial) |
| Skill release | Per cycle, an immutable frozen set of approved revisions with hashes; New / Updated / Obsolete compared with the previous release. | Done |
| Assessment cycle | Assessment fiscal year and certification fiscal year kept apart; a timeline of ten admin-published phases (skill revision, supervisor planning, portfolio, submission, supervisor review, committee review, exam registration, exam sessions, results, certification effective), each revision audited, Asia/Bangkok cut-offs enforced on the server. | Done |
| Supervisor plan | Supervisor's basket of starred skills; per career track, the skills chosen for each required FC (at least two approved skills per FC); per subordinate, the expected track and level, with history; the plan locks when approved. | Done (lock partial) |
| IDP | Per expectation, an AI-drafted short Thai development plan (maintain / raise level / not enough data), editable by the supervisor; bound to the expectation version so a late AI answer never overwrites a newer edit. | Done |
| Certification status | Derived, never typed in: current, expired, continuing (no expiry), renewal due after a major update, conditional pass, not certified, pending verification. Imported exam results kept apart from the certified level. | Done (read side) |
| Portfolio and evidence | One active portfolio per person per cycle and track; evidence items with title, date, owner role, explanation, file version and hash; links to FC / criterion / skill (one file, many links, counted once). | Designed, not built |
| AI evidence analysis | Per document version: type, page-level readability, extracted facts with page and excerpt, suggested criterion / FC / skills with confidence, missing information; always "review required". | Contract + prototype reader |
| Application and review | Submit (maintain, upgrade, track change) → supervisor approve / return → committee document review → exam eligibility; withdrawal to edit; snapshot at submit. | Designed, not built |
| Exams | Exam groups by track, mode (computer, oral, pitching), sessions, components with max score and weight, pass operator (`>` or `>=`), draft scores hidden from staff, publication with a meeting reference. | Designed, not built |
| Access requests | A directory-verified person who is not enrolled asks to be staff or supervisor (with subordinate IDs); admin edits, previews, approves or rejects; approval writes mapping, roles, assignments and audit in one transaction. | Done |
| Audit | Per command: actor, subject, operation, reason, before / after, payload hash, idempotency receipt. Decisions keep the actor's name and role at that time. | Done |
| Reports | Compensation eligibility (who qualifies and why: passed or maintained, level; no amounts) and a skill dashboard (share of people at the expected level, by track, level and status). | Partial (data gaps) |

### 2.2 Workflows

1. **Enrol.** Admin imports or adds staff, roles and reporting lines; or an unenrolled, directory-verified person
   requests access and an admin approves.
2. **Open the cycle.** Admin publishes the cycle timeline (each phase's dates; can be revised later with a reason).
3. **Revise skills.** In the skill-revision window, supervisors and admins add or edit skills (AI may fill a draft),
   check duplicates, approve or retire them. Admin then freezes the cycle's skill release.
4. **Plan the team.** In the planning window, each supervisor picks a basket, sets the skills per track and FC, and
   for each subordinate the expected track and level. Saving an expectation asks the AI for an IDP draft, which the
   supervisor edits. Everyone needs an expectation before the plan is complete.
5. **Build the portfolio** (designed). Staff attach evidence during the year; AI reads each document and suggests
   which criteria and skills it supports; a checklist shows coverage and what has gone stale.
6. **Assess** (designed). At the cut-off the portfolio is submitted (or auto-submitted); the supervisor approves or
   returns; the committee reviews documents, flagged and unreadable ones first; eligible people are grouped for
   exams; scores are entered and, after the committee meeting, published.
7. **Certify and roll over** (designed). Published passes create certifications effective from the next fiscal year.
   Rules in the latest owner concept: Basic / Intermediate continue until the next major update or a level change;
   Advanced / Expert last two fiscal years; people who did not sit this year must; a fail drops one level the next
   year. People using skills without FC are "no FC" and their skill results are separate.
8. **Report.** Compensation eligibility list and the skill dashboard for admins.

### 2.3 Principles worth keeping

- Never collapse different numbers into one "level" or "score": old exam result, certified level, supervisor
  expectation, portfolio target, document score and new exam score are different facts.
- Unknown stays unknown (null, "pending verification"); no invented dates, mappings or levels.
- The server derives the person from the signed-in identity; no person ID, role or supervisor from the browser.
- Every state change is one transaction with audit and an idempotency key; concurrent edits get a conflict, not
  last-write-wins.
- AI output is a schema-validated proposal; documents are data, never instructions; only IDs from an allow-list are
  accepted back.

### 2.4 Integrations

- **Directory:** Windows sign-in on the web server, then a directory lookup of employee ID and status;
  authentication alone grants nothing. Not yet live.
- **AI:** a Dify workflow app (skill draft, similarity, IDP; evidence analysis prototype) in front of a
  government-cloud LLM. IDP requests carry no names or identifiers.

## 3. What Yoda has today

Verified on main (1.69.1):

| Area | What exists | Where |
| --- | --- | --- |
| People | `people`: Keycloak subject, username, display name, email, `is_admin`, staff flag from the Keycloak staff group with `staff_override`, free-text `skills` tags (used to suggest assignees). Admin → บุคลากร edits only skills, staff status and admin. No employee ID, position, unit, manager. | `db/schema.ts` `people`, `pages/admin/people.vue` |
| Sign-in | Keycloak OIDC (the organisation's, or the built-in one with `--with-keycloak`); staff = members of the configured group; built-in realm reconciled by `KeycloakSync`. | `keycloak/*`, `auth/*`, operations §2, §4c |
| Project roles | `project_members.roles` ⊂ PM, BA, SA, DEV, QC, OPS, OWNER, MEMBER; `streams.lead_id`. Work roles, not reporting lines. | `project_members`, `streams` |
| Files | `attachments` in RustFS with `no_ai`, text extraction for PDF and DOCX (`extract.ts`), PDF previews; per-file "do not send to AI". | `attachments/*` |
| Knowledge | Versioned `knowledge_entries` (lineage + version, department / project / work item scope, confirm, due for review), decision records. | `knowledge/*` |
| AI gateway | Anthropic and OpenAI-compatible providers per job (`draft`, `fast`, `embed`); self-hosted providers cost 0 and run under any budget; `ai_calls` cost log with `feature`; project and department budgets; project `no_ai`; refusal reasons; failure log without prompts. | `ai/gateway.ts`, `ai/models.ts` |
| Sensitive data rules | `no_ai` on projects, files and knowledge; patient-data infra assets aliased for the AI; web-lookup filter. | operations §8a, §8b |
| Approvals and workflow | Work items through workflow templates and tasks; decisions via discussions with votes; `propose_*` cards a person confirms. | `workflow/*`, `discussions/*`, `proposals` |
| Work log | `time_entries` per person per day, private to the person, their PMs, stream leads and admins; admin reads audited in `timesheet_audit`. | `timesheet/*` |
| Calendar | Meetings (`agendas` + `meeting_attendees`), recurring series, away periods (a planning marker, not leave), holidays, office hours, calendar feeds, .ics invites. | `meetings/*`, `calendar` pages |
| Notifications | `notify()` with per-kind preferences: in-app, email, LINE, Telegram. | `notifications/*` |
| Runners | Server and staff-machine runners for agent tasks (Claude Code / Codex) with minute budgets. | `runners/*` |
| Settings and audit | Typed settings registry, `settings_audit`; `events` as the work audit trail; per-feature audit tables (timesheet, infra). | `settings/*` |

## 4. Mapping: RAMA FC → Yoda

**Reuse** = use as is; **extend** = add columns or behaviour to an existing part; **new** = a new table or page.

| RAMA FC feature | Yoda module | How | Notes |
| --- | --- | --- | --- |
| Sign-in via Windows auth + directory | Keycloak | **reuse** | Keycloak's LDAP user federation reads the directory; an `employee_id` user attribute and token claim links the person (D6). |
| Access request for unenrolled people | Keycloak staff group + HR enrolment | **extend** | Staff already arrive through the group. A signed-in staff member with no staff profile sees "not enrolled, ask HR" and HR admin can enrol them from a list of unlinked staff (D18). |
| Staff profile | `people` + new `staff_profiles` | **extend / new** | Employee ID, position, unit, career track, employment state; one row per person, HR-owned. |
| Departments / units | new `org_units` | **new** | Tree with dates; small. |
| Reporting lines | new `reporting_lines` | **new** | Dated, revisioned; the only source of supervisor scope. Not `streams.lead_id`, not project PM. |
| Roles (staff, supervisor, committee, admin) | new `hr_grants` | **new** | Supervisor is derived from reporting lines; committee and HR admin are grants; Yoda `is_admin` separate (D4). |
| Admin people page | Admin → บุคลากร | **extend** | Adds employee ID, unit, track, supervisor, HR roles columns; CSV import / export with dry-run. |
| My team | new `/staff/team` | **new** | Supervisors: their current direct reports; links to plans, IDPs, portfolios. |
| Competency catalogue (FC, tracks, requirements, levels) | new `competencies`, `career_tracks`, `track_requirements` | **new** | Data, not code: imported per organisation (D11). |
| Rubric versions, criteria, thresholds | new `rubric_versions`, `rubric_criteria` | **new** | Versioned; an approved version is immutable. |
| Skill registry with lifecycle | new `skills`, `skill_revisions`, `skill_decisions` | **new** | Same lineage + version idea as `knowledge_entries`, but its own tables (different permissions and states). |
| AI skill draft and duplicate check | AI gateway, feature `hr-skill-draft` | **reuse** | Trigram search on titles (as knowledge) for candidates, then the model. |
| Skill release per cycle | new `skill_releases` | **new** | Frozen set of revision IDs + hashes. |
| `people.skills` tags | `people.skills` | **keep** | Stays free tags for assignee suggestions; optional suggestion from approved levels later (D16). |
| Cycle timeline and phase windows | new `hr_cycles`, `hr_cycle_phases` + calendar | **new + reuse** | Phases show in everyone's calendar as all-day markers and deadlines; reminders via `notify()`. |
| Supervisor basket and team skill set | new `team_plans`, `team_plan_skills` | **new** | Locked snapshot on approval. |
| Expectation per subordinate | new `expectations` | **new** | Versioned per person per cycle. |
| IDP draft | new `idps` + AI gateway `hr-idp` | **new + reuse** | Bound to the expectation version; supervisor edits; staff reads; optional staff comment. |
| Certification status and history | new `certifications`, `legacy_results` | **new** | Status derived by policy code from the cycle's versioned policy (D10). |
| Portfolio and evidence | new `portfolios`, `evidence_items`, `evidence_links` + `attachments` | **new + reuse** | Files are `attachments` with a new owner column; Yoda work as evidence (D15). |
| AI evidence analysis | AI gateway `hr-evidence` + `extract.ts` | **reuse / extend** | Page-aware extraction (PDF per page), OCR on a runner later if needed. |
| Submission, supervisor and committee review | new `assessment_applications`, `assessment_decisions` | **new** | Own small state machine, not a workflow template (§6.4). |
| Committee meeting | Agendas / discussions | **reuse** | A result publication cites the meeting (agenda) that approved it. |
| Exams | new `exam_groups`, `exam_components`, `exam_scores` + calendar | **new + reuse** | Sessions are calendar meetings with invites. No online exam taking (D13). |
| Results publication | new `result_publications` | **new** | Draft scores visible to committee and HR admin only. |
| Audit and receipts | new `hr_audit` (+ idempotency keys) | **new** | Same shape as `timesheet_audit`, plus reads of others' data. |
| Compensation eligibility report | Reports page | **new** | Names, reason, level, totals; no money (D14). |
| Skill dashboard | Reports page | **new** | Counts and shares by track, level, status; small groups suppressed (§7.4). |
| Dify / external LLM | AI gateway | **replace** | Dify dropped; HR jobs use the gateway with an HR model setting (D7, D9). |
| SQL Server, IIS, EF migrations | Postgres + Drizzle migrations | **replace** | |
| Import tooling | new import (Admin → นำเข้าข้อมูลบุคลากร) | **new** | Dry-run, reconciliation, idempotent (§10). |

## 5. Scope

**In:** staff directory and org structure, reporting lines, HR roles, competency catalogue, skill registry and
lifecycle, annual cycle and timeline, supervisor planning, expectations, IDP, certification status and history,
portfolio and evidence with AI reading, submission and two-stage review, exam scheduling and score entry, result
publication, certifications and rollover, reports, import of RAMA FC data.

**Out:** salary, payroll, compensation amounts, leave requests and approval (the "ไม่อยู่" marker stays as is),
attendance, recruitment, benefits, performance ratings outside the FC process, online exam taking, appeals (a
correction is an HR admin action with a reason in v1; a formal appeal flow can come later if policy needs it).

**Audience:** the staff group only (D3). Requesters never see the module.

## 6. Data model

All new tables live in core's schema with Drizzle migrations. Names are proposals. Every table that people decide on
carries `created_by`, `created_at` and, where edited concurrently, a `version` integer for compare-and-swap.
Timestamps are UTC; dates (fiscal-year boundaries, effective dates) are `date` in Asia/Bangkok; the UI shows
Buddhist-era years.

### 6.1 Staff and organisation (phase 1)

| Table | Key columns | Notes |
| --- | --- | --- |
| `staff_profiles` | `person_id` PK → people, `employee_id` text unique, `position`, `org_unit_id`, `career_track_id` (nullable until phase 2), `employment` (`active` / `left`), `left_on`, `source` (`manual` / `import` / `directory`), `source_ref`, `version` | One per staff member. Name and email stay in `people` (from Keycloak). |
| `org_units` | `id`, `parent_id`, `name_th`, `name_en`, `code`, `active_from`, `active_to` | Small tree. |
| `reporting_lines` | `id`, `staff_id`, `supervisor_id`, `valid_from`, `valid_to`, `supersedes_id`, `revoked_at`, `reason`, `created_by` | No overlap for the same pair; no self-line; a change is a new row. Current scope = rows valid today, not revoked. |
| `hr_grants` | `person_id`, `grant` (`hr_admin` / `hr_viewer` / `committee`), `scope` (committee: career-track group id), `granted_by`, `granted_at`, `revoked_at` | Last HR admin cannot be revoked (as the last Yoda admin today). |
| `hr_audit` | `id`, `actor_id`, `subject_id`, `action`, `object_kind`, `object_id`, `reason`, `before`, `after` (jsonb, field allow-list), `command_id` unique, `created_at` | Every write, and every read of another person's HR data by HR admin / viewer (D12). Never purged with the subject. |

### 6.2 Competency catalogue and skills (phase 2)

| Table | Key columns | Notes |
| --- | --- | --- |
| `competencies` | `code`, `title_th`, `title_en`, `description` | Organisation data; imported. |
| `career_tracks` | `id`, `code`, `name`, `group_id`, `max_level` | Groups drive committee scope. |
| `rubric_versions` | `id`, `label`, `state` (`draft` / `approved` / `retired`), `approved_by`, `approved_at`, `source_hash` | Immutable once approved. |
| `track_requirements` | `rubric_version_id`, `track_id`, `competency_code`, `required_level` per career level | |
| `rubric_criteria` | `rubric_version_id`, `id`, `competency_code`, `variant`, `level`, `title`, `manual_review`, `rule` (jsonb: count or percentage, bands) | Scoring rules as data for the deterministic scorer. |
| `rubric_thresholds` | `rubric_version_id`, `competency_code`, `variant`, `level`, `min_percent`, `operator` | |
| `skills` | `id`, `stable_code`, `created_by` (nullable for imports), `aliases` text[], `merged_into_id` | Identity only. |
| `skill_revisions` | `id`, `skill_id`, `seq`, `kind` (hard / soft), `title`, `description`, `fc_links` (jsonb: code + rationale), `levels` (jsonb: four expectation texts + evidence examples), `origin` (`human` / `ai` / `import`), `ai_call_id`, `reason`, `content_hash`, `created_by` | Append-only. |
| `skill_decisions` | `id`, `skill_id`, `revision_id`, `decision` (`approve` / `obsolete` / `cancel_draft` / `merge`), `reason`, `actor_id`, `actor_role`, `command_id` | Append-only; the current state is derived (and cached in a view). |
| `hr_cycles` | `id`, `assessment_fy`, `certification_fy`, `label`, `state` (`draft` / `published` / `active` / `closed` / `archived`), `policy_version_id` | |
| `hr_cycle_phases` | `cycle_id`, `phase`, `opens_at`, `closes_at`, `revision`, `published_by`, `published_at`, `reason` | Each publish keeps the previous revision. Phases as in §2.1. |
| `skill_releases` | `id`, `cycle_id`, `frozen_at`, `frozen_by`, `revision_ids` uuid[], `hashes` jsonb | Immutable. |
| `cert_policies` | `id`, `version`, `rules` (jsonb: validity per level group, renewal triggers, fail step-down, mandatory sitting) | Versioned, configurable (D10). |

### 6.3 Planning, IDP and certification (phase 3)

| Table | Key columns | Notes |
| --- | --- | --- |
| `team_plans` | `id`, `cycle_id`, `supervisor_id`, `state` (`draft` / `approved` / `reset`), `approved_at`, `snapshot` (jsonb), `version` | One per supervisor per cycle. |
| `team_plan_skills` | `plan_id`, `track_id`, `competency_code`, `skill_revision_id`, `starred` | At least N approved, non-obsolete skills per required FC (N = 2 in RAMA FC; a setting). |
| `expectations` | `id`, `cycle_id`, `staff_id`, `set_by`, `track_id`, `expected_level`, `current_level_basis` (`certified` / `unknown`), `seq`, `reason` | Versioned per person per cycle; supervisor-set, separate from the person's own goal. |
| `personal_goals` | `staff_id`, `cycle_id`, `track_id`, `target_level`, `note` | Staff's own target, never overwritten by the supervisor's (and vice versa). |
| `idps` | `id`, `expectation_id`, `expectation_seq`, `state` (`pending` / `drafting` / `ready` / `failed`), `ai_text`, `human_text`, `edited_by`, `ai_call_id` | An AI answer for an older `expectation_seq` is dropped. |
| `certifications` | `id`, `staff_id`, `track_id`, `level`, `effective_from`, `expires_on` (null = continuing), `basis` (`exam` / `maintained` / `import`), `publication_id`, `policy_version_id`, `verified` | Status is computed, not stored. |
| `legacy_results` | `staff_id`, `source_ref`, `requested_level`, `result_level`, `score`, `exam_date`, `document_status`, `conditional`, `import_run_id` | Imported history, read-only, never treated as a verified certification by itself. |

### 6.4 Portfolio, assessment and exams (phases 4 and 5)

| Table | Key columns | Notes |
| --- | --- | --- |
| `portfolios` | `id`, `staff_id`, `cycle_id`, `track_id`, `target_level`, `state` (`open` / `submitted` / `withdrawn` / `closed`) | One open per person per cycle and track; a track change opens a new one (old kept). |
| `evidence_items` | `id`, `portfolio_id`, `title`, `work_date`, `owner_role`, `explanation`, `attachment_id` or `yoda_ref` (work item / MR / knowledge / decision), `content_hash`, `stale_after`, `no_ai` | `attachments.evidence_item_id` added; the file's `no_ai` is respected. |
| `evidence_links` | `evidence_id`, `criterion_id`, `skill_revision_id`, `competency_code`, `origin` (`person` / `ai`), `confirmed_by` | One document, many links, counted once per criterion. |
| `evidence_analyses` | `id`, `evidence_id`, `content_hash`, `rubric_version_id`, `state` (`queued` / `running` / `proposed` / `unreadable` / `failed` / `not_allowed`), `pages` jsonb, `facts` jsonb, `suggestions` jsonb, `ai_call_id` | Validated against a schema; IDs outside the allow-list dropped. |
| `assessment_applications` | `id`, `portfolio_id`, `kind` (`maintain` / `upgrade` / `track_change` / `mandatory`), `state`, `snapshot` jsonb (track, target, rubric version, plan skills, evidence versions + hashes, policy dates), `version` | States: draft → submitted → returned / supervisor_approved → document_passed / document_failed → exam → published; withdrawn. |
| `assessment_decisions` | `application_id`, `stage` (`supervisor` / `committee` / `manual_score`), `decision`, `reason`, `scores` jsonb, `actor_id`, `actor_name`, `actor_role` | Names and roles as at the time. |
| `exam_groups` | `id`, `cycle_id`, `track_group_id`, `mode`, `agenda_id` (calendar session), `config_version` | |
| `exam_components` | `group_id`, `config_version`, `name`, `max_score`, `weight`, `pass_level_rules` | Weights total 100; published to staff before the exam. |
| `exam_scores` | `application_id`, `component_id`, `score`, `entered_by`, `state` (`draft` / `final`) | Drafts never leave committee / HR admin endpoints. |
| `result_publications` | `id`, `cycle_id`, `agenda_id` (approving meeting), `published_by`, `published_at`, `application_ids` | After publication results are immutable; a correction is a new publication with a reason. |

## 7. Roles, permissions and personal data

### 7.1 Who sees what

| Data | Self | Supervisor (current direct line) | Committee (assigned track groups) | HR viewer | HR admin | Yoda admin (no HR grant) |
| --- | --- | --- | --- | --- | --- | --- |
| Staff profile | read | read | read (applicants) | read | read / write | name only (as today) |
| Reporting lines, HR grants | own | own team | – | read | read / write | – |
| Skill registry | read approved | read; draft / approve in window | read | read | all | – |
| Team plan, expectations | own expectation | own team: write in window | read (applicants) | read | all | – |
| IDP | read + comment | own team: write | – | read | all | – |
| Personal goal | read / write | read | – | read | read | – |
| Portfolio, evidence files | read / write until submit | own team: read; review after submit | applicants: read after supervisor approval | read | all | – |
| AI analysis of evidence | read | read | read | read | read | – |
| Draft exam scores | – | – | write (assigned groups) | – | read / write | – |
| Published results, certifications | own | own team | assigned groups | read | read / correct | – |
| Reports | – | own team aggregates | assigned groups | read | read | – |
| HR audit | who read / changed my data | – | – | – | read | – |

Rules behind the table:

- The person is always derived from the token; no endpoint takes a person ID as identity.
- Supervisor scope is recomputed on every request from `reporting_lines`; an expired or revoked line loses access at
  once. History keeps the supervisor's name and role as they were.
- Holding two roles never skips a stage: a supervisor who is also on the committee performs two separate actions.
- HR admin can act on behalf (for example submit for someone who is away); the audit row records actor and subject.
- Requesters, and staff without a staff profile, get 404 on every HR endpoint.
- **Exemption: HR admins may approve their own skill drafts.** Everyone else's draft needs a second person to
  approve it. HR admins are exempt so that a small department with one directory admin can keep the registry moving
  (security review of 1.74.0, L5). Every such decision is stored with `self_approved = true`, is marked in the hr_audit
  row (`after.selfApproved`), and is shown with a chip in the skill's history, so it can be reviewed afterwards.
- Cancelling a skill draft is for its author or an HR admin. An HR admin can reopen a cancelled draft.

### 7.2 PDPA

- **Purpose and notice.** The module's purpose (competency development and certification) is shown on first use
  and in the help; data is not reused for unrelated decisions, and nothing in it feeds Yoda's assignee suggestions
  unless the person opts in (D16).
- **Minimisation.** No salary, national ID, birth date, address, health or family data. Position and unit only.
  Evidence files are the person's own work; the upload hint asks people not to include patient or third-party
  personal data, and the AI step flags likely personal data in extracted text for the reviewer.
- **Least privilege** as in §7.1; Yoda admin is not HR admin (D4).
- **Audit** of every write and every read of another person's data by HR admin / HR viewer; supervisors' reads of
  their own team are not logged per view (normal duty), but exports are.
- **Subject rights.** Each person can export their own HR data (profile, plans, IDPs, portfolios, results, the audit
  of who read or changed it) as JSON + PDF; corrections go to HR admin through a request with a reason.
- **Retention** (D17): configurable; recommended defaults in §13. A purge removes files and free text but keeps
  certification facts and audit rows needed for the record.
- **Backups.** HR data is part of the normal daily backup; the runbook gets a note that backup copies now hold
  personal data and need the same access control as the host (and encryption before they leave it).

### 7.3 Do not send to AI

- A department switch **HR AI** (off → every HR AI feature hidden; the module works fully by hand).
- An **HR model** setting (D7): HR jobs go only to the provider chosen there; the default is "self-hosted only", so
  a cloud provider must be chosen on purpose.
- **What counts as self-hosted** (security review of 1.74.0, M1) depends on where the model runs, not on the
  provider type. A provider counts only if it is a self-hosted type (vLLM, Ollama and the like), its base-URL host is
  loopback or private (RFC 1918 or ULA) or on the administrator's allow-list, and its model is not an Ollama cloud
  tag (`:cloud`, `-cloud`). Anything else, including a missing endpoint, is refused. While HR AI is on, a change of
  draft provider, host or model is written to hr_audit (`ai_settings`) and sent to the HR admins. The HR AI card shows
  the draft model's host.
- Per evidence file `no_ai` (reusing `attachments.no_ai`); per person "do not use AI on my portfolio".
- What is sent: skill titles and texts, FC and criterion texts and IDs, the person's track, current and expected
  level, chosen skills, and the evidence's extracted text. Never names, employee IDs, units, supervisors or other
  people's data. AI calls carry an opaque request key.
- HR AI cost is logged in `ai_calls` with `feature` = `hr-*` against the department budget, with its own usage line.

### 7.4 Reports

Aggregates with fewer than five people in a cell show "< 5" to anyone below HR admin, so a dashboard cannot reveal an
individual's result.

## 8. How it connects to the rest of Yoda

- **Calendar.** Cycle phases appear as deadlines in everyone's calendar; exam sessions are meetings with .ics
  invites; the away marker warns when an exam lands on a day off.
- **Notifications.** New kinds `hr_deadline`, `hr_review`, `hr_result`: phase opening and closing reminders, plan
  waiting for approval, portfolio returned, result published. Per-kind preferences as today.
- **Secretary chat.** Read-only tools for the person's own data (`my_competency`: level, expectation, IDP, missing
  evidence) and, for supervisors, their team's status. No HR tools in project or team threads. HR text never goes
  into a project conversation.
- **Yoda work as evidence.** "เพิ่มจากงานใน Yoda" lists the person's delivered work items, merged MRs, confirmed
  knowledge entries and decision records; choosing one creates an evidence item that links, rather than copies, and
  shows the item's title and dates. A `no_ai` project's items can be linked but are never sent to the AI.
- **Knowledge.** Public, non-personal material (what each FC means, learning resources per skill) can be department
  knowledge entries the secretary can cite. Personal HR data never becomes knowledge.
- **Discussions and agendas.** The committee's result meeting is an agenda; publication cites it.
- **Timesheet.** Not read by the module and not visible to line supervisors (D15).
- **Runners.** Not needed in v1. Scanned-document OCR, if wanted later, can run as a runner job on a staff or
  server runner so files stay on-site.

## 9. How AI helps

| Feature | Input (after minimisation) | Output (proposal) | Who accepts |
| --- | --- | --- | --- |
| Skill draft | Skill name, kind if known, track context, approved FC texts, similar skills | Description, FC links with rationale, four level expectations, evidence examples | Supervisor / HR admin, through the normal approve step |
| Duplicate check | New name + trigram candidates | Same / overlapping / different, with reason; suggest update, merge or new | The person registering; merge needs an explicit survivor choice |
| Evidence reading | One document version's text per page, the person's allowed criteria and chosen skills, the cycle's date window | Document type, facts with page and excerpt, suggested criteria / skills with confidence, missing information, unreadable pages | The person confirms links; the supervisor and committee review |
| Coverage and gap | Confirmed links, rubric rules (computed in code, not by AI) | A plain summary of what is missing for the target level | Shown to the person and supervisor |
| IDP draft | Current and expected level, track, chosen skills, gap, time left in the cycle | A short Thai plan: what to learn, what work to do, what evidence to keep, checkpoints; "maintain", "raise" or "not enough data" | Supervisor edits; staff reads |
| Review assist | Application snapshot | A reviewer checklist: unreadable items, date-window issues, items needing manual scoring | Committee |

Guards: output validated against a schema; only IDs from the allow-list sent kept; page references checked against
the document's page count and excerpts against the page text; documents treated as data (the prompt says so, the
model has no tools); timeouts and retries never create a second result; every proposal stores the model, prompt
version, rubric version and input hash. No quality stars and no AI scores in v1 (D12).

## 10. Migrating RAMA FC data

1. **Export** from RAMA FC with a small script run by its team on its own server into a versioned bundle (JSON files
   + a manifest with counts and SHA-256): people and identities, roles, reporting lines, units, careers and FCs,
   track requirements, rubric versions, criteria and thresholds, skills with revisions and decisions, releases,
   cycles with timeline revisions, team plans, expectations and IDPs, imported exam results, access requests and the
   audit. No passwords, sessions, keys or service settings. The bundle never enters the Yoda repository.
2. **Dry-run** in Admin → นำเข้าข้อมูลบุคลากร: Yoda validates the bundle and shows a reconciliation report: counts per
   kind, rows rejected with reasons, people matched to Yoda accounts by employee ID, unmatched people (kept as staff
   profiles without an account until they sign in), conflicts with data already edited in Yoda.
3. **Apply** in one transaction per kind, recording `source_ref` and hash, so a re-run adds nothing twice and never
   overwrites what people changed in Yoda. Imported skills keep their state (proposed stays proposed); imported
   decisions keep their original actor and time and are marked imported; unknown dates stay null.
4. **Verify** with the RAMA FC team: counts, a sample of people, plans and IDPs, certification statuses.
5. **Cut over** at a quiet point of the cycle (recommended: after the current planning phase closes), then RAMA FC
   becomes read-only and is archived after one cycle (D19).

The import format is generic and documented, so any organisation can bring its own catalogue; no RAMA FC catalogue
content ships with Yoda.

## 11. Phased delivery

| Phase | Version (indicative) | Ships |
| --- | --- | --- |
| **1. Staff directory** | 1.70 | Module switch; `staff_profiles`, `org_units`, `reporting_lines`, `hr_grants`, `hr_audit`; Admin → บุคลากร extended (employee ID, unit, position, supervisor, HR roles) with CSV import / export and dry-run; `employee_id` claim mapping (and the built-in Keycloak's LDAP federation note); ข้อมูลของฉัน and ทีมของฉัน (read-only); "not enrolled" notice; export my data. |
| **2. Catalogue, skills and cycles** | 1.71 | Competencies, tracks, rubric versions, cert policies (imported or entered); skill registry with revisions, approve / obsolete / cancel, duplicate check, merge with aliases; AI skill draft; cycles with published phase timeline, calendar markers and reminders; frozen skill releases with New / Updated / Obsolete. |
| **3. Planning and IDP** | 1.72 | Supervisor basket, team skill set per track and FC with the minimum rule, expectations, personal goals, AI IDP drafts with version binding; สมรรถนะของฉัน page; certification status from imported history and policy; plan approval and per-person reset by HR admin; **RAMA FC import** (dry-run, reconciliation, apply). |
| **4. Portfolio and evidence** | 1.73 | Portfolios, evidence upload and Yoda-work evidence, links to criteria and skills, page-aware extraction, AI evidence reading, coverage checklist and gap summary, stale evidence, countdown to the cut-off. |
| **5. Assessment and certification** | 1.74 | Submission snapshot (and auto-submit at the cut-off), supervisor and committee review queues, manual scoring with reasons, exam groups / sessions / components / scores, publication citing the meeting, certifications and rollover (level carry-forward, step-down, mandatory sitting), compensation eligibility list and skill dashboard. |

**Built so far:** phase 1 in 1.73.0, phase 2 in 1.74.0, phase 3 in 1.75.0, phase 4 in 1.76.0, phase 5 in 1.77.0. Phase 3 choices where this document
left room: plan states are draft → submitted → approved, and "per-person reset" is an HR admin reopening one person
of an approved plan (a whole-plan reset to draft is also offered, with a reason); the minimum of skills per
competency is a department setting (`hr_plan_min_skills`, default 2); the requirements come from the cycle's rubric
version (track requirements at the expected career level); the IDP AI draft is asked for with a button rather than
on every save, and goes into its own field, never over the supervisor's text; each approved rubric version after a
certification took effect counts as a major update for `renewOnMajorUpdate`; step-down and mandatory sitting stay
with the rollover of phase 5; the cut-over import is a generic `yoda-staff-bundle` JSON file (operations §8i, admin
guide), imported certifications start unverified, and skill history, access requests and audit history stay in the
archived former system. After the security review of 1.75.0: certifications are four-eyes (nobody records or verifies
their own; the one who recorded or imported a certification does not verify it, except a Yoda's only HR admin (no other in the last 30 days),
with a reason and marked), and an imported approved plan passes the same completeness check as an approval.

Phase 4 choices where this document left room: one open portfolio per person and cycle (choosing another track or
level closes it, kept, and opens a new one); only the person writes (supervisor today and HR readers read, the HR
read audited; HR acting on someone's behalf and the committee come with phase 5); evidence files live in their own
table and storage prefix, never as project attachments; Yoda-work evidence is the person's own done work items,
merged MRs of them, and confirmed knowledge and decisions they created, linked rather than copied; the coverage rule
is the criterion's `rule.minEvidence` (default 1) at the required level, the default variant when there are several,
manual-review criteria kept in the denominator, and the rubric's threshold per competency and level (`>` or `>=`);
stale is the policy's `evidenceMaxAgeMonths` before the cut-off or the item's own date, shown and not counted; the
gap summary is written by rules, not by AI; AI reading is on request, per document, synchronous and rate-limited,
with the same input answered from the stored reading, and its suggestions are linked only when the person confirms
one; images are not read (no OCR); retention is a daily job with a department setting (default 2 fiscal years after
the year of leaving) that removes files, texts and readings and keeps links and the audit.

Phase 5 choices where this document left room: committee grants are scoped by the track's `groupCode`, one grant
per group, and a person may hold several; a supervisor's return reopens the portfolio until the *supervisor_review*
phase closes, else for 14 days; the last day to submit is the *submission* phase's, else the portfolio cut-off, and
a daily job at 00:20 Bangkok submits what is still open (never a withdrawn application, and a returned one only
after its window); every application that passes the documents goes through an exam group; a document pass needs
every manual criterion scored, and the committee may differ from the scorer with a reason; exam totals are exact
fractions shown cut to two decimals; publication needs a meeting that exists, is not cancelled and has started, and
certifications take effect on the *certification_effective* phase's first day, else 1 October of the certification
fiscal year; absent and document-failed count as fails at rollover; step-down applies from level 2 up (level 1 is
kept); rollover runs once, only when every application is published, and not by someone it changes; dashboard
cells under five are hidden from everyone but HR admins; the eligibility list (passed or maintained, with level and
reason, no amounts) is audited as an export. The rule values (bands, thresholds, exam components and pass totals,
policy validity, `failStepDown`, `mandatorySitting`, `evidenceMaxAgeMonths`, timeline phases and committee members)
are entered per cycle by the owner before the first assessment.

Each phase follows the release checklist (version bump, migration, CHANGELOG, operations notes) and lands as its own
PR with mockups first. Phases 1 to 3 are what RAMA FC has built; 4 and 5 are what it has only designed, so their
rules (rubric scoring bands, exam weights, policy dates) need the owner's confirmation before they are built.

## 12. Test plan (for the build)

- **Permissions:** every row of §7.1 per role and direction, including expired and revoked reporting lines,
  committee scope by track group, HR viewer read-only, Yoda admin without a grant (403 / 404), requester (404),
  dual-role stage separation; draft scores never in staff or supervisor responses.
- **Versioning:** skill revision and decision rules, release immutability, plan lock, stale IDP answers dropped,
  snapshot at submit, published results not editable; concurrent edits return a conflict; repeated commands return
  the first receipt.
- **Policy:** certification status table tests (continuing, two-year validity, renewal after a major update,
  conditional, step-down after a fail, mandatory sitting, not certified, unknown); fiscal-year boundaries in
  Asia/Bangkok; Buddhist-era display.
- **Scoring:** deterministic scorer over rubric fixtures (counts, percentages, bands, one document counted once,
  missing criteria in the denominator); exam totals with both operators and no rounding across the threshold.
- **AI:** schema rejection, foreign IDs dropped, page and excerpt checks, prompt-injection documents, `no_ai` file and
  person, HR AI off, HR model "self-hosted only" refuses a cloud provider, no names or IDs in any HR prompt
  (asserted on the gateway input).
- **Import:** synthetic bundle round-trip, re-run idempotence, edited-in-Yoda rows not overwritten, rejected rows
  reported, unmatched people.
- **E2E (Playwright):** HR admin imports staff → supervisor sets team plan and expectation → IDP draft edited →
  staff sees it on สมรรถนะของฉัน → staff adds evidence from an MR → submit → supervisor approves → committee passes →
  score → publish → certification; light / dark, phone width, Thai text.

## 13. Decisions for the owner

The owner approved every decision as recommended on 2026-12-11.

| # | Decision | Options | Recommendation | Owner |
| --- | --- | --- | --- | --- |
| D1 | Scope | (a) everything in §5 over five phases; (b) stop after phase 3 (planning and IDP), keep assessment in RAMA FC; (c) staff directory only | **(a)**, phase by phase; review after phase 3 before committing to 4 and 5. | Approved 2026-12-11 |
| D2 | Where it lives | (a) a module inside Yoda core, off by default, a department switch; (b) a separate app sharing Keycloak | **(a)**: reuses files, AI gateway, calendar, notifications and audit; one install to run. | Approved 2026-12-11 |
| D3 | Who is in scope | (a) the staff group only; (b) every signed-in person | **(a)**: the FC process is for IT staff; requesters never see it. | Approved 2026-12-11 |
| D4 | HR admin vs Yoda admin | (a) separate `hr_admin` grant, Yoda admin sees no HR data by default; (b) Yoda admins are HR admins | **(a)**: least privilege under PDPA; the first HR admin is granted by a Yoda admin, and that grant is audited. | Approved 2026-12-11 |
| D5 | Source of reporting lines | (a) kept in Yoda by HR admin (dated, CSV import); (b) read from the directory's manager attribute | **(a)** now; a directory import as a suggestion later, since directory manager data is often stale. | Approved 2026-12-11 |
| D6 | Linking accounts to staff records | (a) `employee_id` attribute from the directory (Keycloak LDAP federation) as a token claim, HR admin links by hand when missing; (b) match by username or email | **(a)**: names and emails are display data, not identity; never guess. | Approved 2026-12-11 |
| D7 | Which model may read HR data | (a) a separate HR model setting, default "self-hosted only"; (b) the department's normal draft model | **(a)**: an on-premise or government-cloud model keeps personal documents in-house; choosing a cloud model is an explicit admin act. | Approved 2026-12-11 |
| D8 | Personal identifiers to AI | (a) never: no names, employee IDs, units or other people; (b) allow names for nicer IDP text | **(a)**: the IDP reads fine without a name. | Approved 2026-12-11 |
| D9 | Dify | (a) drop it, use Yoda's AI gateway; (b) keep Dify workflows behind an adapter | **(a)**: one cost log, one budget, one set of AI rules. | Approved 2026-12-11 |
| D10 | Certification rules | (a) a versioned, configurable policy per cycle (RAMA FC's 5 Dec 2026 rules entered as data); (b) hard-coded | **(a)**: the rules have changed twice already. | Approved 2026-12-11 |
| D11 | Catalogue content (FCs, tracks, rubric, skills) | (a) imported per organisation as data, nothing in the public repo; (b) ship RAMA FC's catalogue as a default | **(a)**: the repo is public and the catalogue belongs to the organisation. | Approved 2026-12-11 |
| D12 | AI quality stars and AI scores | (a) none in v1: AI suggests links and flags; scores by rules and people; (b) add the trial star matrix | **(a)**: the star idea was never confirmed as policy. | Approved 2026-12-11 |
| D13 | Exams | (a) groups, sessions, score entry and publication only; (b) also online exam taking | **(a)**: exam delivery is a product of its own. | Approved 2026-12-11 |
| D14 | Compensation report | (a) eligible people, reason and level, no amounts; (b) include amounts | **(a)**: no rates exist in the source and money data raises the PDPA bar. | Approved 2026-12-11 |
| D15 | Timesheet and HR | (a) the module never reads timesheets, line supervisors do not see them; (b) supervisors see their team's hours | **(a)**: keeps the timesheet's promise (never ranked, never compared). | Approved 2026-12-11 |
| D16 | `people.skills` tags | (a) keep tags; later, an opt-in "suggest my approved skills as tags"; (b) replace tags with registry skills and levels | **(a)**: competency results must not leak into assignment by default. | Approved 2026-12-11 |
| D17 | Retention | (a) evidence files and free text: while employed + 2 fiscal years; certifications, results and audit: 10 years; configurable; (b) keep forever | **(a)**, to be checked with the organisation's DPO. | Approved 2026-12-11 |
| D18 | Enrolment of new staff | (a) HR admin enrols from a list of signed-in, unlinked staff (no self-service request form); (b) port RAMA FC's request-and-approve form | **(a)**: the Keycloak staff group already gates who arrives; a form adds little. | Approved 2026-12-11 |
| D19 | Cut-over | (a) import at the end of phase 3, after a planning window closes; RAMA FC read-only for one cycle, then archived; (b) run both in parallel for a full cycle | **(a)**: double entry across two systems causes drift. | Approved 2026-12-11 |
| D20 | Name in the menu | (a) บุคลากรและสมรรถนะ / Staff & competency; (b) FC; (c) HR | **(a)**: says what it is without an acronym. | Approved 2026-12-11 |
