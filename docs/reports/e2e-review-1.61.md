# End-to-end review of 1.47 → 1.61 (2026-12-08)

A walk of the whole workflow as each role, on a production-like stack, after the features of 1.47 to 1.61. It looks
for seams between features: data that does not pass from one step to the next, dead ends, wrong wording, missing
permissions, duplicate notifications and slow pages. Every fix below has its own commit and test, released as 1.61.1.

## The stack

- `docker-compose.yml` + `docker-compose.prod.yml` images built from this branch: core, portal, Postgres, RustFS.
- Keycloak 26 (dev realm) with nine people: an admin, a PM, an SA, two DEVs, a QC, an approver and two requesters
  (Thai names, as a hospital would have them).
- Two real runners in containers with the dev `fake` executor. The executor now answers like an agent for each kind
  of task: two mockup screens, an independent review verdict, a report, or a commit that reports each `TC-n`. Runner 1
  belongs to the admin; runner 2 belongs to the second DEV, so it can serve as an independent reviewer.
- Gitea holds a small appointments codebase (`opd/appointments`) that the runner clones and pushes to. The dev fake
  GitLab (`apps/core/test/fake-gitlab-dev.ts`) holds the merge requests. GitLab webhooks were sent by hand, because
  the fake sends none.
- A fake OpenAI-compatible model server. It answers structured calls with schema-valid objects, scripts the chat
  tools (`find_project`, `search_code`, `read_file`, `intake_update`, `raise_discussion`) and writes Thai drafts with
  view data. No real AI key was used, so the wording of AI text was not judged.
- One hospital project (OPD appointments, linked to the repo), the shared space (งานส่วนกลาง) and a no-AI project
  (IPD records).

Playwright took about 170 screenshots, each at 1440×900 and 390×844, and logged every 4xx/5xx and console error. A
selection is in [`e2e-1.61/`](e2e-1.61/).

## What was walked

**(a) Intake to approval.** A requester asks in chat. The assistant resolves the project, fills the intake, and the
requester confirms the summary card ([01](e2e-1.61/01-intake-chat-summary-desktop.jpg)). The PM accepts the proposal
([02](e2e-1.61/02-pm-accept-request-desktop.jpg)). AI drafts the requirements; the SA answers questions, clarifies and
approves ([03](e2e-1.61/03-ba-approve-requirements-desktop.jpg)). The requirements' view data reached the next steps as
structured data. A runner explored the code. Runner 2 made a UI mockup and returned its zip and note
([06](e2e-1.61/06-design-mockup-desktop.jpg)). Design approval followed.

**(b) Phases to close.** The PM confirmed the AI's two-phase plan. The coordinator watched it, with merge order and a
release plan ([05](e2e-1.61/05-item-phases-coordinator-desktop.jpg)).

- Phase 1 ran on runner 1, which pushed to Gitea, opened the MR and reported `TC-1..3`. The independent review ran on
  runner 2 (another owner) and came back clean with one note. The gate opened, and the person's code review showed
  the finding, the runner's TC lines and the test-case table ([50](e2e-1.61/50-ph1-dev-review-code-desktop.jpg)).
- After phase 1's merge, phase 2 started (after-merge). Phase 2's code review was sent back, which found the most
  serious bug of this review (fixed below).
- The parent then went to QC ([70](e2e-1.61/70-parent-qc-verify-desktop.jpg)), release approval, the requester's
  acceptance on a phone ([70](e2e-1.61/70-parent-close-accept-delivery-phone.jpg)) and the PM's close.
- Knowledge was captured at every stage, plus the AI close summary.

**(c) Side flows.**

- **Chat repo tools:** a DEV asked where the code picks tomorrow's appointments. The chain ran `find_project` →
  `search_code` → `read_file` → answer ([20](e2e-1.61/20-chat-code-chat-summary-desktop.jpg)).
- **Discussions and meetings:** discussion → agenda → AI deck ([10](e2e-1.61/10-deck-desktop.jpg)) → PPTX (200,
  80 KB) → decision → decision knowledge → three follow-up actions. A related-decision hint appeared on a new topic
  ([10](e2e-1.61/10-topic-related-desktop.jpg)).
- **Branch import:** imported a merge request made outside Yoda; the preview was clean and the item was created
  ([40](e2e-1.61/40-import-item-desktop.jpg)).
- **Sensitive defect:** Yoda Tester reports were posted as the extension posts them (PKCE grant, multipart).
  - The sensitive defect has `aiAllowed: false` and no AI tasks
    ([30](e2e-1.61/30-defect-sens-pm-phone.jpg)).
  - Its knowledge entries are `no_ai`.
  - Its AI close summary sees only the neutral title and withheld description.
  - It was driven through triage → fix → review → retest → close.
- **No-AI project defect:** the same flow, with kudos ([32](e2e-1.61/32-noai-verify-close-defect-desktop.jpg)).
- **Runner offline and resume:** both runners were stopped and a "ให้ runner ช่วย" task was queued
  ([81](e2e-1.61/81-runner-offline-later-desktop.jpg)). When the runners came back, it was claimed and submitted within
  seconds. The 24-hour hold was not waited out (unit tests cover it).
- **Every list and admin page as the role that uses it:** no page took over 1 s, except one discussion that took
  4.7 s once. Requesters get the "เจ้าหน้าที่ IT" page on staff URLs.
- **Notifications:** 21 in the main walk, none duplicated. The two "สร้างงานใหม่" proposals were two different
  requesters' intakes.
- **Upgrade:** a 1.46.0 database (seeded by the 1.46 demo seed) migrated to 1.61 cleanly; agendas, chairs and agenda
  items were backfilled.
- **4xx/5xx:** no page answered 4xx/5xx during the walk, apart from the deliberate error URLs.

## Issues fixed (1.61.1)

| # | Where | What a person saw | Fix |
|---|---|---|---|
| 1 | GitLab MR effect | **A reviewer's send-back did nothing.** The runner opened the MR, then its own result accepted attempt 1 before the MR effect ran. A send-back created attempt 2, whose reconcile re-ran the open MR's effect, which accepted the rework at once (`mr_opened_in_gitlab`). The runner never redid the work and the feedback was lost. | An MR that an earlier attempt's run opened (`code.mr_requested`) counts as having delivered that attempt. |
| 2 | GitLab host | The MR a runner opened had no head until the webhook arrived, and GitLab never retries webhooks. Until then the independent review could not start: the person's review waited 2 hours, then opened as `no_mr`. The release gate also counted the MR as `review_stale`. | The head GitLab returns on create (`sha`) is kept. |
| 3 | Chat | Every AI reply showed twice, as markdown and as plain text (since 1.47.1). | The plain text is for people's messages only. |
| 4 | PM's decision card | A requester's chat intake showed no requester name. | The proposal's `on_behalf_of` names them. |
| 5 | To-do | A runner step whose run had finished said "รอรันเนอร์ว่าง" (waiting for a free runner). | It now says "ผลจาก runner รอคนเก็บไว้" (the runner's result is waiting to be kept). |
| 6 | Task page | A QC closing a defect they retested themselves was offered ทำได้ดี, which core then dropped without a word. | Inputs say which are the viewer's own (`byViewer`); the toggle is offered only for others' work. |
| 7 | Demo seed | `seed-demo` failed outside 18:00–23:30 (the night runner's hours blocked its claims), and in two scenarios that accepted test cases after the code. | Hours are set last; test cases come first. |
| 8 | Dev tooling | The fake executor answered every task with one line, and the fake GitLab could not read back its own MRs, answer a compare or a branch, or name an MR's source project. So the independent review and branch import could not be walked locally. | Both now behave like the real thing for these calls. |

## Open, not fixed (small)

- The runner's English partial reason "No screen was rendered (see the report)" shows inside the Thai UI. The runner
  should send a code that the portal words.
- On a no-AI defect, the brief's "ทำไปเพื่ออะไร" shows the withheld-text marker
  ("[รายงานข้อบกพร่อง: ข้อความเก็บแยก ไม่ส่งให้ AI]"), not the defect.
- A stopped runner still shows "ใช้งาน" (active) for up to 10 minutes (`ONLINE_MS`, by design). Meanwhile a task
  queued for it says only "รอคิว" (queued), with no "no runner online" hint.
- A malformed id in a URL (`/discussions/not-a-uuid`, 400) shows "โหลดข้อมูลไม่สำเร็จ · ลองอีกครั้ง" (load failed, try
  again), though retrying cannot help. Real links always carry valid ids.
- Linking a repo answers `502 gitlab_unavailable` without logging the cause (here `https_required` from the outbound
  policy). A log line would save an admin a long search.
- One discussion page took 4.7 s to settle once (not reproduced).

## Decisions needed

1. **Who reviews a fix.** Review tasks (`review-fix`, `review-code`) are proposed to the least-loaded member with the
   role, which can be the person whose work is under review. On a two-DEV project the sensitive defect's fix was
   proposed for review to its own author. The OWNER floor already excludes the people who drove the item.
   *Recommendation:* exclude the assignees of the tasks a review depends on, and fall back to them only when nobody
   else holds the role. In auto-assign projects that changes who gets the work, so it needs a yes.
2. **Requests waiting for the PM.** A request sent through chat, still waiting for the PM to confirm it, does not
   appear on the requester's "คำขอของฉัน". The page says "ยังไม่มีคำขอ" (no requests yet) and invites them to ask again.
   *Recommendation:* show it as a row "รอทีมรับเรื่อง" (waiting for the team to take it on), with no link until the
   work item exists, and say on the row if the PM declined it.
3. **The AI requirements draft shown twice.** The requirements step shows the view's fields and, below them, the
   draft prose that says the same thing (by design since 1.56). *Recommendation:* show the fields when they validate,
   the prose only when they do not.
4. **The AI brief and a person's options.** When the AI briefs a discussion, its options replace the options the
   person wrote, and the decision then cites the AI's option title. *Recommendation:* keep the person's options
   verbatim and let the AI add its own, marked as AI.

## Not covered

- Real AI output: wording and quality, and the coordinator's re-plan on a real model. The fake returned plans the
  coordinator rejected as `invalid`, which it logged correctly.
- Real GitLab and GitHub hosts: the webhooks were simulated.
- Stream releases and release trains: this project is not in stream mode.
- The Yoda Tester extension's own UI (its upload API was used) and e-mail delivery (Mailpit was running but not
  checked).
- Waiting out the 24-hour hold.

## Reproducing

The stack overlay, harness scripts and fakes were scratch files and are not committed. The parts worth keeping are
committed: the fake executor, the fake GitLab changes and the seed fix. To try a flow locally:

1. Run `pnpm --filter @yoda/core fake-gitlab` with `FAKE_GITLAB_ANY_BRANCH=1`.
2. Run a runner with `"executor": "fake"`.
3. Seed with `scripts/seed-demo.ts`.
