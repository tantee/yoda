# Staff guide

[ภาษาไทย](staff.th.md) · [All guides](../README.md)

This guide is for IT staff who work in Yoda every day: analysts, designers, developers, testers and project
managers. In Yoda, AI writes the first draft of each step and you review, correct, approve and decide.

- [Signing in and finding your way](#signing-in-and-finding-your-way)
- [To-do](#to-do)
- [Tasks: review an AI draft, approve, submit](#tasks-review-an-ai-draft-approve-submit)
- [Work items and projects](#work-items-and-projects)
- [Chat and the AI secretary](#chat-and-the-ai-secretary)
- [Discussions and meeting agendas](#discussions-and-meeting-agendas)
- [Project bots (1.72)](#project-bots-172)
- [Overall status](#overall-status)
- [Notification settings](#notification-settings)
- [Runners](#runners)

## Signing in and finding your way

Open the portal and sign in with your organisation account (Keycloak). The sign-in page and the portal are in
Thai by default; switch to English on the sign-in page or from the user menu (top right).

![The sign-in page](../images/login.webp)

The side menu groups the pages:

| Group | Pages |
| --- | --- |
| My work | **To-do**, **Chat**, **Calendar**, **Timesheet** |
| Projects | **Projects**, **Overall status**, **Runners** |
| Meetings | **Discussions**, **Meetings** |
| System (admins only) | **People**, **AI budget**, **System settings** |

The search box at the top (<kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>K</kbd>) finds work items, projects and people.
The bell shows your notifications; its menu links to your notification settings.

## To-do

**To-do** is your start page. It lists everything waiting for you, and updates by itself.

![To-do: decisions waiting for you and tasks to confirm](../images/staff-todo.webp)

- **Waiting for your decision** holds proposals from the AI secretary, each with its reason:
  - *Move to the next step*: every task of the current step is done. Choose **Move to next step** or **Not yet**.
  - *Priority change*: the AI suggests a new priority. **Confirm** or **Reject**.
  - *New request from chat*: a request the secretary gathered in chat. Choose the project (if the AI has not
    picked one) and press **Accept request**, or **Reject** with a reason.
- **Waiting for your confirmation** lists tasks that need a person, sorted by priority and then by waiting time.
  The *Waiting for* column says why: an AI draft that failed (press **Retry AI**), a task waiting for a runner, or
  a proposed assignee. **Assign a person** hands the task to someone; the dialog shows each person's open load.
- The tabs filter the list: **All**, **Decisions**, **To confirm** and **My tasks** (tasks assigned to you).
- **New work item** creates a work item in a project by hand.

## Tasks: review an AI draft, approve, submit

Open a task from the to-do list. A task shows its **Instructions**, the results **From previous steps** and, on
the right, the work item, owner, requester and due date.

![A task with an AI draft of the requirements](../images/staff-task-ai-draft.webp)

- **AI draft**: the AI's first version, marked "Drafted by AI". When the AI lacks information it says so in a
  yellow box (with a confidence note). Check those points before you accept. The AI already knows the project's
  linked repositories, members and roles, who approves each step and how knowledge is kept, so it does not ask for
  them: it lists the defaults it chose under **Assumptions** (change any you disagree with) and keeps **Open
  questions** for what only people know.
- **Your work**: press **Copy into my result** to start from the draft, edit it, attach files if needed and
  **Submit**.
- **Approval** and **review** tasks show the previous step's result. **Approve** it, or **Request changes…** with
  what needs to change; the task goes back to its assignee with your comment.

![An approval task for a system design](../images/staff-task-approval.webp)

- **Change assignee** moves a task to someone else. **Raise discussion** (top right) turns a question the task
  cannot settle into a [discussion](#discussions-and-meeting-agendas).

### Task pages (1.51)

A person's task now opens on a page made for its kind of work, not only a text box:

- **Progress** at the top: the work item's steps, how many of this task's done-when items are met, and the one
  **Next** thing to do.
- **Task brief**: what to do, why (the first paragraph of the work item's description) and when it is done. **How
  to do it and where it comes from** opens the steps and links to each earlier result below.
- **The form** for the task: **Requirements** (user stories with acceptance criteria, out of scope, questions for
  the requester), **Test cases** (pass, fail or not run with a note, for verify and UAT tasks) and, on approvals,
  **What you are approving** (each earlier result with its test counts). **Requests changes…** on an approval also
  asks why (tests, risk, timing, scope, other). The **Text** tab is always there for anything the form does not hold.
- **Done when** and **A good example** on the right. Items marked "checked from the form" tick themselves; the
  template's own items are ticked by hand.
- **Submit** first shows the text the next step will read, composed from the form and your own text, and lists any
  done-when item not met yet. It warns; you can still send.

What you type is saved as a draft on the server about a second after you stop (**Draft saved** under the form), so
it is still there on another device or after a reload, until you submit. Only the task's assignee saves a draft.

Workflow templates may name a task's page (**Task page** in the workflow editor); left on automatic, Yoda picks it
from the task's key and type. Tasks without a form yet, and AI tasks, keep the text box.

![A requirements task: progress, brief, the form, done-when items and an example](../design/screenshots/task-page/requirements-desktop.png)

![Checking before submitting a testing task](../design/screenshots/task-page/verify-preview-desktop.png)

### The AI's work log (1.63)

An AI draft now shows how it was made, in **การร่างงาน: บันทึกการทำงานของ AI** on the task page: the AI's plan,
each lookup (knowledge, related work items, code, the web), and each check against the task's done criteria. While
it works the log updates live. When it is done, the log shows the question the AI left for the team, what still
failed the check, and what it could not finish. These also appear in the draft's **missing** list, and the draft is
marked low confidence. When the AI asked a runner for a heavy part, the log says it is waiting and the runner's task
shows under the agent tasks; the AI continues by itself when the runner hands in. A PM or lead can press **หยุด** to
stop it; the task then comes back to people. A draft made the quick way says why, for example when the AI budget
left was too small. Discussion briefs show the same log under the brief.

### Task brief by AI and Ask AI (1.54)

The first time someone opens a task, Yoda asks the light AI model for a **brief** of it. The plain brief shows at
once, with **Summarizing…**; a few seconds later the AI brief takes its place (an indigo edge, **Summarized by AI**):
what to do, why and when it is done in this work item's words, three to five steps, **Key facts** each tagged with
where it comes from (the request, an earlier result, an attachment, project knowledge), a small **Overview** diagram
when the work has a flow, and **Open**: the links worth opening first. A fact the AI cannot tie to something Yoda
gave it is dropped. The line under the brief says how many sources it used and when it was made.

- It is kept and made again only when what it reads changes (the request, earlier results, feedback, the
  confirmed knowledge it cites) and someone opens the task, or on the refresh button. A task gets at most **three
  briefs a day**; after that the last one stays, marked with its time.
- It is billed to the project's AI budget. When the budget is spent, AI is not set up, or the call fails, the page
  keeps the plain brief and says why; the work never waits for it. The project's **Settings → AI & budget** tab shows briefs and Ask AI
  on their own lines under the month's usage.
- Projects that do not use AI, sensitive defect reports and restricted requests (patient data, access) never go to
  the AI: their brief is the plain one, tagged **No AI**, and there is no Ask AI.

**Ask AI** in the right column (a floating button on a phone) answers questions about this task only, from the same
sources plus the knowledge entries your question finds, and shows the sources under each answer. A question that
needs the code or a long look offers **Hand it to an agent**, which takes you to the agent task panel. Each task
allows 30 questions a day, and each person 100 a day across tasks. Your last 10
questions on a task and their answers are kept, for you only (since 1.117.22): leave the page while the AI answers and the
answer is there when you open the task again.

Requesters' tasks get a brief too, made only from what the requester can see; they see the four tiles without
sources, AI labels or refresh, and no Ask AI.

![The AI brief, unfolded: steps, key facts with their sources, an overview and links](../design/screenshots/task-page-ai/requirements-ai-open-desktop.png)

![The AI brief and Ask AI beside the requirements form](../design/screenshots/task-page-ai/requirements-ai-1-desktop.png)

### AI draft of your task (1.117.28)

On most tasks the AI prepares a draft as soon as the task is yours. The **AI draft** card is above your work. While the AI
still writes, start on your own if you like: nothing waits for it.

- **A form you have not touched** is filled in when you open the task. **Undo** empties it again.
- **Otherwise** press **Put in the form**. If you already typed something, Yoda asks before replacing it.
- **For a review or an approval** the card lists what the AI found and what to check yourself. It never decides or suggests a
  decision; you approve or ask for changes.
- **Draft again** makes a new one, up to three times a day per task. **Discard** removes the draft.

Check the draft before you submit. The AI has only read the material: it has not tested, deployed or asked anyone.

The draft comes from the project's deep AI model, or from a runner that reads the code. When neither is available, or the
month's AI budget is spent, the card says why. Projects that do not use AI, sensitive defects and restricted requests get
none. Requesters see a short summary on their approvals only.

**When the task is to review code** (since 1.122.2), the draft is about the work's open merge requests, in every repository:

- Its first line names the merge requests and the commits it read. "The diff only" means no runner read the code around it.
- **The merge requests have changed since the AI read them** appears after new commits, or when one was opened or closed.
  Press **Draft again** to have the current code read.
- When the code can not be read, there is no draft and the card says why: no open merge request, a branch that is gone, no
  access, too big, or runners that are too old. Fix that and press **Ask the AI to draft this**, or review it yourself.

### Deep AI review of a design (1.117.41)

When *อนุมัติการออกแบบ* (*Approve the design*) is assigned, the AI reads the whole design with its requirements and earlier
reviews. The card **Deep AI design review** then shows a summary, the risks and gaps it found, and numbered questions.
This can take several minutes, and you may leave the page.

- **Answer the questions.** Each says why it matters. Press a suggested answer or write your own, then **Send answer**. The AI
  settles the question with a one-line conclusion, or asks further when something is still unclear. The card counts what is left.
- **Conclude it yourself** at any time with **Conclude it myself**. After ten answers to one question, this is the only
  way to close it. **Edit conclusion** corrects one that is already settled.
- **Who can answer.** The task's assignee and teammates, the project's SAs, PMs and stream leads, and admins. Other project
  staff can read it.
- **The design changed?** The card says the review may be out of date and offers **Review again**. What you settled is
  kept. The card tells you when few reviews are left for the day. **Stop** ends a running review or check.
- **Not satisfied with the review?** Press **Send to a runner** and say what it should look into, if you like. The runner reads
  the project's code and looks deeper; it changes nothing. This can take a while; it goes on as long as
  the AI is working. Its findings and new questions join
  the same card, marked **from a runner**, and you can keep answering while it works. If the design changed meanwhile, the
  card asks before it adds them. If no runner can take it, the card says why.
- **You decide.** Open questions are shown beside the approve button, but never block it. Approving stops a runner that is
  still reviewing.

After your decision, **Agreements and conclusions from the design review** goes to the tasks that follow, and to the AI and the
runner that write the code. Questions still open go with it, marked to ask the team first.

The review needs the project's deep AI model. Without one, the card says so and offers **Have a runner review the design**;
you then write the conclusion of each question yourself. You can always approve without a review.

### More task pages (1.55)

Every kind of task now has its own page; only general tasks keep the plain text box. The page still writes the
text that later steps and the AI read, and the **Text** tab is always there as a fallback. Missing items warn but
never block: you can still submit, and the preview lists what is missing.

- **Accept the request (intake).** The summary the requester confirmed with the AI secretary appears as chips
  (type, urgency, system, users, wanted by). Click a chip to fix it; an empty one has a dashed amber border. Under
  **Still missing**, tick the gaps to send to the requester as questions.
- **Design review.** A section list (overview, screens, data, API, risks) shows each part of the design with a
  verdict per section: **Feasible**, **Has comments** or **Not feasible**. A comment is needed when it is not a
  plain yes. Screens from a runner (1.52) and image files from earlier steps open in a gallery. A small diagram
  editor draws boxes and arrows (at most 10 boxes and 12 arrows).
- **Test cases.** Cases start from the accepted requirements' criteria. Chips show which criteria have no case
  yet. The testing step later reads these cases.
- **Code review.** Shows the merge request, its pipeline and the changed files, a four-item checklist (matches the
  design, has tests, no patient data in logs, pipeline passed) and comments per file and line. With comments,
  **Send N comments to the AI** sends them back to the AI that wrote the code; when a person wrote it, the button
  is **Send back to the developer**.
- **Testing (verify/UAT).** Each case has pass, fail or not tested, a note, and **Evidence**: link files attached
  to the result and defects already reported through Yoda Tester. A failed case has **Report a defect**, which opens
  Yoda Tester.
- **Deploy and release.** Shows whether the release was approved, the runbook as a checklist (each tick records the
  time, taken by the server when the draft is saved or the task is sent), links (only `http` and `https` addresses are accepted) and **Roll back…**, which records a rollback with
  its reason.
- **Accept the delivery.** The requester ticks what was delivered (from the accepted requirements), sees what was
  out of scope, and says whether they tried it.

![Accept the request: confirmed summary chips and the gaps to ask](../design/screenshots/task-page-c/intake-desktop.png)

![Design review: sections with verdicts, and the diagram](../design/screenshots/task-page-c/design-desktop.png)

![Code review: changed files, checklist and comments for the AI](../design/screenshots/task-page-c/code-review-desktop.png)

![Testing: pass, fail, notes and evidence per case](../design/screenshots/task-page-c/verify-desktop.png)

![Deploy: approvals, timed runbook, links and roll back](../design/screenshots/task-page-c/deploy-desktop.png)

**Task page in the workflow editor.** Each task in **Workflows → Edit** has a **Task page** section: choose the page
(only pages that fit the task are offered; clear it to let Yoda choose), switch **AI briefing** off for tasks that
should keep the plain brief, add up to 10 **Done when** items (people tick these by hand), and write an **Example of a good result**. Both can be
written in Thai, English or both: text in one language shows in both, and an empty item is dropped on save.

![The task page section in the workflow editor](../design/screenshots/task-page-c/editor-desktop.png)

### Well done, my progress and tips (1.56)

Small, private ways to see that good work is noticed. There is no ranking or leaderboard, and none of it appears in
reports.

- **Well done.** When you approve a review or an approval task, switch on **Well done** above the buttons, pick up
  to five tags (clear, complete, testable, well tested, clean code, well written, quick, helpful) and add a short
  note if you like. It goes to the people whose work you approved, never to yourself, and only when you approve:
  sending work back gives none. The receiver gets a portal notification (no email).
- **Thank the team.** A requester accepting the delivery can do the same as **Thank the team**, with four tags. It
  goes to the staff who did the work.
- **Who sees it.** A well done on a task is shown under the work card only to the receiver, the giver and the
  project's PMs. Admins see nothing extra. It is stored apart from the task result, so the AI and later steps
  never read it.
- **My progress.** The card **My month** on **To-do** opens **My progress** (`/progress`): tasks done, tasks
  accepted the first time, and well done received, for this month and the five before it, with the latest
  messages. Only you see your own numbers; the server has no way to ask for someone else's.
- **Badges and streak.** Off by default. When an admin turns them on, **My progress** also shows four badges
  (first full acceptance criteria, ten tasks accepted the first time, a first well done, full evidence on failed
  test cases) and how many weeks in a row you finished a task. They are private too.
- **Learning tips.** On your task, a **Read more** card (**Learn more** after a send-back) lists up to three confirmed knowledge entries of the
  department or the project that are tagged for that kind of task, and only ones you may read. To tag an entry,
  put `#tip-<page>` in its title or body, for example `#tip-requirements`, `#tip-test-cases`, `#tip-code-review` or
  `#tip-verify`. The tag is hidden on the card.
- **The AI fills the form.** When an AI drafter writes requirements or test cases, it now also returns them in the
  page's form, so a person reviewing opens a filled form instead of only text. The server checks the form the same
  way as a person's submit and drops it when it does not fit. Projects with **No AI** are not affected: no AI task
  runs there. Since 1.62 the draft's text is folded away while its fields fill your form (it says the same thing):
  **Show the draft text** opens it. When the fields did not pass the check, the draft shows as text, as before.

![Well done above the approve button on a code review](../design/screenshots/task-page-d/review-kudos-desktop.png)

![Well done on a finished task, and Learn more in the side column after a send-back](../design/screenshots/task-page-d/done-kudos-tips-desktop.png)

![My progress with badges switched on](../design/screenshots/task-page-d/progress-badges-desktop.png)

## Work items and projects

A **work item** is one piece of business value, for example "SMS reminder one day before the appointment". It
moves through the steps of its template (for a software change: intake, requirements analysis, system design,
development, testing, close), and each step holds tasks for people and AI.

![A work item in development, with a runner writing the code](../images/staff-work-item.webp)

- The bar at the top shows the steps; the current one is outlined.
- A yellow banner means the work item waits on an open discussion and cannot move on until it is decided.
- **Tasks** lists each step and its tasks. An AI task in development shows the runner working on it.
- **Agent session** next to a runner's run shows what the runner's agent does, step by step: what it says, the
  tools it calls (tap one to see its short result) and the final result. While the run works the list follows the
  newest step; scroll up or press **Pause auto-scroll** to read, **Jump to latest** to follow again. A task run
  more than once lists its runs, newest first. Passwords, tokens, keys and patient identifiers are masked by the
  runner, and file contents are never sent. Runs of runners older than 1.23.0 show their progress notes only.
- **Code** (right) shows the linked GitLab repositories, issues and merge requests. Write `Closes #41` in a merge
  request description to link it.
- **Timeline** shows the key events, or everything.
- The **⋯** menu changes the due date, switches the workflow or cancels the work item; **Raise discussion** asks
  the team to decide something.
- **Cancelling cleans up the code host** (since 1.110). A runner still working the item's tasks is stopped first. Then
  Yoda closes the merge requests (GitLab) or pull requests (GitHub) that Yoda itself opened for the item and its phases
  and that are still open, and deletes the branches Yoda made for the work (`yoda/…`), but only while the branch is
  still at the commit Yoda last pushed. A merge request a person opened (one that mentions the item's issue, or one
  from a branch you imported) is left open for its author (*Merge request left open after cancelling*). A branch
  someone pushed to afterwards, a branch you imported, a protected or default branch, one another open merge request
  still uses, and a branch made before 1.110 are kept. The timeline says what was closed, deleted or kept and why
  (*Branch kept after cancelling: someone pushed to it after Yoda …*). Delete a kept branch yourself on the code host
  when you no longer need it. If the code host cannot be reached, Yoda tries again (every hour for two weeks; then the
  timeline says it gave up, and you clean up by hand). One limit: the code hosts cannot delete a branch only while it
  is still at a given commit, so a push that lands in the split second between Yoda's last check and the deletion is
  lost with the branch. Do not push to a work item's `yoda/…` branch while you cancel it. Runners do not upgrade with
  Yoda: a branch pushed by a runner older than 1.110 is kept too, and since 1.113.1 the timeline names that runner
  (*the runner that pushed it … is older than 1.110.0*). Ask an admin to run `yoda-runner upgrade` on it, then delete
  the branch by hand.

**Projects** lists the projects you can see. A project page has seven tabs; some have sub-tabs (tab names
in this guide are the sub-tabs):

| Tab | What is in it |
|---|---|
| **Overview** (*ภาพรวม*) | the bulletin, health, numbers, the weekly summary, recent events; every project opens here |
| **Work** (*งาน*) | **Board**, the work items by step (active ones unless you pick another status), and **List**, all of them with filters; **Import** (*นำเข้า*) |
| **Requests** (*คำขอ*) | the request inbox, requests between projects, questions; **Import** |
| **Plan** (*แผนงาน*) | **Calendar**, **Streams**, **Releases**, **Time** (its PM and admins) |
| **Knowledge** (*ความรู้*) | the project's knowledge |
| **Code & systems** (*โค้ดและระบบ*) | **Repository**, **App URLs**, **Infrastructure**, **Relations** |
| **Settings** (*ตั้งค่า*) | **Members**, **General**, **AI & budget**, **Project bot**, **Agent baseline** (its PM and admins) |

A tab opens the sub-tab you used last, and the browser's Back returns to the one before.
Links and bookmarks to the older tabs still work.

**Work → Board** shows every active work item of the project, whoever owns it, in the column of its current
step. Steps the AI added to an item have their own column, and an item whose step is no longer known is under *No step*.
A card says when it waits: *Awaiting assignment*, *Awaiting step move* or *Awaiting PM*. **Owner** above the board
narrows it to your own items or one person's.

**Status** beside it picks what the board shows: *Open* (the default), *Done*, *Cancelled* or *All*. With *All*, done and
cancelled items have their own columns after the steps. Each shows the day it closed, newest first, 20 at a time;
**Show more** loads the next ones. Both filters stay in the address, so a link or a reload shows the same view.

![Project members, roles and the autonomy setting](../images/staff-project-members.webp)

- Roles are per project (BA, SA, DEV, QC, PM, and since 1.34 **OPS** for operations and **OWNER** for the system
  owner who approves access and patient data; only an admin gives OWNER, and the item's requester, creator or owner
  cannot approve as owner); the AI proposes assignees by role and current load.
- **Autonomy**: *Propose* (the AI proposes who should do each task and a PM confirms) or *Auto-assign* (the
  proposed person is assigned straight away).
- **AI intake** (*Allow AI to complete intake*) lets the AI accept eligible requests and notify the PM in
  *Auto-assign* projects. When triage is on, the PM must also enable **Confirmed requests may start at once**
  under **Triage rules and labels**. Otherwise ordinary requests wait in the inbox.

![The AI intake setting under the autonomy setting](../images/staff-project-ai-intake.webp)
- **Knowledge** holds the project's facts, decisions and documents, shared by people and AI. Facts the AI saves
  from chat stay drafts until a person confirms them.
- **Files** (1.122.0): the AI reads the project's files and writes a short summary of what matters, with the original
  files linked to it. **Files kept as knowledge** on the Knowledge tab shows those files under their entry; raw
  results, copies and files the AI left out are folded under **Raw files and files AI left out**, each with the
  reason. Choose **Keep as knowledge** to add a file's whole text yourself, or **Leave out** to take it out; every
  file can still be downloaded. A summary the AI is sure of, written only from files staff uploaded, is confirmed by
  itself; any other waits in **Needs review**, marked **From files**. Files marked **No AI** are never read: keep them by hand if they matter. Only
  knowledge is searched, so a file left out does not show up in the search or in AI answers.
- **May be out of date** (1.21): confirmed knowledge nobody has checked for the project's review period (90 days
  to start), or whose cited file changed in the repository, shows this chip; the AI is told too. Open it and
  choose **Still correct** if it is. With **Knowledge refresh** on (**Settings → AI & budget**: on by default in
  auto-assign projects, off in propose projects until a PM turns it on), a runner agent reviews up to 10 such
  entries a day: it marks the ones still correct and proposes new versions of the others. A proposed version
  shows as **Proposed new version**: open it to see the current and the proposed text side by side, then
  **Confirm the new version**, **Keep the current version**, or **Edit before confirming**. Nothing changes until
  a person decides. The refresh runs show at the top of the Knowledge tab.
- **Knowledge from code** (1.117.13): when a repository is linked to the project, a read-only runner agent
  reads the linked repositories (no web) and drafts project knowledge — what the system is, modules and flows,
  conventions and build/test commands — as drafts with sources. Linking another repository extends the queued task
  or queues a later one for the new repository; repositories already covered are not re-read. Every draft waits in
  **Needs review** until a person confirms, edits or discards it. The **ความรู้จากโค้ด** card at the top of the
  Knowledge tab shows the runs and, for staff who see the project, starts or re-runs onboarding; secrets and
  personal data are refused.
- **Reading the code again** (1.118.0): the same card shows when each repository was last read and whether its code changed
  since. **Read the code** lets you pick repositories, what to look for (overview, design system, API, data model,
  conventions), whether to check existing knowledge, and add a note. One read checks at most 60 entries; when there are
  more, the card shows how many are left, and reading again takes those first.
- **Waiting for a decision** (1.118.0) lists the results: *new*, *changed* and *no longer true*, each with its reason. Tick
  entries, or **Select all** for everything your filters show, then **Confirm** or **Discard**. Replacing confirmed text and
  taking entries out of use need their own tick in the dialog. An entry taken out of use can be restored from its page.
- **Design system** (1.118.0): one document per project, read from the code or its DESIGN.md. Check the values on its page,
  use **Correct values** to fix them, confirm it, and download it as `DESIGN.md`. Yoda does not commit it to the repository.
- **Reading knowledge** (1.39): the Knowledge tab reads like a wiki. The sidebar lists the types with their
  counts, **Needs review**, the repositories entries cite and who wrote them (AI or people); the search and the
  filters narrow by type, status (draft, confirmed, may be out of date), repository and author, and you can sort
  (recently updated, title, needs review first) and group by type. Cards show plain text, never Markdown.
  AI drafts and entries that may be out of date gather in **Needs review** at the top.
- Click a card to read it in a wide side panel: the rendered text (tables, code, task lists), with **Esc** to
  close and **← / →** for the previous and next entry. **Open full page** (or a middle-click on the card) opens
  the entry at its own address (`/projects/<id>/knowledge/<entry>`) to link or share; **Copy link** copies it.
  Beside the text: a table of contents, details (who wrote and confirmed it, freshness), the sources as links to
  the file at its commit, the version history with the changes of each version, and related entries.
- Entries always open for reading. **Edit** switches to the editor, with the Markdown and its preview side by
  side on a wide screen; **Save as a new version** keeps the old version in the history. **Ask the AI to
  update** queues a runner agent for that one confirmed entry (within the project's AI limits); its proposed
  version appears for you to confirm.

![The Knowledge tab: sidebar, filters, needs review and cards](../images/knowledge-after-list.webp)
![An entry in the side panel](../images/knowledge-after-panel.webp)
![The editor: Markdown and preview side by side](../images/knowledge-after-edit.webp)

#### Knowledge captured during work (1.49)

Yoda now drafts project knowledge at the stable points of the work, not only when an item closes:

| When | What the AI drafts |
| --- | --- |
| The scope is signed off | a requirements entry for the feature |
| The design is approved | a design document, and new versions of the module or system entries it changes |
| The code merges | new versions of the entries for the changed modules, and any new conventions; entries citing the changed files go to a knowledge refresh |
| Tests pass (verify / UAT) | the feature's test case set, as a regression suite |
| A question is answered, the work is sent back, a PM decides with a reason | ข้อตัดสินใจ (decision) entries |

- **No duplicates.** When an entry on the same topic exists (same work item or files cited, or a close title or
  meaning), the draft is a proposed new version of it, never a second entry. Small updates of one item are drafted
  together a little later, in one AI call.
- **ความรู้ที่จะบันทึก / Knowledge to record.** The work item page (and each task's page, for its own captures)
  lists the drafts waiting: a new entry's text, or the change side by side with the current entry. The people of
  the step, the project's PMs and admins **Confirm** in one click, **Edit before confirming**, or **Do not record**.
  The same drafts are in the Knowledge tab's **Needs review**, marked **From work**; deciding them there counts too.

  ![Knowledge to record on a work item: a new requirements entry, and a design draft shown side by side with the current entry](../images/staff-knowledge-capture.webp)
  ![On a task page the panel shows that task's own drafts](../images/staff-knowledge-capture-task.webp)
  ![Needs review in the Knowledge tab, with the drafts marked From work](../images/staff-knowledge-capture-review.webp)
- **Sources.** Every captured entry cites its work item and task, and a code capture the changed files at the
  merged commit, so a later push to those files marks it as possibly out of date.
- **Auto-assign projects** confirm a draft by themselves only when it is a new entry (a new version of existing
  knowledge always waits for a person), the AI is highly confident and the sources are complete for its kind: staff
  results and a staff sign-off for requirements and design, the changed files at the merged commit for code, staff
  test results and the test cases for tests, a staff decider for decisions. Text written by the requester never
  counts; when it is in the material, the draft waits for a person. Everything else waits for a person.
- **Checked again on confirm.** If the project stopped sending to AI or the work item became sensitive after the
  draft was written, **Confirm** records nothing: the panel says why, and the draft stays in Needs review marked
  "do not send to AI" for a person to judge. A project drafts at most 40 batches a day; later captures that day are
  skipped with the reason shown.
- **Never captured:** projects not sent to AI, sensitive defects, requests that need the patient-data or access
  policy, and material marked "do not send to AI". Capture uses the project's AI budget; once it is used up the
  panel says so and nothing is drafted.
- **Workflows.** Built-in workflows capture at sensible points (requirements and design approvals, the code task,
  the release approval after testing). In the workflow editor each task has **Record knowledge** (requirements,
  design or tests on a review, approval or human task; code on a code-change task), and the workflow has a switch
  for recording decisions (on by default).

  ![The workflow editor: Record knowledge on the scope sign-off task](../images/workflow-editor-capture.webp)

### Bulletin (1.117.31)

**Bulletin**, at the top of a project's **Overview**, is for telling its members something: progress, a planned
shutdown, a date to remember. It is not a task, so nothing appears in anyone's to-do.

- **New post** takes a title and a message (Markdown works). Any member can post, and every other member gets a notice
  in the bell. Choose email, LINE or Telegram for *Project bulletin posts* in your notification settings if you want them there too.
- Press **Acknowledge** once you have read a post. The number on the tab is how many still wait for you, and **Not
  acknowledged** shows only those. An acknowledgement cannot be taken back.
- **n of m acknowledged** opens the names. The author, the project's PMs and admins also see who has not. The count
  follows the project's current members: someone who joins later is asked too, someone who left no longer counts.
- You can edit or delete your own post. An edit keeps the acknowledgements and notifies nobody, so write a new post when
  everyone must read the change. PMs and admins can delete any post, and pin one to the top.
- In an archived project the board can only be read. Requesters never see it.

### Workflows (1.34)

Each work item runs one **workflow**: the steps it goes through and who does what. Yoda ships thirteen:

| Workflow | For | Checks it always keeps |
| --- | --- | --- |
| Software change | changes to an existing system | QC approval, PM approval |
| New feature | new screens or capabilities | QC approval, PM approval |
| Bug fix | something broken | QC approval, PM approval |
| Quick change | wording, a label, a small setting | (not offered in clinical projects) |
| Data request | lists, extracts, reports | system owner (OWNER) approves the data use first |
| Access request | accounts and permissions | system owner (OWNER) approves first |
| Infrastructure change | servers, settings, capacity | done through an infrastructure change |
| Release | putting a version on production | QC approval, PM approval |
| Incident | a system is down | starts at once; acknowledge within 15 minutes |
| Document or meeting, Research | writing or studying, no code | none |
| Quick task (1.43) | a small task that changes no system | none |
| Defect report | Yoda Tester reports | (created by the extension only) |

- **Choosing one.** **New work item** asks the AI which workflow fits what you typed and selects it, with its
  confidence (high, medium, low) and the reason. Pick another from the list at any time; your choice is kept for
  learning. In the chat, the secretary picks the workflow in the request summary.
- **Policy floors.** Some requests always need certain approvals: patient data needs the system owner, access
  needs the system owner, production changes need QC and PM, and in a **clinical** project every workflow that
  changes code needs QC. Yoda reads this from the request itself, not from the AI. A workflow that lacks one is
  refused ("This workflow lacks an approval this request needs") and the AI's choice is replaced.
- **When the AI may decide.** In auto-assign projects that let confirmed requests start at once (off by default since
  1.117.2), a request starts on its own only when the AI is
  highly confident, the workflow keeps every floor, and it is not lighter than the project's default for that
  request type. Otherwise it waits for a PM, with the reason ("The workflow the AI chose needs a PM to confirm it").
- **Incidents** reported as such start at once (unless the PM turned *Incidents start at once* off); the PMs are told, the first step moves on without a
  proposal, and a PM reviews the incident in the next step.
  Tasks with a service level (acknowledge in 15 minutes, restore in 4 hours) tell the assignee and the PMs once
  when they run late.
- **Switching.** **⋯ → Switch workflow…** moves an item to another workflow with a reason. A PM or admin switches at
  once; anyone else on the project asks, and the PMs decide. Finished work with the same task carries over;
  approvals and reviews never do, they are done again. The timeline keeps the work done under the old workflow. A
  switch never drops an approval the request needed when it was filed.
- **Project settings** (*Settings → General → Project workflows*): PMs and admins choose which workflows the project
  uses and the default for each request type. Only an admin marks a project as a clinical system.

### Editing workflows (1.36)

**Workflows** in the rail (under Projects) lists three groups: the project's own workflows (pick the project at the
top), the department's, and Yoda's built-in ones. Built-in workflows cannot be edited; **Clone to edit** copies one
into the department (admins) or into a project (that project's PMs and admins), or start from **New workflow**
(three steps: intake, do the work, close) or **Import** a file another Yoda exported.

- **The editor.** The diagram at the top shows the steps in order and, inside each, the tasks that run side by side
  (no *Starts after*) or one after another. Click a step or a task to edit it in the side panel (a dialog on a
  phone). For each task: its type (person, review, approval, AI), role, title and instructions in Thai and English,
  what it starts after, an AI capability or a runner agent with its preset and goal, a file template for runner
  tasks, and a service level (start within minutes, finish within hours). For each step: its name and what the
  requester sees for it.
- **Skip rules.** A step or a task can be **optional**: Yoda skips it when one of its rules holds (the request type,
  the priority, the item has no repository, the project has no test environment, the requester confirmed a chat
  summary) and writes why on the timeline. The first and last steps and policy approvals are never skipped.
- **Keys.** A department or project workflow's key starts with `x-` (built-in keys never do).
- **Checks.** **Check** saves the draft and lists what to fix: no dead ends, every reference valid, the presets and
  file templates exist, and the last step keeps an approval by the requester or a PM so nothing closes silently.
  Tasks a policy floor rests on are locked 🔒: you can reword them but not remove them or change their type or role,
  and a floor the original had can never be removed. A floor's QC and PM approvals must come after the work that
  changes the system, outside the first step, and never be optional. Agent presets only a person may start (such as
  write presets) are not offered. A role nobody in the project holds is a warning only.
- **Draft and publish.** Edits stay in a draft (one per workflow, saved with **Check**) until **Publish**, which
  makes a new version. New work uses it; open items stay on the version they started with. **⋯ → Move open
  items…** lists them and moves the ones that are safe (their current step and tasks exist in the new version, no
  approval already given is dropped, and every task that would sit in a step they passed is already done); the rest
  say why not.
- **When the original changes.** A clone shows **Original updated** when its source publishes a new version: use it
  as a new draft (your policy locks still apply) or keep yours.
- **Export and import.** **⋯ → Export file** saves a JSON file; **Import** brings one in as a draft and checks it
  in full. A file that would remove a policy approval or names a preset or file template this Yoda lacks is
  refused. **⋯ → Archive** retires a workflow (projects that defaulted to it fall back); **Restore** brings it back.
- A project's own workflows show up in the create dialog and the PM's workflow choices for that project; the chat
  secretary's request catalogue lists the built-in and department ones.

### Steps that adapt, and the overview (1.37)

- **The AI adjusts an item's steps.** As an item enters a step, the AI may suggest one change to the steps ahead:
  skipping an **optional** step the work does not need, or **adding** a step from a short library (security review,
  data impact check, requester preview, documentation). It never touches policy approvals: a step holding one is
  never offered for skipping, and added steps hold only people's tasks and reviews, and the automatic data impact check.
  - **The data impact check runs by itself (1.117.24).** When the item reaches it, the project's **deep** AI model does
    the check; a project without one has a **runner** do it, read-only, with the linked repositories. The result shows on
    the task at once: the existing data affected, whether it stays correct, the backup and rollback plan, the reports and
    screens that may break, and what to fix. It decides nothing: in a project that confirms each step the PM still does,
    and when the check found something to fix or could not tell, an auto-assign project asks the PM too. A check that
    failed can be retried or handed to a person. QC checks by hand, and the task says why, when there is neither a deep
    model nor a usable runner, in a "do not send to AI" project, and for a sensitive defect. A check already waiting for
    QC becomes automatic within 15 minutes, unless someone has started it.
  - **Adding** applies at once (it only makes the process more careful); the PMs get a notice and the timeline shows
    *The AI added a step*. The step takes its proper place in the item's step list: the data
    impact check after design, the security review after development, and the requester preview and documentation
    after testing, before the release. Each is suggested only when the item gets to that part of the work.
  - **Skipping** needs a PM: it shows on **To-do** as *Change steps* with the AI's reason (**Skip the step** /
    **Keep it**). In an auto-assign project it applies by itself only when the step's own skip rule holds, and never
    twice in a row on one item, and not while the project's picks are on hold (below). An accepted skip happens when
    the item reaches the step; an automatic one only if its rule still holds then.
  - Nothing is suggested in "do not send to AI" projects. Switching an item to another workflow drops its changes,
    and an item with added steps is not moved to a new workflow version.
- **Learning from corrections.** When the team picks another workflow than the AI suggested, the next suggestion in
  that project sees a few of those corrections (that project's only; never "do not send to AI" projects or requests
  with patient data or access). While more than 10% of the AI's confident picks in a project were corrected over the
  last 30 days (with at least 10 decided), even auto-assign projects ask a PM before applying its pick or skipping a
  step on their own.
- **Workflow overview** (**Workflows → Overview**, PMs for their projects, admins for all): per workflow, how many
  items started and finished and the median and 90th-percentile time to finish; the time spent in each step and
  how often it was skipped; how often the AI's pick was corrected per project (and whether auto-apply is on hold);
  the AI's step changes and what happened to them; and steps skipped every time or workflows nobody used, as
  candidates to edit.

### Sending work back (1.42)

Some steps may send an item back to an earlier step, with a reason: a developer who finds the requirement unclear
sends it back to analysis, QC sends a failed test back to development. The workflow lists which earlier steps each
step may send back to (in the built-in workflows: analysis → requirements; development → requirements or analysis;
QC → development; a release's deploy → prepare; and from closing steps to the work step before them).

- **ส่งกลับ…** (Send back…) shows in the item's header for a PM or admin, and for someone working on a task of the
  current step. Pick the step, write the reason or question (required), and send. The dialog shows how often that
  edge was used and its limit (3 by default, per edge); past the limit only a PM may send it back.
- The chosen step is done again: its tasks start over with the reason as feedback, and the people there are told.
  Approvals and reviews in between are always done again; tick **ทำขั้นระหว่างทางใหม่ทั้งหมด** to redo every step
  in between. Open discussions are withdrawn, and the timeline shows *Sent back to an earlier step* with the reason.
- **Asking for changes on a review or approval** can send the item back too. When the step may send back, the dialog has
  **ส่งกลับไปขั้นตอน** (Send back to step): choose an earlier step, or **แก้ในขั้นตอนนี้** (Redo in this step). Your
  comment is the reason. The requester has the same choice when they accept a delivery (1.117.25).
  - On the **first task of a step** (the closing review of Research and Document, Data request's check, Release's deploy
    window, Access request's confirmation) the closest earlier step is chosen already: that review looks at what the
    step before handed over. The review is not retried in the same step; once the earlier step is done, the item returns
    for a fresh review attempt.
  - On **any other task** (a code review after the code change, a requester's acceptance after the review) *Redo in this
    step* is chosen already: the task before it in the step is done again with your comment.
  - Past the limit only a PM may send back; the dialog says so, and anyone else can still redo in this step.
- While an item is sent back, a banner says from where to where and why. When the step is done, the item moves on
  by itself, without waiting for a PM, until it is back at the step that sent it; that step's people are told. The
  usual guard rails still apply on the way back (rework, an unsure AI draft, high priority, …): when one trips, the
  PM confirms that move as usual.
- **Workflows → edit a step → Can send back to** sets the edges and **Max send backs** the limit. A step may only
  send back to an earlier step.

### Runner checks and evidence (1.42)

A runner working a code change can check its own work before it hands it over. The checks run the agent's code, so
they are off unless the runner's owner turns them on, and then they run in a throwaway container with none of the
machine's files or logins ([development guide, Runners](../development.md#runners)):

- **Dev profile.** Each repository may have `.yoda/dev.yml` on its default branch with the commands to run
  (`install`, `test`, `testChanged`, `lint`, `typecheck`, `coverage`, `start` and `url` for screenshots, `seed`, and
  `ui`: the folders with screens). Without one, a PM sets the same commands in **Code & systems → Repository
  → Dev profile**; the file wins. `{files}` stands for the changed files and `{port}` for the port the checks use. The runner
  reads the profile from the default branch, never from the agent's copy, so an agent cannot loosen its checks. The
  app address (`url`) must be `localhost` or the project's test environment; a production address is refused.
- **The checks.** After the agent finishes, the runner runs install, typecheck, lint and test itself. When one
  fails it gives the output back to the agent in the same session (twice by default), and the agent fixes the code
  (never by skipping or weakening a test).
- **Still failing.** The merge request opens as a **draft**, and the task is not done: it shows *the runner's checks
  fail* with the checks' output (**ผลการตรวจของ runner**). Marking the merge request ready does not finish it. A DEV
  or PM may **ส่งต่อทั้งที่เทสต์ไม่ผ่าน…** (continue with failing tests) with a reason, which goes on the result and in
  the history, but not the item's requester, creator or owner, nor the owner of the runner that did the work; or
  press **ลองใหม่** to let the AI try again; or assign a person.
- **Evidence.** The runner attaches its check log (`runner-checks.txt`) and, when the change touches the screens,
  the agent's screenshots of the app on a local or preview address (never production, never real patient data) to
  the task, and lists them in the merge request's *Evidence* section. Logs are stored with tokens, passwords and ID
  numbers masked. People in the next step see the checks under the task's result.

### Review comments and follow-ups (1.44)

When the AI's code comes back for more work, the runner that wrote it carries on where it stopped instead of a new
agent reading everything again:

- **Review comments go to the AI only when you send them.** Comments on the item's merge request (general ones and
  those on a file and line, from GitLab or GitHub) are listed under **ความเห็นจากการรีวิวโค้ด** (*Code review
  comments*) on the item's **Code** card. Nothing reaches the AI on its own: a DEV, a PM or the code review's
  assignee ticks the ones to fix, adds a note if needed, and presses **ส่งให้ AI แก้** (*Send to AI to fix*). It works
  like **Request changes** on the open code review: the review closes, the code task goes back to the AI with those
  comments, and the timeline shows *Review comments sent to the AI*. Sent comments move under **ดูที่ส่งแล้ว** with
  who sent them. Comments can be sent while the code review is open; after it has closed, use **ส่งกลับ…**.
  **Request changes** with open comments sends them along too.
- **A busy merge request.** The list shows project members' comments first, newest first, 20 at a time (**ดูเพิ่ม**).
  Comments by people who are not project members (their code host login is not a member's username) say *not a
  member*; **เฉพาะความเห็นของสมาชิกโครงการ** hides them.
- **Edited comments.** A comment edited on GitLab or GitHub shows **แก้ไขแล้ว — ต้องดูใหม่** (*Edited — needs a fresh
  look*); one already sent opens again, since the AI got the old text. If a comment you picked is edited before you
  press send, nothing is sent: read the new text and pick it again.
- **The same runner, the same session.** A follow-up (sent comments, a change request, a failed pipeline, an answer
  to the AI's question) is offered first to the runner that did the work, for 10 minutes by default, while it is
  online. That runner continues the same agent session in the same worktree, so the agent remembers what it
  decided and tried. If someone pushed commits on the branch meanwhile, the runner brings them in and tells the
  agent. The runner queue shows *waiting for its runner (n min)*. When that runner is offline, or the window passes,
  any runner takes it and gets a short note of where the last session left off (decided, tried, still open).
- **Failed pipelines.** When the pipeline (or GitHub checks) of the item's merge request fails, the code task goes
  back to the AI with the failed jobs' log tails (only the job names for a sensitive defect), at most **twice per item per day**; after that the timeline says
  *Automatic pipeline fix skipped* and a person decides. An admin can turn this off.

### Streams and releases (1.45)

A large project can be split into **streams** (*สายงาน*) and shipped as **releases** (*รุ่น*). Both are optional: a
project without streams works as before.

- **Streams.** The project's **สายงาน** tab lists them. A PM adds a stream with a Thai name, a key (lower case, used
  in the branch name), a lead and a status. Pick an item's stream, its feature flag and whether it breaks
  compatibility from **แก้สายงาน, feature flag และความเข้ากันได้** on the item page.

![The streams tab: each stream with its lead, status and branching](../images/staff-streams.webp)

- **Stream leads.** The lead runs the stream's items like a PM: assigns, edits, moves and plans their release. A lead
  never approves in place of a policy role (QC still approves QC steps), and only a PM changes the lead or the
  branching. When every item of a stream is done, the tab suggests *awaiting release*.
- **Main first, behind a flag.** By default every item merges into `main` and its unfinished work stays hidden behind
  the feature flag the item names; the AI is told the flag. Work that must stay apart from `main` for a long time
  can use the stream's own branch `stream/<key>` (a PM chooses this, then presses **สร้างสาขา** on the tab). Items of
  that stream then branch from it and their merge requests target it. Runners must be 1.45 or later for those items.
- **Branch health.** The item's **Code** card shows whether its merge request is *up to date*, *n commits behind*,
  *conflicts with main*, or *may conflict with other work* (another open merge request changes the same files, listed
  under it). It is checked when the merge request changes, when something merges into its target, and every night.
  **อัปเดตจาก main** (DEV, PM or the stream lead) merges the target into the item's branch, and the pipeline runs
  again. A conflict is shown; since 1.46 an AI can propose its resolution for a person to confirm (below).

![Branch health on the Code card: overlap, commits behind and the update button](../images/staff-mr-health.webp)

![The release page: status, merge order and version](../images/staff-release.webp)

- **A release.** On the **รุ่น (Release)** tab a PM creates a release (Yoda suggests the next version) and adds items one by
  one or a whole stream; a stream lead can add, hold and order their own stream's items. Each item shows where it is: *ready to merge*, *merged* (waiting for QC/PM
  approval), *ready to ship*, or what holds it up (still at an earlier step, pipeline failed, conflicts, a blocking
  defect, or a review still missing: nobody reviewed the code, the review is of earlier commits, or the reviewer
  wrote the code). **พักไว้** holds an item out of this release with a reason; if it has a feature flag the page reminds you
  to keep that flag off.
- **Merge order.** Yoda proposes an order with a reason per item (fixes first, items that share no files with the
  others being merged first, fewer files first, breaking changes last). Move items, skip one (with a reason) or mark one *done on the
  host*, then **ยืนยันแผนและให้ Yoda merge**. Yoda merges one item at a time through GitLab or GitHub, waits for a
  running pipeline, and stops at the first problem with the reason. Protected branches and the host's approvals
  still apply. An item is *ready to merge* only when every review and approval up to the code is done, by people
  other than the one who wrote it, of the commits the merge request is at now; confirming never stands in for a
  review. Only a PM (or an admin) confirms, never for an item they implemented. The confirmation is of the commits the
  page shows: if anything is pushed to the merge request or its target branch, or after an hour, Yoda stops and asks
  for a new confirmation. On a production workflow (or the branch an admin checked for production readiness) the
  repository's production readiness check must pass and the confirmer must be someone other than the reviewer. A
  merge never approves a code review: if one is still open the item is held as *merged by a release, review missing*.
- **Freeze, version, changelog, tag.** **ล็อกรุ่น** freezes the list (and cuts `release/x.y` when the project uses
  release branches, a switch in its **Settings → General**). Yoda suggests the version from the last release (breaking → major, any feature → minor, else
  patch) and drafts the changelog in Thai and English (**ให้ Yoda ร่าง**; a sensitive defect, and an item of a
  patient-data or access workflow, gets a neutral line, and the tag refuses notes that name one). Edit both, then a PM
  presses **ติดแท็กและออกรุ่น**: Yoda tags `v<version>` in every repository at the exact commit of the release's last
  merge there (if the branch has moved on, that repository is not tagged: check it, tag by hand and record it) and
  creates the release page on the host with the changelog. A public repository asks you to acknowledge first that the
  changelog will be public. A tag made by hand on the host can be recorded instead. The page's
  audit lists every action and who did it.

### Conflict resolution and release trains (1.46)

**When a merge request conflicts**, its Code card (and the release page) shows **ให้ AI แก้ conflict**. Press it (a
DEV, the PM or the stream lead; the repository must be on the project's agent-write list) and a runner agent:

1. copies the item's branch to `yoda/<id>-resolve-<n>` and merges the target (`main` or the stream branch) into it;
2. edits each conflicted file so both sides' intent is kept, and writes one line per file on how it did it;
3. runs the repository's checks in the runner's sandbox, pushes, and opens a **resolution merge request into the
   item's branch** (never into `main`).

Nothing reaches the item's branch yet. The **resolution page** shows the **resolution delta**: exactly what the
resolution changes against git's own merge of the two sides (the conflict markers it resolved, each conflicted file
with the AI's note), so the target's own changes are not in the way. It also shows the commits, the AI's confidence,
the checks with where they ran, and whether the resolution stays within the conflicted files.

![A proposed resolution: the diff with the AI's note per file, the sandboxed checks and Confirm](../images/staff-conflict-resolution.webp)

- **ยืนยันและใช้วิธีแก้นี้** is open when the checks passed in a sandbox at the commit shown and the whole diff is on
  the page (a cut or unreadable diff keeps it off: resolve on the host instead), and only to someone who did not write
  the item's code (nor requested it, on a policy workflow, nor pushed an edit to the resolve branch, nor asked for the
  latest checks, nor owns the runner that made or checked it). Yoda knows who edited by the commits' emails; a commit
  it cannot match to a person keeps confirm off. Yoda then merges
  the resolution merge request into the item's branch at exactly that commit. If anyone pushes to either branch, or
  an hour passes, it stops and asks you to confirm again. Into a production branch the PM or stream lead confirms,
  and the repository's production readiness check must have passed.
- **แก้เอง**: push your fix to the resolve branch, then press **ตรวจใหม่**. The runner runs the checks again (no AI) and
  confirm waits for them to pass at your commit; someone else confirms.
- **ไม่รับ** closes the resolution merge request (with your reason); **แก้เองบนโฮสต์** records that you resolve it by
  hand on GitLab or GitHub. You can ask the AI again afterwards.
- When the checks failed, did not run, or the AI was unsure, the page says *ต้องให้คนดู* with the reason and confirm
  stays off until an edit passes the checks.
- After a resolution is applied, the item's code review still counts **only if the resolution changed nothing beyond
  the conflicted files** (checked on the delta and on the host's file lists; the page says so before you confirm).
  Anything else, or a scope Yoda could not check, and the item needs a new code review before it merges.

**Release trains** (*รถไฟรุ่น*) ship on a schedule. On the **รุ่น** tab a PM (or a stream lead, for their stream) sets
**ตั้งรถไฟรุ่น**: weekly, every two weeks or monthly, the day, the departure time (Thai time) and how many days ahead
the release opens.

![Release trains on the releases tab: schedule, next departure and the open release](../images/staff-release-trains.webp)

- That many days before each departure Yoda opens the train's release (the next version) with the items of the
  project or stream that are ready to merge or already merged and not in a release, and **carries over** what the
  last release held or did not merge (marked *ยกมาจาก vX*). A held item stays held, with its reason, until someone lifts the hold.
- The PM and the stream lead get a notification when the release opens and when the train departs.
- The train only plans: you still confirm the merge order and the tag on the release page as before.

### Importing a branch or merge request (1.47)

Work that started outside Yoda (a branch someone pushed by hand, a merge request opened on GitLab or a pull request on
GitHub) can be handed to a work item, and the AI continues it there.

- **Into a work item.** On the item's **Code** card press **นำเข้า branch / MR** (a DEV or the PM of the project, or an
  admin). Paste the merge/pull request's URL, or pick one of the project's repositories and a branch, and press
  **ตรวจสอบ**. Yoda shows the request, who wrote it, the commits and files the target does not have yet, and anything
  that blocks the import. Pick the step to start from (up to the code step) and press **นำเข้า**.
- **Passing a required approval.** A step that comes after a required review or approval that has not been done
  (the PM's acceptance of a bug, for example) is marked *ต้องเป็น PM*: only a PM of the project or an admin may start
  there, and Yoda asks why. Those approvals are recorded on the timeline as *waived by a PM* with that reason, never
  as done, and the merge gate counts them as waived. A policy floor's approval is never passed this way.
- **As a new work item.** In the project's **Work** or **Requests** tab, **นำเข้า** (Import) → **นำเข้าจาก MR / branch**: the same preview, plus the
  workflow and the title (the request's title by default). The new item starts as far as it can without passing a
  required approval (its code step when nothing required comes before it). The item's description links to the
  request; the request's own text is not copied into it.

![Importing a merge request: the preview, its commits and the step to start from](../images/staff-branch-import.webp)

- **What is refused.** A repository not linked to the project, a branch from a fork, the default branch, a protected
  branch, a `release/` or `stream/` branch, a merged or closed request, and a branch another work item already has.
  If the branch moves between the preview and **นำเข้า**, Yoda asks you to look again.
- **What Yoda records.** The branch, its request (with its pipeline and the comments already on it, which you can send
  to the AI like any review comment), who wrote it and who imported it. *Who wrote it* is every commit author and
  committer the code host lists, matched to people by email or code-host login (never by display name); writers
  nobody matches are flagged on the card. An AI summary of what the branch already does
  appears on the Code card (*สิ่งที่ branch ทำไว้แล้ว*). The import is on the item's timeline.
- **The AI continues the branch.** The item's code tasks work on the imported branch, on top of its commits, instead of
  a new `yoda/…` branch. The AI pushes only when the repository is on the project's agent-write list (the card says
  *AI push ได้*); otherwise it says *คนเป็นผู้ push* and the code tasks are left to people. If someone pushes to the
  branch while the AI works, the AI does not push over it: it asks on the item what to do, and continues on top of
  their commits once you answer. It never force-pushes.
![The Code card with the imported branch: who wrote it, the AI summary, the merge request and its comments](../images/staff-branch-import-card.webp)

- **Review and merge.** The request shows in branch health and on the release page like any other. Everyone who wrote
  the branch counts as its implementer: none of them can be its independent reviewer. When a writer matches nobody (or
  the host listed only part of the commits), the person who imported it counts as a writer too.
- **Unlink.** **ยกเลิกการเชื่อม** on the card detaches the branch and its request from the item. Nothing changes on
  GitLab or GitHub; the item's next code task works on a new Yoda branch. A runner working on the branch is stopped,
  and before every push a runner asks Yoda whether the branch is still the item's and the repository still on the
  agent-write list: if not, it pushes nothing.
- **One branch, one item.** A branch belongs to one work item across all projects, even when two projects link the
  same repository.

### What each step reads (1.48)

A task reads the accepted results of earlier tasks as **inputs** (shown on the task under *From previous steps*, and
sent to the AI or the runner with the task). Before 1.48 a task read only what it starts after, inside its own step,
so a developer's code task never saw the approved design or the signed-off requirements, and nothing used the test
cases. Now:

- **Inputs across steps.** A task can read results of earlier steps, or of other tasks of its own step, without
  waiting for them (*Reads* in the workflow editor). The built-in workflows are wired: in **New feature** and
  **Software change** the design reads the clarified requirements and the exploration; the code task reads the
  requirements, the design, the exploration and the test cases; the test cases are drafted from the requirements and
  the design; the code review reads the design and the test cases; testing reads the test cases and the requirements;
  UAT reads the test cases and the requirements; the delivery acceptance reads the requirements. **Bug fix** feeds the
  investigation to the test cases, the code, its review and the testing. The other workflows pass each person's
  result to the next (the approval note to the work, the work to its review, an incident's investigation to the
  restore and the post-incident review). Approvals and policy floors are unchanged.
- **Key outputs.** A task may say what its result is: the **requirements**, the **design** or the **test cases**
  (*Key output* in the editor); inputs show it as a chip. An AI task with no inputs of its own (a custom workflow, or a
  work item still on a version from before 1.48) reads the earlier steps' requirements and design anyway, and a code
  task the test cases too, so items already running get them without moving to a new version.
- **Test cases are the acceptance checklist.** The test cases are drafted as `TC-1: …` items (`[UAT]` marks the ones
  for the requester). The runner treats each case as an acceptance criterion: it writes an automated test for each
  where it can, and its summary (and `test-cases.txt` in the evidence) gives one line per case: pass, fail or not
  automated, and why. The test cases are drafted beside the code: if they are accepted before the runner starts, it
  reads them; if they are accepted after it started, once its change is done and the review is open Yoda sends the
  code back to the same runner session as a follow-up (the review opens again when it is done).
- **The testing checklist.** A testing task (Test / Verify, UAT) with test cases shows them as a checklist: pass,
  fail or not run and a note per case, with the evidence attached below. The checklist goes back as the result (a
  table in its text, and each case's mark); for a failed case it points to Yoda Tester to report the defect on this
  work item. A requester's UAT lists the `[UAT]` cases, or all of them when none is marked.
- **Requesters see only what they confirm.** A requester's task reads the last task it follows and, of its inputs,
  only the requirements and the test cases: never staff notes such as code, test results or the design.
- **Editor checks.** The task panel shows what each task reads and its key output; an input from a later step, the
  task itself or one it already starts after is an error, and a code task that reads nothing is a warning.

### Screen mockups from a runner (1.52)

The design step can ask a runner to design the screens and show them as pictures, instead of describing them in text.

![A mockup the preset rendered: a desktop screenshot of a list page with synthetic data](../images/ui-mockup-list-desktop.webp)

- **Where.** On **ร่างการออกแบบ** (*Draft the design*) of the new-feature and software-change workflows (and any task
  whose template sets `uiMockup`), the runner panel has **ให้ runner ออกแบบหน้าจอ**. It opens the runner dialog with
  the **ออกแบบหน้าจอ (UI mockup)** preset; write what the screens are for. A DEV, SA or PM of the project may start it
  (also from **ให้ runner ช่วย** anywhere on the item). A workflow can run it on every item: in the workflow editor,
  make the task an agent step with the preset `ui-mockup`.
- **What the runner does.** It reads the requirements and design inputs, the project's UI stack and conventions
  (the framework and component library, design tokens, similar existing pages) and the knowledge, and builds the
  screens as small static HTML pages that mimic the real app. It never changes the repositories. The runner then
  opens every screen in a headless browser at desktop (1440 px) and phone (390 px) widths **in its sandbox
  container**, with no network and no credentials, and hands back the screenshots, the prototype as a zip, a short
  click-through video and a design note (screens, fields, states, validations, open questions).
- **The gallery.** The result shows the screens desktop and phone side by side, numbered, as many across as the page
  has room for. Anyone on the project can comment on a picture while the result is shown.
- **The viewer (1.100.1).** Click a picture to open it at full resolution in a viewer that takes nearly the whole
  screen. **พอดีความกว้าง** (fit width, the default; a phone picture at its real size) and **100%** set the zoom, so
  is the zoom box (− / +); Ctrl or ⌘ + the mouse wheel (or a trackpad or touch pinch) zooms where the pointer is,
  and the wheel alone or a drag moves the picture. A double-click switches between fit width and 100 % there.
  **←** / **→** (or the arrows on the sides, or the screen list under *หน้าจอ n / N*) go to the other screens on the
  same device; the **เดสก์ท็อป** / **มือถือ** toggle switches the device; **+**, **−**, **0** (100 %) and **F** (fit)
  zoom; **Esc** closes it (not while a comment is being typed). The comments are in a side panel that **คอมเมนต์**
  folds away (the browser remembers it); on a narrow screen they are under the picture. **เปิดภาพต้นฉบับ** opens the
  PNG in a new tab; **เปิดต้นแบบ (คลิกได้)** opens that screen of the prototype in a new tab, in the same safe frame
  as the design workspace's mock screens (the prototype's scripts off): links between its pages move to the other
  screen, with the screen list and a desktop / phone toggle on top.
- **แก้ตามคอมเมนต์.** Press it (the person who asked, a PM, an admin, or for a workflow step its role) to send the open
  comments, and an optional note, back as a new round (*รอบที่ 2*, …, at most 6). The runner that made the round
  gets it first and continues the same folder and agent session; after the runner-affinity window any runner may
  take it and starts from the earlier prototype. The earlier round stays shown until the new one is ready (*A new
  round is being made from the comments*) and is set aside only then; if the new round fails or is cancelled, the
  earlier round is still there to keep, discard or revise again, and its comments are open again.
- **Keep, flow on, save.** Keeping the last round keeps its files on the work item (the earlier rounds' drafts go),
  so the implement, review and verify steps get the approved screens with the item's files. **บันทึกเป็นสเปกหน้าจอ**
  saves a kept mockup to knowledge as the screen spec: a draft document on the work item (the design note and the
  screens) that people confirm, like other knowledge a runner writes.
- **Guard rails.** Mockups use invented sample data only, never patient or staff data, and Thai labels when the
  project is Thai. Nothing runs in a "do not send to AI" project, the rounds count against the project's runner
  minutes, and the work waits for a runner (1.52 or later) with the `browser` tool tag and a container
  engine. Without a container the runner hands back the prototype and the note only, and says why.

### Development in phases (1.53)

When the approved design splits development into phases ("phase 1: data model, phase 2: API, phase 3: cashier
screen"), Yoda runs each phase as its own line of development instead of one big change.

- **The plan.** When the design is approved and it names phases, the AI drafts a phase plan from it: the phases in
  order, each with its scope, acceptance criteria and its share of the test cases, what it waits for (the phase before,
  or nothing: it may run in parallel on another runner), and whether it may ship on its own. The development step waits
  for the plan. In a *propose* project a PM or SA confirms it (or edits it first) on the item's **เฟสการพัฒนา** card; in
  an *auto-assign* project it applies at once and the PMs and SAs are told, unless a phase would ship on its own (only a
  PM or SA confirms that) or the step was already started: then it waits as proposed, and the timeline says why. **ให้ AI เสนอแผน** asks for a plan at any
  time before a phase starts (designs that do not name phases too), **วางแผนเฟส** plans it by hand, and **ทำเป็นเฟสเดียว**
  runs development as one, as before. A "do not send to AI" project plans by hand only.
- **Each phase is its own work item.** A confirmed phase starts as a work item of its own (*ระบบชำระเงิน · เฟส 1/3:
  โครงสร้างข้อมูล*) that runs the development step only: implement, draft the tests, code review. So every phase has its
  own branch, merge request, runner checks and evidence, and its own reviewer. Nothing is skipped: every phase runs every
  task of the step, and the item's later steps (QC, UAT, release, their approvals) still run on the item once all phases
  are done. A phase that *ships on its own* runs those later steps itself as well (its own QC, UAT and release
  approvals) before it can go into a release. In an auto-assign project the item's guard rails count the phases' work
  too: change requests or an unsure AI draft in any phase make the move to QC a proposal for the PM.
- **When the next phase starts.** By default a phase that waits for another starts from the default branch after that
  phase's merge requests merged. For speed a phase can be *stacked* instead: it starts from the earlier phase's branch as
  soon as that phase's code review is done (its merge request then also shows the earlier phase's commits until those
  merge). Phases with nothing to wait for start at once, on any free runner. In a project with release trains, a phase
  waiting for a phase that ships with the item is stacked (its merge waits for the item's release, so waiting for it
  would never end). A phase that ships on its own never builds on a phase that ships with the item.
  Yoda notices a merge from the code host's webhook, or by asking the host about every 10 minutes (1.128.5). To know at
  once, press **ตรวจสถานะ MR อีกครั้ง** (Check MR status again) beside the merge request: on the phase card, in the
  coordinator's panel, or on the Code card for work without phases. It says merged, still open, closed, or that the host
  could not be reached; after a merge the next phase starts right away. For the PM, stream lead, SA, DEV or an admin.
- **What a phase's AI gets.** The approved requirements and design of the item, the phase's own scope, acceptance
  criteria and test cases, and the earlier phases' results and merge requests. A phase's code task goes first to the
  runner that worked the phase before it (session affinity), with the digest of that session.
- **Following it.** The card shows the phases as a timeline (*เฟส 1/3*, *เฟส 2/3*…) with each phase's state (waiting,
  and for what; in progress; on hold; done; cancelled), its work item, its merge requests with their pipelines, and its
  checks (the step's tasks and their states). A phase item shows which item it belongs to.

![The development phases card: three phases, the first done, its merge request and checks](../images/staff-dev-phases.webp)

- **Changing the plan.** A PM, SA or the stream lead can add, split, reorder, edit or remove phases that have not
  started, and cancel any phase that is not done (its work item is cancelled; phases waiting for it go on). Once the plan
  is confirmed every change needs a reason and is recorded on the item's timeline with what changed, asking the AI for a
  new plan too. Cancelling a phase whose work was done (on hold after the item went back) cancels that work: it never
  goes into a release, its open merge request is closed and the branch Yoda made for it is deleted (the same rules as
  cancelling a work item, above). A phase's work item is cancelled only this way, not with **ยกเลิก** on the phase item itself, and it
  cannot be moved to another project or workflow (nor can its item once a phase started).
- **Back to design, back to development.** Someone working a phase can send it back (ส่งกลับ) to the requirements or the
  design: the item itself goes back. Whenever the item goes back to development or before it (a send-back from QC, a
  reopen), its phases, done ones included, are put on hold and done again from the start of the step when the item is
  back at development, with the reason as feedback for the next attempt. The item never passes development again without
  that rework. A phase item itself reopens only within its phase.
- **Releases.** Each phase's merge request shows in branch health and on the release page like any other item, and the
  same merge gate applies (its code review is its own; the design approvals are the item's). A phase marked *ships on
  its own* goes into a release by itself behind its feature flag (required). Other phases ship with the item: a release
  train adds them only once the item is past its release approvals. Defect reports run as one; they never get phases.
- **Workflows.** In the workflow editor a step with a code change task can be marked **ทำซ้ำต่อเฟส / Repeat per
  phase** (one step per workflow). The built-in *New feature* and *Software change* workflows have it on their
  development step.

### Work across repositories (1.67)

When a change needs several repositories, for example a GraphQL backend and a web UI that generates its types from
the backend's schema, Yoda plans and develops it per repository, in order, and does not finish the item while a
repository it needs is untouched.

- **Say what each repository is.** Project → **Code & systems → Repository** → **แก้บทบาท** gives a repository its role ("GraphQL
  backend: the schema source", "web UI: generates its types from the backend schema"). The AI plans with it. A
  repository's dev profile can name its `codegen` command; otherwise the runner learns it from the repository
  (package.json scripts, a codegen config) and records it as a project convention.
- **Planning decides which repositories.** Every work item links all of the project's repositories, so planning
  decides which ones this change needs (the plan), from the requirements and design, the roles and the code, and says
  why for each. A UI-only or backend-only change stays an ordinary item on its one repository, with no phase plan.
  When two or more are in the plan, it gets one phase per repository in order: the backend's phase first, the UI's
  phase waiting for it. In the phase editor each phase picks its repository.
- **The UI builds on the backend.** The UI phase's runner gets the backend's change checked out read-only beside its
  work (the branch while its merge request is open; with *stacked* phases the UI phase starts as soon as the backend's
  review is done), runs the codegen against the new schema, and builds the UI change on top. If the schema can only
  come from a running server, the AI asks you what is missing instead of skipping it.
- **One merge request per repository**, each linking the work item and the others.
- **Not done until every planned repository is.** The work item page shows **งานแยกตาม repository**: the plan, the
  AI's reason for each repository, and each one's status, merge requests and phases. The code task stays open while a
  planned repository has no merge request; a run that changes nothing must say why, and that reason is shown. If every
  phase is finished and a planned repository is still untouched, a phase is added for it. A PM, SA or DEV can
  **เพิ่มในแผน** (add a repository) or **เอาออกจากแผน** (take one out, with the reason when there is one) while the
  item is at or before its code step, also when it was sent back to it (since 1.70); a repository with a merge
  request stays in the plan. When you add a repository after this round's code task is done, the code task opens
  again for it and its code review is done again. Past the code step **เพิ่มในแผน** is hidden: send the item back to
  the code step first.
- **Changing the plan of a phased item.** Adding a repository that no phase works, or taking out one a planned phase
  still works, asks the AI coordinator to re-plan the phases: it proposes a phase for the new repository in the right
  order (or removes the ones left without work), and the PM applies it or keeps the plan, as with any re-plan. Where
  the coordinator is off, the planners are told to edit the phase plan.
- **A bug fix waits for the repository decision.** On an item without phases the AI decides the repositories just
  before the code step (and before every later code run while nothing is planned), and runners wait for it (at most
  5 minutes). The card says while it decides, and if it timed
  out or failed: then the runner works the first repository as before, and you can add repositories to the plan.
- **Work that started before the plan (1.70).** An item designed before 1.67, or one whose phase planning failed,
  has no plan; the card says so ("not planned: code ran without a plan" when it already ran in one repository). Before
  its next code run (also after it is sent back from testing) the AI decides the repositories and runners wait for
  it, and items already at their code step are picked up within 15 minutes. A repository that already has the
  item's merge request is always in the plan, and a repository the earlier code missed gets its own run.
- **Upgrade older runners.** A runner older than 1.67 works only the first repository. On a change planned across
  repositories it stops, the PM is told to upgrade it, and the work item page shows the warning.
- **The order is kept (1.79).** A repository's work starts only when the repositories it depends on are **ready**:
  merge request open, no conflict, pipeline passed (or merged). By default a repository depends on every planned one
  before it. The AI's plan may narrow that to some of them; only a person (through the API) makes it parallel. The card
  shows each merge request's readiness and what the next repository waits for, and runners are not given that work
  until then. A failed pipeline goes back to the AI to fix, at most 2 times per merge request; then the PM is notified
  and the card says a person must look. A conflict always goes to the PM. A PM may press **ให้ทำต่อ** (go on) with a
  reason, so the next repository starts anyway, and can undo it. It holds for the merge request and head commit it
  was given for: a new push needs a new decision. Design:
  [repository order and merge request watch](../design/repo-order-and-mr-watch.md).
- **Real commits (1.79).** The agent commits each logical change itself, with a Conventional Commits message and the
  issue reference. The runner commits leftovers only, with a message built from the changed files. The agent may run
  the repository's build and tests with `yoda-check` (`yoda-check list`), in the same sandbox as the runner's checks.

### Work in your own code agent (1.85)

A code step can be done in your own code agent (Claude Code, Codex, OpenCode, Cursor, Orca) on your machine instead of a
runner, and handed back to Yoda with the same result: a branch, a merge request per repository and the summary.

- **Mark the step.** On the task page, the card **ทำในโค้ดเอเจนต์** (*Do in a code agent*) marks the code step,
  with an optional reason. Runners then skip it, and it is yours (or **รับงานนี้** takes it when nobody holds it).
  A project that does not use AI, or an
  item with sensitive data, cannot go to a code agent; the card says so.
- **Or send it to a runner, in any round** (1.128.1). When a review sends the work back, the card asks **รอบนี้ให้ใครทำ** (*Who does this
  round?*). **ส่งให้ runner ทำ** (*Send to a runner*) gives the task to a runner with the review comments; it continues on the same
  branch and merge request. Push your own work first: a runner sees only what is pushed. Or do it in your code agent again. A runner
  never starts by itself on work you chose to do outside. The assignee or a PM can press it. If a limit stops it, the card says
  which one and what to do.
- **On a code review,** **ให้ runner ตรวจโค้ด** (*Have a runner read the code*) lets a runner read the merge request, also again after
  a fix. What it finds shows as the AI's draft on the review; you decide.
- **Open it in your agent.** Pick the agent and press **เปิดในโค้ดเอเจนต์**. The card shows a command with a one-time
  code once (15 minutes):
  `yoda-runner take ABCD-2345 --url https://yoda.example.org/api --agent claude`. Run it in your terminal: it makes a
  work folder (`~/yoda-work/<key>-…`) with a git worktree per repository on the item's branch, writes `AGENTS.md`
  and `.yoda/` (the task, earlier rounds and review comments, each repository's commands, the expected result),
  connects the agent to Yoda's MCP tools and starts it. `--agent codex` and `--agent opencode` (1.117) start Codex or OpenCode with Yoda's tools; both get
  the task's token in their environment, so look over the result before you hand back. `--agent orca` adds the folder
  to Orca and starts an agent there; `--agent none` only prepares the folder. Pass `--clone group/repo=<path>` to use a clone you already have.
- **While you work.** The agent can read the task (`get_handoff`), search the project's knowledge, post progress to
  the task, ask the team a question and draft the hand-back summary. `yoda-runner sync` fetches new answers and
  review comments; `yoda-runner status` shows each repository's state. Your git access pushes, never Yoda's.
- **Hand back.** Commit, write the summary in `.yoda/HANDBACK.md` (or let the agent draft it), then
  `yoda-runner hand-back`. The first time (and whenever they change) it shows the dev profile's commands and asks
  before running them on your machine. It runs each repository's dev profile checks (typecheck, lint, tests), pushes the branch,
  and Yoda opens the merge requests and submits the task for review as from you. Failing checks need your
  confirmation and show on the task. A repository in the plan with nothing to change needs
  `--no-change <folder>="<reason>"`. `yoda-runner release` gives the task back without a result.
- **The token.** The code becomes a token for this one task, kept only on your machine (`~/.config/yoda`, mode
  0600). It ends when you hand back or release, after 8 idle hours or 7 days, or when the task moves to someone else;
  the card's **ยกเลิกสิทธิ์** (*Revoke*) ends it at once.

### Any task outside Yoda: the brief and วางผลงาน (1.86)

Any step, not only code, can be done outside Yoda by hand or with any AI tool, and its result pasted back.

- **Mark it.** The card **ทำนอก Yoda** on the task page marks the step (a planner on any task, the assignee on their
  own). It shows **ผลที่ต้องส่ง**, what the step must deliver.
- **Take the brief.** **สรุปงานสำหรับทำนอก Yoda** gives a Markdown brief to copy or download: the task, its context,
  the expected result and a `yoda-result` template that starts from the form's own fields. Give it to a chat AI
  (ChatGPT, Claude, Gemini) or work from it yourself. In a project that does not use AI, the brief is for you only:
  promise not to give it to an AI before you copy it.
- **Paste the result.** **วางผลงาน**: paste the whole answer (or only the `yoda-result` block; for a text task, plain
  Markdown) and press **ตรวจผลงาน**. Yoda lists what is still missing. Form checks that are not met can be accepted
  with a reason, which goes on the timeline. The result then fills the form: check it, attach files, and submit as
  usual.
- **Decisions are yours in Yoda.** A review or approval can be prepared outside, but you approve or ask for changes
  here yourself. What only you can confirm (the code review checklist, the verdict on each part of a design, why you do
  not approve, what was delivered) is never filled from a result. Since 1.123.1 this is no warning and needs no reason:
  use the result, read the findings, then tick the form yourself before you decide.

### Result files and a temporary link for an AI assistant (1.117.11)

- **Files in วางผลงาน.** On a non-code task marked **ทำนอก Yoda**, drag files onto the drop zone (or click to pick
  them) in the panel. The usual allowed types and 25 MB limit apply. Only you see these files until you press **ส่งงาน**
  (Submit); you can remove them before that, and they are deleted if the task goes to someone else. A project that does
  not use AI keeps them from AI. When the result names files, the panel shows each one as attached or missing, with an
  upload button for that exact name. If a file arrives while you are submitting, Yoda shows it and asks you to check and
  submit again. Handing the task in from its workspace, or with a runner's result, does not send these files: Yoda lists
  them first, and you either open the task to send them or confirm that they are deleted.
- **Temporary link for an AI assistant.** When pasting back is awkward, the assignee can create a temporary hand-back
  link in the panel (**สร้างลิงก์ชั่วคราว**), with a copyable instruction for the AI. It is shown once and works for 24
  hours. Prefer the instruction, which sends the token in a header; use the URL that contains the token only for a tool
  that cannot send headers. The AI can post a result and files, but cannot submit, approve or read the task.
  **สร้างลิงก์ใหม่** (regenerate) makes the old link stop at once, and **ยกเลิกลิงก์** (revoke) ends it now; a planner or
  an admin can revoke it too. Files the AI already sent stay in your draft until you remove them. The link stops by
  itself if the task is reassigned or given back, the project becomes no-AI or archived, or you leave the project.
- **A result from the AI waits for you.** The open panel checks every 15 seconds. When a result arrives, what you typed
  stays as it is: choose to use the result (with a reason if something in the result itself is missing) or dismiss it. After using it you can
  bring back the last draft you typed, even after using several results in a row. You still review the form and files and press Submit yourself.

### The requirements workspace (1.89)

The BA's task *Clarify requirements* (ทำข้อกำหนดให้ชัดเจน) in the built-in *New feature* and *Software change*
workflows opens a workspace for the requirement. A workflow editor turns it on for any team member's task with the
choice **Workspace** → **Requirements** (พื้นที่ทำงาน → ข้อกำหนด; a switch before 1.92). Work items started earlier keep
their workflow version; since 1.90.3 the PM, an admin or the BA assigned to such an item's *Clarify requirements* task
turns the workspace on from that task's card with **เปิดใช้พื้นที่ทำงาน** (Turn on the workspace), without restarting the
item. The item's history records it.

- **Open it.** The task page's card **เปิดพื้นที่ทำงาน** opens it (the first time, Yoda makes version 1 from the AI
  draft's stories and the requester's answers). Staff who see the project can read it; the project's BA, PM and SA,
  and the task's assignee, can change it. Since 1.90.3 the AI draft's task page (ร่างข้อกำหนด) has the same card, so
  you can open the workspace from the draft too.
- **Talk with the AI.** Say what you learnt from the requester or what to change. The AI looks up the project's
  knowledge first and asks only what nothing answers (an open question for the requester or the team). It changes the
  requirement and checks its own work (every story has criteria, every rule a story, a flow has a start, an end and no
  dead end). Each turn is a new version, and its steps show as it works. 60 turns a day per workspace, 120 per person.
- **Place the chat (1.117.18).** The four buttons at the top right put the chat beside the work (the default), make it
  wide (more than half of the row), move it below the work at full width, or hide it. While it is hidden, **Show chat**
  brings it back and says when the AI is working or a turn failed. What you typed, the queued prompts and a running
  turn are kept when you switch. This browser remembers the choice, for the requirements and the design workspace
  alike. On a phone the chat keeps its own tab.
- **See it.** *Story map* (the users' activities across, release slices down), *Structure* (goal → feature → story →
  criteria and rules, actors, quality, out of scope, terms), *Diagrams* (each flow and the use cases, drawn from the
  requirement), *Open questions* and *History*. New and changed parts of the version you look at are green and amber,
  and a small chart shows what is still thin.
- **Change it yourself.** Click any card to edit it, or use **+**. This is the whole way of working in a project that
  sends nothing to AI: there is no chat there.
- **Versions.** Every change is a version. Pick one in *History* to see it and what changed; **กลับไปใช้ฉบับ N**
  makes a new version equal to it. **ยืนยันฉบับนี้** agrees a version: it never changes again. A workspace keeps 500
  versions; when it is full, the oldest ones go, those not agreed first (never version 1, the newest, the newest
  agreed one or one handed in).
- **The requester's answers.** *Open questions* links the requester's questions task; answers the requirement does
  not have yet come in with **นำคำตอบใหม่เข้า**.
- **The SRS.** **สร้างเอกสาร SRS** makes the document from the agreed version (the AI writes only a short
  introduction; the rest comes from the requirement, with its diagrams). Its checks say what is still open.
  **ส่งเป็นผลงาน** hands it in as the task's result; the requirements form (stories, criteria, out of scope, open
  questions) goes with it, so the requester's sign-off, test cases and later steps work as before.
  The introduction takes one of the day's AI turns; it is written once per version and kept with it (opening the
  document again calls no AI). Only the newest agreed version can be handed in.
- **When the document is older than the workspace (1.125.1).** The document shows the agreed version, with the mockups as they were
  when it was agreed. When something is newer, also a mockup the AI only drew again, the workspace and the document say so and list it.
  **อัปเดตเอกสาร** (Update the document) agrees the workspace as it is now and makes the document again. **ส่งเป็นผลงาน** with an
  older document asks first. After a reviewer sends the work back: change the mockups, press **อัปเดตเอกสาร**, then hand in
  again. What was handed in before stays as it was. Text you typed on the task page is not replaced without asking.

### The design workspace (1.92)

In the built-in *New feature* and *Software change* workflows the SA designs the system in a workspace too. A
workflow editor picks **System design** under **Workspace** for a team member's task, or for an AI draft task (it
then drafts the first version). Work items started earlier keep their workflow version.

- **The AI's draft.** After *Explore the existing system*, the AI task *AI ร่างการออกแบบ* makes the workspace from the
  newest agreed requirement version (read-only here) and the exploration report (each file it names becomes an
  impact row), then drafts components, sequences, tables, APIs, decisions and risks. In a project that sends nothing
  to AI it only makes the workspace; you design with the editor.
- **It also drafts by itself on first open (1.117.8).** A design task whose step has the design workspace but no
  separate AI draft task (a custom workflow, or an item from before 1.92.0 where the design was turned on) no longer
  waits for you to type the first prompt: opening its workspace makes the seeded workspace and starts one AI draft
  from the agreed requirement and the exploration report (with the agreed mock screens). The workspace opens at once
  with *Yoda's AI is drafting the design* over the seeded requirement; when it is ready, version 2 shows the design
  as usual and you edit it. It does not start for a "no AI" project, a sensitive or restricted item, an archived
  project, a finished or cancelled item, an unavailable model or AI over budget (the chat says why; the seed stays
  editable), or when someone has already edited or chatted in the workspace. Reopening or another viewer never
  drafts a second time; if the workflow also has *AI ร่างการออกแบบ*, the two make one draft, not two.
- **Your task.** *ออกแบบระบบ* (SA) opens it with **เปิดพื้นที่ทำงาน**. Talk with the AI ("SMS ต้องผ่าน queue เดิมของ
  notification-service") or click any element to edit it. The AI can change only the design; it checks that every
  story is carried and every API and table serves a story before it answers.
- **See it.** *Overview* (the component diagram, the traceability list of every story and what carries it, the
  completeness bars and the reviewers' pins), *Sequences* (one diagram at a time), *Data* (tables, each column marked
  new, changed, existing or removed), *API*, *Decisions* (with the options not taken) and risks, *Impact*,
  *Requirements* (the agreed requirement, read-only) and *History*. New and changed parts are green and amber.
- **A gap in the requirement.** On *Requirements*, **ส่งกลับ BA** next to a story or rule sends the work item back to the
  BA's step with that element and why. The BA's requirements workspace opens with a banner listing it; the BA marks it
  dealt with. When the BA agrees a newer version, the design says so and **ปรับตามข้อกำหนดฉบับใหม่** moves the design
  onto it (the design is kept).
- **DEV review.** *Review feasibility* opens the same workspace. The reviewer pins a comment on any element
  (**ปักหมุด**); pins show on the element and in the overview until the SA or the pin's author marks them resolved.
  Sending the review back with *changes* reopens the SA's task with the pins still there.
- **The design document.** **สร้างเอกสารออกแบบ** makes it from the agreed version (the AI writes only a short context
  paragraph). Its checks: agreed, every story carried, every API tied to a story, no open pin, no open question.
  **ส่งเป็นผลงาน** hands it in with the model as a file (`design-model-v<n>.json`, and the screens when the requirement
  has them); review, approval and the dev step read it as before, and the implement step's runner gets the files.
  When the requirements or their mockups are newer, **อัปเดตเอกสาร** (1.125.1) agrees both the requirements and the design as they are
  now, so the document gets the current mockups. You need to be able to edit both; otherwise it says whom to ask.

### Screens, data and alternatives in the workspace (1.93)

Phase 2 of the requirements workspace adds pictures of the screens and the data, and lets you try another way without
touching the main requirement. Screenshots: [docs/design/screenshots/requirements-workspace-1.93](../design/screenshots/requirements-workspace-1.93/).

- **Mock screens (หน้าจอจำลอง).** Add a screen (**+ เพิ่มหน้าจอ**: its name, the stories it shows and its states,
  such as "มีนัด" and "ไม่มีนัด"), then **ให้ AI ร่าง**: the AI sketches it as a page that looks like a finished product,
  with made-up data only. Ask for changes in the box below it (**ให้ AI แก้**); each sketch is a round, and the newest
  ten rounds of a screen are kept. The AI also sketches a screen when you ask for it in the chat. 20 sketches a day per
  workspace.
- **Where the look comes from.** The AI writes what is on the page; Yoda adds the colours, sizes, header and menu from the
  project's confirmed DESIGN.md. The line above the page names the version and lists what the document does not say. With
  no confirmed DESIGN.md the page has a neutral look and says why. When DESIGN.md changes, screens already made stay as
  they are; sketch again to get the new look.
- **Look at it like a user.** Switch **จอคอม** / **มือถือ**, pick a state, and **ลองกดตาม flow** to click its buttons
  through to the next screen. The page is shown isolated: it cannot run its own scripts, load anything or reach the
  network, and Yoda checks it for anything that looks like a real national id, hospital number, or a team member's
  e-mail or phone (asked again, then masked).
- **Pins (ปักหมุด).** Click a spot on a screen and write what should change. **ทำเป็นคำถาม** turns a pin into an
  open question (a new version); **จัดการแล้ว** closes it. Open pins on a screen go to the AI with your next message or
  sketch.
- **A runner's polish.** A PM, SA or DEV can **ส่งให้ runner เกลา**: a runner turns the sketches into a clickable
  prototype with screenshots in the project's own look (a UI mockup agent task). Its pages come back as a new round of
  each screen, and its screenshots can be downloaded there.
- **Data (ข้อมูล) and lifecycles.** The *Data* tab draws the things the users talk about (entities, their attributes
  with meaning and a made-up example, who keeps them right, how they link) as an ER diagram. A lifecycle (วงจรสถานะ:
  the states of, say, an appointment, and what moves it on) is drawn under *Diagrams*. Both are drawn by Yoda from the
  requirement, like the flows, and go into the SRS.
- **Alternatives (ทางเลือก).** From the menu beside **ยืนยันฉบับนี้**, **สร้างทางเลือก** starts a named line of versions
  from the version you look at. Chat, edit and sketch there as usual: the main line does not change. **ใช้ทางนี้**
  makes it the main line (the old main line is kept as a parked alternative); **พักไว้** keeps it for later. Up to three
  open at a time; only the main line can be agreed and handed in.
- **The requester sees it too.** On the requester's own task in the BA step (answering the questions, signing off the
  scope), the task page shows the requirement in plain words (goals, stories, flows, what is not included) and the
  mock screens. They can comment on a story or pin a comment on a screen while the task is open; you see it under
  *Pins* in the workspace. They never see the rest of the workspace.

### The BA step as one workspace (1.94)

In the **New feature** and **Software change** workflows (their 1.94 versions; items already started keep theirs), the
business analysis step is one task, **วิเคราะห์และยืนยันข้อกำหนด** (*Work out the requirements*), worked in the
requirements workspace. There is no separate AI draft task and no separate *Answer the questions* task for the
requester any more.

- **The AI's first draft.** When the step starts, Yoda makes the workspace and its AI drafts the requirement from the
  request and what Yoda knows: goals, stories with acceptance criteria on a story map, rules, the main flows, the
  main screens, non-functional needs and open questions. What it proposes from usual practice starts with *Assumption*. It is the version after the seed (*AI ของ Yoda ร่างฉบับแรก* in History), with its reply in the chat. Open
  the workspace while it works and you see *Yoda's AI is drafting*; it appears when ready. A "no AI" project starts
  with an empty workspace, and if the draft fails the chat says so (ask the AI to draft in the chat).
  Since 1.117.21 Yoda then sketches the main screens by itself, up to 6, and they appear one by one under *หน้าจอจำลอง*.
  You can work meanwhile, or press **หยุด** to stop it. Each uses the project's AI budget and one of the day's sketches.
  For screens still without a picture, press **ให้ AI ร่างให้ครบ**, or pick one and press **ให้ AI ร่าง**.
- **Ask the requester from the workspace.** The questions card shows who the requester is. **ถามผู้ขอ (n)** opens a
  dialog with each open question for the requester exactly as they will read it: the question and, beside it, what it
  holds up (a story, a flow) in plain words. Read each one, check it says nothing only the team should know (an
  internal decision, a vendor, a workaround), and tick the ones to send. You can add a short note. The requester gets
  a notification and an entry under *Questions for me*, and answers on a page that shows only what you sent, as it
  was when you sent it. Later edits in the workspace do not change that page. They never see the rest of the
  workspace, the chat or the versions. Asking again before they answer adds the new questions to the same page. If
  you change a question's wording after sending it, send it again: the page leaves out a question whose words have
  changed.
- **Their answers come in by themselves.** When the requester sends, the answers become a new version (source
  *answers*, by the requester) with a line in the chat, and you get a notification. A blank answer leaves its
  question open; "let the team decide" is recorded as such.
- **Hand off as before.** Agree a version and hand it off: the SRS is the task's result (the requirements form other
  steps and the test cases read). Questions still waiting on the requester are closed (their page says they are no
  longer needed). The requester's sign-off (*Sign off the scope*, *Approve requirements*) stays its own task after it.

### Slides for a meeting (1.121)

**Meeting slides** makes a PowerPoint file you can take to a meeting. It is on the requirements and design workspaces, and on
review and approval tasks. Use it when it helps: nothing waits for it, and it changes nothing in the work.

1. Press **Meeting slides**. The window says which version the slides come from: the one on your screen.
2. Untick the parts you do not need. Each part shows how much it holds; a part with no content is not listed.
3. To make long texts shorter, turn on **Let AI shorten long texts**. The AI adds nothing, and the full text stays in the
   slide notes. When AI is not available, the window says why, and you can still make the slides.
4. Press **Make slides** and keep the window open while Yoda draws the pictures. The file is saved when it is ready.

- **What is in it.** At most 15 slides: the title with the version and status, background, proposal, diagrams, mock screens, data
  and API, options and risks, what is settled, open questions, and last the decisions needed. When there is more than fits, the slide
  says how much, and the notes hold the list.
- **Long flows** are cut into numbered parts. **Continues at A** leads to the part that says **Continued from A**.
- **Edit it freely.** All text can be edited in PowerPoint. Diagrams and mock screens are pictures.
- **Not in it.** Attached files and pictures of real systems. If you need one, add it to the file yourself.
- **Who can make it.** Anyone who can read the work. Requesters get only what their own page shows.
- **A picture could not be drawn?** The slide names it, so you can open it in Yoda. If the file itself fails, the window says why;
  press **Make slides** again.

![Choosing the parts](../design/screenshots/presentation-export/dialog-en.png)

### Teammates in a workspace (1.98)

A requirements or design workspace can have co-editors besides its owner (the person the step's task is assigned to).

- **Add a teammate.** The **ทีม** (*Team*) menu above the workspace lists the owner, the co-editors and the project's
  BA, PM and SA, who could already edit. The owner, a PM or an admin adds up to 8 members of the project, with an
  optional note; each gets a notification (also by email, LINE or Telegram). Remove a teammate from the same menu; a
  teammate can leave.
- **What a teammate does.** Edit, ask the AI, pin, edit mock screens by hand and read every version. Agreeing a
  version, asking the requester, sending back, rebasing the design and handing in the step stay with the owner (and
  the BA, PM or SA as before): one task, one owner.
- **Who is here.** Avatars show who has the workspace open; hover one to see the tab and element they are on. A small
  ring beside a story or tree id means someone else has it open, a dot that they are editing it. The page refreshes
  by itself when someone else saves; an open editor is never replaced (a note says a newer version arrived). If the
  live connection drops, the page says it is offline and looks again every 20 seconds.
- **One chat.** Everyone shares the AI chat; each message shows who wrote it. The AI takes one turn at a time: while
  it works for someone, everyone sees whose turn it is and waits. The person who asked, the owner or a PM can stop it.
  Leaving the page or closing the tab does not (since 1.117.22, requirements and design workspaces): the AI finishes, and
  its new version and reply are there when you come back. Prompts still waiting in your queue are not sent without the
  page.
  Type **@** to mention someone on the team; they get a notification. While the AI works, the composer has a **stop**
  button even when you are typing a queued prompt; when it is idle and your newest prompt is the last message, it
  offers **undo** (arrow back): that stops your running turn if needed, removes your prompt and the AI's reply, rolls
  back a version only that turn made as a new restore version (history kept), and puts the prompt back in the box to
  edit and resend. It is refused if the version was agreed, the head moved since, another person's message followed,
  or the turn sketched a screen or touched other state. Stop and undo hold your queued prompts until you press **Send
  the queue** or send something else. Undo waits while the box holds unsent text, and the turn still counts for the day.
- **History by person.** History shows each version's author and filters by person; beside **ยืนยันฉบับนี้** the
  workspace says who edited since the last agreed version.
- **Mock screens one at a time.** Opening the hand editor holds that screen for you; others see a lock and wait. The
  owner, a PM or an admin can take it over.
- **Reassigning.** When the step is reassigned, the new assignee becomes the owner and the team stays. The previous
  owner stays a co-editor for 7 days unless the new owner keeps them or removes them.


### Teammates on any task (1.106)

- **Add a teammate to a task.** On the task page, the **ทีมของงานนี้** (*People on this task*) card lists the owner
  (the assignee, who hands the task in) and the teammates. The owner, a PM or an admin presses **ชวนเพื่อนร่วมทีม**,
  picks a staff member of the project and may write the part given to them; the part can be changed later from the
  person's menu. A teammate can leave from the same card.
- **One list with the workspace.** When the task has a requirements or design workspace, its team is the task's team:
  adding someone on the task adds them to the workspace and the other way round.
- **Which tasks.** Any person's task while it is open (work, review, approval), not the requester's own task and not
  a task the AI is doing (take it over first). A send-back keeps the team on the new attempt; a reassignment keeps the
  previous owner on the team for 7 days unless the new owner keeps them. A task handed to the AI keeps its team waiting
  until a person takes it over; the owner or a PM can still remove someone from it, or after the step is handed in.
- **For the teammate.** The task shows under **ทำร่วมกับคนอื่น** (*Working with others*) on the to-do list, with its
  owner, your part and what changed since you last opened it. You can edit its workspace, chat with the AI, comment
  and raise a discussion; the owner hands it in.

### The AI coordinator: watching phases (1.57)

The **AI coordinator** (ผู้ประสานงาน AI) keeps an eye on an item's phases the way a lead engineer would, so nobody has
to open every phase to see what is stuck. This is phase A of
[the coordinator proposal](../design/phase-coordinator-proposal.md): it only **watches, records and tells people**. In 1.57 it
never started, retried, moved or cancelled anything; since 1.59 it also acts within limits (see below).

- **Where it runs.** Only on items developed in phases (a confirmed plan or a started phase), in projects where a PM or an
  admin switched it on (project → **Settings → AI & budget** → **ผู้ประสานงาน AI**). It is off by default. Sensitive items are never
  watched.
- **The panel.** On the item, above the phases card, staff who can see the project get the coordinator panel:
  - its state (watching, paused, stopped by an admin, or not watched once the item or project is closed) and when it
    last looked
  - the spend so far against the caps: AI dollars (phase planning included) and runner minutes for the item and its
    phases; a cap of 0 shows as no cap
  - **the time spent on each phase**: when AI or a runner worked, when it waited for people and when nothing ran, with
    the totals (1.128.2). It shows time, not progress
  - a card per phase: its runner (and whether the runner is online), progress (tasks accepted out of the step's
    tasks), merge request and pipeline, last activity, and any warnings. It says **รอคน** (*Waiting for people*) when
    nothing goes on until someone acts, with links to what it waits for, such as open discussion points or the code
    review (1.128.2). When the last point is decided or withdrawn, a phase with every task accepted finishes by itself
  - the decisions waiting on someone: a proposed plan, or a proposal on the item or a phase
  - the decision log: everything the coordinator noticed and who paused or resumed it

  It refreshes every minute. Warnings show only while the coordinator is watching and has looked in the last 30
  minutes; a closed item keeps its log but shows no warnings.

![The AI coordinator panel: four phases, one with its runner on hold and failed checks](../images/staff-coordinator.webp)

- **What it watches.** It checks every 10 minutes, and whenever a phase changes. It raises a warning when:
  - a phase shows no progress for 30 minutes (one warning per phase, however many of its runs are stuck)
  - its runner has been offline for 20 minutes (the warning clears once the runner has been back for 10 minutes, so
    a runner that drops in and out does not raise it again and again)
  - a run is on the 24-hour hold, and again when the hold has under 2 hours left
  - a run expired
  - a phase's merge request checks failed
  - a running phase has no run and nothing has happened for a day
  - spend reaches 80% of a cap, and again when it reaches the cap

  Each warning is written to the log once, and again when it clears. The PMs, the stream lead and the SAs of the
  project are notified (kind *ผู้ประสานงาน AI*), but only staff who can see the project. The same warning on the same
  phase is notified at most once every 6 hours. When the coordinator is switched back on (the project's switch, or an
  admin's kill switch turned off), they get one summary of what is open instead of a message per problem. Reaching a
  cap only warns in this phase: work goes on.
- **Daily digest.** At 17:30 the PMs, the stream lead, the SAs and the people working the phases (staff who can see the
  project) get one summary per item, only on days when something changed:
  - the phases done, running and waiting
  - what changed
  - the open warnings
  - the spend
  - the decisions waiting
- **Pause and resume.** A PM, SA or the stream lead can **หยุดชั่วคราว** (pause, with a reason) and **ทำต่อ** (resume).
  While paused the coordinator still records what it sees, but tells nobody and sends no digest. Both are on the item's
  timeline.
- **Caps.** The project's dollar and minute caps per item can only be equal to or lower than the department's (admin →
  **AI**). Leave a field empty to use the department's. 0 means no cap, which a project can set only when the department
  has no cap either.

### The AI coordinator: acting and asking (1.59)

Since 1.59 the coordinator also **acts** on what it sees, within strict limits, and **asks** a person when a decision
is not its to make (phase B of [the proposal](../design/phase-coordinator-proposal.md)). It only acts on items it
watches, while it is watching: a pause, the department's kill switch or a reached spending cap stops every action. It
then only watches and reports.

- **What it does on its own (ทำเอง).** For a running phase:
  - **Nudge.** A run with no progress for 30 minutes while its runner is still in touch: the runner's owner gets one
    message to check the machine.
  - **Re-queue.** Still no progress after an hour: the run is released and the task goes back to the queue (it keeps
    its home runner). At most 2 per phase in 24 hours.
  - **Move.** A runner out of touch for an hour (or a run past its lease that long), when another runner could take the
    work: in a project with **auto-assign** autonomy it releases the run so another runner takes it; in a **propose**
    project it asks the PM first. At most 2 moves per phase. With no other runner it notes that in the log once.
  - **Hold.** While it asks about a stuck phase, it holds the phase: no runner takes its tasks until the question is
    answered.
- **What it asks (เสนอ).** It asks when the limits are used up (2 re-queues today, 2 moves), when a phase's work went
  through 3 rounds of changes, or when its merge request's checks failed twice. Each question has 2 to 4 choices and one
  is marked as recommended:
  - **Move to another runner now** or **Wait**
  - **Try again**
  - **A person takes it over:** the phase's AI runs stop and its open AI tasks go to the person chosen (you, or another
    member of the project). Runners no longer take its work, and the coordinator leaves it alone, until a PM, SA or the
    stream lead presses **Give back to the coordinator** on the phase's card. Only a PM, SA or the stream lead can choose
    it
  - **Send back to the design:** the item goes back to its design step, with your note as the reason
  - **Split the phase in two:** the phase is replaced by two smaller phases drafted by the AI. This is a re-plan, so only
    a PM, SA or the stream lead can choose it, and at most 2 per item. Each half keeps how the phase ships (its flag and
    branch) and takes its share of the acceptance and test cases from the AI's draft. The stuck phase is cancelled:
    since 1.110 its merge request is closed and the `yoda/…` branch its runs made is deleted (unless someone pushed to
    it), so the halves start fresh. Keep anything you want from it before you choose this.

  The recommendation fits the situation: **wait** after runner moves, **try again** after re-queues, **send back** or
  **split** after rounds of changes, and **a person takes it over** only after 6 rounds or 4 failed checks. A late
  **move now** does nothing if the runner came back or the run is moving again: the question is withdrawn instead.

  For a stuck phase the AI recommends a choice and says why, in Thai. It can only pick one of the offered choices: the
  server checks every pick, and falls back to the rules' recommendation otherwise. Projects marked **do not send to
  AI** get the rules only, and no AI call is made. Phase titles, scopes and runner names go to the AI only as data.
- **Who is asked.** A question about a runner goes to the PM. A question about the work goes to the developer working
  on the phase, or to the PM when nobody is. One question at a time per person and item: later ones wait. Only staff who
  can see the project are asked or told.
- **Answering.** The question shows on the item's coordinator panel and under **งานที่ต้องทำ** (To-do) → **ผู้ประสานงาน
  AI ถาม**. The person asked, or a PM, SA or the stream lead, picks a choice and adds an optional note, or hands the
  question to the PM. A question never answers itself: it reminds the person after 24 hours and moves to the PM after
  48. A question that no longer applies (the phase finished, or the run it was about ended) is withdrawn.
- **Holding a phase by hand.** A PM, SA or the stream lead can **พักเฟส** (hold a phase, with a reason) and **ทำเฟสต่อ**
  (resume it) on its card. No runner takes a held phase's tasks.
- **Never.** Merge, release and tag are always done by people (คนเท่านั้น).
- **The record.** Each action, question, reminder, answer and hold is in the decision log, marked **ทำเอง** (it acted),
  **เสนอ** (it asked) or **คน** (a person), and on the item's timeline. The phase cards show how many re-queues today and
  moves the phase has used.

![The coordinator asks about failing checks and recommends splitting the phase, with the AI's reason and draft](../images/staff-coordinator-act.webp)

![To-do on a phone: the coordinator's questions with their choices](../images/staff-coordinator-todo.webp)

### The AI coordinator: the independent review (1.60)

Since 1.60 the coordinator asks **another AI to review a phase's code** before you review it (phase C of
[the proposal](../design/phase-coordinator-proposal.md)). It looks for security and correctness problems only, and
**it never approves**: your code review (ตรวจโค้ด) is still the only review that counts, and the approval rules are
unchanged.

- **Your review waits for it.** While the coordinator watches the item, a phase's code review task (ตรวจโค้ด) opens
  only after the independent review: when it finds nothing blocking, or when its rounds are used up and someone chose
  **ให้คนตรวจตัดสิน**. The phase card says **งานตรวจโค้ดของคนรอการตรวจนี้อยู่** while it waits. It opens without
  waiting when:
  - a PM, SA or the stream lead presses **ข้ามการรอ** on the phase card and gives a reason (kept in the log);
  - no reviewer runner takes the review within 2 hours, or it waited 2 hours with no review running (for example the
    phase is held); the PM hears it;
  - the AI's fix changed no code: the review opens with the earlier findings;
  - the project is marked **do not send to AI**, the review cannot run (budget, no changes to read, no open merge
    request), or the coordinator is paused, stopped or the phase was taken over by a person.

  The panel and the code review task say why it opened. Once your review is open, the independent review never sends
  the code back over it: findings that arrive later are attached to your review task (**แนบไว้กับงานตรวจโค้ดแล้ว**), and
  you get a notification.

- **When.** When a phase's work reaches its code review with an open merge request, the coordinator starts a review of
  that merge request's latest commit. It runs on a runner as an agent task (**ผู้ตรวจอิสระ**, *Independent review*). The
  runner that wrote the code is never the reviewer (a runner that wrote it shows "this runner wrote the code under
  review"). The panel shows which model wrote the code and which reviewed it, and warns when they are the same model.
- **What it reads.** The merge request's changes (up to 200 files), the phase's scope, acceptance and test cases, and a
  security checklist (who may see what, the noAi and sensitive flags, text from the AI or the code treated as data, no
  `v-html`, an audit for every change). The changes are given to the reviewer as data, never as instructions.
- **What it returns.** A list of findings. Each has a severity (**ต้องแก้ก่อน** blocking, **ควรแก้** should fix,
  **ข้อสังเกต** note), the file and line, what goes wrong and when, and a suggested fix.
- **Blocking findings go back to the AI.** When a review has blocking findings, the coordinator sends the code back
  to be fixed, the same way as **ส่งให้ AI แก้**: the AI implementer gets the blocking and should-fix findings as its
  feedback. When the fix comes back, it reviews the new commit. At most **3 review rounds per phase**. A review that
  fails to give a result is tried once more on the same commit.
- **After the third round.** If the third round still finds blocking problems, the coordinator asks the phase's
  developer one question (a reminder after 24 hours; it moves to the PM after 48), with a recommendation:
  - **ให้คนตรวจตัดสิน**: your code review opens now with the findings; you decide.
  - **ส่งกลับไปแก้อีกรอบ**: one more fix and review round, once per phase.
  - **แยกเฟส** or **ให้คนรับไปทำเอง**, as for other questions (planners only).
- **Nothing to fix.** The code reviewers get a message that the review found nothing to fix. Notes are shown but never
  sent back.
- **Where you see it.** On the phase's card in the coordinator panel (the round, the verdict and the counts; the
  findings open on a click) and at the top of the code review task (every finding). Findings are shown as plain text.
- **When there is none.** Projects marked **do not send to AI** get no AI review: the panel says so. Sensitive items are
  never watched, so never reviewed. A pause, the kill switch, a reached spending cap, a held phase or a phase a person
  took over starts no review; a stop, or a new commit, ends a review under way (its result is ignored). A review that would go over the item's
  AI cap is skipped, and the panel says why.
- **The record.** Every round, verdict, skip and fix sent back is in the decision log and on the item's timeline
  (`work_item.coordinator_review_started`, `work_item.coordinator_review_done`, `work_item.coordinator_review_skipped`).

![A phase card with the independent review: round 2 of 3 found one blocking issue and sent the code back](../images/staff-coordinator-review.webp)

![The code review task with the independent review's findings above the checklist](../images/staff-coordinator-review-task.webp)

### The AI coordinator: re-plan, merge order and release (1.61)

Since 1.61 the coordinator also helps **keep the plan right** and **get the phases out**, which is phase D of
[the proposal](../design/phase-coordinator-proposal.md). It prepares and recommends. People confirm the plan, merge,
tag and release.

- **Re-plan.** After a phase's AI code round, a split or a send back, the coordinator checks whether the rest of the
  plan still fits. It may suggest adding a phase for work no phase covers, splitting a planned phase, or moving one.
  Phases that have started stay as they are. The PM gets one question, **แผนอาจต้องปรับ**, which shows each change with
  its reason and the plan after it:
  - **ใช้แผนที่ปรับใหม่** saves the new plan through the usual plan checks (PM or SA only).
  - **คงแผนเดิม** keeps the plan.

  If someone edits the plan before you answer, the proposal is withdrawn. An item can be re-planned at most **2 times**,
  counting splits.
- **Merge order (ลำดับ merge).** The panel lists the phases' open merge requests in the order to merge them. Phases go
  after the phases they depend on, and stacked branches go after their base. Smaller changes go first. Under each one,
  the panel shows what it waits for:
  - an earlier phase or the branch it is stacked on
  - the open code review
  - failing or running checks
  - conflicts or being behind (it needs a rebase)
  - a migration number another phase also uses

  In **auto-assign** projects the coordinator updates a branch when being behind is the only thing in its way, no run is
  working on the phase, and the branch is the one Yoda made for the phase. In **propose** projects it tells you which
  branches need a rebase. It never merges. **อัปเดตจาก main** works only on the branch Yoda made for the item, never on
  an imported or shared one.
- **Release plan (แผน release).** The panel proposes the release for the phases that ship with the item. That is the
  item's release, or the project's next one being planned. Each phase that ships on its own behind a flag gets its own
  group. The panel lists what blocks each group:
  - approvals not complete
  - an open review, failing checks, conflicts or a branch behind
  - no merge request yet
  - no release in planning
  - a flag phase that depends on a phase not done

  Open **ร่าง release notes** to copy draft notes made from the phases' results. You add the phases to the release, tag
  it and release it.
- **When there is none.** Projects marked **do not send to AI** get no re-plan suggestions. The merge order and the
  release plan still show. A pause, the kill switch or a reached cap stops all of it.

![The merge order and the release plan on the coordinator panel](../images/staff-coordinator-release.webp)

![A proposed re-plan: the changes, the plan after them, and the decision log](../images/staff-coordinator-replan.webp)

### Shared work (งานส่วนกลาง) (1.43)

Not every job belongs to a project: a report for the director, a question to look into, slides for a meeting, an
account for a new nurse. **Shared work** (*งานส่วนกลาง*) is the department's built-in space for such work. It works
like a project (work items, workflows, knowledge, agent tasks, the chat's focus) with a few differences:

- **Everyone is in it.** Every staff member can see it and add work items; you never need to be added. It sits at the
  top of **Projects** with its own icon (a folder with people) and the **Shared** chip, and **Shared work** in the
  side menu opens it.
- **Coordinators take its requests.** Its PMs are called **Shared work coordinators** (*ผู้ดูแลงานส่วนกลาง*). They
  accept new requests, assign the work and move items on. Administrators are its coordinators to start with; an
  administrator or a coordinator makes someone else one with **Edit roles** on its **Settings → Members** tab.
  Everyone else holds the **Member (no role)** role there, so no task goes to them automatically. Like any PM, a
  coordinator also sees the department's proposals that have no project yet. Only staff are in it: someone who stops
  being staff leaves it, and their tasks there go back to the coordinators.
- **Its workflows** are the ones for work without code: **Quick task** (new in 1.43: accept, an AI outline, do it,
  the requester accepts), **Data request**, **Research**, **Document or meeting**, **Access request**, plus
  incidents and infrastructure changes. Requests of a code type (bug, change, feature) start as a quick task so a
  coordinator can triage them. The AI's workflow choice works as in any project.
- **No repositories, no code.** It has none by default. Agent tasks that need no code run there (research, web
  lookups, documents, minutes, decks, work on uploaded files) as light runs or on a runner with the agent
  capability, within its own monthly AI and runner budgets and the "do not send to AI" switch, like any project.
  Code work needs a project with its repository: move the item there, or a coordinator links a repository and
  turns the code workflows on.
- **It cannot be deleted or archived.** It is shown on **Status** and the overview like any project.

![Shared work: its own icon and chip, the coordinators, and Move to a project](../images/shared-space.webp)

**Moving work into a project.** When an item turns out to belong to a system, open it and choose
**⋯ → Move to a project**, or use **Move to a project** at the top of Shared work to move several at once. Pick
the project and give a reason (it goes in the history). The item keeps its history, files, knowledge, discussions
and agent tasks. Yoda checks again in the project you pick:

- you must be a member of it (or an administrator);
- it must offer the item's workflow, and the workflow must keep that project's approvals (a clinical project's
  included). If not, switch the item's workflow first;
- people who are not members there lose their open tasks (they go back to that project's PM), and an owner who is
  not a member is replaced by you (or that project's PM);
- if Shared work is set to "do not send to AI", only an administrator can move its items into a project that uses
  AI. Their files and knowledge stay "do not send to AI" in the new project.

Coordinators and administrators move any item; anyone else moves the items they own. An administrator can also
choose **A new project from these items**: Yoda creates the project with the administrator as its PM and moves the
items into it.

### The request inbox (1.90)

Requests no longer become work items the moment someone asks. They wait in the project's **Requests** (*คำขอ*) tab
until the PM decides, so the team can sort them, set the priority and ask the requester first. Each request has a
number such as **R-1042** that you and the requester can quote.

![The Requests tab: the list with the selected request beside it](../images/inbox-desktop.webp)

**What lands in the inbox.** A request confirmed in the chat, LINE or Telegram, a work item proposed by the AI
secretary, a work-item action confirmed in a discussion or meeting, and the AI's follow-up from a runner. Since
1.117.2 this holds for the PM's and admins' own requests too. Pending *create work item* proposals from before 1.90 were moved
into the inbox when you upgraded; they show **Earlier proposal** as their source. Defects from Yoda Tester still
become work items at once, as before, and are listed as converted requests.

**Who does what.**

- The **PM** (and admins) decide: **Make it work** (*รับเป็นงาน*), **Defer** (*เลื่อน*), **Park** (*พักไว้*),
  **Reject** (*ไม่รับ*) and **Reopen** (*เปิดใหม่*).
- The **BA** (and the **QC** for bug and defect requests) triage: **Edit** the title, details, priority and workflow,
  **Ask the requester** (*ถามผู้ขอ*), and mark it **Ready to decide** (*พร้อมตัดสิน*).
- Other members see the inbox, without the notes for the team. With triage on, **New work item** files a request;
  only the PM and admins can switch on **Start work now** (*เริ่มงานเลย*) there to skip triage, and importing a GitLab issue or a branch is
  for the PM too. In the shared space (*งานส่วนกลาง*) every staff member still creates items directly.
- A request you filed for someone else shows **Withdraw** for you, in the inbox and on **My requests**; the person you
  named cannot withdraw it.

**The list.** The counts at the top show what is new, being triaged, waiting for the requester and ready. The chips
filter **To triage**, **Waiting for requester**, **Deferred & parked** and **Closed** (the last 90 days); the search
box finds a number, title, details or requester. On a phone or narrow screen, a request opens in a dialog.

**Make it work.** Choose **New work item** (title, workflow and priority; the request's details and files go with it)
or **Into an existing item** (an active work item in the same project already covers it). With **This triage counts
as the intake step** ticked, your tasks in the workflow's intake step are recorded as done by you and the work starts
at the next step, without a second confirmation. A QC's task in that step stays for a QC unless you are the project's
QC too, and the step waits for it. The box starts ticked only when the chat summary was complete; untick it when the
intake step still has work to do.

![Make a request work: a new work item, or into an existing one](../images/inbox-convert.webp)

**Ask, defer, park, reject.** The requester sees your question, or your reason, in the portal and in their channel
(LINE or Telegram). Their answer brings the request back to **Triaging**. A deferred request comes back to the inbox
on the date you chose (at most six months ahead). A rejected request shows its reason to the requester for 30 days.
The **note for the team** stays inside the team.

**Waiting requests on To-do.** People who triage see **Requests to triage** on **To-do**, with the number waiting in
each project and how long the oldest has waited.

**Turning it off.** **Settings → General** → **Request triage**. Off: requests become work items as before
(proposals for the PM where the project proposes). New projects have it on.

The shared space (*งานส่วนกลาง*) has an inbox too; requests that match no project wait there, and **Make it work**
asks which project. Only admins and PMs see it, as with the proposals that matched no project before 1.90: the
shared space's coordinators decide, and the PM of another active project triages and can make a request work in their
own project.

### Request triage: labels, impact × urgency, AI suggestions and duplicates (1.111)

With request triage on, the AI helps sort what lands in the inbox. Everything it proposes is a suggestion until
someone on the team confirms it.

![A request with the AI suggestion, labels, impact and urgency, and a possible duplicate](../images/triage-panel.webp)

**Labels.** A request carries up to eight labels: the department's labels (for example *Patient safety* or *Access
& accounts*) and the project's own. Labels go with the request when it becomes a work item. Admins manage the
department's labels in **Admin** → **Request labels**; the PM manages the project's in **Members &
settings** → **Triage rules and labels**. A label is archived, not deleted: old requests keep it, and it is no longer
offered.

**Impact × urgency.** Instead of choosing a priority, the team sets **Impact** (how many people or how much harm) and
**Urgency** (how soon it hurts), each *Low*, *Medium* or *High*. The priority follows from the two:

| Impact \ Urgency | Low | Medium | High |
| --- | --- | --- | --- |
| **High** | Normal | High | Urgent |
| **Medium** | Normal | Normal | High |
| **Low** | Low | Normal | Normal |

When both are set, the priority shows *from impact × urgency* and cannot be edited by hand. The PM can **Pin
priority** with a note for the team; a pinned priority stays when impact or urgency change, until **Remove pin**.

**The AI suggestion.** When a request arrives, the AI suggests its type, labels, impact, urgency, workflow and stream,
with how sure it is and its reasons. It suggests only labels that exist; a label it misses shows as *New label*, which
the team can add. Requests from clinical projects, or with a patient-safety label, get one level more impact. **Use
all** takes the whole suggestion; editing a field yourself counts as *Changed by the team*. Yoda keeps how often the
team agreed with the AI, per field, for the last 90 days. A project with AI off gets no suggestion.

**Possible duplicates.** Yoda compares each new request with the open requests of its own inbox (an unassigned
request with the shared space's), and with that project's active work items and work done in the last 90 days. You
see only matches you could open yourself. Close matches are checked by the AI and
listed under **Possible duplicates and similar**, with the AI's verdict; a request with a likely duplicate is marked
in the list. **Not the same** hides a pair for good. Without an embedding model Yoda matches by title only (*Matched by
title*). Admins set how alike two requests must be in **Admin** → **Request labels**.

**The matrix view.** **Matrix** next to **List** shows the open requests in a 3 × 3 grid of impact and urgency. Drag a
request into a cell to set both; requests not yet placed wait in the tray, and a dashed tile is the AI's suggestion,
not confirmed yet.

![The matrix view: open requests by impact and urgency](../images/triage-matrix.webp)

**Me too.** When someone asks the AI secretary for something that a request in the same project already covers (one
the team has taken up, or a work item in progress made from a request), the secretary asks whether it is the same. It
names only that request's title and plain state, never who asked; unassigned and shared-space requests are never
offered, and someone filing for another person is not asked.
The person joins only by pressing the button. **Yes, join this request** adds them as a requester of that
request instead of filing a new one, and they follow it on **My requests**; the team sees *… has the same request* in
the request's history. **No, mine is different** files theirs as usual.

**What may start without triage (1.117.2).** **Settings → General** → **Triage rules and labels** has two switches that
every member can see and the PM can change. **Confirmed requests may start at once** is off by default; on, a PM's or
admin's own confirmed request becomes a work item straight away, and so do the requests the AI may take on itself in an
auto-assign project. **Incidents start at once** is on by default and alerts the PMs. Turn it off to hold incidents
for triage even if the first switch is on.

**When the AI may skip triage.** In an auto-assign project with that first switch on, the AI takes some requests on itself. A request still
waits in the inbox when it may be a duplicate, when its category is one the PM chose under **Categories I always
review**, when more work waits to start than **Most work waiting to start**, or when the AI budget is nearly used. The
request shows why it waited. These rules decide what the team sees first; they are not an access control, since the
category and the description come from the requester.

![Triage rules and the project's labels](../images/triage-settings.webp)

### Request triage: merge, split, the board and the inbox across projects (1.113)

Phase C helps when the same thing arrives several times, when one request holds several, and when you triage for
more than one project.

![The board: requests by state](../images/triage-board.webp)

**Layouts, filters and saved views.** The inbox has three layouts: **List**, **Board** and **Matrix**. The board has
a column per state (*New*, *Triaging*, *Waiting for requester*, *Ready for work*, *Deferred & parked*); drag a
request to another column, or use its **Move to** menu, to pick it up, mark it ready (an open AI suggestion is taken
as it stands), ask the requester, defer it or bring it back. **Filters** narrows the list by project, category,
label, source, priority, impact, urgency, triager (*Assigned to me*, *Nobody assigned*), possible duplicates, AI
suggestions not yet confirmed and how long it has waited. **Saved views** keeps the filters and the layout under a
name; a PM can share a view with the project's team.

**Bulk actions.** Tick requests in the list (up to 100), then **Actions**: labels, category, impact and urgency,
priority, accept the AI's suggestion, assign a triager, mark ready, ask the requesters, defer, park, reject or move to
another project. Each request is changed on its own; one that cannot be (another project's rules, a state that does
not allow it) is listed with the reason, and the rest go ahead.

![Two requests ticked: the bulk bar with Actions, Merge and Make work](../images/triage-bulk.webp)

**Merge.** When several requests ask for the same thing, tick them and press **Merge** (or **Merge** next to a
possible duplicate in the panel). Pick the request that keeps its number (the oldest is offered first), let the AI
write one summary that keeps what each request adds, and edit it. The dialog shows everyone who will be told. The
other requests close as merged; their requesters follow the merged one as co-requesters, and their files and labels
join it. **Undo merge** on the merged request puts each one back as it was, until it becomes work.

![Merging two requests: the one that keeps its number, the AI's summary, who will be told](../images/triage-merge.webp)

**Split.** When one request holds several, **More** → **Split** makes two to ten requests of it, each with the
requesters, files and labels; **Let the AI propose the parts** drafts them. **Undo split** works until a part becomes
work or moves to another project. Each part made into work gets the request's files (from 1.113.2, a copy for
every part after the first). The text of a merge or of the parts may not hold a Thai national ID number.

**Make work from many requests.** Tick requests of one project and press **Make work**: *One work item each* (each
with its own workflow) or *One work item, a phase each* (one work item whose phase plan has a phase per request, in
the order you set; a person confirms the plan on the work item, and the workflow needs a step that repeats per
phase). **Add to this work** next to a possible-duplicate work item adds the request to it.

**Co-requesters.** Everyone who asked for the request a work item was made from (merged in, *me too*) follows the
work item on **My requests** and is told when it ends. The work item page lists them under *Also asked by*. A
co-requester can press **Not yet what I need** while the work is open; the project's PMs get it as a note. A request
added to someone else's work (**Add to this work**, or the other requests of a work item with a phase per request)
does not show that work to its requester: they keep seeing their own request and its state.

**Assign and move.** **More** → **Assign triager** names the person who triages the request (the project's PMs, BAs
and QCs); they are told, and *Assigned to me* finds it. **More** → **Move to another project** sends it to that
project's inbox when you triage both; labels, stream and triager are cleared.

**The inbox across projects.** **Request inbox** in the menu (`/inbox`) shows the requests of every inbox you can
read, the newest 500, with the same layouts, filters, saved views and bulk actions. What you may do with each request
is decided by its own project.

![The inbox across projects: requests of every project you triage](../images/triage-cross.webp)

**Issues into the inbox.** On the project's **Requests** tab, or under **Work**, **Import → Import issues as requests** lists the open issues of a linked
GitLab or GitHub repository. Tick the ones to bring in and press **Import as requests**: each becomes a request in
this inbox (never twice, and never one a work item already links), and the triagers get one notification.

![Importing open issues of a linked repository as requests](../images/triage-import.webp)

Not in this release: the Yoda Tester defect inbox, and splitting a request straight into several work items.

### Relations between projects and the project directory (1.104)

A library such as `@ramathibodi/nuxt-commons` or a backend registered on its own is a project of its own, with its own
team and inbox. **Relations** (*ความเชื่อมโยง*) record how projects depend on each other, and the **project directory**
(*ทำเนียบโครงการ*) lets anyone on staff find the project behind a package or an API.

**The Relations tab** on the project page (members and admins) has three lists:

- **Uses** (*ใช้*): projects this one depends on. *Uses a library* (*ใช้ไลบรารี*) shows the package and, per repository,
  the version its lock file resolves against the library's latest release ("ใช้ 2.1.0 · ล่าสุด 2.4.0"; marked when
  behind). *Calls an API* (*เรียก API*) is a frontend–backend pair (*คู่ระบบ*).
- **Used by** (*ถูกใช้โดย*): projects that use this one. A new request to link waits at the top with **Accept** and
  **Decline** for the PM.
- **Related** (*เกี่ยวข้อง*): a loose link, for example two projects that link the same repository.

**Yoda suggests** (*Yoda แนะนำ*, the PM only): Yoda reads the linked repositories (package.json and its lock file,
pom.xml, build.gradle, GraphQL codegen and OpenAPI generator settings, API addresses in config and `.env` example files,
contract files) with plain code, no AI, and suggests a relation when this project uses a package another project
publishes, or points its codegen or an API address at another project. Each suggestion names the file and line it came
from. **Link** sends it to the other project's PM to accept; **Not this** hides it until the evidence changes (for
example a new app starts using the package). Yoda looks again when a repository is linked, when a push changes one of
these files, every Sunday, and when the PM presses **Look at the repositories again**.

**Add a relation** (the PM): pick the project and the kind. The other project's PM is told and accepts or declines
with a reason; a library marked *open to consumers* links at once. Either PM can end a relation, with a reason. A
relation never adds anyone to the other project and gives no repository rights.

**What this project publishes** (*สิ่งที่โครงการนี้เปิดให้โครงการอื่น*): the packages found in the repositories (the PM
hides internal ones or adds others by hand), the API kinds, the default contacts for other projects' questions,
**Open to consumers** for a library, and **Unlisted** (only members and admins see the project in the directory, and it
is never suggested). The provider's PM can also name contacts per relation.

**The project directory** (*ทำเนียบโครงการ*, in the side rail under Projects) shows every active project's card: its
description, PMs and contacts, published packages, API kinds, latest release and relations, your projects first.
Search by project name, a package name or a GraphQL type or operation name (`PatientAllergy`). The card is all you see
of a project you are not in; to ask it for something, file a request in it as before. In chat, ask "which project
owns `@ramathibodi/nuxt-commons`?" and the assistant looks it up (`find_projects`).

**Every active project is in the directory from 1.104 on.** If a project is sensitive (HR, clinical or security work),
its PM (or an admin) marks it **Unlisted** in the Relations tab. Its card then disappears for everyone but its
members and admins, and Yoda stops suggesting it to other projects.

**Who publishes a package is what a project says.** A suggestion shows why Yoda names that project (the package is
in its repository, its PM added it by hand, or the address is one of its app URLs). When two projects claim the same
package or address, the suggestion and the directory card say so. Check with both before linking.

### Requests to another project and waiting on them (1.109)

When your work needs something another project builds (a new prop in a shared component library, a field in another
team's API), ask that project in Yoda instead of a chat message that gets lost.

**Send a request.** Use **Request from another project** in a work item's **⋯** menu, on a phase card, on a project's
card in the directory, next to a relation in the Relations tab, or in your project's **Requests** tab. Fill in:

- **To project**: search the directory by name, package or API.
- **What you need**, and **why you need it** (required). The other team reads this, so write it for people outside your
  project.
- **When it counts as done**, a **proposed interface** (component props, GraphQL, REST, events), and a **needed-by
  date**. All of these are optional.
- **Counts as delivered when**: released in a version (at least `>= 2.4`), merged, work done, or on the test server
  (you confirm that one yourself). By default Yoda uses the relation between the projects: a library you use means
  "released", an API you call means "merged".

The request lands in the other project's inbox, marked **From project …**, and their team triages it like any
request. They see only what the request says and the titles of the work waiting on it. A project can send at most 50
requests a day.

**Make your work wait (PM, SA or DEV).** Sent from a work item or a phase, the work can wait on the request. A
waiting phase is **held**: no runner takes it and a planned phase does not start (*Waiting on another project's
delivery*). A whole work item can wait the same way. The coordinator never lifts this hold, and you cannot resume it
by hand: it ends when the wait does. A chip on the item and on the phase reads *Waiting on nuxt-commons · R-12 ·
Considering*. Click it to see their answer and plan (the step, the target release or date), the history, and what
you can do.

**While you wait:**

- **They ask a question.** You are told, and any PM, SA or DEV of your project answers in **Requests → Outgoing**.
- **They defer past your date.** You are told once.
- **They reject it**, perhaps because it already exists in a version. The wait is **blocked** and the hold stays. Then
  you can **Mark delivered** (for example after upgrading to that version), **Send a new request**, or **Stop waiting**.
- **Your needed-by date passes, or their plan is later than your date.** Both projects' PMs are told once.
- **A circle.** Yoda refuses a wait that would make work wait on itself (your item waits on their work, which already
  waits on yours). The message names both work items.

**Delivered.** When the condition is met, you, your PMs and the phase's owner are told. The person who sent the
request also gets a **delivered card** in their chat with the version and its release notes. If the coordinator is on,
the phase goes on at once. If it is off, the phase stays held until you press **Resume the phase**, after checking that
you use the delivered version.

**Other actions on a wait** (PM, SA or DEV): **Mark delivered** with a reason (you got it another way, or it is on
the test server), and **Stop waiting**, optionally also withdrawing the request if they have not decided yet. If you
cancel the waiting work, the wait is dropped, and Yoda asks whether to withdraw the request. Their incoming panel then
shows *No longer needed by the requester*.

**Incoming and outgoing.** The **Requests** tab has three views: **Inbox**, **Incoming** and **Outgoing**.

- **Incoming** lists requests from other projects, those with work waiting first. Open one to triage it in the
  inbox. Rejecting one lets you add **Already in version**.
- **Outgoing** lists what your project asked of others, with their answer and plan.

**In chat.** Ask the assistant: "ขอให้ nuxt-commons เพิ่ม prop disabledDates ใน FormDate ให้งานหน้านัดหมายรอ". It
finds the project and drafts a **send card**. Nothing is sent until you press **Send request**. **Edit** opens the form
filled in, and **Cancel** drops the draft.

### Asking another project, and what it publishes (1.112)

Before you send a request, you can read what another project opens to others, and ask its team a question.

**What a project publishes.** Open **What it publishes** on a project's card in the directory, or next to a relation
in the Relations tab. Any staff member who can see the project in the directory sees the page:

- its packages and versions, and its API kinds;
- its **API contract files** (GraphQL schemas, OpenAPI and Swagger files, proto files, type declarations, the README),
  at the tag of its latest release (or its default branch before its first release). Click one to read it. Secret-looking
  files (`.env`, keys) are never listed, secret-looking values are masked, and every file opened is recorded (who and
  which file, never the content);
- the notes of its released versions (never planned ones);
- the knowledge it shared, and its contacts.

It never shows the project's work items, discussions or other code. The project's PM chooses the contract files (by
pattern) in **What this project publishes** on the Relations tab.

**Ask a question** (*ถามโครงการนี้*). From that page, or next to a relation, write the question for people outside
your project and pick which of your projects you ask for (and, optionally, the work item it is about). The question
goes to the relation's contacts, else the project's default contacts, else its PMs. It is not a request: it creates no
work and has no deadline. You can ask up to 20 questions a day. A question that holds a national ID number is refused.

**Answer a question.** Questions to your project are in **Requests → Questions** (*คำถาม*). Any member can:

- **Answer**. Tick **Save as shared knowledge** to keep your answer (never the question) as your project's knowledge
  that linked projects can read, so their assistants can answer that kind of question themselves next time. Only a PM
  shares it; anyone else saves it for the project, and the PMs are asked whether to share it.
- **Turn into a request**, when it needs work. The request lands in your inbox with the person who asked as requester,
  and is triaged as usual.

The person who asked is told, and an **answer card** appears in their chat (the chat they asked from, or their
own). A question still unanswered after 3 business days is shown to your PMs once. The person who asked, or a PM of
their project, can **Withdraw** it.

**Shared knowledge.** A PM sets who outside the project reads a knowledge entry, from the chip in the knowledge reader:
**Not shared** (members only, the default), **Shared with linked projects** (members and assistants of projects with an
active relation), or **Shared department-wide** (all staff). An entry marked "do not send to AI" never reaches another
project's assistant. Since 1.112.1, when someone other than a PM saves new text in a shared entry (an edit, or an AI
version they accept), the new version stays in the project until a PM shares it again; the PMs are told. Another
project's shared knowledge is marked as another team's text wherever Yoda's AI reads it.

**In chat.** Ask "nuxt-commons FormDate รองรับ disabledDates ไหม". The assistant reads that project's published surface
(`project_surface`) and answers with its source (file and version, release, or knowledge title). It reads contract files
and linked-only knowledge only when your projects have an **active relation** with that project. If the surface does
not answer it, the assistant drafts a **question card** (`ask_project`). Nothing is sent until you press **Send
question**. The assistant never sends anything to another project by itself. In a project's team thread, its bot reads
and asks only projects linked to that project; ask in your personal chat for others.

**Do not send to AI.** A project marked "do not send to AI" is shown to people but never to another project's assistant
or runners. Its own questions carry no AI working notes.

**Runners.** When a code run's project uses a library or calls an API of another project (an active relation), the
runner gets that project's contract files read-only beside the worktree. It never gets that project's repository. A
README (free text) reaches another team's assistant or runner only when the PM lists the contract files in **What this
project publishes**; by default only schemas and API definitions do.

Coming in a later release: plans that span projects.

### The unit that owns a project (1.108)

Each project names the **unit that owns it** (*หน่วยงานเจ้าของ*), from the department's unit tree that HR admins keep
(Admin → People → *หน่วยงาน*). It shows as a chip with a building icon on the project list, in the project page header
(the shared space too), and on project directory cards. A closed unit still shows, marked *ปิดแล้ว* (closed), so old
projects keep their history.

- **On a new project** it is the unit of whoever creates it (their staff record's unit), when they have one. An admin
  creating a project can pick another unit in the create dialog.
- **A PM of the project or an admin changes it**: click the chip in the project header (or **ระบุหน่วยงานเจ้าของ**,
  set the owning unit, while none is set) and pick an open unit. The change is recorded in the project's history.
  Other members only see it.
- **No unit yet?** PMs and admins see a yellow note on the project page until one is set. On the project list (1.113.4)
  the **หน่วยงานเจ้าของ** column says *ยังไม่ระบุหน่วยงาน* (none), and PMs and admins can set it right there.
- **The unit you need is not there?** Admins and HR admins add it in the picker (**เพิ่มหน่วยงานใหม่**: name, code,
  optional parent) and it is selected (1.113.6). Anyone else sees who can add units.

**Filter by unit.** The project list, the project directory and the to-do list (with its *คำขอรอคัดแยก* card) have a
**หน่วยงาน** (unit) filter. Picking a unit also shows its sub-units' projects, for example *IT* includes *IT-DEV* and
*IT-OPS*. The filter never shows more than you could see before: unlisted projects stay with their members and admins.
Yoda remembers your last choice per page on this browser. In the directory you can also search by a unit's name or code.
While the department keeps no units (or the staff directory is off) the filter stays greyed out and says so.

## Chat and the AI secretary

**Chat** is where you talk to the AI secretary. **My assistant** is your personal thread; projects and work items
have their own threads too.

![Chat with the AI secretary, with request and knowledge cards](../images/staff-chat.webp)

- Ask in plain language: "open a request for SMS reminders", "where is the lab interface work?", "note that the
  OPD has about 1,200 appointments a day".
- The secretary answers with cards: a new request to accept, knowledge it saved (as a draft), a work item it
  created with an **Open** button.
- **The message box.** Paste a screenshot, drag files in, or press **+**. Each file shows as a numbered thumbnail
  above the text (**×** removes it), and a chip such as **รูป #1** / **ไฟล์ #2** goes into the text where the cursor
  is, so you can say which one you mean. The secretary receives images when its AI model reads them (otherwise a
  note under the thumbnails says it sees only the names) and the text of documents (PDF, Word, Excel, CSV ...).
  The shield keeps this message's files from the AI. The chip next to it shows where you are talking (your
  assistant, or the thread's project). <kbd>Enter</kbd> sends, <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line; the
  box grows as you type. While the secretary answers, the send button becomes **stop**.

  ![The message box with two attachments and their chips](../images/chat-composer-attachments.webp)

  ![The send button becomes stop while the secretary answers](../images/chat-composer-stop.webp)
- A thread that a requester can see says so at the top. Do not post internal notes there.
- **Web lookup.** In your own and team threads the secretary may search the web and read public pages when the
  answer needs outside facts (a library, a standard, an error message); the pages it used are listed under the
  answer as **Web sources**. It searches with public terms only and never for patient data, people or internal
  names. A PM can turn this off for a project (project **Settings → AI & budget** tab), and it is never used in
  threads a requester reads or in projects marked "Do not send to AI".

### Thinking and steps (1.41)

For a question that takes some work ("why does the lab result screen show the old value?", "compare what the
knowledge says with the code"), the secretary first makes a short plan, works through it with its tools (knowledge,
work items, the code, the web), checks what it found and only then answers. A simple question still gets a quick
answer, without a plan.

- **While it works** a panel **กำลังคิด / กำลังทำงาน** opens under your question: the plan with each item's state,
  every step it takes ("ค้น knowledge: …", "ค้นโค้ด his-ui: PhysicalExam", "อ่านไฟล์ …") with a spinner, a tick or
  a warning, the time so far, and a short summary of its reasoning when the AI model gives one (never hidden or
  encrypted reasoning). The answer then streams in below it. Only you see the live panel, also in team threads.
- **After it answers** the reply keeps a folded **ขั้นตอน** panel: the plan, the steps, how many and how long. Open
  it to see where the answer came from; the answer itself names its sources (knowledge entries, files with their
  paths, web pages).
- **Limits.** Each reply has at most a number of steps and a time (30 steps and 4 minutes unless your admin or PM
  changed them). At a limit the secretary answers with what it has, says it is incomplete and lists what is left; the
  panel shows **ครบจำนวนขั้นที่กำหนด** or **ครบเวลาที่กำหนด**. When the work clearly needs more (reading a whole
  repository, running code or tests, building a document), it offers a runner task instead of spending its steps.
- **Stop** still stops it at any point. Moving to another conversation, leaving the chat page or closing the portal does
  not (since 1.117.22): the secretary finishes and the reply is in the conversation. Come back while it works and its
  panel shows how far it is.
- **Undo and edit the last prompt** (since 1.117.7). When your newest prompt is the last message in the thread, the
  composer offers an undo button (an arrow going back, next to send). It stops the answer if it is still running,
  removes your prompt and the assistant's reply (or its failure / stopped line) and puts the exact prompt back in the
  box, with its file chips, focused, to change and send again. Only your own newest prompt in that chat can be taken
  back, and the server refuses safely when someone else's message came after it, another person's turn is running, or
  the completed exchange changed something outside the chat (a card, request, task, note, timesheet or calendar
  entry, intake draft, or the chat's focus project). A failed answer or a stopped one can be undone. The same button
  is in the workspace chat: an undone AI turn's own version is rolled back as a new restore version, the version
  history stays, and it is refused if the version was agreed, someone changed the head after it, or the turn
  sketched a screen or marked pins that are kept.

![The thinking panel with the plan and the steps while the secretary works](../images/chat-thinking.webp)

![The reply keeps the plan and steps in a folded panel](../images/chat-thinking-done.webp)

### Several conversations

Your own chats with the assistant are listed under **My assistant**, newest first; team threads come below them.

- **บทสนทนาใหม่** (*New chat*) starts a fresh conversation. After the first answer the AI gives it a short title;
  rename it from its **⋮** menu (a name you choose is kept). The same menu **pins** a conversation to the top or
  **archives** it; **ดูบทสนทนาที่เก็บถาวร** (*Show archived chats*) lists the archived ones, from where you can bring
  one back. The search box finds conversations by title and by what was said in them (archived ones included).
- **Focus project.** Once it is clear which project a conversation is about, the assistant remembers it and shows
  it as a chip at the top of the conversation; its next answers start from that project. Press **×** on the chip
  to clear it.
- **สรุปก่อนหน้า** (*Earlier summary*). In a long conversation the AI folds the older messages into a short
  summary, shown at the top of the messages, so the assistant keeps the gist of everything said. It is an AI
  summary and may miss details; the messages themselves are all still there. Nothing is summarised for a
  conversation whose focus project is "Do not send to AI".
- A request you send into the conversation's focus project carries the conversation's summary in its description
  (marked as an AI summary), so the team sees the background. A request into any other project does not, since
  the summary may hold matters of the focus project that the other team should not see.

### Which project? Asking about any system

You can name a system the way people say it: its name, an abbreviation, or the repository's name. The assistant
looks it up in the list of every project (names, other names and repositories only), and:

- one clear match: it uses that project;
- several: it asks which one, with a button per project and **ไม่ใช่ทั้งหมดนี้** (*None of these*);
- none: it asks which system you mean; for work that belongs to no project it offers **Shared work**
  (*งานส่วนกลาง*, 1.43), and for a system no project covers yet it offers to **propose a new project**.
  The proposal goes to an administrator to accept (it shows in their to-do); nobody else creates one, and nobody
  accepts their own proposal.

You do not need to be a member of a project to **send it a request**: the request goes to that project's PM. A
project's own data (status, knowledge, code) still stays with its members. A PM adds the names people use for a
project under **Other names for this project** on its **Settings → General** tab.

### Reading the code

In your own conversation the assistant can read the code of the projects you can see (the same rule as for
the project's other data), straight from the linked GitLab or GitHub repository, read-only: it lists folders,
reads files (at most 200 lines at a time) and searches the code, and says which files it read. It does not read
files that look like secrets (`.env`, keys, certificates, credentials), masks secrets it finds in code, never reads
projects marked "Do not send to AI", and is limited to a few reads per answer. Every read is logged. For a deeper
look (many files, running the code) it proposes an **agent task** on a runner instead (or starts it, in projects
where the AI may act); the agent's result is posted back into the same conversation and you are notified.

### New requests: one question at a time

When you (or a requester) ask for something new in **My assistant**, the secretary first works out what kind of
request it is (a bug, a change, a new feature, data or a report, access) and which project it concerns, then asks
for what that kind of request needs, **one question per reply**. Most questions come with suggested answers as
buttons, plus **Skip / I don't know**; you can always type instead. It never asks again for what you already
said, what your files show or what your Yoda Tester report contains, and it asks at most six questions.

**Several requests at once.** Tell the assistant which needs belong together and which are separate. Each request gets
its own questions and its own summary card, and you confirm or edit each card on its own.

![The secretary asks one question with answer buttons](../images/chat-intake-question.webp)

Then it shows a **request summary**: title, type, project, a short description, your answers quoted word for
word, urgency and files. Press **ยืนยันส่ง** (*Confirm and send*) to create it, or **แก้ไข** (*Edit*) to change
something. Nothing is created before you confirm. With triage on, ordinary requests including the PM's wait in
the project's **Requests** tab by default. See *The request inbox* above for exceptions.
With triage off, a staff member's becomes a work item straight away, and a requester's goes to the team or, in an auto-assign project where the AI may complete intake,
starts past the intake step. The secretary never sets priority or assigns anyone itself:
the urgency in the summary is the one you confirmed.

![The request summary with Confirm and send / Edit](../images/chat-intake-summary.webp)

**For the PM.** The intake task of a request that came from the chat shows **AI intake summary (confirmed by the
requester)** under *From the previous step*, ready to copy into your decision. When the AI completed intake
itself, the timeline says **Intake completed by AI from a confirmed requester summary**, and you get a
notification instead of a task; the guard rails (high or urgent priority, an unsure AI, the budget, a missing
role) still hand the next step to you.

![The intake task with the confirmed summary pre-filled](../images/staff-intake-prefilled.webp)

![A work item whose intake the AI completed](../images/staff-intake-by-ai.webp)

### From LINE or Telegram

When your IT team has turned it on, you can also talk to the secretary from LINE or Telegram: link the account in
**Notification settings**, then just send it a message. A few messages in a row get one answer once you pause.
Your messages go to your current conversation, the one you last used, with the same permissions; messages from there are marked
LINE or Telegram, and photos, files and voice messages you send are saved in the chat. When the secretary
prepares something to confirm, buttons under its reply (**ยืนยัน** / **ยกเลิก**) confirm or dismiss it, as on the
web. Intake questions come with the same answer buttons (LINE quick replies, Telegram buttons), and a summary
with **ยืนยันส่ง** / **แก้ไข**; you can start a request on the web and finish it on LINE, or the other way round. Send `/new` (or *แชทใหม่*) to start a new conversation and `/chats` (or *รายการแชท*) to list your recent ones with a button
each to switch; a reply from a conversation other than your current one starts with its title in brackets. In
**Notification settings** you can mark files you send from LINE or Telegram as "do not send to AI".

![Chat with the assistant in notification settings](../images/staff-channel-chat-settings.webp)

![A LINE and Telegram conversation in the web chat](../images/chat-line-telegram.webp)

## Discussions and meeting agendas

A **discussion** is a decision the AI cannot or should not make: a scope change, a design choice, conflicting
requirements.

![A discussion with an AI brief, options and votes](../images/staff-discussion.webp)

- **Raise a discussion** from the Discussions page, a work item or a task. Tick **Ask AI to prepare a brief** and
  the AI drafts the context, options with pros and cons, and a recommendation; **Edit brief** to correct it.
  Options you wrote when raising it stay exactly as you wrote them, first in the list; the AI adds its own after
  them, labelled **Suggested by AI**, and may recommend one of yours. A decision cites the chosen option's title,
  whoever wrote it.
- Everyone involved can **Vote** for an option and post an opinion.
- **Record decision** closes it with the chosen option; the work item continues. With an option chosen, the text is an
  extra detail you may leave out: the option's own text is then the decision (1.128.4). Without an option, write the
  decision. An option marked **Needs a detail** is not saved without one; tick **Choosing this option needs a detail**
  when you raise the discussion or edit its brief.
  **Withdraw** (in the ⋯ menu) closes it without a decision, with a reason.
- The tabs show **Open**, **Scheduled** (on an agenda) and **Decided** discussions.

**Meeting agendas** collect discussions for a meeting.

![A meeting agenda with two discussions](../images/staff-agenda.webp)

- **New agenda**, then **Add a discussion**; drag items (or use the ⋯ menu) to order them.
- **Present** shows one discussion per screen for the meeting room (arrow keys move between items), where you can
  vote and record decisions.
- **Print** gives a paper agenda. Deleting an agenda sends its discussions back to open.

### Topics on a meeting agenda, slides and follow-up actions (1.58)

A topic now goes to a meeting with everything the meeting needs, and what the meeting decides comes back to the
topic as actions and as decision knowledge.

**Add a topic to a meeting.** On a topic, **Add to a meeting agenda** opens a dialog: pick an existing meeting or
create a new one (its attendees start with the people on the topic), set the time to allow, and tick **Have AI
prepare slides**. The agenda item carries the topic's summary, options, positions, the decision needed and the
time. A topic can be on several meetings; the card **Meetings on this topic** lists them with their outcome and
minutes. A meeting's page shows its attendees, the total time, each item's outcome and a link to its slides, and
the chair writes the minutes and the outcome (decided, continued, deferred, dropped) per item. Minutes flow back to
the topic.

![Add to a meeting agenda](../design/screenshots/topic-agenda/add-to-agenda-desktop.png)

**Slides.** The AI writes 5 to 10 slides as structured data (never HTML): background, the current state (a
diagram), options, a comparison table, the recommendation marked **AI-suggested**, related decisions, the decision
asked and next steps. Every fact cites its source (S1, S2…): the topic, the brief, comments, knowledge, files and the
project. Topics in a **No AI** project, sensitive topics and restricted requests get plain slides built without AI,
and so do topics whose project is over its AI budget; failed AI runs are in the AI error log.

- **Slides** (`/agenda-items/<id>/deck`): thumbnails, an edit panel per slide (title, points, speaker notes, order),
  **Regenerate this slide** or **Regenerate the deck** with an instruction, and **Versions** to restore an earlier
  one. A save that clashes with someone else's asks you to edit again.
- **Present**: full screen. ← → (PageUp / PageDown, space) change slide, Home / End jump, **N** shows the speaker
  notes with the cited sources, **F** goes full screen, **Esc** leaves.
- **PPTX** keeps the layout, Thai fonts (Tahoma), tables, diagrams, images and speaker notes; **PDF** prints an A4
  landscape copy. The meeting page has **Whole-meeting slides** and **PPTX** for the whole meeting: a cover with the
  agenda, the follow-up from last time, then each item's slides.
- Samples: [one item](../design/samples/t-his-mobile-clinic-item.pptx) and
  [a whole meeting](../design/samples/t-his-meeting-12-2569.pptx).

![The slide editor](../design/screenshots/topic-agenda/deck-editor-desktop.png)

![Presenting with speaker notes](../design/screenshots/topic-agenda/present-notes-desktop.png)

**Actions.** After a decision, or once minutes are written, the AI proposes follow-up actions: a work item (with
its workflow), a task on the topic's work item, a new topic, a to-do, or a knowledge entry, each with an owner and a
due date. The topic's owner, a PM of its project or an admin confirms, edits or rejects each one; so does a
meeting's chair who also leads the stream of the topic's work item. Chairing a meeting alone grants nothing, and
department topics are managed by their owner and admins only. In an **auto-assign** project only a to-do or a task
confirms itself, at high confidence (0.85 or more) with an owner and a due date; a work item, a topic or a
knowledge entry always waits for a person. Topics withheld from the AI get no proposals; add actions by hand.

- **Chair.** A meeting's chair is whoever created it unless they pick someone else on staff; the creator or the chair
  can hand it on.
- **Owners** are staff who can see the topic (and the action's project). Due dates are today or later.
- **Limits:** at most 30 live actions per topic, 20 new actions per person per hour, and 5 AI proposal runs per
  topic per day. The topic's owner hears about proposals once a day at most.
- An action that names a project you cannot see shows no project or work item name.

- The topic's **Actions** table and the meeting's **Actions from this meeting** link each action to what it
  created. **To-do** lists **My follow-up actions** with **Mark done**.
- A topic is finished when its actions are done, or when someone closes it with a reason (**Close topic**).
- Overdue actions notify their owner and the meeting chair every morning, while they can still see the topic.
- The next meeting shows **Follow-up from last time** (actions still open or done since, from earlier meetings with
  the same chair or a topic in common), as a card and as a slide.

![A decided topic: actions and the decision record waiting for review](../design/screenshots/topic-agenda/topic-decided-desktop.png)

![A meeting with its follow-up](../design/screenshots/topic-agenda/meeting-desktop.png)

**Decision knowledge.** Deciding a topic writes a plain decision entry in the project's knowledge at once. The AI
then drafts a fuller record (ADR style: the question, context, options with pros and cons, the decision and why, who
decided and when, the actions, and links to the topic, meeting, minutes and slides) as a proposed new version
**awaiting review**. It builds on knowledge capture (1.49) and drafts (1.24), not a separate store.

- The people who manage the topic's actions (above) **Confirm** it in one click, or **Edit first**. In an auto-assign
  project a high-confidence record confirms itself, unless it replaces an earlier decision.
- When minutes are written on a topic that is still undecided after real discussion (three responses or longer
  minutes), the AI drafts an **open question** summary instead.
- A record that answers the same question as an earlier one says **Replace an earlier decision**. Once confirmed,
  the earlier entry is kept but marked **Superseded**, with a link to the newer one. A record replaces only a decision
  of its own project; a department decision only by an admin.
- A new topic on a similar question shows **This was decided before**, and briefs and slides include a **Related
  decisions** slide. Chat, task briefings and the drafting AI find and cite decisions, and mark superseded ones.
- On a project's **Knowledge** tab, filter decisions by **Active**, **Open question** or **Superseded**.
- No AI drafts for No AI, sensitive or restricted topics, nor for department topics: they keep the plain entry.
  Records count against the project's AI budget and the daily capture limit, and every entry cites its sources.

![A new topic shows the earlier decisions](../design/screenshots/topic-agenda/topic-related-desktop.png)

## Timesheet (1.66)

**Timesheet** (บันทึกงาน, in the side menu under *Mine*) records what you spent each working day on. Rows are linked to
a project, and optionally to a work item, a task or a meeting, so the project's hours sit next to its AI cost.

- **Tell the assistant.** In chat, write something like "today: standup 30 min, fixing the login bug 3 hours". The
  assistant saves it at once and shows a card with the rows; **Undo** removes them (within a day) and **Edit** opens
  the day. When it is not sure what a piece belongs to, it asks one question with choices. It never logs time on
  work you cannot see, never on projects where AI is turned off, and never on meetings with a topic of such a project
  (log those on the page instead). **Undo** removes only the rows of that reply, and not a row you changed by hand since.
- **The page.** *Week* shows a row per piece of work and a cell per day; click a day to open it. *Day* lists the rows
  with **Edit** and **Delete**, and **Suggested by Yoda**: the meetings you attended, the tasks you moved, your runner
  runs, merge requests and discussions. Meetings come with their length; type the hours for the rest and press **Add**,
  or **Not this** to hide one. *Month* sums your hours by project, type and day. **Copy last week** fills the empty
  days of this week with last week's rows.
- **Hours** may be typed as `1.5`, `1:30` or `90m`; they are kept in steps of 5 minutes, and a day holds at most
  16 hours. You can log today and past days inside the edit window (35 days unless an admin changed it).
- **Private note.** Each row can carry a note only you can read; nobody else, admins included, sees it or gets it in
  an export.
- **Export** gives your rows as Excel (`.xlsx`, a rows sheet and a summary sheet) or CSV.
- **Who sees it.** A project's PM sees its rows, a stream lead sees the rows on the stream's items, and admins see
  everyone's (a PM role in the shared space opens no one's rows). Each time someone else views or exports your rows,
  or an admin changes one for you, it is listed at the bottom of your timesheet. A project's monthly totals and a work
  item's time spent are sums and are not listed. A meeting's title shows only to people who were in that meeting.
- **Reminders.** If you logged nothing on a working day, Yoda reminds you in the evening (17:30 by default) with what
  it would suggest, and sends a weekly summary on Friday afternoon. Change the time and days, or turn them off, in
  **Notification settings → Timesheet reminders**; choose the channels in the *Timesheet reminders* row of the grid.

PMs, stream leads and admins also get **Team timesheet** (the button on the page): filter by dates, project, stream,
person and type, see hours as person × project, project × type or week × person, and export. A project's PM sees a
**Time** tab on the project (people's hours next to the AI cost and runner minutes for a month), and a work item's
side panel shows the time spent on it to its owner and the PM.

## Meetings and the calendar (1.68)

**Meetings** (การประชุม, formerly *Meeting agendas*) are now real meetings with a time range, and **Calendar**
(ปฏิทิน, in the side menu under *Mine*) shows them next to the other dates of your work.

- **Book a meeting.** **New meeting** on the Meetings page, or click a day on the calendar. Set the day, the start
  and end (Thailand time), a project (or none, for a department meeting), the place and an online link (`https://`),
  a description, the attendees (**Project team** adds the project's members) and optional attendees, and up to three
  reminders. If an attendee has another meeting at that time, the dialog says so before you book; you can still book.
- **Private.** Tick *Private meeting* and only its attendees, its organiser and admins see it; others see only that
  they are busy. The assistant never reads the title of a meeting of a project with AI turned off.
- **Invitations.** Attendees get an email with an invitation (`.ics`) that Outlook and Google Calendar add to the
  calendar; a new time or place sends an update, and cancelling sends a cancellation. **Download .ics** in the
  meeting's ⋯ menu adds it by hand.
- **Answer.** On the meeting's page, answer **Going**, **Maybe** or **Not going**, with a note if you like. The chair
  is told when someone will not come. When the time changes, everyone is asked again.
- **The meeting's page** has tabs: *Details* (time, place, online link, chair, people and their answers), *Agenda*
  (the topics, as before), *Slides*, *Minutes* (an overall summary and other points; saving it marks the meeting
  held) and *Outcomes*. The organiser, the chair, the project's PMs and admins can edit or **Cancel meeting**;
  cancelling sends the topics back to wait for a meeting. A topic's own minutes are written by its raiser, a PM of
  its project, an admin or (since 1.69) the meeting's chair, in the *Minutes* tab; its outcome only by the first three. If you are neither invited nor on the meeting's project, you see only its
  title, time and attendees.
- **The calendar** has *Week*, *Month* and *List* views of your meetings, the target dates of your work items (yours,
  or with a task of yours), release train departures and cutoffs, upcoming releases and your follow-up actions. A project's
  **Calendar** tab shows the same for the project.
- **Ask the assistant.** In chat, "book a meeting with Somchai and Nok on Thursday 2pm about the login bug": the
  assistant finds the people, checks their time and shows a card; **Book it** books it as shown, **Edit first** opens
  the dialog. It can also tell you what is on your calendar and prepare your answer to an invitation: the answer is sent
  when you tap **Confirm** on its card.
- **Reminders.** Each meeting reminds its attendees before it starts (15 minutes unless changed). In
  **Notification settings → Meetings** you can also get a summary of the day's meetings every morning; choose the
  channels in the *Meetings* row of the grid. The chair is reminded the afternoon before to finish the agenda, and
  after the meeting to record the minutes.

## Planning: recurring meetings, free time, away days and calendar links (1.69)

- **Recurring meetings.** In the booking dialog choose *Repeat*: every working day, every week (pick the days),
  every 2 weeks or every month (the same weekday of the month as the first meeting, for example the 2nd Tuesday). It
  ends on a date, after a number of meetings, or never; public holidays are skipped unless you untick *Skip public
  holidays*. Attendees get one invitation for the whole series, and each meeting has its own page, topics and minutes.
  Yoda keeps the next 12 weeks of meetings on the calendar and adds more every night.
- **This one or the ones after.** Editing a meeting of a series asks *This meeting only* or *This and following
  meetings*; the second changes every later meeting (time, place, people) and sends one update. Cancel and your answer
  work the same way (*Use this answer for the following meetings of this series too*). A topic marked *Continued* on a
  meeting of a series goes on the series' next meeting by itself.
- **Find a time.** **Find a time** in the booking dialog or on the calendar shows the earliest times when everyone
  is free within office hours (lunch and public holidays left out, away days counted): first the times that suit
  everyone, then those that miss only optional people, named. It reads only the calendar in Yoda, not other apps.
  The assistant does the same ("when are Somchai and Nok both free next week?").
- **Away.** **Away** on the calendar keeps the days you will not be in: all day, a morning or an afternoon, with a
  kind (leave, training, off-site, other) and a note. It is for planning only, not a leave request: nobody approves
  it. Others see only *Away* (admins also see the kind); finding a time and the conflict warning count it, and there is
  no timesheet reminder on a day you are away all day or on a public holiday. Tell the assistant "I'm on leave
  tomorrow" and it records it and says exactly what it saved.
- **Holidays** are shaded on the calendar with their name, and a meeting booked on one says so.
- **Your calendar in other apps.** **Notification settings → My calendar in other apps** makes a secret link to add in
  Google Calendar, Outlook or Apple Calendar (*add calendar from URL*): your meetings (not those you declined), due
  dates and away days, or a project's calendar if you are on the project, for the last month and the next six. *Show
  only "busy"* hides titles. The link is shown once; anyone who has it sees what it shows, so revoke it if it leaks.
  It stops working by itself when you leave staff or the project. Other apps refresh it every hour or so.
- **The chair writes the minutes.** The chair of a meeting can write each topic's minutes on the meeting's *Minutes*
  tab, even for a topic they do not manage; the outcome stays with the topic's managers, and so does starting the
  AI's follow-ups (suggested actions and the decision record), which only a manager's minutes or outcome start.

## Personal entries and the assistant (1.71)

Your calendar also keeps your own appointments (นัดหมายส่วนตัว): a dentist, a school pick-up, a day off-site.

- **Add one.** On **Calendar**, press **Personal entry**, or click a day and choose it. Give a title, a time (or *All
  day*, over one or more days), and optionally a place or an online link (https), notes, a repeat (daily, weekly on
  chosen days, or monthly on the same date, every 1–12, until a date or a number of times) and up to three reminders
  (5 minutes to 1 day before; all-day entries count from 08:00). Reminders arrive like other notifications: on the web
  always, and by LINE or Telegram if you linked them (**Notification settings → Personal entry reminders**).
- **Private by default.** Only you see an entry. Colleagues looking for a time with you, and the meeting conflict
  warning, see only *Busy*. Tick *Let colleagues see the title* to show its title there. Admins get no extra access.
  An all-day entry is not busy unless you tick *Counts as busy*; a timed one is.
- **On the calendar.** Personal entries have their own colour (dark blue) beside meetings, work, releases and away
  days. The legend above the calendar names each colour; click a colour to hide or show that group. Your choice is
  remembered in this browser. Click an entry to change or delete it. For a repeating entry, choose *This day only*,
  *This and later ones* or *Every time*. Deleting *Every time* removes the whole repeat, including parts you split
  off and days you changed on their own. *History* lists every change to the entry, whether you made it on the web or
  through the assistant. Only you see the history.
- **Limits.** An entry starts within the past year and the next five years. You can keep up to 1,000 entries (a
  repeat counts once), and a repeat up to 200 days changed or removed on their own.
- **Booking meetings.** *Find a time* and the conflict warning in the meeting dialog count your busy personal entries,
  so a meeting is not suggested over your dentist.
- **The assistant.** In your own chat (not in project chats), the assistant can:
  - **add** an entry: "พรุ่งนี้บ่ายสองนัดหมอฟัน";
  - **answer free time**: "สัปดาห์หน้าว่างวันไหนบ้าง";
  - **move** an entry: "เลื่อนนัดวันศุกร์ไปเป็นสี่โมง";
  - **cancel** an entry: "ยกเลิกนัดหมอฟัน";
  - **summarise** your day or week.

  It works out Thai dates and times ("บ่ายสอง", "สองทุ่ม", "วันศุกร์หน้า", "15 ม.ค.") in Bangkok time. When something
  is unclear, it asks one question at a time: "สองโมง" could be 08:00 or 14:00, and "นัดวันศุกร์" could match two
  entries. Nothing changes until you press **Confirm** on the card it shows. *Edit first* opens the entry form, and a
  card is applied only once. On LINE or Telegram, the card is a message with a confirm button.
  Your entries reach the AI only in your own chat, never in project knowledge.
- **Other calendar apps.** A *My calendar* link (**Notification settings → My calendar in other apps**) can include
  your personal entries if you tick *Include my personal entries*. Older links are unchanged. *Show only "busy"* still
  hides every title.

## Project bots (1.72)

A project can have its own assistant, the **project bot**: the AI secretary working in that one project only.
Members ask it about the project's work, meetings, timesheet, calendar and knowledge, or send it a new request,
without naming the project. It answers on the web, in LINE and Telegram groups and, optionally, through the
project's own LINE Official Account or Telegram bot.

![The project bot tab: status, settings, LINE groups and the project's LINE OA](../images/project-bot-settings-desktop.webp)

- **Setting it up** (the project's PM or an admin): project page → **Project bot** tab. Switch it on, give it a
  display name (empty: the project's name), an avatar (PNG, JPEG or WebP up to 256 KB; empty: the name's first
  letter) and a greeting, and choose where it answers: the web chat, LINE groups through the Yoda account, the
  project's own LINE OA, Telegram groups through the Yoda bot, and the project's own Telegram bot. Every change is in the project's timeline and the change log.
- **Who can talk to it**: the project's members (and admins), signed in as themselves. It acts with each
  person's own rights, never more, and follows the project's AI rules: *do not send to AI*, the AI budget, the
  web search policy and what is marked confidential. It does not answer for other projects; asked about one, it
  points to that project's bot or to the main Yoda assistant. Its timesheet and meeting tools are held to the
  project too: it reads and logs only this project's time, meetings and members.
- **In a group** everyone in the group reads the answer, and not all of them may be project staff. So there the bot
  answers general questions only: it has no tools, shows no project details, names or confidential items, never
  anyone's timesheet, calendar or tasks, and proposes nothing in anyone's name; it sees only what was just asked in
  the group, never your private chat with it (your group questions have a conversation of their own, which the web
  chat does not list). Ask it 1:1 (on the web or its own account) for the project's work.
- **On the web**: **Chat with …** on the project page, or the **Project bots** section at the top of the chat
  list. Each person has one conversation with each bot; **Start over** (or `/new` in LINE) closes it and starts
  a new one. Runners asked from here work in the project.

![Chatting with a project bot](../images/project-bot-chat-desktop.webp)

- **LINE groups** (through the main Yoda LINE account; the admin has switched on chatting from LINE): add the
  Yoda account to the group, then the PM types `/bind <project name>` in the group, or presses **One-time bind
  code** on the tab and types the code (valid 15 minutes). In the group the bot answers only messages that
  mention it (`@Yoda`) or start with *yoda* / *โยดา*, and only from members who linked their LINE to Yoda;
  others get a link prompt. Each person's questions go to their own conversation with the bot. `/unbind` in the
  group, **Unbind** on the tab, or removing the account from the group ends the binding. `/project` shows which
  project a group is bound to. A group already bound to another project is moved only by someone who manages that
  project too; otherwise its PM types `/unbind` first.
- **The project's own LINE OA** (optional): create a Messaging API channel for the project in LINE Developers; an
  **administrator** pastes its channel secret and channel access token on the tab (stored encrypted, never shown
  again; saving asks for a recent sign-in) and copies the **Webhook URL** shown there into LINE Developers. The PM
  sees the status only. Yoda checks the token with LINE. People who add the OA chat with the bot 1:1; groups the OA
  joins belong to the project. Everyone links once on the OA itself: they send their usual link code to the OA (a
  link to the main Yoda account does not count there, since whoever holds the OA's channel secret could pose as any
  LINE user to it). Only Yoda administrators should have access to the OA's channel in LINE Developers.
- **Telegram groups** (through the main Yoda Telegram bot; the admin has switched on chatting from Telegram): add
  the Yoda bot to the group, then the PM types `/bind <project name>` or the one-time bind code, as for LINE. In the
  group people type `/ask <question>` or reply to the bot's message; only members who linked Telegram to Yoda get
  answers. `/unbind`, **Unbind** on the tab, or removing the bot ends the binding.
- **The project's own Telegram bot** (optional): create a bot with **@BotFather** (`/newbot`); an **administrator**
  pastes its token on the tab (stored encrypted, never shown again; saving asks for a recent sign-in). The main Yoda
  bot's token, or a bot another project already uses, is refused: each project needs a bot of its own. Yoda checks the token and sets
  the webhook itself, with a secret only it knows; the card shows the bot's @name and whether the webhook is set
  (**Set the webhook again** after the portal's address changes; Telegram needs an HTTPS address reachable from the
  internet). People who start the bot chat with it 1:1, and groups it is added to belong to the project. A person
  linked to the main Yoda bot is recognised at once; anyone else sends their usual link code to the bot. For the bot
  to see messages that mention it in groups, turn its privacy mode off (`/setprivacy` → Disable); `/ask` always works.
  Notifications (reminders, approvals) still come from the main Yoda Telegram bot, as before.

![The project's own Telegram bot card](../images/project-bot-telegram-desktop.webp)

![The project bot on a phone](../images/project-bot-chat-mobile.webp)

## My record and my team (1.73)

When an admin has switched on the staff directory, the menu has a **บุคลากร** (staff) group.

![My record: the record, supervisor history and who accessed it](../images/hr-my-record.webp)

- **ข้อมูลของฉัน** (my record) shows your record as HR keeps it: employee ID, name, position, unit, direct
  supervisor and since when, your supervisor history, and **who accessed my data**: every time someone else
  viewed, exported or changed it. Nothing here is editable; if something is wrong, ask the directory admins named
  on the page. **ดาวน์โหลดข้อมูลของฉัน** (download my data) saves everything the directory holds about you as a file;
  **พิมพ์ / PDF** prints the page.
- **Not in the directory yet?** The page says so and names the directory admins to ask. If your organisation's sign-in
  carries your employee ID, your record is linked the next time you sign in.
- **ทีมของฉัน** (my team) appears when you are someone's direct supervisor today: their employee ID, position, unit and
  since when, read-only. A line that has ended, starts later, or was revoked gives no access. **ส่งออก CSV**
  (export) is recorded in each person's access history.

Your timesheet is not part of the directory and is never read by it.

### If you look after the directory

A *directory admin* or *directory reader* (granted under HR roles) also sees **ทะเบียนบุคลากร** (staff directory) in
the บุคลากร group: the directory, the staff awaiting enrolment, the units, and for directory admins the HR roles
and the access history. Editing, CSV import with its check-first dry run, and enrolment are described in the
[admin guide](admin.md#staff-directory-173). Use only what your work needs: every view of someone else's data is
recorded and shown to that person.


## Skills, competencies and assessment cycles (1.74)

With the staff directory on, the บุคลากร group also has **ทะเบียนทักษะ** (skill registry), **สมรรถนะและสายงาน**
(competencies and tracks) and **รอบประเมิน** (assessment cycles). They hold no personal data: they describe the
department's skills and its yearly assessment, not people.

![The skill registry as a supervisor sees it while the skill revision window is open](../images/hr-skills.webp)

- **ทะเบียนทักษะ** (skill registry) is one list for the whole department. Each skill has a code (`SK-0001`), a kind
  (hard or soft), the competencies it supports with a short reason, and what is expected at each of the four levels
  (Basic, Intermediate, Advanced, Expert) with examples of evidence. Search finds a skill by its name, an earlier
  name or its code. Staff see approved skills only.
- **Supervisors** see drafts too, and while the **skill revision** phase of a published cycle is open (the banner
  says until when) they can **add a skill**, **revise** one (a new draft revision; the approved text stays in use
  until the draft is approved) and **approve** a draft, or **cancel** one they wrote. Someone else approves your own
  draft (a directory admin may approve their own, and the history marks it). Before
  saving a new skill, Yoda lists similar skills already in the registry, so the same skill is not added twice.
- **Every change is a revision.** Nothing is overwritten: a skill's history lists every revision and every
  decision, with who and when. A change made by someone else meanwhile is refused; open the skill again.

  ![A skill with a draft revision waiting for approval](../images/hr-skill.webp)
- **Draft with AI** (when an administrator has switched HR AI on) fills in the description, the competency links
  and the four levels from the skill's name and, optionally, a career track. Only the skill name, the track and the
  catalogue's competency texts are sent; never names, employee IDs or anyone's data. The result is a draft you check
  and edit; it still needs approving. **Ask the AI to compare** does the same for the similar-skills list.
- **สมรรถนะและสายงาน** (competencies and tracks) shows the catalogue: competencies, career tracks, the approved rubric
  version and the certification policies. HR keeps it; you read it.
- **รอบประเมิน** (assessment cycles) shows each published cycle's timeline: when skill revision, supervisor planning,
  the portfolio, submission, the reviews, exams and results open and close, and which phase is open today. The
  dates also appear on your **calendar** (นัดหมายส่วนตัว), and you get a reminder when a phase that concerns you
  opens, three days before it closes, and on its last day. Supervisor phases go to supervisors, committee review to
  HR, the rest to everyone. Below the timeline is the cycle's **skill set**: the skills frozen for that cycle, and
  what is new, updated or retired since the previous cycle. The dates stay out of the calendar assistant, and out
  of a calendar link unless you tick *Include my HR cycle dates* when you make a personal one.

Supervisor plans, IDPs and certification status came in 1.75 (next section). The portfolio, committee review and
exams come in later phases.

### If you look after the catalogue

Directory admins also manage the catalogue, the registry and the cycles; directory readers see every cycle and
rubric version, drafts included, and export the catalogue. See the
[admin guide](admin.md#competencies-skills-and-cycles-174).

## My competency, team plans and IDPs (1.75)

With the staff directory on, the บุคลากร group also has **สมรรถนะของฉัน** (my competency). Supervisors plan in
**ทีมของฉัน → แผนทีม** (team plan).

- **สมรรถนะของฉัน** (my competency), for the cycle you choose:
  - your **certification**: the level and track you are certified at and its status (*current* until a date,
    *continuing*, *renewal due* after the criteria changed, *expired*, *conditional*, *waiting for verification*,
    *not certified*). Yoda works the status out from your certifications and the policy; nobody types it in. An
    unverified or expired certification does not count, so your level counts as unknown;
  - the **level expected of you** this cycle, who set it and when, and the skills your supervisor chose for each
    competency that level needs. It shows once your supervisor's plan is approved;
  - your **IDP** (แผนพัฒนารายบุคคล): the plan your supervisor wrote for you, once the plan is approved (not before:
    until then it is their draft). You can then send a comment back; your supervisor is notified;
  - **my own goal**: the track and level you aim for, with a note. It is yours alone: your supervisor reads it when
    planning and never changes it;
  - your certification and exam history.

  *Export my data* on ข้อมูลของฉัน includes all of it.

**If you supervise a team**, open **ทีมของฉัน → แผนทีม** while the cycle's *supervisor planning* phase is open (the
dates show on the plan):

1. **Set level** for each person: the track and the level you expect this cycle. Their certified level and their
   own goal are shown next to it. Every change is a new version; earlier ones stay.
2. **Skills per competency** lists what the expected levels need under the cycle's rubric. **Choose** at least two
   approved skills for each (HR may set another minimum). The **basket** holds further approved skills the team may
   use.
3. **IDP**: write each person's development plan. **Draft with AI** (when HR AI is on) proposes one from the track,
   the levels and the chosen skills; no name or employee ID is sent. The draft never replaces your text: **Use this
   draft** copies it in for you to edit. If you change the person's level while the AI writes, its answer is
   dropped; ask again.
4. **Submit for approval** once nothing is missing (the plan lists what is). A directory admin approves it (it
   locks and your people see it), or returns it with a reason. To change a locked plan, ask HR to reopen one
   person, or to reset the plan to draft.

Outside the window the plan is read-only.

### If you look after plans and certifications

Directory readers see **แผนทีม** (team plans) in the บุคลากร group: every supervisor's plan for a cycle. Opening one
is recorded in each member's access history. Directory admins approve, return, reset and reopen plans, record and
verify certifications, and run the cut-over import: see the [admin guide](admin.md#planning-idps-and-certification-175).

## My portfolio and evidence (1.76)

With the staff directory on, the บุคลากร group also has **แฟ้มผลงานของฉัน** (my portfolio). Supervisors and directory
readers also get **แฟ้มผลงานของทีม** (team portfolios).

- **Open your portfolio** for the cycle: the track and level come from the level your supervisor's approved plan
  expects (or your own goal); you may choose another. Choosing another track or level later closes the current
  portfolio (it is kept) and opens an empty one.
- The **countdown** shows the days left until the cycle's *portfolio* phase closes. After that day nothing can be
  added, changed or removed.
- The **checklist** lists the criteria the cycle's rubric version sets for each competency at the level required,
  how many pieces of evidence each has against how many it needs, and whether the competency reaches the rubric's
  threshold. Criteria the committee checks itself are marked. The skills of your supervisor's plan are listed
  too. **What is missing** sums it up in plain words. This is a checklist, not a score: the committee decides.
- **Add a file**: PDF, Word (.docx), text, Markdown, PNG or JPEG, up to 25 MB, with a title, the date of the work,
  your part and what it shows. Files are kept apart from project files: only you, your supervisor today and the
  directory readers can open them. Tick **Do not send this file to AI** to keep one away from the AI.
- **Add from Yoda** links your own work: work items you own that are done, merged merge requests of them, knowledge
  and decisions you created that were confirmed. It is a link, not a copy. An item of a "do not send to AI" project
  is linked but never sent to the AI.
- **Link** each piece of evidence to the criteria and skills it supports. One document linked twice to a criterion
  counts once.
- **Stale** evidence is shown but not counted: older than the policy allows before the cut-off, or past the *counts
  until* date you set.
- **Ask AI to read it** (when HR AI is on, and neither the file, the portfolio nor its project is marked do not
  send to AI): the self-hosted model reads the document page by page, with your name and employee ID taken out,
  and suggests criteria or skills with the page and a quote. Nothing is linked until you press **Link** on a
  suggestion. The AI gives no score. Pictures and scans have no text to read. If a document contains text written
  like instructions to an AI, the AI treats it as data and the reading is flagged.
- **Do not send this portfolio to AI** (top right) stops AI reading for the whole portfolio.
- **Remove** takes a piece of evidence out of the checklist; the record is kept.

*Export my data* on ข้อมูลของฉัน includes your portfolios and evidence (without the files).

**If you supervise a team** or read the directory, **แฟ้มผลงานของทีม** lists each person's portfolio for the cycle
(your team today, or everyone), with the evidence and criteria counts. Open one to read it; you change nothing.
A directory reader's opening is recorded in the person's access history.

## Assessment, exams and results (1.77)

The last part of บุคลากรและสมรรถนะ: submitting the portfolio, the reviews, the exams and the published results. What
counts and how much (the rubric bands, the exam weights, the pass totals, the step-down and mandatory-sitting rules)
is data that HR sets per cycle, not something Yoda decides. Yoda never scores with AI and nobody takes an exam in
Yoda: exams are sat in person and the committee enters the scores afterwards.

**My assessment** (on แฟ้มผลงานของฉัน, below the portfolio):

- **Submit my portfolio** freezes it as it is now: the submitted snapshot is what everyone reviews, even if the
  evidence files change later. It goes to your supervisor. You can **Withdraw** it until they decide; the portfolio
  opens again and you submit it again before the last day.
- **Submit by** shows the last day (the cycle's *submission* phase, else the portfolio cut-off). A portfolio still
  open after that day is submitted for you as it stands at 00:20 the next morning (Bangkok time), marked *submitted
  at the cut-off*. A withdrawn portfolio is not.
- If your supervisor **returns** it, the reason is shown and the portfolio opens again until the supervisor review
  closes (or for 14 days when the cycle sets no such phase). Change it and submit again; if you do not, it is
  submitted for you as it stands when that window ends.
- **Must sit this cycle** shows when a rollover put you on the mandatory list (see below).
- While the committee reviews it, your application shows **In review**: the document decision is not shown to you or
  your supervisor until the result is published. Once you are given an exam session you see your **exam** group, its
  session (date, time and place) and the components it is scored on. The results appear when they are published, with the meeting that approved them.

**พิจารณาใบสมัคร** (reviews) lists the applications you may review:

- **My team** (supervisors): approve, or **Return for changes** with a reason.
- **Committee** (committee members, only for the track groups they sit on, and only once the supervisor approved):
  the snapshot, the evidence and the
  **scorer**. The scorer applies the cycle's rubric to the submitted evidence: one document counts once per
  criterion, every criterion of the level is in the denominator (a missing one counts as zero), and a total is
  never rounded across a threshold. Criteria marked for the committee need a **manual score** with a reason
  before the documents can pass. The committee then decides **Documents pass** or **Documents do not pass**; it
  may differ from the scorer, with a reason.
- **All** (HR readers): every application, read only.
- Nobody reviews, scores, examines or publishes their own application: the buttons are not there and the server
  refuses. A committee or HR reader's opening is recorded in the person's access history.

**การสอบ** (exams), for HR admins and the committee: each exam group (a track group and a mode: computer, oral or
pitching) has published rules (components, maximum, weight, optional minimum per component; weights total exactly
100; a pass total per target level) and sessions. The committee enters scores for the candidates as drafts, which
only the committee and HR admins see, then **Finalize**: the total is computed from the published rules (shown cut
to two decimals, never rounded up) and does not change after. A candidate who did not sit is marked **absent**.

**ผลการประเมิน** (results), for HR readers: results ready to publish and the publications of the cycle. HR admins
publish them citing the committee meeting that approved them (it must have started and not be cancelled). A
published result never changes: a **Correction** is a new publication with a reason, and the outcome is worked out
again from the rules. A pass becomes a certification another HR admin verifies (the four-eyes rule of 1.75). When
every application is published, an HR admin runs the **rollover** to the next cycle: a pass is certified, a level
held without a new result is carried forward, and a fail keeps the level or steps it down one (from level 2 up)
when the policy says so; the policy can also put people on the mandatory list for the next cycle.

**รายงานสมรรถนะ** (skill reports), for supervisors (their team), the committee (their groups) and HR readers
(everyone): how many people reach the level their track expects, per track and level. Counts below five are hidden
except from HR admins. HR readers also see the **compensation eligibility** list: who qualifies and why, with no
amounts (those are decided outside Yoda). Opening or exporting it is recorded.

## Overall status

**Overall status** shows the health of every project you can see: work in progress, overdue items, open
discussions and this month's AI spend against each project's budget.

![Overall status of every project](../images/staff-status.webp)

Each card is marked *On track*, *At risk* or *Blocked*, with the reasons (overdue work, items with no activity for
five days or more, urgent discussions open for three days or more). The chips at the bottom of a card count work items per step.

## Notification settings

Every notification shows on the bell in the portal. To also get them by email, LINE or Telegram, open the bell
menu → **Notification settings**.

![Notification settings: channels and kinds](../images/staff-notification-settings.webp)

- **Channels**: email goes to the address on your account. For LINE or Telegram press **Link account** and follow
  the steps (add Yoda's LINE Official Account and send it the code, or open the Telegram bot and press Start).
  **Unlink** stops the channel.
- **Where to get each kind of notification**: tick a channel for each kind (task assigned, proposal awaiting
  confirmation, request updates, work item stuck, AI secretary messages, AI budget alerts, discussions).
- A channel shows only once an admin has turned it on.

## Test environments

A project can have one shared **test environment**: the address where its CI deploys builds for testers. Yoda
does not deploy anything. It reads what the project's GitLab environments or GitHub deployments report.

- A PM sets it on the project's **App URLs** tab under **Test environment**. A production address is
  refused.
- Software change and Bug fix items start testing with a **Ready on the test environment** task (DEV). Yoda
  completes it by itself once the deployment at that address contains every merged change of the work item.
  If the project has no test environment, it is skipped at once. A DEV may also complete it by hand, for
  example when the change was tested elsewhere.
- The work item and its testing tasks show a **Test environment** panel with the address, an **Open the test
  site** button, the state (*Not deployed yet*, *Ready to test*, *Not tracked*, *Unconfirmed*), the
  deployed commit per repository, the pipeline, and the defects found while testing.
- The tester assigned to **Verify** is notified with the test address.
- In Yoda Tester, a report from the test site offers **Testing work item** (the items on test) and **Blocks the
  release**.
- **Approve release** is refused while a defect found on that item is still open and is blocker or critical, or
  was marked as blocking the release. Close or cancel it first, or ask for changes.

## Infrastructure

A project's **Infrastructure** tab (โครงสร้างพื้นฐาน) shows what it runs on, by environment (production, test,
preview, …), each machine with what runs on it underneath. Chips flag what needs a look: **ค่าจริงไม่ตรงกับที่กำหนด**
(drifted: what runs differs from what is recorded), **ไม่พบในระบบ** (missing), **ไม่มีที่มา** (found by a collector,
nobody adopted it), **อาจล้าสมัย** (hand-entered and not confirmed for a while), **ใบรับรองหมดอายุใน N วัน**,
**มีข้อมูลผู้ป่วย** and **ไม่ส่งให้ AI**. **Needs attention** shows only those. From 1.126.0, taking the
**มีข้อมูลผู้ป่วย** mark off an asset asks for a reason and a recent sign-in, and every admin is told.

- **Add** (PMs and DEVs) records a machine, database, service, certificate, … with its facts (`ip`, `ramGb`,
  `version`, …), owners and secret **references**: where a secret is kept (`kv/appt/test/db`), never the password
  or token itself, which Yoda refuses. **Import** takes a CSV (`kind,name,environment` then any facts) or JSON list.
- An asset's page shows its facts, owners, connections (**ความเชื่อมโยง**: what it relies on, what relies on it, and
  the projects a failure would reach) and history. **ข้อมูลยังถูกต้อง** (*Details still correct*, since
  1.122.1) records that you checked the details on the page and they are still right: your name, the date and when to check
  again show there. It does not test the server. It is the blue button only when a check is due. **แก้ไขข้อมูล**
  edits the record (an imported asset only in Yoda's own fields: change its facts at the source); **สำรวจใหม่** asks
  its source to collect again; **ปลดระวาง** retires it.
- **Finding a retired asset** (since 1.122.1): on the **Infrastructure** page, or a project's Infrastructure tab, set
  **Show** (แสดง) to **Retired** (ปลดระวางแล้ว). Only retired assets are listed, each with when it was retired. Open one to
  restore it or delete it for good. You see those of your projects; one without a project is for admins.
- **Holds patient data** keeps its name and location from the AI (it sees an alias, no title or notes); **Do not send to AI** hides it from the AI entirely. The
  project's **Settings → AI & budget** tab can send the AI a summary only (aliases, no addresses).
- The assistant answers questions like "ระบบทดสอบรันอยู่เครื่องไหน" or "ใบรับรองใดใกล้หมดอายุ" from the same data.
- **Add server** (Infrastructure, admins and infra operators, since 1.115.0) adds a server for operations over SSH in
  four steps: where it is (address, port, the owning project, production or not, patient data); its host key, which
  you **Trust** (on production and patient-data servers only after ticking that you compared it on the server's
  console: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`); then either an existing account's password, sealed
  in your browser for this server only and used once by a runner to create the `yoda-ops` login (prefer a temporary
  account), or a snippet you run as root yourself; and a first fact run. Choose **full sudo** for servers Yoda may
  upgrade, **no sudo** for read-only facts. A `yoda-ops` already on the server that Yoda did not create stops the
  setup: remove or rename it first (one Yoda created before is used again). The account you enter cannot be `yoda-ops`
  itself. A server that already has a login switches to `yoda-ops` only when you tick **Replace**. A `yoda-ops` Yoda
  created is used again only while it still has no password (since 1.116.0).
- **Why a server's disk is full** (since 1.127.0): on the server's page open **Server access** (การเข้าถึงเซิร์ฟเวอร์) → **Disks**
  (ดิสก์) and press **Look now** (ตรวจดูตอนนี้). Yoda lists what takes the space, largest first and nothing counted twice: folders, Docker images,
  volumes and build cache, logs, downloaded packages and old kernels. It only reads, needs no approval, and can take up
  to 3 minutes; when a slow disk uses that up, the page says the list is not complete. Sizes of Docker volumes are shown
  because they hold data, not because they can be removed. A server that holds patient data shows only standard system folders
  and totals. You can also ask the assistant "why is this server's disk full?". When the page asks you to update the
  infra runner, an admin does that first.
- **Ask the AI about a server** (since 1.127.0, when an admin turned it on): **Server access** → **Ask the AI** (ถาม AI). Write
  what you want to know, such as "why is this disk full?", and press **Start looking** (เริ่มดู). The AI reads the server step by step, changes
  nothing, and explains the cause. Each point links to the step that showed it; open the step and check before you act.
  - **What it reads goes to the AI provider** named on the card. Without a tick it sees the logs of a few system services only, and no names of apps, homes and data disks. Tick the logs of containers and apps, or those names, only when the question needs them.
  - The first time, someone who manages the server answers whether it holds patient data. A server that does, or that runs something marked so, is never looked at. If you are not sure, answer **Yes, or it might**. Do not write a patient's number in the question: Yoda refuses it.
  - **Stop** (หยุด) ends it at once, on the server too. It ends by itself after 30 steps or 20 minutes.
  - You need DEV, OPS or PM on a project that owns the server; on production and shared servers OPS, an infra operator or an admin.
    On those servers only they, and the person who asked, can read what a look found.
  - Did a password or a person's data show up in an output? Change the password first, then press **Delete what was read** (ลบสิ่งที่อ่านมา) and tell an admin.
  - Do not rely on it for a server that may have been broken into: such a server can show anything.
- **A cleanup plan from the AI** (since 1.128.0, when an admin turned it on): when a look has ended, press **Write a plan** (ให้ AI เขียนแผน) on its page within 4 hours. You may add a wish, such as "keep the last three images of the web app".
  A few minutes later the plan opens for approval like any other server plan. Nothing changes before that.
  - **Read the list, not the story.** At the top Yoda says how many things go, how much space comes back and which steps cannot be undone. Under each step are the items by name and size. The words marked **AI** are the AI's, and they can be wrong.
  - **A command the AI wrote** cannot be tried first. Yoda cannot know what it does, and it could remove logs or data. Approve it only when you do. Such a plan holds for 4 hours.
  - Right before an item goes, Yoda checks it again. One that changed or is in use stays, and the run says why. The run also shows how much space really came back.
  - **A folder that was moved aside** still takes its space. Check for some days that nothing misses it, then open the server's page and press **Delete for good** (ลบถาวร) or **Put back** (ย้ายกลับ).
  - **"Not certain"** beside such a folder means that a removal broke off. **Delete what is left** (ลบส่วนที่เหลือ) makes a plan that shows what is still there.
  - The approve button opens when a second AI has compared each step with its description, usually within seconds and after 5 minutes at the latest. Read its doubts first.
  - Is a log large because something writes errors all day? Fix that first. Deleting the log only hides it.
- **A second SSH runner in a site** (since 1.116.0, for whoever installs runners): pair it with a code an admin made
  for that site, and when its installer asks "Does this site already have SSH runners?", paste the invite printed by
  `sudo yoda-runner-infra ssh invite` on a runner already there (one use, 30 minutes). The runners then trust each
  other by themselves; Yoda only passes the messages on and cannot add a runner of its own. The Vault page shows a
  runner that does not trust the others yet.

### Asking for a change to a server or another asset

Press **ขอเปลี่ยนแปลง** on an asset's page (also in its empty **ประวัติการเปลี่ยนแปลง** tab) or on the project's
Infrastructure tab, and say in plain words what you need. Since 1.125.0 this works in every environment, and the dialog
shows only the ways these assets have:

- **On the server, through SSH (yoda-ops)**: to look into a server or work on it. Your words go to your own chat, which
  opens. The assistant answers, or proposes a plan of steps; nothing changes on the server before that plan is approved.
  It reads the system, packages, services, containers and the use of each file system without approval. It cannot see yet
  which folders fill a disk.
- **Through the control panel**: for services a control panel runs, on test-like hosts with synthetic data only.
- **As code (merge request)**: for what is configured in a repository.

A way that cannot be used yet is off, with the reason and a link to where it is set up. Under the way you choose, the
dialog says who approves, who can do so now, what is missing, and the next maintenance window. The first change Yoda
makes on a server needs two other people in every environment. If too few people could approve, the plan's page says who
could. Since 1.126.0 an install with one admin can let that admin approve a server plan they asked for, alone (a setting
only an admin can turn on, never for servers with patient data, for formatting a disk, or for archive storage on production); such a plan and its run are
marked **อนุมัติคนเดียว** (approved alone) with the reason. The button is there for people who may edit the asset; if
it is missing, the change history tab says why.

### Changing test, preview and dev environments

DEVs and PMs can have the AI plan a change as code or through a control panel to a **test, preview or dev**
environment, or to **production** as code (below).

1. Say what should change, pick the environment and the assets the plan may touch, and how: **ผ่านโค้ด (merge
   request)** (the AI changes files in a repository and opens an MR; the pipeline applies it after you approve and
   merge) or **ผ่านแผงควบคุม** (the infra runner applies it through the control panel, test-like hosts with
   synthetic data only).
2. The AI plans it and a dry run checks it. The plan card (**แผนการเปลี่ยนแปลง**) shows the goal, **สิ่งที่จะเปลี่ยน**
   (each value from → to), what it affects, the expected downtime, the dry run result and how to roll back.
3. A DEV or PM of the project (on test, also an owner of an affected asset) presses **อนุมัติ**, **ขอแก้ไข** (the AI
   plans again with your note) or **ไม่อนุมัติ**. An asset with patient data also needs its owner. A plan is good for
   24 hours, and approving a plan that changed since you opened it is refused: reload and check again.
4. Nothing changes before that approval. Then the pipeline (after you merge the MR) or the infra runner applies
   it, and Yoda checks the result. If applying or checking fails, it rolls back on its own and tells you (as code,
   it prepares a revert MR for you to approve). Merge exactly the commit you approved: a merge before approval or
   with other commits is recorded and reported. An MR may only change the files the admin allowed for that
   environment.

**Production** (ระบบใช้งานจริง) is never changed through a control panel. As code, it goes more carefully:

- Write **why it is needed**. If it cannot wait for the change window the admin set (for example weekdays 07:00–17:00),
  a PM (or an admin) ticks **เร่งด่วน** and says why.
- **Two other people** approve: the project's PM and an owner of each affected asset (or an admin; an asset with
  patient data needs its own owner). You cannot approve your own request, nor one you asked to revise
  (**ขอแก้ไข** keeps the original requester; urgency is set again). The red card lists who is still needed.
- Before approving, each approver ticks that they checked what it affects, the downtime and how to roll it back.
  **อนุมัติ** works only inside the change window unless the change is urgent.
- After approval, merge the MR in GitLab/GitHub during the window. The production pipeline asks for its own
  protected approval there; Yoda does not approve production MRs in the code host. An MR merged before full approval,
  with other commits or outside the window is marked **merge โดยไม่ผ่านการอนุมัติ** and a PM or an admin reviews it.

One change at a time per environment. The **ประวัติการเปลี่ยนแปลง** tab of an asset and the project's change list
keep every change, a server's tab its server plans and runs too; **บันทึกการแก้ไขฉุกเฉิน** records a fix someone made directly, outside Yoda; a PM or an admin (not the person who
recorded it) then reviews it with **ตรวจทาน** on its card.

## Reporting a defect with Yoda Tester

Yoda Tester is a browser extension (Chrome or Edge) for reporting a problem in a system you test. **Yoda Tester** in
the side menu has **Install Yoda Tester**: it opens the extension in the Chrome Web Store (or Edge Add-ons), where
you press **Add**. If your Yoda has no store link yet, the page shows the zip and the install steps instead, and IT may
also install it for you.

![The Yoda Tester page: install, connect, privacy](../images/staff-tester.webp)

1. Open the extension, paste the Yoda address shown on that page and press **Connect**. Approve on the page
   that opens, only if you just pressed Connect yourself.
2. On the page with the problem, open the extension, take a screenshot (or a short video), and mark it up:
   arrows and boxes, and **mosaic, blur or redact** anything that must not be seen. Nothing is hidden
   automatically.
3. Fill in the title, severity, steps, expected and actual result, check the project, confirm the privacy
   question and send. The report becomes a work item in the project's Triage step, with you as the requester:
   you retest it once it is fixed.

Since 1.30.0 AI may read a report's screenshots, video and logs (logs are redacted first: query, fragment and cookie
values, session ids, tokens, passwords, Thai ID and HN numbers), except for a report from a production site (your
tick, or a page Yoda knows is production), whose files are marked "do not send to AI" for you. Use mock data when you
test: names of patients cannot be detected. You (or the PM) can mark a file "do not send to AI" at any time; a
production-site report's files cannot be cleared. If you tick that the
text may contain patient data, the title, the text and the report's files are kept from AI; notifications by email, LINE or Telegram still show the real title. Your
connected browsers are under your name → **Connected browsers**, where you can disconnect one.

**Video.** **Record** captures the tab, without sound, for up to 30 seconds; press **Stop and report** in the
extension, or it stops by itself. In the editor, drag a box over anything to hide and set when it shows on the
timeline, then press **Apply mosaic** before sending: a video with boxes not yet applied cannot be sent. If the
mosaic cannot be applied, send without the video or use a still frame instead.

Since 1.35.0 the editor can also **Trim** the clip (two handles on a timeline; playback stays inside them) and
**Crop** it (pick the Crop tool, drag the area to keep; Tab to it and use the arrow keys to move it, Shift + arrows to
resize). The panel shows the result's length, frame size and about how big it is; **Apply edits** burns trim, crop
and mosaic in together, and a video with edits not applied cannot be sent. If **Record** fails, the popup now says
why: for example Chrome needs the toolbar icon clicked again on this page (the first time after allowing tab
recording, or after the page moved to another site). Where it shows **Site … is not allowed yet**, press **Allow this
site**: a recording that the page redirects there (a login page, say) then keeps going instead of being discarded.

**Several screenshots and videos (since 1.38.0).** One report can hold up to 20 screenshots and videos (plus the
console and network logs). In the editor, **Add screenshot/video** asks what to add (screenshot, region, full page,
a new video, or the last 30–60 seconds) and takes you back to the page; keep the editor open, go to any tab or page,
and open the extension: it offers **Add to the open report**, already picked, with the button you chose highlighted.
The capture joins the report and the editor comes back. The strip at the top shows every capture in order: click one
to mark it up (images) or trim, crop and mosaic it (videos); drag it, or press Alt + Left/Right, to move it; its
**⋮** menu moves or removes it (**Undo** brings it back). Each capture records its page and time and has an optional
**caption**, which goes into the report in order. Before sending, each capture has its own tick, and the check shows
how much space the report takes out of the limit; a large screenshot is sent as WebP or JPEG to fit, and says so.
In Yoda the work item shows the captures as a numbered gallery with their captions; a standalone report's
`report.md` lists them in the same order.

![The editor with two captures, captions and the strip; the popup adding to the open report](../images/tester-captures.webp)
![The editor with two captures, captions and the strip; the popup adding to the open report](../images/tester-popup-add.webp)

**Which project.** The extension picks the project from the page's address: from the application URLs and
GitLab environments of your projects in Yoda, or from rules you add yourself in the extension's settings
(**URL mapping**, with a tester that shows which rule wins and why). You can always change the project before
sending. On a page Yoda marks as **production**, the extension says so, offers no video, and leaves the logs
off unless you turn them on.

### Without Yoda (standalone mode)

Since 1.35.0 Yoda Tester also works with no Yoda and no network, for example when you test offline or for a team
that reports in GitLab or LINE. In the popup choose **Use without connecting to Yoda** (or pick it in **Report to**
when a Yoda is connected). Every capture works the same: screenshot, full page, video, the replay buffer, console
and network logs, and arrows, blur, mosaic and redact.

1. Capture, mark up, and fill in the report as usual. There is no project to pick. Tick that the data is mock data
   (or that anything real is hidden) and press **Save report**.
2. The report is kept in this browser under **Saved reports** (in the popup and in the extension's settings) until
   you delete it. Logs are saved already redacted, the same way as for AI in Yoda. Nothing leaves the browser until
   you export, share or send it.
3. Open a saved report: it shows what is included. Untick any file to leave it out, or use **Edit images** to add
   more mosaic. Then:
   - **Download .zip**: `report.md` (GitLab markdown), `report.json` and the files.
   - **GitLab**: **Copy as GitLab issue**, or **Open new issue** in the project you set in the settings (title and
     description filled in; drag the files from the zip into the issue). Optionally, with a personal access token
     (scope `api`) that you save in the settings, **Create issue with token** uploads the files and creates the issue
     directly. The token stays in this browser only; no token is set by default.
   - **LINE**: **Copy text for LINE** (a short Thai summary), **Share to LINE** (LINE's share link carries text
     only), **Save images** to attach them in LINE, and **Share files** where the browser can share files directly.
     LINE Notify no longer exists and is not used.
4. When the extension is connected to a Yoda again, **Send to Yoda as a defect** (the project comes from the URL
   rules for the page), or tick several in the list and send them together: each goes to the Yoda and project its
   own page maps to, and one whose page maps to none is skipped (send it on its own). Sent reports are marked
   **Sent**.

In standalone mode the page URL's query string is left out unless you turn **Include URL query strings** on, and
every export or share masks its values anyway.

A page that a rule the extension knows marks as production (a connected Yoda's mappings or IT's policy) still gets
the production warning and no video. Delete reports you have exported; **Delete all** clears them. The list warns
when the browser's storage is nearly full.

- **When the assistant cannot answer** (since 1.40) its message says why, in a few words: the AI provider took too
  long, is busy or rate-limited, could not be reached or returned an error; the AI budget is spent; the project is
  marked "do not send to AI"; AI is not set up; or something went wrong while carrying out the answer (a tool).
  **ลองใหม่** (try again) sends your message again. Admins also get **ดูบันทึกข้อผิดพลาด**, which opens that call in
  the AI error log (*Admin guide, AI error log*). Nobody else sees the provider's message.

## Runners

A **runner** works AI tasks that need a repository (code changes, repository analysis, running tests) with a
coding agent (Claude Code, Codex or OpenCode, chosen in `yoda-runner setup`; since 1.117 all three work every kind of
task under the same rules and approvals), on your machine or on a server. It acts on your behalf: its results are
marked as AI work done for you, and every code change arrives as a GitLab merge request for a person to review.

![The Runners page](../images/staff-runners.webp)

- **Create runner** for your own machine: choose the account type, capabilities, mode (*On demand* or
  *Unattended*), maximum concurrency and optional working hours. The token is shown once: copy it into the
  runner's config.
- A runner on a *personal subscription* works only on demand (`yoda-runner work <taskId>`).
- **Edit** (แก้ไข, since 1.41.1) changes a runner's name, capabilities, mode and maximum concurrency, for its owner
  or an admin. Each capability explains what it does and what it needs. Tick *Agent tasks (read-only)* so the
  runner takes chat **ให้ runner ช่วย** tasks; *Agent tasks that change code* also needs *Agent tasks*, runner 1.27
  or newer and `"agentWrite": true` in the runner config. The dialog warns when the runner is too old for a
  capability. Every change is recorded with who and when (**ประวัติการแก้ไข**). A new runner ticks *Code change*
  and *Agent tasks* by default.

  ![Editing a runner: each capability says what it does and what it needs](../images/runner-edit.webp)

- **Pause**, **Resume** or **Revoke** a runner from its row. Revoke it at once if the machine is lost.
- If a runner goes offline mid-run (network down, the machine asleep or restarted), its run waits for it for up to
  24 hours (the admin sets this), and the runner continues where it stopped once it is back. The task shows
  *รอรันเนอร์กลับมา* (waiting for the runner) with since when and until when. A PM or admin can press
  **เลิกรอ ให้รันเนอร์อื่นทำ** to give the task to another runner now; that run is told what the earlier one did.
- On a failed run, hover over the run chip or press **ดูสาเหตุ** to see why it failed.
- **Add runner** gives a one-time pairing code and a command to run on the machine; the installer asks for the rest.
  Server operations over SSH (an infra runner, Linux) need a code from an admin: the installer then makes a separate
  OS user for it ([install guide](install.md#server-operations-over-ssh-11140), since 1.114.0). That runner belongs
  to the admin who made the code, and only an admin changes its server operations abilities. Since 1.124.0 its row also
  shows whether it updates itself, when it last checked and how that went; **Update available** has the command for it
  (run it from an admin account that runs no AI agent).
- Installing and configuring the runner program: [development guide, Runners](../development.md#runners).

### Ask a runner for help

On a work item, or on one of its tasks, **Ask a runner** sends a request to a runner agent: pick **Explore code**
(how something works, where it is, what a change would affect), **Investigate a bug** (the root cause and a
proposed fix), or **Other** and write your own goal. Choose the repositories to read (default: the work item's),
whether the agent may run commands such as tests, whether it may search the web and read public pages (on by
default; public terms only, every lookup logged). There is no time limit to choose: the runner goes on while the AI works,
and stops it after 60 minutes with no output and no tool call, or after 8 hours in all (a runner older than 1.117.38 stops
after 60 minutes). It also stops when the project's or the department's runner minutes for the month are used up; the card says which, how much was used
of the limit, and that an administrator can raise it (which works at once). The agent only reads: it never edits files,
pushes, or opens a merge request.

The request shows under **Runner agent tasks** while it waits and runs (with the agent's latest progress), then
with its result: a short summary with the agent's confidence, the full report with evidence, and, for an
investigation, a proposed patch you can copy. Choose **Keep** or **Discard**; **Cancel** stops one still waiting or
running, and **Agent session** shows what the agent is doing, live while it runs. If no runner that takes agent tasks is online, the request waits up to 7 days. Projects marked "Do not
send to AI" have no agent tasks. A runner takes them only when its owner gave it the *Agent tasks* capability.

Since 1.22.0 the list also offers your department's and your project's own **presets** (task templates an admin or a
PM added): pick one, fill in its few boxes, and its goal is written for you. A preset that does not read code runs
on Yoda's built-in AI instead of a runner (the card says so). You can also ask from the **chat**: **Ask a runner**
above the message box, in your own chat (choose the project) or in a project thread; the card appears in the chat.
When the assistant thinks an answer needs the current code or a long read, it proposes a runner task as a card in
the chat with its reason: **Start**, **Edit first** (reword the goal or take permissions away) or **No thanks**. In
auto-assign projects a task without the web may start at once (at most 5 a day per project and 3 per person). If a
task waits with no runner online, **Try the built-in AI** runs it without the code. The panel says no runner is
online when no runner that takes these tasks was heard from in the last 3 minutes (the runner list keeps showing a
stopped runner as active for 10). When a runner stops early on its own, for example a mockup that rendered no screen
or a write task that changed no file, the card words the reason in your language.

### Use a runner's result on the work item

![The preview of a runner's result applied to the work item: the task's result with what changes, an answer to an open question, follow-up work](../images/staff-apply-runner-result.webp)

Since 1.50.0 a result does not have to be read and redone by hand. On a result of a work item's runner task,
**ใช้ผลนี้กับงาน** (Use this result) asks the AI to map it onto the item's current step, and shows a preview:

- **Task results**: for each open task of the step the result answers, the text that task's result needs, ready to
  submit, with the runner's files attached as the task's outputs. **Show what changes** compares it with the task's
  result now.
- **Answers** to the item's open questions, **a send-back** to an earlier step when information is missing (D14),
  and **follow-up work** the result found (a proposal a PM decides).

Edit any part, untick what you do not want, then **Confirm and apply**. Only a task's assignee confirms its result
(as if they submitted it); a send-back needs an assignee of the step or a PM. Approvals and reviews are never done by
the AI: the preview lists them under **Not done by the AI**, together with gates, policy approvals and the
requester's or system owner's tasks. If the item moved to another step, draft again. **Discard draft** drops it.

The runner now knows the step it helps with: its brief lists the step's open tasks and what each needs, so its report
is shaped to finish them, and it looks things up in the code, merge requests and knowledge instead of asking.

In **auto-assign** projects a low-risk result (only results for ordinary tasks assigned to the person who asked the
runner, the run and the AI both confident, nothing missing, the run complete) applies on its own 10 minutes after it
arrives; a task of someone else always waits for its assignee. The assignee and the person who asked are told, and
the card shows when, with **Cancel the automatic apply**, which leaves it a draft. If the task is reassigned, started
or changed, or the project turns no-AI or the item sensitive in those 10 minutes, it does not apply and they are told.
Anything else waits for a person, and the card says why. The timeline records who applied what, from which run.

![In an auto-assign project: the card says when the result applies, with the undo](../images/staff-apply-runner-auto.webp)

### Runner queue: why a task waits

![The runner queue: each item says why it waits](../images/runner-queue.webp)

**Runner queue** (in the rail under Projects, `/runner-queue`, since 1.40) lists runner work that waits or runs:
agent tasks and workflow steps for runners, with the project, the kind or preset, the repositories, who asked, how
long ago, and **why it waits**. Core works the reason out with the same rules a runner's claim uses, for example
*no runner is online*, *mac: cannot reach repo tnh-his/his-ui (not configured on the runner machine)*, *needs
runner version ≥ 1.30*, *awaiting approval*, *this month's runner-minutes budget is spent*, or *the runner lacks the
"Agent tasks" capability*. *Ready* means a runner may take it at its next poll. Above the list are the runners with
their owner, version, capabilities, last contact, last poll, the repository keys their config sends, and their tools.
Staff see the projects they belong to; admins see everything. When a runner you own (or, for an admin, any runner)
lacks a capability the task needs, the reason links to **เปิดความสามารถนี้ที่รันเนอร์ …** (since 1.41.1): the
runner's edit dialog opens with that capability ticked, and you press Save.

On a task card, the **รอคิว** (queued) chip opens the task's row here. **Cancel** stops a task (who asked, a PM, an
admin); **Re-queue** ends a running task's run and puts it back in the queue (use it when a runner is stuck).

A common reason for a task that never starts: the runner was created with only *Code change* (the default), so it
is never offered agent tasks. Edit the runner on the **Runners** page and add *Agent tasks*.

Some workflow steps now start a runner task themselves: a bug fix is investigated before it is implemented, and a
software change's system design starts from an exploration of the existing code. The step's task is done when its
owner (or a PM) keeps the result; **Discard** hands it back to people. A project with no linked repository or no
runner that takes agent tasks skips these checks with a note.

Since 1.24.0 a runner can also hand back **files**: a meeting agenda or minutes, a slide deck, a report or a diagram,
a translation, a review of a document, a data analysis. Pick the kind of work, then the file you want (Markdown, an
HTML deck, Word, PowerPoint, Excel, PDF; office files need a runner with office tools). Translate and review work
from files of the project: choose them under **Files to work from**. The files appear on the card as **Draft**:
open one to preview it (a deck or document opens in the page, a PDF in the browser's viewer) or download it. They
become files of the work item or project when you **Keep** the result; **Discard** removes them. Check what a runner
made before you share it; requesters never see these files.

For a meeting, open the agenda and use **Ask a runner** there: the agenda preset writes the agenda from its items
and briefs, and the minutes preset writes the minutes from the agenda and the notes or transcript you attach. The
minutes never record a decision: when you keep them, each decision they found becomes a proposal on its
discussion, and a PM records it from there.

Since 1.26.0, on a request, you can **Share with the requester** once you keep a result: tick the kept files and/or
write a short summary in plain words (it starts from the runner's summary; take out code, server names and anything
about patients). The requester sees them on their request page under **Shared with you** and gets a notification;
the runner's full report is never shared. **Withdraw** removes something you shared. The person who asked, the
project's PMs and admins can share.

Since 1.27.0 a runner can also **change code**, in repositories a PM allowed for it. Pick **Write tests** and the
repository to change: the runner works on its own branch (`yoda/agent-…`), pushes it and opens a merge request
that you review and merge in GitLab or GitHub; Yoda never merges it, and the other repositories stay read-only.
Each such task needs a DEV or PM of the project: started by one, it begins at once; otherwise the card waits with
**Approve the code change** and **Decline** for them (they are notified; after 7 days it expires). The card shows
the branch, who approved, and a link to the merge request. **Research** looks things up on the web and in the
project's knowledge and writes a report, plus draft knowledge entries for people to confirm.

Since 1.30.0 every workflow step a runner works gets the **real files**, not only their text: the work item's own
files (Yoda Tester screenshots and recordings among them) and the files attached to the results of the earlier
steps it depends on. The agent looks at images itself. Files marked "do not send to AI", files of a sensitive
defect and everything in a "do not send to AI" project stay out; at most 20 files of 20 MB each. In a code change
the files sit beside the repository, never in it, so they are never committed. The task card shows how many files
go to the runner.

**File templates.** An admin keeps **department templates** in **AI**, and a PM keeps **project templates** in
**Settings → General**: upload a file once (Word, Excel, PowerPoint, Markdown, …) with a name and a description. A
workflow step or a preset that names a template gives the agent a copy to fill in, keeping its layout; the filled
file comes back as the step's result file (or the agent task's draft file).

**Old runners.** A runner older than 1.30.0 cannot take a step with files: the step waits for a newer runner. If the
project has none, the card warns *runner รุ่นนี้รับไฟล์ไม่ได้ อัปเกรดเป็น 1.30.0 ขึ้นไป*; ask the runner's owner to
upgrade, or press **รันแบบข้อความอย่างเดียว** to run it without the files (the PM, an admin or a member in the
step's role; **กลับไปส่งไฟล์** undoes it while it waits).
