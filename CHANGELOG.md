# Changelog

Releases follow [semantic versioning](https://semver.org); each is a git tag `v<version>` (`v1.1.0`), published
as a GitHub Release, and the version without the `v` is the image tag a host runs. Upgrade steps:
[docs/operations.md](docs/operations.md#5-upgrade-and-rollback).

## 1.128.5 — 2026-12-27

**A merge that no webhook reported is noticed, so the next phase starts.** One migration (`0146_mr_host_asked`; one empty column, quick). Nothing to repair: phases held by such a merge start by themselves after the upgrade.

- **What was wrong:** Yoda learned that a merge request had merged only from the code host's webhook. When none came (none set up, or the delivery failed), the merge request stayed "ready to merge" in Yoda for ever, and a phase that waited for the merge never started. Yoda did ask the host about merge requests, but read only their health.
- **Now every answer of the host counts.** When Yoda asks about an open merge request and it has merged or closed, that is recorded just as its webhook would: the code review step, the timeline, the next phase and an infrastructure change kept as code all move on. A webhook that comes late changes nothing.
- **Yoda asks by itself** right after the server starts and then every 10 minutes, about merge requests that something waits for. One that holds the next phase is asked about every 10 minutes for a day, then every hour for a week, then every 6 hours. The merge request of other work in progress is asked about every hour for a day, then every 6 hours.
- **ตรวจสถานะ MR อีกครั้ง** (Check MR status again) asks at once. The button is beside each open merge request: on the phase card, in the coordinator's waiting card and merge order, on the **โค้ด** (Code) card and in the work per repository. It says what it found: merged, still open, closed, or that the host could not be reached. After a merge the next phase
  starts right away, without reloading the page. The PM, the stream lead, an SA, a DEV or an admin can press it, once every 10 seconds per merge request.
- **System settings → Code hosts** says when a connection with linked repositories has never received a webhook.
- GitLab and GitHub both.

## 1.128.4 — 2026-12-27

**Recording a decision: with an option chosen, the text is optional.** No migration, and nothing to repair.

- **บันทึกการตัดสินใจ** (Record decision) no longer makes you type when the option says it all. The field becomes **รายละเอียดเพิ่มเติม (ไม่บังคับ)** (Extra detail, optional). Left empty, the option's own text is the decision; with a detail, both are recorded together ("option: detail"),
  so notices, the work item, GitLab issues, meeting screens, decision knowledge and the AI that proposes follow-up work all read a full decision.
- **ไม่ระบุตัวเลือก** (No specific option), or a point without options, still needs the text.
- **An option can be marked as needing a detail**, for choices that say nothing alone ("something must change: say what"). People mark it when they raise a point or edit its brief; the AI marks its own, and so can a runner or code agent that asks a question (`ask_human` takes `{ title, needsDetail }`
  beside plain titles). Such an option is not saved without the detail. Points raised before this have no mark: their text is optional, with a hint to write what the option asks for.
- **Core keeps the same rule** for every way to decide (422 `decision_detail_required`, `decision_text_required`). Who may decide, and open points holding a step, have not changed.
- The red error appears only after you try to save, and goes away when you choose another option.

## 1.128.3 — 2026-12-27

**A status chip and the buttons of its row stand on one line.** No migration.

- **What was wrong:** in the **งานติดตาม** (Follow-up) table of a discussion point, the cells were aligned to the top, so the small chip sat above the taller buttons beside it.
- **Now** the owner, the due date, the chip and the buttons share one line, centred on the title however many lines it has. An owner's name no longer breaks in the middle of a word.
- **On a phone** the title takes the full width, with the owner and due date under it, then the chip and buttons on one line. The title was squeezed into a column about one letter wide before.
- **The same fault is fixed** in the list of knowledge to review, the project bot's header, file templates, release trains and the phases of a work item.

## 1.128.2 — 2026-12-27

**The AI coordinator's panel says when a phase waits for people, and for what.** No migration, and nothing to repair.

- **What was wrong:** a phase with all its tasks accepted can still wait for open discussion points. Its own page said so, but the panel on the parent work item showed **กำลังพัฒนา** (In progress) and 3/3 done, so the phase looked stuck. The rule itself worked and has not changed: open points
  hold the phase, and when the last one is decided or withdrawn the phase finishes by itself.
- **The phase card now shows รอคน** (Waiting for people) when nothing goes on until someone acts, and lists why with links: discussion points, a person's task such as the code review, a question from the coordinator, a decision, or a runner's command to allow.
  A phase that has not started says what it waits for, for example the merge of phase 1, with the merge request.
- **The blue bar is now a time line** with a title and a legend: when AI or a runner worked, when the phase waited for people, and when nothing ran, with the totals in words. It looked like a finished progress bar before.
- **A stopped independent review** says that it does not hold the work.
- **Runner work** shows a plain sentence instead of `coordinator_review_moot`, and so do four other codes that had no text (stopped or no longer needed AI drafts, and failed runners).

## 1.128.1 — 2026-12-26

**A task that a review sent back can always go to a runner in its next round, also when the first round was done in your own code agent.** No migration, and nothing to repair: tasks that already wait in a second round get the button after the upgrade.

- **What was wrong:** a new round kept whoever did the round before. Work done once in a code agent, or taken over by a person, therefore never reached a runner again. The only way back was a small **กลับไปทำใน Yoda** button that did not mention runners, and after the
  task had been opened it did not work: the task stayed "in progress", which no runner takes.
- **Now the task page asks who does this round.** Under the reviewer's comments, **ส่งให้ runner ทำ** (Send to a runner) stands beside **ทำในโค้ดเอเจนต์** (Do in a code agent). It is there for code, investigations, analyses and drafts by the AI, in any round. Work a person chose to do outside Yoda
  never starts on a runner by itself; work a runner did goes on by itself as before.
- **The runner continues the same work:** the reviewer's comments, the same branch and the same open merge request, with the commits handed back from outside. Commits a person pushed stay. Changing the task's title no longer makes a second branch.
- **Code reviews** have **ให้ runner ตรวจโค้ด** (Have a runner read the code): a runner reads the merge request again and lists what it finds. A person still approves.
- **If something stops it, the page says what and what to do:** runner minutes, the AI budget, attempts used up, a decision that waits for a PM, a phase a person took over, no runner online or one set to work by hand (with its command), and more.
- **"Send to AI to fix"** on a merge request now also works for code that a person or a code agent wrote. When the work has phases, code handed back from a code agent gets the independent AI review too.

## 1.128.0 — 2026-12-26

**After the AI has found why a disk is full, it can write a cleanup plan for that server. You see exactly what goes and how much space comes back before you approve.** One migration
(`0145_look_plans`; quick). **Off by default, with its own switch**: who turned looking on in 1.127.0 gets no plans until an admin turns this on too. Update the infra runner to 1.128.0 first.

- **How it goes:** on the page of a finished look press **ให้ AI เขียนแผน** (Write a plan), at most 4 hours after it. Yoda has no list of cleanup rules: the AI works out what could go on this server. Yoda checks each plan, tries it without changing
  anything, and lists every file, folder, image and package by name with its size. Then the usual approvals.
- **Checked again right before it goes.** An item that changed, grew, became a link or is in use stays, and the run says which and why. Nothing is ever added. Afterwards the run shows the space promised, the size of what went, and how much free space really grew.
- **What cannot be undone is said by Yoda, in red,** not by the AI. Folders can be moved aside first instead of deleted: the server's page then lists them with **Put back** and **Delete for good**. Nothing deletes them by itself.
- **Production servers** are stricter. A command the AI wrote, also in a plan from the chat, always needs two approvers other than the requester, also while one admin may approve alone. Yoda's own steps never delete sign-in and audit logs there, also not inside a folder. Entries of the system journal
  go only when older than 90 days, and also with two approvers. **A server set to "shared" counts as production until you set another environment**, and one that was production still counts for 7 days.
- **Other servers:** Yoda warns clearly about sign-in logs and logs younger than 90 days, and the person decides.
- **Commands the AI writes in such a plan run without a shell**, one program with its arguments. Their plan holds for 4 hours, because a command cannot be tried first. Yoda blocks some known programs but cannot know what a command does, and the page says so.
- **A second AI compares each step with its description**, in both languages. Approving opens when it has finished, after 5 minutes at the latest. Its doubts show and never block.
- **A removal that breaks off** is recorded as such: the run says what is not known, and a half-deleted folder shows on the server's page, where a plan can delete what is left.
- **Approvals of plans that wait during the upgrade:** reload the plan page before you approve. The page now proves the contents of the dry-run log, not only that it was loaded.

## 1.127.0 — 2026-12-25

**Ask in plain words why a server's disk is full or a service fails: the AI looks step by step and explains.** One migration
(`0144_looking_sessions`: two new tables and a few columns; quick). **Off by default, with two switches:** an admin's, and one in the infra runner's own config file.
Update the infra runner to 1.127.0. Proposing a cleanup comes in 1.128.0; this release changes nothing on a server.

- **Ask the AI** (ถาม AI) is a new tab on a server's page under *Server access*. Every step shows live with its output and the reason for it, **Stop** ends it on the server too, and
  each point of the answer links to the step it rests on. The assistant can attach the same start card in chat. Nothing runs before a person presses start.
- **What it reads goes to your AI provider,** and the card says so by name. Logs of containers, apps and all but a few system services, and names of apps, homes and data disks, need their own tick.
- **Two levels.** *Yoda's readers only*: sizes, services, containers, programs. *Readers and commands the AI writes*: those run in a closed box on the server without rights, network,
  home or app folders, the server's shared memory, or files with secrets in them, and the box is checked inside the same unit **before every command**. If the check does not hold, the command does not run.
- **Servers with patient data are never looked at.** For every other server a person first says, once, that it holds none. An output with a Thai ID number, or a patient number in the form an admin sets, is not sent and not kept.
  Turning this on asks for that form, or an admin says there is none. After a patient-data mark is taken off, an older "holds none" never counts again.
- **Who:** people who may operate the server; on production and shared servers only OPS, infra operators and admins, and there only they and the person who asked see the result. Outputs are deleted after 30 days, or at once with a button.
- **Needs** systemd and a login that is root or has sudo without a password. Commands also need systemd 247 (Debian 12 and 13, Ubuntu 22.04 and 24.04 are tested); other servers get the readers.
- **Disks** (ดิสก์), also under *Server access*: **Look now** lists what takes the space, largest first, without AI. It also works for servers with patient data, with standard folder names only.

## 1.126.0 — 2026-12-25

**An install with one admin can run high-risk server plans, when that admin turns it on.** One migration
(`0143_one_admin_approval`, two columns and a small table; quick). Off by default: nothing changes until an admin turns it on.

- **The setting** is under System settings, **ความปลอดภัย** (Security): *One admin approves server plans alone*. It says what is
  lost: nobody else checks the plan, and one stolen admin account is enough to change the servers. Only an admin turns it on (with a
  sign-in from the last 10 minutes) or off. Each change is in the settings audit log and is sent to every admin.
- **While it is on,** an admin may approve a server plan they asked for, alone, on the plan page, whether it needs one other
  approver or two. The dry-run log of exactly this plan has loaded, they tick what the plan touches, tick each free command, SSH
  change, firewall change and file that loads code as read, word for word, write a reason, and signed in within the last 10
  minutes. The plan, the run and the audit log say **approved alone**, with the reason, and every admin is told each time.
- **Two people as before, whatever the setting says:** servers that hold patient data, or that carry an asset marked so
  (*runs on*, *part of*; the page names the asset and the links); formatting a disk; adding archive storage on a
  production or shared server. A production change as code (a merge request) keeps its two approvers too.
- **Taking the patient-data mark off an asset** now needs a reason and a sign-in from the last 10 minutes, and every admin is told.
  For 7 days nobody approves a plan on that server alone, also when it is deleted and added again. The same
  holds for a server that loses its link to a marked asset. An import no
  longer takes the mark off. This holds for every install, with the setting on or off.
- **Only a signed-in person on the page.** Not the assistant, an API token, LINE, Telegram or a runner.
- **Turning it off counts at once and for good:** a plan approved alone that has not finished does not start or continue, also when the
  setting is turned on again. A batch already running finishes; press Stop on the run to stop it.
- **A plan shows when another person turned down** a plan on the same servers in the 7 days before it.
- **Too few approvers is said on the plan:** who could approve, who cannot yet (a sign-in an administrator set in the last 7 days),
  and, to admins only, that this setting exists. The request dialog of 1.125.0 says the same.

## 1.125.1 — 2026-12-25

**The SRS and the design document no longer keep old mockups without saying so.** No migration.

- **The cause:** a document is made from the agreed version, with the mockups as they were when it was agreed. A mockup drawn
  again by the AI or a runner made no new version, so the workspace still said "agreed", there was nothing to agree again, and the
  document kept the old pictures. Nothing on the page said so.
- **A document older than its workspace now says so,** in the workspace and in the document, and names what is newer: mockups, stories,
  flows, data, API and the rest, with what was added, changed or removed. A design also looks at the requirements it is made from.
- **One button, อัปเดตเอกสาร (Update the document),** agrees the workspace as it is now and makes the document again with the current
  mockups. In a design it agrees the requirements too, and says that first. Who may not agree reads whom to ask.
- **Handing in an older document asks first.** So do the slides: the window says when they would show an older version.
- **Text typed on the task page** is no longer replaced without asking when a workspace document is handed in.
- **What was reviewed stays as it was.** Handed-in results keep their text and pictures, and an agreed version never changes by itself.
- **Work already in this state** is not changed by the upgrade. Open its document and press the button once, then hand it in again.
- The developer's runner gets the design's own mockups when they are newer than the ones the requirements were handed in with.

## 1.125.0 — 2026-12-25

**Ask for a change to any server from its own page, production too.** No migration. No approval rule changed.

- **The empty change history tab** of an asset named a button that a production server did not have. The tab now has the
  button itself, or says why it is missing (retired, not sent to AI, or who may ask).
- **ขอเปลี่ยนแปลง** (Request a change) is there in every environment for people who may edit the asset. A server Yoda logs in
  to gets **On the server, through SSH (yoda-ops)** first: the words go to your own chat, which opens, and the assistant answers or
  proposes the same server plan as when you type there. Nothing changes on a server before approval.
- **Only ways that can work are offered.** The dialog asks Yoda which ways the chosen assets have (on the server, through a control
  panel, as code). One that cannot be used yet is off, with the reason and a link to where it is set up. An asset without a
  project can be linked to one there.
- **What approval needs is said before you send:** how many people and why (a first run on a server needs two others in every
  environment), who can approve now, who is still missing, and the next maintenance window or that none is set.
- **The change history of a server** lists its server plans and runs with the other changes.
- **Asked what fills a disk,** the assistant reports the use of each file system and says plainly that it cannot see which
  folders use it yet, instead of proposing a clean-up it has no step for.
- Hints that named a button the reader does not have were put right on the Infrastructure tab and an asset's state messages.

## 1.124.1 — 2026-12-25

**Add server: from the "keys only" tick to the command, the next step is now plain.** No migration.

- **The cause:** the script preview under **More options** had a Copy button and looked like the thing to run. The short `curl`
  command comes only after the main button is pressed.
- **Under the tick** the page says that the button gives a one-line `curl` command and that no password is needed. The button
  says it too: **Add server and get the command**, and **Try again and get the command**.
- **The preview is only for reading** until a command exists: its title says so and it has no Copy button. After that, the script
  is under the real command, with its Copy button (now under the long command too).
- **After the press** the page scrolls to what is happening, says in words that the server's host key is read first, and scrolls to the
  command when it comes.
- **No command yet? The page says why:** no infra runner of the site is online (also said before the press), the host key could not be
  read, or the server holds patient data and its key must be trusted first. A host key that could not be read is
  no longer shown as read in the progress list.
- **Yoda's public address is not https:** the page says before the press that it will be the long command, and where to change it.

## 1.124.0 — 2026-12-25

**The infra runner has its own menu and updates itself.** Migration `0142_infra_runner_update` adds three columns to `runners`.
**Do this once on every machine with an infra runner installed before 1.124.0,** from an admin account that runs no
AI agent, when no server operation runs (its service restarts):

```sh
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh
```

It upgrades the infra runner, adds the update timer, and asks whether to turn automatic updates on. Until then the runner
works as before and is not updated.

- **The menu of an infra runner** (`sudo yoda-runner-infra`) shows the version and whether a newer one exists, Yoda and the
  last contact, the site and its `from=` addresses, the service, the key's fingerprint, the site's other runners, what the
  runner may do, how many jobs run and wait, and the automatic updates. From it: doctor, recent log lines, collect now,
  invite or join a second runner. For update, auto-update and restart, which need root, it names the command. Nothing about
  coding agents is left in its menu, doctor and help. The task runner's menu is the same, with one more line when the
  machine also has an infra runner.
- **Automatic updates,** on for new installs, checked about every 6 hours. Root does it, not the infra user: a systemd timer
  checks the release's signature and checksums, waits until no job runs, replaces the program, and puts the old version back
  when the new one does not reach Yoda. A server operation, one-time password step or `yoda-ops` removal is never
  interrupted; after 3 hours of waiting the check gives up until the next one. Two runners of a site do not update at the
  same moment, and one runner's turn is 3 hours at most. An older release, a test setting in the environment, or a file another user could change is refused. On or
  off: `sudo yoda-runner-infra auto-update on|off`.
- **`yoda-runner upgrade` upgrades every runner of the machine.** It stopped when the task runner was already the latest, and
  left the infra runner behind when sudo wanted a password. It now compares both, lets sudo ask on a terminal, ends with one
  line per runner, and fails when one was left behind. The infra runner alone: `sudo yoda-runner-infra update` (or
  `upgrade`), the better way where the task runner's account runs agents.
- **The Runners page** shows an infra runner's automatic updates and last check, and the command that works on its machine
  when it is behind.
- **The installer** has `--infra-auto-update on|off`, `--infra-only` and `--no-infra` (with `--upgrade`), and
  `--remove-infra`, which removes the services, timer, program and command. It checks the infra runner's Node.js against a
  checksum in the signed installer too, and waits up to an hour for a running SSH operation before it restarts the
  service. A machine with only an infra runner no longer gets a task runner from an upgrade.
- **Security of the installer's infra part.** Root no longer reads any file from a temporary folder of the person who runs it:
  another process of that account, such as an AI agent, could swap the service files and get root while an upgrade ran (also
  possible before 1.124.0). `yoda-runner upgrade` runs the checked installer from memory for the same reason. The infra
  runner's release address is root's own, never the one saved for the task runner, and a new one is asked about;
  `YODA_VERSION`, `YODA_LATEST_URL` and `YODA_TTY` from the environment are refused, and so is an older release unless `--version` is
  typed. A failed download changes nothing. Install and upgrade an infra runner from an account that runs no AI agent, and
  not with the `yoda-runner upgrade` of a version before 1.124.0, which still has the weakness: a
  false `sudo` in that account's `PATH` is outside what the installer can prevent.

## 1.123.1 — 2026-12-25

**A review done outside Yoda no longer warns about the checks Yoda itself left unticked.** No migration.

- **The cause:** Yoda never takes a reviewer's ticks from an outside result, but then warned that they were missing. Every code
  or design review sent back through the temporary link or **วางผลงาน** asked for a reason, whatever it held.
- **Now** what only the person can confirm (the code review checklist, the verdict on each part of a design, what was
  delivered) is no warning and needs no reason. You use the result, tick the form yourself and decide; the preview before the decision still
  names what is unticked. Real gaps in the result still ask for a reason.
- **The ticks of an acceptance are cleared too.** Until now a result from outside could fill them.
- **The API and the page agree.** `needsReason` in the answer to a posted result is now true exactly when the page asks for a
  reason. It was always false.
- **The brief asks only for what is kept.** For a code review: comments, and what was found on each point, instead of ticks. An
  older brief still works.
- **Results already waiting show correctly after the upgrade.** Nothing has to be posted again.

## 1.123.0 — 2026-12-25

**Add server on a keys-only server is one short line: `curl -fsS https://<yoda>/api/s/<code> | sudo sh`.** Migration
`0141_setup_links` (one new table). No manual step: the address is under `/api`, which every proxy already passes on.

- **The short command** comes first in the key-only way, with a copy button, a form without `sudo` and a `wget` form. The
  address serves the complete script, with the site's public key and the runner addresses filled in. The **long
  command** (for a server that cannot reach Yoda, or has neither `curl` nor GNU `wget`, such as Alpine without `curl`) and **from your computer** stay,
  each with one line on when to use it. All three run the same script with the same limits on `yoda-ops`.
- **Read it first:** the page shows the whole script, and a form that saves it to a file before it runs.
- **How the address is protected:** a random 192-bit code, stored only as a hash, for one server and one key wait. It works
  at most 15 minutes and stops when the login works, a new command is made, or the server is retired, restored, deleted
  or started again. Within that time it can be fetched again: a failed run is easy to repeat, and a link preview uses
  nothing up. The script holds no secret and no server or project name. Unknown and ended codes answer the same 404, and a
  download cut off half way runs nothing.
- **Only over https:** when Yoda's public address is not `https`, the page shows only the long commands and says why.
- **Safe to pipe into `sh`:** no error answer of core or the portal quotes the address any more, for every address of Yoda. An
  address core cannot read gets a fixed text (400 or 414) in place of Fastify's JSON.
- **Downloads are visible:** the page shows when and from where the script was downloaded, the audit keeps each one, and
  Yoda checks the login about 20 seconds later instead of waiting for the next round.
- The built-in proxy's error log no longer holds the codes of these addresses, calendar links or hand-back links, nor
  the `Referer` header. If your own proxy logs request paths, mask `/api/s/` there (operations guide, section 8l).
- The key line these commands write ends in `yoda-ops` instead of the site's name.
## 1.122.3 — 2026-12-25

**Runner minutes: 3,000 per project instead of 600, and an admin changes that number in the settings.** Migration
`0140_runner_minutes_default` adds a column to `department_settings` and one to `projects`.

- **The default is a setting.** *System settings → AI → Runner minutes* has *Per project per month (default)*, 3,000 to start,
  next to the department total. It says how the two work together and warns when the default is above the total.
- **A project follows the default** unless an admin gives it its own number or *No limit*. Its settings show which of the
  three applies and let an admin go back to the default.
- **Raising a limit works at once.** Waiting tasks start by themselves and a run that is going is not stopped by the old
  number. A raised limit warns again at 80%.
- **Where the minutes are used up or nearly (80%)**, Yoda shows how much of which limit was used, with a link to the
  setting for an admin, and for everyone else that an administrator can raise it.
- **Checked and recorded.** Whole minutes from 0 to 45,000, admins only. The change log of the settings has the old and the new value.

**When you upgrade:** a project whose limit is exactly 600 now follows the default. Earlier versions did not record who set
a limit, so a 600 that somebody typed looks the same as the old default: set it again for a project that must stay at
600. Any other number, and no limit, stay as they are.

## 1.122.2 — 2026-12-25

**The AI's draft of a code review reads the merge request.** The runner had only the default branch and could not use git,
so a draft of *Review the code* was written without the change it was about. Migration `0139_draft_reads_code` adds a
column to `agent_tasks` and one to `task_ai_drafts`. **Update the runners to 1.122.2:** an older one no longer gets a
code review.

- **The code of the merge request.** The runner checks out the head commit of every open merge request of the work item,
  in every repository, on GitLab and GitHub, read-only, with the target branch beside it. A repository without one stays
  on its default branch. The brief names each merge request, its branches and commit, the files changed and the diff up to
  the size limit, as data that can not change the instructions. The independent review uses the same code and now has the
  checkout too.
- **Git to read with.** `log`, `diff`, `show`, `status`, `blame` and `merge-base` work in these runs on Claude Code, Codex
  and OpenCode, in each repository's folder. Nothing that writes, fetches, changes the branch or pushes is allowed, and the
  contents of `.env` files stay out of the output.
- **The draft says what it read.** Its first line names the merge requests and commits. When they change afterwards, the
  card says so, with **Draft again** beside it. A draft from before this version says that the code it read is not known.
- **No code, no review.** When the branch is gone, access is missing or the code is too big, the card says which, and you
  can ask again. An item without an open merge request gets no draft of a code review. The added security review step
  follows the same rules.
- **Without a runner** the deep AI model gets the diff, and the draft says that it read only that. Files that did not fit
  are listed as not read.
- **Other steps** use the same code while a merge request is open: a runner that drafts testing, the release check or the
  deployment, looks into a problem or answers a question in that item reads its commits, and the deep model gets part of
  the diff. These go on when the code can not be read.
- **Different versions.** A 1.122.2 runner with an older Yoda works as before, on the default branch, with git. An older
  runner with this Yoda still does the other tasks from the default branch, and its brief says so.

## 1.122.1 — 2026-12-25

**Retired servers and other assets can be found again, and scripts and commands have a copy button.** No migration.

- **Infrastructure → Show: In use / Retired.** The list left retired assets out and nothing linked to them, so *Restore*
  and *Delete for good* could not be reached. *Retired* lists only the retired ones, each marked and with when it was
  retired. It works with search, environment, kind and status, and stays in the address (`/infra?state=retired`). A
  project's **Infrastructure** tab has the same choice. An empty list says so.
- **A retired asset's page** says when it was retired and links to that list, also right after you retire it. The retire
  dialog says where to look later.
- **Add server:** when the address belongs to a retired server, the message also links to that server's page, for those
  who may open it.
- **Who sees what is unchanged:** a person lists only the retired assets they could already open; one without a project
  is for admins. Counts, the AI, reminders, collectors and pickers still leave retired assets out.
- **Copy buttons** on Add server's script and host key command, the commands and file contents of a server plan, the
  commands in a run's log, and the readiness gate token. When the browser does not allow copying (no permission, or a
  plain http page), the text is selected and the page says so. Before, the button did nothing.
- **Add server, keys only:** the script panel says the script is for reading, and that the ready-to-run command comes
  after the start button. Its title no longer says the runner runs it.
- **Confirming an asset answers.** The button *ยืนยันว่าถูกต้อง* saved but said nothing. It is now *ข้อมูลยังถูกต้อง*
  (*Details still correct*), with what it means on hover, on focus and for screen readers: the recorded details are right,
  the server is not tested. After a click the page says who confirmed, when, and when to check again; the last check stays
  in the header. It is the main blue button only when a check is due. *Adopt* answers the same way, and so do collect
  again, edit, link, unlink, restore and delete for good.
- **Due for a check** now follows the project's own review period on the page and in the lists; it always used 90 days
  there, while the *possibly outdated* filter used the right period.
- Clearing the search box on the infrastructure pages no longer fails.

## 1.122.0 — 2026-12-25

**AI screens project files and keeps only what matters as knowledge.** Every text file someone uploaded became a knowledge
entry with its full text, and the Knowledge tab listed every file of the project, so both grew without end. Migration
`0138_knowledge_screening` adds columns to `attachments`; no file is deleted.

- **New files are screened.** Uploads, files submitted with a task, and files from workspaces and runners are read in the background by the project's deep AI. Files about one topic become one short summary with the original files linked to it; raw output, copies and older rounds are left out with a short reason. A newer result updates the summary already there. When a person has edited or confirmed a summary, the new text waits beside it as a proposed version.
- **When a summary is confirmed.** A summary the AI is sure of, written only from files staff uploaded to the project in Yoda, is recorded as confirmed. Any other is a draft in *Needs review*: from a requester's file, a file handed back from outside Yoda or copied from a request, anything a workspace, a step or a runner made, and a file with text that tells the AI how to rate it. Staff's own files are read in their own call, so other people's text can not influence it.
- **Beside what was read from a repository.** Screening writes only to its own summaries. It never replaces, retires or proposes over an entry from a repository read, and the confirmed design document (`DESIGN.md`) is shown to the AI only so that it is not repeated.
- **Deciding many drafts at once.** Drafts written from files are in the same list, marked *From files*. Discarding one, or accepting that an entry is no longer true, leaves its files out for good; restoring the entry brings them back.
- **Old projects are cleaned up by themselves.** The same job works through the files already there, at most 40 AI calls per project a day within the project's budget. Entries that were plain copies of a file leave the knowledge once the file is summarized or left out; they stay in the version history and can be brought back. Entries someone wrote, edited, checked or shared are not touched.
- **Knowledge tab.** *Files kept as knowledge* shows the files under the entry they became. The rest is folded under *Raw files and files AI left out (n)*, each file with its state and reason. Any member can choose **Keep as knowledge** or **Leave out**, every file still downloads, and a PM can choose **Screen now**. An entry written from files lists its original files.
- **Never sent to AI.** Files marked *No AI*, projects that do not use AI, chat files, defect evidence, and files of work items with sensitive data. Without a usable AI the files wait and nothing is added; keep the ones that matter by hand.
- **Changed behaviour.** The full text of a file is found by the knowledge search only when someone keeps the file; otherwise its summary is.
- **API.** `PATCH /attachments/:id` takes `knowledge: keep | skip`; attachments carry `knowledge`; new `GET /knowledge/:id/files` and `GET`/`POST /projects/:id/knowledge/screening`.

## 1.121.2 — 2026-12-25

**A disabled button says what is missing, and buttons are as tall as the field beside them.** No migration.

- **Infrastructure dialogs:** 17 dialogs disabled their main button without a word (credentials, sites and runner keys,
  sources, imports, SSH access, host keys, plan decisions, maintenance windows, emergency changes, links between
  assets, new runners). Each now names the fields still needed beside the button, as Add server does, and says how long
  a reason must be. A bad login user name or an end time before the start is said under its field. On a phone the note
  has its own line above the buttons.
- **Buttons beside a field:** the save, add, confirm and answer buttons that were 28 or 36 px beside a 40 px field are
  now 40 px: work item filters, knowledge, request labels, deploy links, results done outside, checklist editor, chat
  proposals and queued prompts, workspace diagrams and sequences, meetings and their answers, timesheet suggestions,
  and the staff directory, plans, portfolios and applications.
- **The first click is no longer lost.** A character counter showed only while its field had focus, so its line went away
  as the mouse went down on the button below, and the button moved. All 36 fields with a counter now always show it.
- **Labels cut short** are whole on the portfolio search and retention, the exam place, the skill's track and
  the paste box for an outside result (on a phone).

## 1.121.1 — 2026-12-25

**Add server follow-ups from the security review of #280.** No migration. Infra runners need 1.121.1 for the first and
the fourth point; an older runner works as before.

- **Every scan is checked.** Core marks each host key scan (`checkAddress`), so the runner resolves the address and
  refuses loopback and link-local answers also when no account is named: the key-only way with no account typed, and a
  scan from the server page. Before, only a scan that named an account was checked.
- **A removal dropped by the host key alone raises the alert.** A removal of `yoda-ops` is dropped when another server
  in use has the same pinned host key. Cloned servers can share one, so the removal may have been real: the person who
  asked and every admin and infra operator now get a security alert, and the audit says `same_host_key` and names the
  other server.
- **Restore checks again** for a running removal after it cancels the queued one, as adding again already did.
- **The next checked address.** When a name resolves to several addresses and the first does not answer, the runner tries
  the next ones from the same lookup (each checked, no second lookup), for the scan and the password setup. A wrong
  password is never tried at another address.
- **NAT64 forms** of loopback and link-local (`64:ff9b::7f00:1`, `64:ff9b::a9fe:a9fe`, `64:ff9b:1::/48`) are refused.
- **The minute sweep wipes expired one-time passwords first**, and each step of `runner-lease-sweep` runs even when an
  earlier one fails.

## 1.121.0 — 2026-12-24

**Slides for a meeting, from the work itself.** *สไลด์ประชุม* (*Meeting slides*) on the requirements and design workspaces and on
review and approval tasks makes a PowerPoint file of the version on screen. It is optional: Yoda never makes one by itself, and
handing in or approving never waits for one. No migration. Design: [the presentation export](docs/design/presentation-export.md).

- **Up to 15 slides:** what it is and which version, background, proposal, diagrams, mock screens, data and API, options and
  risks, what is settled, open questions, and last the decisions needed. Choose the parts first; a part with no content is left out.
- **Text you can edit,** in the team's language and in Tahoma, which Windows and Mac both have. Longer lists are in the slide notes.
- **Only what is saved.** AI is off unless you ask it to shorten long texts, and it may only shorten. A project or document kept
  from the AI is never sent to it. Without AI the slides hold the saved text.
- **The same people, the same content.** Whoever can read the work can make its slides; a requester gets what their own page shows.
  Attached files, and so pictures of real systems, are never put in. The file belongs to the person who made it and is deleted after a day.
- **Flows people can follow.** A flow stays whole on one slide when its text is readable. A longer one is cut between steps, and
  each part says its number and where it continues.
- **Slides of a meeting topic** no longer break the PowerPoint format, which could make PowerPoint ask to repair the file.
- **On a phone** the buttons at the top of a workspace no longer overlap. On a computer they all have the same height.

## 1.120.0 — 2026-12-24

**Add server is one short form, and Yoda checks its own work.** Before, adding a server took four steps, an `ssh-keygen`
by hand and a list of commands to check the result. A failed login could not be retried, and a retired server could not
be restored, deleted or added again. Migration `0137_infra_audit_keeps_deleted`. Infra runners need 1.120.0 for some of it (see below).

- **One form, one button.** It asks for the site (chosen when there is only one), the address and port, the account,
  its password and the owner project. *More options* has the `yoda-ops` rights, the name, the environment, the
  importance, patient data, no AI and "run the commands myself". Then the page shows the progress in plain words:
  read the server's key, trust it, create `yoda-ops`, check everything.
- **No fingerprint homework.** The site's runner reads the host key and the login methods the server offers the
  account before any password is sent. The key is **trusted on first contact**, pinned before any password is used and
  recorded in the audit (`firstContact`); the result shows it. A **patient-data server** needs one click, *trust this
  server*, with the key shown and an optional way to compare. The click is recorded as an acknowledgement, not a check.
  **A key that differs from the pinned one always stops** before any password.
- **Core still cannot open the password.** The first time a browser sends a password to a site, the form shows one
  tick with the runner names and key fingerprints; it asks again only for a runner key that browser has not seen,
  whatever core says about pairing. A key this browser saw before with another fingerprint stops, and the page offers
  to pair again. A changed site key or runner address list is shown with one more tick. The password is sealed for
  the address and port typed in the form, and goes out only after the button is pressed for it (an edit takes the
  press back).
  [What first-contact trust does not protect against](docs/guides/infra-add-server.md#what-first-contact-trust-does-not-protect-against).
- **The password stays sealed in the browser** to the site's runners for this server, its pinned key and this one run.
  It is used once and then discarded. The result and the audit (`sealedToRunners`) name the runner keys it was sealed to.
- **Yoda checks its own work** and shows a list: the key is pinned, `yoda-ops` exists, sudo works as chosen, its only key is the
  site key limited to the site's runners, the new key logs in, the first fact run worked, and the password was discarded.
  Then it says a temporary account can be deleted now.
- **A failure keeps the page.** A wrong password, an account without sudo, a refused or unreachable server, a timeout or an
  existing `yoda-ops` each get a plain reason and *try again*. Everything but the password is kept, and the address, port
  and account can be changed (a new address drops the old pin and reads the key again). After two wrong passwords
  for an account in an hour, the page warns that another try could lock it; after five, Yoda stops and says when the
  next try is allowed. Loopback and link-local addresses are refused. Leaving and coming back
  (`/infra/add-server?asset=…`) resumes where it was.
- **Servers that take keys only.** If the server does not take passwords for the account, the page says so and shows
  **one command** instead, in two forms: run it on the server, or from your own computer with your own SSH key and sudo.
  It holds no secret, is safe to run twice and can be read first. Yoda checks the new login by itself for 15 minutes,
  a minute after the command is shown and then every 2½ minutes (at most 4 in 10 minutes, so fail2ban does not ban the
  runner), says when it checks next, has *I ran it, check now*, and offers *try again* after that. It needs the same
  patient-data click and project rule as the password way. Keyboard-interactive logins are answered only when they ask one plain password
  question; any other question stops and is shown. Yoda never uploads or pastes a private key.
- **Retired servers can be restored or deleted for good.** *Restore* brings the server back as it was. *Delete for good*
  needs the server's name typed in and the same rights as retiring. The audit history stays: `infra_audit` no longer
  needs the asset to exist. Adding a retired server's address offers *restore* or *start again*. Retire and delete can
  also **remove `yoda-ops` and its key** from the server (admins and infra operators only; anyone else is told whom to
  ask). The page reports what was removed, says *being removed* while the account goes, and keeps a `yoda-ops` that
  Yoda did not create (only its sudo file and the site key line go). A removal no runner took within an hour, or one
  that could not reach the server, says what is still there and offers *try again*; admins and infra operators get a
  security alert. Restoring the server or adding it again cancels a waiting removal. This covers every kind of infra
  asset.
- **Infra runners:** upgrade them to 1.120.0 for the login-method check, keyboard-interactive, the self-check and the
  removal of `yoda-ops`. An older runner (1.115.0 or newer) still does the password setup. The page cannot tell which login
  methods the server offers, so it offers both ways. A keyboard-interactive run is not given to an older runner
  (`runner_old`), the result list has no self-check lines, and removing `yoda-ops` is refused with `runner_old`, so the
  page says to upgrade or remove it by hand.
- **Re-check of the security review.** Removing `yoda-ops` stays within one site, notices the same machine under
  another address by its pinned key, waits for a removal that is running (restore and add again answer
  `409 remove_ops_running`), alerts when a runner never reports one, and counts the key line and the sudo file only
  when the runner checked they are gone (a full disk or a read-only `.ssh` is a failure, never a false *removed*).
  `POST …/remove-ops` checks the rights and that the asset is retired first. Changing a server's SSH access waits for
  a password job. The key check keeps its budget when the wait is started again and follows the project rule. Password
  requests for one address are taken one at a time. Address checks cover every form of a loopback or link-local
  address (`127.1`, `2130706433`, `0x7f000001`, `::ffff:7f00:1`, `ip6-localhost`, …), and the runner resolves a name
  itself, refuses it when it points at loopback or link-local, and connects to the address it checked (`address_refused`).
  The runner tick now says to compare each fingerprint with that runner's own log, not with a page in Yoda.

## 1.119.0 — 2026-12-24

**Mock screens look like the project's own product.** The AI now writes only what is on a page; Yoda adds the colours, sizes,
header and menu from the project's confirmed DESIGN.md. Migration `0136_mock_look`. Design:
[mock screens that look like the real product](docs/design/mockup-realism.md), phase 1.

- **The look comes from the document, not the AI.** Colours, fonts and styles the AI adds are removed. A value of the document
  that can not be read takes a neutral one.
- **The screen says where its look comes from:** the version and app, and what the document leaves out, guesses or makes hard to
  read. Without a confirmed document the look is neutral and the screen says why; the requester sees that too.
- **Made screens do not change.** Each round keeps the look it was made with, in the SRS, the requester's view and the hand-off.
  Sketch again after DESIGN.md changes. Screens from earlier releases stay as they were.
- **Editing by hand** works as before, and new blocks take the product's look.
- **A runner that polishes screens** gets the DESIGN.md as a file, unless it is marked not for AI.
- With several front ends, the one marked as the main interface is used.

## 1.118.0 — 2026-12-24

**Knowledge from code can be read again, checked and confirmed together.** Before, a repository was read once, when it was
linked, and each draft was confirmed alone. Migration `0135_knowledge_reads`. Design:
[knowledge refresh](docs/design/knowledge-refresh.md).

- **Read the code again.** The *ความรู้จากโค้ด* / *Knowledge from code* card shows when each repository was last read, at
  which commit, and whether its code moved since. Pick one, several or all, what to look for, and add a note.
- **Existing knowledge is checked.** Proposals are *new*, *changed* (current and proposed text side by side, with the reason
  and sources) or *no longer true*. Confirmed knowledge stays in force until a person accepts, and unchanged entries stay silent.
- **Confirm or discard many.** Select some, or everything the filters show. Changed and no-longer-true proposals need their
  own tick. Entries that could not be decided are listed with the reason; the rest go through.
- **Topics.** Overview, design system, API, data model and conventions. The cost guide told to the agent is $2, and $1 more for
  each topic beyond the first; it does not stop a read. Time follows the rule for every agent task (1.117.38).
- **60 entries per read.** When there are more, the card says how many are left, and the next read takes those first.
- **Design system (DESIGN.md).** One document per project with colours, type, spacing, components, controls, layout and
  wording, each value with its source and guesses marked. People correct values in place and download the file.
  Other features can use the [typed values](docs/design/design-system-structure.md).
- **Take out of use and restore.** An entry that is no longer true leaves the lists and search and can be restored. A single
  draft can now be discarded from its page.
- **Fixed: duplicates.** Reading a repository again no longer drafts entries that Yoda already has.

## 1.117.41 — 2026-12-24

**Before a design is approved, the AI reviews it in depth and asks until nothing is unclear.** On *อนุมัติการออกแบบ* the AI reads
the requirements, the design and every earlier review, says what is at risk, and asks numbered questions. The team answers;
the AI settles each answer or asks further. The conclusions go to development. A person still approves or asks for changes.
Someone who wants more can send the design to a runner that also reads the code. Migration `0134_design_reviews` (three new
tables).

- **The review.** It starts when the approval is assigned: a summary, risks and gaps, what is already clear, and up to 30
  questions with why each matters, its severity and its source. It works like a critical brainstorming session: goals,
  hidden assumptions, edge cases, other ways, and what hurts later.
- **Questions and answers.** The approver, teammates on the task, the project's SAs and PMs, and admins answer. A question
  takes up to ten answers; a person can write the conclusion at any time. Every answer is kept with who and when.
- **The design changed?** The card says so and offers a new review that keeps what is settled. Stop ends a running one.
- **ส่งให้ runner ตรวจลึกขึ้น.** Not satisfied? Say what to look into, if you like, and a read-only runner checks the design
  against the project's code. Its findings and new questions join the same card, marked *จาก runner*. Its progress, the reason
  it stopped and a retry are on the card. Only a person starts one. If the design changed while it worked, a person decides whether to add
  the result. If no runner can take it, the card says why. It has no time limit of its own: it stops as every agent task does since 1.117.38.
- **Limits that normal work never meets:** 10 AI reviews and 10 runner reviews per task per day, 30 questions per review, 10 answers
  per question, 300 answers per task per day. The card says how many are left at three or fewer, and what to do next at zero.
- **ข้อตกลงและข้อสรุปจากการตรวจการออกแบบ** goes with the decision to later tasks, their AI briefs, the runner that writes the
  code, the phase plan and the knowledge drafted from the design. Questions still open go too, marked to ask the team first.
- **Open questions are said beside the approve button** and never block it.
- **Deep model or runner only.** Without a deep model, or with the AI budget spent, the card says why and offers a runner; the
  light model never stands in. Nothing
  is sent for projects without AI, sensitive defects or restricted requests. Usage is logged under `design-review` and
  `design-review-answer`.
- A design approval has this card instead of the AI draft of 1.117.28.
- Design and rules: [docs/design/design-review-qa.md](docs/design/design-review-qa.md).

## 1.117.39 — 2026-12-24

**Fields and labels no longer sit on each other in Add server, and the button says what is missing.** เพิ่มเครื่อง had no gap between
its rows, so each label lay on the field or the hint above it. No migration.

- **Add server:** the rows have the same gap as every other form. Required fields say *(จำเป็น)* / *(required)*, and beside the disabled button *ยังขาด:* / *Still needed:* names what is missing. A wrong address or port says so under the field.
- **Card headers:** on *การเข้าถึงเซิร์ฟเวอร์* / *Server access* the edit and unlink buttons are on the title's line at one height, and the two cards' headers are equally tall. The fix is in the shared header, so other cards have it too, the project's bulletin board among them; a close button no longer drops under a long title.
- **Every form:** hints and errors on two lines have room for Thai marks, and at least 8px stay clear between them and the next field's label. An alert under a field, or a toggle beside a search field, lines up as well.
- **Infrastructure dialogs:** the days of a change window have their own line, so the fields beside each other are one height, and labels that were cut on a phone are shorter.
- **Requests inbox and project bot:** the filter and saved views buttons are as tall as the search field, and the *Channel access token* label is no longer cut on a phone.

## 1.117.38 — 2026-12-24

**An AI that is still working is no longer stopped after an hour, and "ดูสาเหตุ" sits on the line it belongs to.** No migration.
Update the runners: the time limit is theirs.

- **Stopped for silence, not for working long.** A runner stopped every agent (Claude Code, Codex, OpenCode) 60 minutes
  after it started, whatever it was doing, and the task showed *AI ร่างงานนี้ไม่ได้*. Now an agent is stopped when it shows no
  sign of work for 60 minutes: no output and no tool call (`idleMinutes` in the runner's config). Waiting for a person's
  approval does not count, nor does the time the machine sleeps.
- **A ceiling of 8 hours.** `maxTurnsMinutes` still ends an agent however busy it is. Its default is now 480 minutes (it was
  60; at most 1440). A runner whose config sets it keeps its own value.
- **Agent tasks follow the same rule.** Research, analysis, codebase onboarding, UI mockups, infrastructure plans and
  your own presets used to end at their own limit of 20 to 120 minutes. That limit is gone from the forms, and a value
  stored on a task or preset is ignored. The start dialog says when a run is stopped.
- **The amounts say what they do.** *Cost cap* on a preset is now *Cost guide for the agent*: the agent is told the
  amount, and nothing ever stopped a run at it. The project's AI budget keeps new runs from starting.
- **Check the runner minutes budget.** It still stops a running agent task, and the card now says so and where to raise
  it. The default is 600 minutes a month for a project: one run of 8 hours uses 480 of it.
- **A runner older than 1.117.38** still stops every agent after 60 minutes. Update it.
- **The reason says which limit it was**: `timed out: no output for 60 min` or `timed out after 480 min`.
  `yoda-runner doctor` shows both limits.
- **The failed banner is one line.** On the task page and in the work item's task list, the message, **ให้ AI ลองใหม่**, the
  runner's chip and **ดูสาเหตุ** share one centred line. **ดูสาเหตุ** is a plain link in the text's own size beside the chip, and the
  reason opens under the line without moving it. On a phone each part wraps whole.

## 1.117.37 — 2026-12-24

**The project's settings and imports are where people look for them.** The second half of the [project tabs plan](docs/design/project-tabs-consolidation.md):
nothing was removed, permissions are unchanged and every old link works. No migration.

- **What the AI may do is in ตั้งค่า → AI และงบประมาณ / Settings → AI & budget:** web lookup, knowledge refresh, runner commands, Claude Code auto
  mode and runner code changes, moved from General. The project's PMs still change them; the budget stays the admins'. The language stays in
  General, because it is also what people read and the commit messages.
- **ตั้งค่า → ทั่วไป / Settings → General has the release branch switch**, moved from Releases, and **Archive project** at the bottom, moved from
  the page header, with the same confirmation. Members now see how the release branches are set. Restore stays at the top of an archived project.
- **One นำเข้า / Import menu in งาน / Work and คำขอ / Requests** has every import: a work item from an issue number, a work item from a merge
  request or branch, and issues as requests. The Repository page is only about the repositories.
- **Unsaved text in these settings stays** when another setting on the page is saved. Before, any switch emptied half-typed domains, other
  names, triage rules and AI limits.

## 1.117.36 — 2026-12-24

**Cards on the project page keep one gap between them.** On โค้ดและระบบ › Repository, *นำเข้า issue จาก GitLab* and *สร้างงานจาก
merge request* touched each other. Each card carried its own margin and one had none. No migration.

- **The stack holds the gap.** The cards sit in a shared stack with 16px between them, so the gap is the same whichever cards are hidden.
- **Three more places used it unevenly and now match:** Relations (8px between its cards), Overview (24px under the *why at risk* box) and Knowledge (24px above *Attachments*).

## 1.117.35 — 2026-12-24

**The project board can show done and cancelled items too.** งาน → บอร์ด / Work → Board only had active items; closed ones were only
in the list. No migration.

- **A status filter beside the owner filter:** open (the default, as before), done, cancelled or all. The two combine and the count follows both. Both are kept in the address (`state`, `owner`), so a link or a reload shows the same view; older links work as before.
- **Closed items have their own columns after the steps,** with the day each one closed and no waiting, due or idle marks. Health, the KPIs and the tab's count still cover what they did.
- **They load only when asked for:** newest closed first, 20 at a time, with the total and a *show more* button. The new `GET /projects/:id/board/closed` has the same read permission as the project's status.

## 1.117.33 — 2026-12-24

**A runner's owner can allow setup scans with one command, and the import page says how.** *นำเข้าจากเครื่อง runner* only said
that `allowSetupScan` was off, and turning it on meant editing the runner's config file by hand. No migration.

- **`yoda-runner baseline`** shows whether a Yoda admin may list the machine's Claude Code setup and what a scan sends. `baseline allow on` / `off` (or `enable` / `disable`) changes the setting, keeps the rest of the config and restarts an installed service. It is still off by default.
- **`yoda-runner baseline scan`** ends with a summary and the next step. It sends nothing.
- **`yoda-runner tui`** shows the setting and has two new entries: turn the setup scan on or off, and scan this machine. *Refresh status* and *Exit* are now 7 and 8.
- **`yoda-runner doctor`** has its own `allowSetupScan` line that says how to turn it on, and `yoda-runner setup` mentions the command.
- **The import page** shows the steps before a scan, with commands to copy. When a runner refuses, it names the runner, shows the same steps and offers to scan it again.

## 1.117.32 — 2026-12-24

**The project page has seven tabs instead of sixteen.** Daily work comes first, setup last; nothing was removed. No migration.
Plan: [project tabs](docs/design/project-tabs-consolidation.md).

- **The tabs.** ภาพรวม / Overview, งาน / Work (board, list), คำขอ / Requests, แผนงาน / Plan (calendar, streams, releases, time), ความรู้ /
  Knowledge, โค้ดและระบบ / Code & systems (repository, app URLs, infrastructure, relations) and ตั้งค่า / Settings, with a side
  menu: members, general, AI & budget, project bot, agent baseline. Everyone starts on Overview.
- **The board is under งาน → บอร์ด / Work → Board**, which งาน opens first, with its owner filter; the list is beside it. The
  bulletin stays on top of Overview, and that tab counts the posts you have not acknowledged.
- **Members and settings are two pages.** The member list is Settings → Members, which *N members* under the project's name
  also opens; the project's settings are Settings → General.
- **Old links work.** Every `?tab=` value opens the same content as before (`status` no longer has the board); `board` and `general` are new. Permissions are unchanged.
- **Moving around.** A tab opens the sub-tab you used last, Back returns to the tab before, and phones swipe the tab row.
- **Fixed: links between tabs.** A link or notification to another tab, request view or request of the project you are on
  now opens it. Before, nothing happened.
- **Fixed: empty pages.** A link to a tab you may not open goes to Overview.
- **Fixed: leftover filters.** `overdue`, `xp`, `request`, `layout` and `entry` leave the address with their tab.

## 1.117.31 — 2026-12-24

**A project has a bulletin board, ประกาศ / Bulletin.** Any member posts an update or a note, and the others acknowledge that
they have read it. It is not a task: no workflow, assignee or due date. Migration `0133_project_bulletins`.

- **On top of the project's Status tab.** Pinned posts first, then the newest; it starts with three and folds long ones. The tab
  counts the posts you have not acknowledged. Text is Markdown. **รับทราบ / Acknowledge** on a post marks it read for you; the
  filter shows only those still waiting for you.
- **Who has read it.** Everyone who sees the project sees how many acknowledged and who. The author, the PMs and admins also
  see who has not. The people counted are the project's current members, without the author.
- **Who may do what.** The author edits; the author, the PMs and admins delete; the PMs and admins pin. An edit keeps the
  acknowledgements and shows when it was made. An archived project's board is read only. Requesters never see it.
- **Notices.** A new post tells each member in the bell (new kind *ประกาศของโครงการ*), in Yoda only unless they choose email,
  LINE or Telegram for it in their notification settings. Acknowledging reads the notice; deleting the post removes it.
- **API.** `GET` and `POST /projects/:id/bulletins`, `GET …/summary`, `PATCH` and `DELETE …/:bulletinId`, `PUT …/pin`,
  `GET …/acks`, `POST …/ack` (idempotent). Live events `bulletin.posted`, `bulletin.deleted`, `bulletin.changed` and
  `bulletin.acknowledged`.

## 1.117.30 — 2026-12-24

**The project board shows every active work item.** An item at a step the AI had added to it (*ตรวจผลกระทบต่อข้อมูล*,
*ให้ผู้ขอทดลองก่อน*, *ตรวจความปลอดภัย* and so on) was missing from the board under **สถานะ**. No migration.

- **No item is left out.** Every active item of the project is on the board, whoever owns it and whatever it waits for. Steps added to an item have their own column in workflow order, and an item whose step is no longer known is in a last column, *ไม่ระบุขั้นตอน*. Done and cancelled items stay off the board; the counts and the health are unchanged.
- **Workflows with a different step under the same key** no longer share a column under the first one's name.
- **Cards say what they wait for:** *รอมอบหมาย*, *รอย้ายขั้นตอน* or *รอ PM*.
- **An owner filter** above the board: everyone (the start), only yours, or one person. The board's count follows it.
- *Work by step* on the status overview names an added step instead of showing its key.

## 1.117.28 — 2026-12-24

**The AI drafts every step's task.** Open a task and a draft is waiting, on any step of the workflow: the form filled in, or for
a review or approval the points worth checking. You edit it and submit. The AI never submits, approves or asks for changes.
Migration `0132_task_ai_drafts` (one new table).

- **When.** Once a task has an assignee, the project's deep model writes the draft in the background (the department's when the
  project has none). Without a deep model, a read-only runner writes it; code reviews and security reviews go to a runner first.
  With neither, the page says so and the task works as before. The light draft model is not used in its place.
- **On the page.** The card **AI ร่างให้ / AI draft** has use, draft again (3 times a day per task) and discard. An
  untouched form is filled in when the page opens, with undo. What you typed is replaced only after you confirm.
- **Requesters** get a plain summary for their approvals. Their own answers and UAT are not drafted: only they know them.
- **Not drafted:** projects without AI, sensitive defects, restricted requests, and tasks that already have an AI draft or
  workspace. A spent budget is said on the page. Usage is logged under `task-ai-draft`.
- Design and rules: [docs/design/task-ai-draft.md](docs/design/task-ai-draft.md).

## 1.117.27 — 2026-12-24

**A change request the requester has since approved no longer stops an auto-assign project at every step.** Once a requester had
asked for changes on any approval, such as the scope sign-off, every later step asked the PM to confirm *ไปขั้นตอนถัดไป* with the
reason *ผู้ขอขอให้แก้ไขงานที่ส่งมอบ*, even after the requester approved the revised work. No migration.

- **The latest decision counts.** The guard now follows the requester's most recent decision since the item was last reopened: it holds the item while that decision asks for changes, and lets go once the requester approves. An approval given before the change request, or passed by a skip rule, does not settle it. The other guard rails are unchanged.
- **Cards already waiting stay.** A confirmation card created before the upgrade still needs one answer from the PM; accept it and the item moves on, and the settled request does not raise the card again.

## 1.117.26 — 2026-12-24

**Steps the AI adds run where they belong.** An added step went right after the step the item was in, so *Requester
preview* could come before development had started. No migration; items already in that state are corrected on start.

- **A fixed place for each added step.** *Data impact check* runs after design, *Security review* after development, and *Requester preview* then *Documentation* after testing, before the release and the closing step. For a new feature: intake, requirements, design, data check, development, security review, testing, requester preview, documentation, release, close. Other workflows, the department's and projects' own included, follow the same order, read from what their steps do.
- **Suggested only when it is time.** The AI is offered a step from the step it follows until the next phase: no requester preview before testing, nothing after the release. In a bug fix or a quick change, which have no design step after intake, the data impact check is no longer suggested.
- **Open items are put right.** When core starts, an item that reached an added step too early goes back to the first step it had not been through (development, for an early preview). The early step's open task closes and opens again in its turn; finished steps stay finished. A step whose place the item had already passed runs next instead of being dropped. The timeline shows *Added steps put in their proper order*.
- **The project's work item list** shows added steps too. Before, an item standing in one showed no step as current.
## 1.117.25 — 2026-12-24

**When you ask for changes on a review or approval, you choose which step the work goes back to.** Since 1.117.9 the item
went back by itself more often than wanted. No migration.

- **Back by itself only from the first task of a step.** Research's ตรวจผลการศึกษา still returns the item to the study. A
  later decision in the step, such as the requester's acceptance after that review (Research, Document), now stays in
  its step: the review before it opens again with the comment. Code reviews and other reviews of work in their own step
  are redone in place as before.
- **A choice in the dialog.** When the step may send back, **ขอให้แก้ไข…** (and the requester's *Not yet*) has **ส่งกลับไปขั้นตอน /
  Send back to step**: the step's send-back steps, and **แก้ในขั้นตอนนี้ / Redo in this step**. The default above is chosen
  already. So a code review can now go back to the analysis, for example.
- **Same rules as before.** The comment is the reason, one notice is sent, and the limit per edge holds: past it only a PM
  sends back, the dialog says so, and others can redo in this step.
- **API.** `POST /tasks/:id/submit` takes `sendBackToStep` with `changes`: a step key (422 `not_a_send_back_step` when the
  step does not send back there), `null` to redo in the step, or nothing for the default. `GET /tasks/:id` has
  `sendBack` (`options`, `auto`) on an open review or approval whose step sends back.

## 1.117.24 — 2026-12-24

**The data impact check runs by itself.** The step *ตรวจผลกระทบต่อข้อมูล* that Yoda adds to an item used to wait for QC to
do it by hand. No migration.

- **The deep AI does it, else a runner.** When the item reaches the step, the project's or the department's deep model checks it, with the request and the results of every earlier step. Without a deep model, or when it fails or the AI budget is used up, a runner does the same check with the linked repositories, read-only. The drafting model never stands in for the deep one.
- **The result shows on the task at once.** It covers the existing data affected, whether it stays correct, the backup and rollback plan, the reports, queries and screens that may break, and what to fix. A runner's result no longer waits for someone to keep it.
- **It decides nothing for people.** The step still advances as the project has it. A check that found something to fix, or could not tell, is marked low confidence, so an auto-assign project asks the PM first.
- **A person when neither can.** Without a deep model and a usable runner (no repository, no runner, no minutes left), in a "do not send to AI" project and for a sensitive defect, QC gets the task as before, and it says why. A failed check can be retried or handed over.
- **Checks added earlier follow.** One that still waits for QC becomes automatic within 15 minutes, unless someone has started it.
- **Fixed on the way.** A task in a step added to an item now reads the earlier steps' results, on its page and in a runner's brief.

## 1.117.23 — 2026-12-24

**ถาม AI no longer cuts off its text in the side column.** On a task page, one long source title made every question and answer
wider than the card, and the right-hand part was hidden. No migration.

- **Long text wraps.** Questions, answers, source titles, the steps and the hand-off button stay inside the card, in the side column and in the sheet on a phone. A long source title now shows in full on several lines.

## 1.117.22 — 2026-12-24

**AI work goes on when you leave the page.** Leaving a page, closing the tab or losing the connection used to stop the AI
working for you there. Now it finishes, and the result is there when you come back. Migration
`0131_task_ask_answers` (three nullable columns).

- **Requirements and design workspaces.** An AI turn runs to its end without its page and is kept as usual: the version,
  the reply and its steps. Coming back while it works shows it working, with **stop**; its result appears by itself. A
  connection lost while a prompt is sent is no longer shown as a failure when the AI has it. Prompts still waiting in the
  page's queue are not sent without the page.
- **The assistant.** Opening another conversation, leaving the chat page or having the portal closed for a minute no longer
  stops the reply. Coming back shows how far it is (`GET /conversations/:id/progress`, the asker only).
- **ถาม AI on a task.** The answer is prepared to the end and kept: your 10 newest questions on a task and their answers
  show when you open it again (`GET /tasks/:id/ask`). Only you see them; none are shown for a "do not send to AI" project
  or an answer resting on a source now marked so.
- **What still stops it.** **Stop** and **undo**; the owner or a PM stopping a workspace turn; removing the person from the
  team; the time, step and budget limits. A turn that ends after the project was archived, the item finished or the person
  lost their edit rights still makes no version. Work left running is billed as any other, so expect somewhat more AI use.

## 1.117.21 — 2026-12-24

**The AI's first requirements draft is a full one, with flows and mockups.** Since 1.117.14 the draft was still thin: often no
flow, screens only as a list, and stories in one line. No migration.

- **A fuller draft.** When the BA step starts, the AI is asked for a real starting requirement: goals, actors, features, a story map with activities, steps and release slices, 5 to 12 stories with 2 to 4 testable criteria each, business rules, one to three end-to-end flows with decisions and lanes, screens, non-functional needs, data, terms and what is out of scope. Proposals it makes from usual practice are marked *Assumption* and come with an open question.
- **Flows and screens are checked by code.** A draft with stories but no flow, or no screens for work people do on a screen, is sent back with exactly what is missing; if it still lacks them, one more bounded AI call adds them to the same version. Work without a user interface says why it has no screens. When the budget or the time does not allow more, the draft is kept and the chat says what is missing.
- **Mockups come by themselves.** Once the draft is saved, Yoda sketches its main screens in the background (up to 6, must-have stories first) as ordinary sketches: the same checks, the deep model, and the same 20 a day. The page shows how many are left, the BA can work meanwhile, and an editor can stop it. **ให้ AI ร่างให้ครบ** under *หน้าจอจำลอง* sketches the screens still without a picture in one go. Nothing is sketched for "no AI", sensitive, restricted, archived or closed work, or once the budget runs out.
- **The deep model writes the first draft.** The draft now runs on the deep model of the project or the department (the drafting model when none is set). It costs more per item than before: one longer draft on that model and up to 6 sketches, all under the project's AI budget. Chat turns stay on the drafting model.
- **Larger changes hold together.** A draft of more than 60 changes is no longer cut in the one-call path, nor refused as a whole when a person edited something else meanwhile. A draft's texts are all translated (before, those past the first 120 stayed in English).

## 1.117.20 — 2026-12-24

**Runners pick up linked repositories by themselves.** Linking a repository to a project used to do nothing on a runner
that was already set up: its tasks waited until the owner ran `yoda-runner setup` again. No migration; upgrade the runner.

- **What happens.** The background service asks Yoda at its start and every 5 minutes which repositories are linked to the
  projects its owner sees (the list setup offers), adds the new ones to its config and takes their tasks from the next
  poll on, with no setup and no restart. Each one is a line in the log. Entries already in the config, such as a
  `clonePath`, are never changed or removed.
- **After the upgrade** a runner also adds repositories its owner left out in setup. For an admin's runner that is every
  active, AI-enabled project. Git on the machine must be able to clone them (`yoda-runner doctor` checks).
- **Turning it off.** `"autoRepos": false` in the config or `YODA_RUNNER_AUTO_REPOS=0` adds none; `"autoReposOff"` lists
  single repositories to keep out. Deleting a repository from `repos` alone is not enough: it comes back while it is linked.

## 1.117.19 — 2026-12-24

**OpenCode 2.x runs under the runner's gate, and is the pinned version (2.6.7).** OpenCode 1.x keeps working. No
migration. **If a runner's machine has OpenCode 2.x, upgrade the runner.**

- **Security: a run no longer joins the user's OpenCode background service.** OpenCode 2.x's `opencode run` sends its
  work to the service the user has running, which has the user's own config: Yoda's rules, plugin and gate were ignored
  and commands ran unasked. The runner now starts 2.x with a private server (`--standalone`), and refuses `extraArgs`
  that would undo that or approve calls. The service's password file is among the files no agent may read.
- **OpenCode 2.x works.** Without a service, 2.x skipped the runner's plugin and offered the model no tools, and the run
  still counted as done. The runner now asks `opencode --version` and writes the config, plugin and gate rules of that
  major: 2.x's keys and tool names, its Code Mode and subagents under the gate too. A run whose plugin does not report
  before the first step is stopped. A major other than 1 and 2 is not started.
- **Resuming.** 2.x makes an empty session for an id it does not know, and runs a known one in the folder it was made in;
  the runner treats both as a lost session before the model is asked, and the round runs fresh with the digest.
- **Installer, runner image and hints** install `@opencode/cli@2.6.7`. An upgrade leaves an installed OpenCode alone; to
  move from 1.x, remove `opencode-ai` first ([install guide](docs/guides/install.md)). Doctor names the tested version
  when another 1.x or 2.x is installed, without a warning, and fails for any other major.

## 1.117.18 — 2026-12-24

**Place the workspace chat where the work needs it.** Buttons at the top right of the design workspace and the
requirements workspace put the chat beside the work (as before, still the default), make it wide, move it below, or hide
it. No migration.

- **Wide** gives the chat more than half of the row. The design or requirement keeps at least 320 px, so on a narrow
  desktop window the chat grows less. **Below** stacks the chat under the work at full width. **Hidden** gives the work
  the whole width; **Show chat** (แสดงแชต) brings the chat back and says when the AI is working or a turn failed.
- **Nothing is lost when you switch.** The text you typed, the queued prompts and a running turn stay.
- **Remembered.** The browser keeps the choice, and it applies to both workspaces.
- **Phones stay as they were:** the chat has its own full-width tab. A project that sends nothing to AI has no chat and
  no buttons.

## 1.117.17 — 2026-12-24

**A working OpenCode of another version is no longer a warning.** No migration.

- **`yoda-runner doctor`, `yoda-runner agent` and the TUI.** When the installed OpenCode's major/minor differs from
  the tested 1.2.26 (for example v2.6.7), the `opencode version` line is now `ok` instead of `warn` (1.117.12), so it
  no longer counts as an issue. It still names the tested version and the command that installs it if a run fails.

## 1.117.16 — 2026-12-24

**Runners update themselves.** The background service on a staff machine installs new releases on its own, so nobody has
to run `yoda-runner upgrade` after each one. No migration. A runner has to be upgraded to 1.117.16 by hand once; from
then on it does the rest.

- **When.** A few minutes after it starts, and then about every 6 hours, the service asks for the latest release (each
  runner at its own moment). When there is a newer one it waits until no task runs, takes no new one, installs it and
  restarts, which takes about half a minute. A running task is never interrupted. Pre-releases are skipped.
- **As safe as the command.** It is the same upgrade as `yoda-runner upgrade`: the release's signature, the checksums, and
  that the new version starts on this machine are checked before anything is replaced. When something fails, the runner
  says why in its log, keeps working with the version it has, and tries again at the next check.
- **On by default; easy to turn off.** `yoda-runner auto-update off` (or `on`, or `status`), `"autoUpdate": false` in the
  config, or `YODA_RUNNER_AUTO_UPDATE=0`. `"autoUpdateHours"` (1 to 168) sets how often it looks. `yoda-runner doctor` and
  `yoda-runner tui` show the setting and the last check.
- **Only where it can work.** The runner image, a checkout, `yoda-runner start` in a terminal and the separate SSH infra
  runner (`yoda-runner-infra`) do not update themselves; the log says so once.
- **Mirrors.** A runner installed from an internal mirror looks at the mirror only: put the version in a file named
  `LATEST` beside the version folders. `yoda-runner upgrade` without `--version` reads it too.

## 1.117.15 — 2026-12-24

**Follow-up fixes to the hand-back channels of 1.117.11, from its security re-review.** No migration.

- **Handing a task in from elsewhere never deletes your draft files unasked.** A workspace hand-off, or applying a
  runner's result, is refused (409 `draft_changed`, with what waits in `waiting`) while your own draft of the task holds
  files or an AI's undecided result. The dialog lists them; open the task to send them, or confirm to delete exactly
  those (`dropDraft` on `POST /workspaces/:id/handoff` and `POST /agent-tasks/:id/apply`). An automatic apply fails
  instead of deleting them, and your own runner does not start such a task.
- **Names of private files stay out of the timeline.** `task.outside_upload` keeps the file's id, type and size;
  `task.outside_proposed` and `task.outside_result` keep how many files the result names. Events recorded by 1.117.11 are
  not changed.
- **Using several outside results in a row keeps what you typed.** *Bring back the earlier draft* returns the last draft
  you typed or edited, not the result before.
- **A file removed in another tab no longer blocks submit.** The task page refreshes its files when a submit answers 404, and
  a file whose removal failed stays in the panel's list.

## 1.117.14 — 2026-12-24

**The AI's first requirements draft also lists the screens.** People almost always asked for them next. No migration.

- **The draft.** When the BA step starts (*New feature*, *Software change*, or any task set to be drafted by the AI), the draft now also adds the main screens its stories and flow imply, each with its purpose, the stories it shows and its states. Work without a user interface gets none. It is still one AI turn and one version with the source `draft`, under the same conditions as before: once per task attempt, never over existing stories or a person's edits, and not for "no AI" projects or sensitive and restricted items. An archived project is now skipped before the AI call, not after it.
- **Mockups stay one click away.** Yoda does not sketch the screens by itself: every sketch is a separate call to the strongest model and uses one of the day's sketches. Each listed screen has its **ให้ AI ร่าง** button.
- **More room for the one-call draft.** With step-by-step drafting off, the first draft may hold 60 changes instead of 30 (and 9,000 output tokens instead of 6,000), so the screens do not push the rest out. Chat turns keep their limits.
- **Page, docs and tests.** The drafting notice and the workflow editor's hint mention the screens; staff guides and the design doc updated; core tests for the drafted screens, a refused screen, the one-call draft, stopping, and the skip conditions.

## 1.117.13 — 2026-12-24

**Knowledge from code: linking a repository starts a read-only onboarding task that drafts the project's knowledge for people to confirm.** Migration 0130 (`knowledge_onboardings`, `agent_tasks.preset_key` allows `codebase-onboarding`).

- **Preset `codebase-onboarding` (เริ่มความรู้จากโค้ด).** A runner agent reads the project's linked repositories read-only (no commands, no web, 30 minutes, 2 USD) and drafts knowledge a new team member needs — what the system is, architecture and modules, key flows, APIs and data, conventions, build/test commands, configuration quirks — as draft entries with sources (`repo`, `path`, `commit`). Drafts await review; a person confirms, edits or discards each one, and the agent can never confirm or share memory. At most 10 repositories per task and at most 20 focused entries are asked for; a task never runs on the gateway's built-in AI (it needs the code).
- **Started automatically when a repository is linked.** `POST /projects/:id/repos` queues the stately `knowledge-onboarding` job, which creates or extends one live onboarding task for the project. Linking a second repository while the task is still queued extends it (up to 10 repositories); linking one while a run is running takes effect on a follow-up task only if that run does not cover it; a repository or default branch that a submitted/accepted task already covered is not redone (`knowledge_onboardings` records each repository and branch). A new repository, or a repository whose default branch changed, is covered by its own later task. A burst of links coalesces to one task; no-AI, archived, over-budget projects and projects with no linked repository get none.
- **Manual re-run and UI.** Staff who see the project can start or re-run onboarding from the Knowledge tab's **ความรู้จากโค้ด** card (`POST /projects/:id/knowledge/onboarding`) or **สร้างความรู้จากโค้ด**; a live task is returned as it is (never duplicated), otherwise a fresh attempt covers every linked repository. The same guards apply (409 with `no_ai`, `project_archived`, `budget_exceeded` or `repo_not_linked`; non-members get 404 and non-staff 403). The card shows start/re-run/running state, a queued notice, ready-to-review and done hints, and the project's onboarding runs. Each task's `agent_task.created` event records the trigger (`auto`/`manual`), `automatic` or `rerun`, and the repositories; submitted runs hand back for people to confirm.
- **Secrets and personal data.** The preset's instructions forbid copying secrets, credentials, `.env` values, personal/patient/staff data or production identifiers into drafts or the report. Onboarding knowledge writes and reports are screened with the same secret/personal-data filter as shared memory: a hit is refused (`knowledge_refused` / `report_refused`) before anything is stored, and the run stays live to submit a redacted draft or report.
- **Tests and docs.** Core coverage for the preset limits, automatic and manual coalescing, covered repositories and changed branches, 10-repository cap, no-AI/archived/budget/repository guards, read-only run pack, draft-with-sources confirmation, secret/personal-data refusals and link/manual routes; portal coverage for the onboarding card's actions and states; admin guide updated.

## 1.117.12 — 2026-12-24

**OpenCode sign-in detection works across 1.2.x and v2.x, with advice when the installed CLI differs from the pinned version.**

- **Login checks in doctor, `yoda-runner agent` and the TUI.** OpenCode counts as signed in when at least one provider has a credential. Doctor first tries `opencode auth list --format json` (v2.x: any provider with a non-empty `connections` array; only a boolean is kept, never a credential value or account label), and falls back to `opencode auth list` text: 1.2.26's `N credentials` footer or v2.x table rows ending in `stored`, with ANSI stripped and headers, empty rows and logout/no-credentials guidance ignored. Provider environment keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`) still count as before; a failed command or unrecognised output keeps the warn hint.
- **Version advice only.** The runner is tested against opencode 1.2.26. When the installed OpenCode reports a different major/minor (for example v2.6.7), doctor adds a `warn opencode version` line suggesting `npm install -g --prefix ~/.local opencode-ai@1.2.26` or `install-runner.sh --executor opencode`; it is advice, not a failure, and login still passes. Checked with v2.6.7: `opencode run` accepts `--format json --session` and the runner's config keys are accepted (`debug config` transforms `autoupdate`, `share`, `snapshot`, `formatter`, `lsp`, `permission`, `plugin`, `mcp` and `instructions`); no known incompatibility is reported.
- **Tests and docs.** Coverage for 1.2.26 text, v2.6.7 text rows, v2.6.7 JSON with connections and with empty connections, provider keys, failed commands, and doctor/agent/TUI output; install, development, operations and parity docs updated.

## 1.117.11 — 2026-12-24

**Better hand-back channels for tasks done outside Yoda: result files in the วางผลงาน panel and a temporary link
an AI assistant can post the result back to.** Migration 0129 (`outside_links`, `storage_removals`, new `task_drafts`
columns, `task_handoffs.channel` accepts `link`).

- **Result files in วางผลงาน.** On a non-code task marked ทำนอก Yoda, a drop box / file picker adds files to the
  person's draft (`POST /tasks/:id/draft/files`, `DELETE /tasks/:id/draft/files/:attachmentId`), with the usual allowed
  types and 25 MB limit; a no-AI project keeps them from AI. Files the result names show as attached or missing.
- **Draft files stay private until submit.** Only the uploader can see or download them, and they join the project's
  knowledge only when the submitted result is accepted. A draft that ends another way (reassignment, give-back,
  cancel) deletes its files. A submit that would send a file the page has not shown is refused (`draft_changed`) and the page shows it.
- **Temporary link for an AI assistant.** The assignee of a non-code task marked ทำนอก Yoda (never in a no-AI or
  archived project) creates a 24-hour link with a copyable instruction, shown once (`POST /tasks/:id/outside/link`). The
  AI uses `GET`/`POST /outside/handback` and `POST /outside/handback/files` with the token as `Authorization: Bearer`,
  or `/outside/handback/:token` when it cannot send a header. Only a hash of the token is stored. One live link per task;
  the assignee, a planner or an admin can revoke it. At most 20 files and 100 MB per link. It cannot submit, approve,
  decide, read the task or download files.
- **The AI's result waits for the person.** It is kept beside the draft; the person uses or dismisses it, and can
  restore the draft it replaced (`POST /tasks/:id/outside/proposal`). Only they can accept its warnings. `PUT
  /tasks/:id/draft` now takes `basis`, so an open page cannot overwrite a newer draft.
- **Operators:** if a reverse proxy logs request paths, drop or mask `/api/outside/handback/` (operations guide).

## 1.117.10 — 2026-12-23

**Pasted JSON results are recognized for the task's form or text, and the brief says the exact JSON format.** No
migration. Fixes the owner's report on 1.117.5 วางผลงาน: the brief asks for a JSON result, but pasting a JSON block
was treated as plain text (or failed as a bundle).

- **What วางผลงาน accepts.** Raw JSON, fenced `json` / `yoda-result` / plain ``` blocks (also several blocks in one
  answer), with or without the `yoda-result` wrapper. A valid `yoda-result/1` bundle is still checked (schema,
  `taskId` / wrong task); a missing `taskId` is allowed as before. Bare form data for a form or decision task
  (`{ "view": "requirements", "stories": … }`, the view's fields with or without `view`/`version`, or
  `{ "data": { … } }`) is wrapped and validated as that task's form, with the view mismatch and the decision's
  attestations-cleared rules unchanged. Malformed JSON, a wrong view, a wrong task or missing form data now block
  with an explicit reason instead of being treated as text. Text results keep plain Markdown; a ResultBundle's
  `text` is used; bare JSON in a text task stays text content (and a JSON array is accepted only for a text result).
- **The brief says the format per task kind.** The hand-back instructions and result template state the expected
  `yoda-result` JSON (`schema`, `taskId`, `kind`): a form task shows its required `data` fields and asks for `data`,
  a text task says plain Markdown is a complete result and no form `data` is required, and a decision says the
  decision is made in Yoda. A "do not send to AI" brief still has no AI instructions.
- **The task page says what was recognized.** After a successful check, the notice distinguishes a recognized form
  from recognized text; warnings stay readable after a result is kept with a reason, and named files in a pasted
  bundle keep their attach note.
- **Tests and docs.** Shared and core coverage for raw/fenced bundles, form JSON with and without the schema marker,
  wrong view/task/malformed JSON, text Markdown/JSON, cleared decision attestations, and the brief wording for form,
  text and person-only tasks; portal coverage for the applied notices. Version 1.117.10, changelog, release docs.

## 1.117.9 — 2026-12-23

**A review or approval that asks for changes now sends the work item back to the earlier step the workflow allows, instead of opening another attempt of itself in the same step.** No migration.

- **Why.** In workflows whose closing review has no same-step work to redo (Research's ตรวจผลการศึกษา, Document's ตรวจเอกสาร and ตรวจรับเอกสาร, Data request's ตรวจความถูกต้องของข้อมูล, Release's อนุมัติช่วงเวลา, Access request's ยืนยันว่าใช้งานได้), choosing **ขอแก้ไข** (changes) reopened the review in that same step as attempt 2 and never returned to the work step. The item now goes back along the step's `sendBackTo` edge with the reviewer's comment as the reason: the target step's tasks open again with the comment as feedback, the current step's review is rejected once (not retried), and the item returns when the target step is done for a fresh review attempt.
- **Same rules as manual send back.** The rejection reuses the D14 send-back path: the work item and project must be active (an archived project refuses the decision as `project_archived`, 409), the reviewer may act because they hold the review/approval task, non-PM reviewers are held to the edge's `maxSendBacks` limit (`send_back_limit`, 403) while a PM or admin may exceed it, pending `step_advance` proposals are superseded, open discussions withdrawn, the target step's people and PMs are notified, `task.rejected` + `work_item.sent_back` are recorded and the decision is captured; a requester's rejection sends one notification (send-back), not two.
- **Unchanged where the step does its own work.** A review/approval with a work (non-decision) task before it in its own step, directly or through another decision, still redoes in place instead of sending back, e.g. `approve-design` after `review-feasibility` in New feature, `review-code` after `implement` in New feature, Software change, Bug fix and Quick change, or `close` after `smoke-check` in Release. Manual send-back and its limits are unchanged.
- **Docs and tests.** Core regression tests cover Research end to end (reject → study reopened with feedback, no attempt 2 of the review in close, return → fresh review attempt 2 approves), Data request, Document (review and requester acceptance), Release, Access request, same-step reviews (code review, design approval), a non-PM reviewer's limit and PM override, notifications and an archived project's refusal; the staff guide (Thai and English) explains the behavior.

## 1.117.8 — 2026-12-23

**A design workspace drafts its first version automatically when it is first opened.** No migration.

- **What changed.** Opening a design task that has a design workspace (including one on a custom workflow, an item
  started before 1.92.0 with the design turned on, or a seeded workspace no one has drafted yet) seeds it as before and
  starts one AI turn to fill the design: components, sequences, tables, APIs, decisions, risks and impacts, from the
  agreed requirement and the exploration report (with the agreed mock screens where there are any). The SA no longer
  has to type the first prompt or rely on a separate AI draft task. The workflow's `draft-design` AI task still works;
  when both paths see the same workspace they make one draft, never two.
- **Default and safe.** The workspace opens immediately with the seeded requirement visible and the drafting notice
  (`workspace.design.drafting`) while the AI works; when it finishes, version 2 (`source: draft`, by the AI) shows the
  full design model, the chat reply and the normal history. No draft is started for a no-AI project, a sensitive or
  restricted item, an archived project, a finished or cancelled item, an unavailable model or over-budget AI (the chat
  says why and the seed stays editable), or when the workspace already has a person's edit, chat message or a completed
  draft. A second open, refresh, another viewer or a rerun of the job never starts a second draft; a workspace with only
  the seed and a rebase still gets its first draft. Re-logged failures (including a turn already running) are recorded
  as `workspace.drafted` with a null version and reason, and no second attempt is made on reopen.
- **Limits and audit.** The automatic draft takes the workspace's one turn slot and is tracked as a system turn, so
  **หยุด** stops it; it respects the project's AI budget and model availability through the gateway and is not counted
  against anyone's daily turns. `workspace.draft_started` and `workspace.drafted` events record the run, the new
  `design-draft` job is exclusive per workspace, and timeline labels now say "in a workspace" for both requirements and
  design drafts. Portal adds the design drafting notice; core and portal tests cover first open, seeded, rebased,
  already drafted/edited/chat, no-AI, archived, unavailable, over-budget, turn-busy, idempotency and the existing
  `draft-design` task dedupe; docs updated.

## 1.117.7 — 2026-12-23

**Stop and undo the latest AI prompt in the assistant chat and the workspace chat.** No migration.

- **Stop while it answers.** The assistant chat keeps its stop button in the composer. The requirements and design
  workspace chat now has its own stop button in the composer too (next to send, while the AI works), even when the
  input already holds a queued prompt: pressing send still queues, and stop cancels the running turn and holds the
  queue until the person sends it or sends something else. `POST /workspaces/:id/turn/stop` already guarded the asker, owner, PM or admin; the composer uses
  it, and the turn aborts cleanly with no reply, version or failure line, clears the turn slot and ends the busy
  state. `POST /conversations/:id/stop` keeps its own-turn rule.
- **Undo and edit the last prompt.** When the caller's own prompt is the latest message in the chat, the composer
  offers an undo button (arrow back) that stops a running turn if needed, removes the prompt and the AI's reply (or
  failure/stopped line) and puts the exact prompt back in the box, focused, with its file chips in the assistant chat
  and its `@mentions` in the workspace chat. New routes: `POST /conversations/:id/undo` (`{ messageId? }`) and
  `POST /workspaces/:id/turn/undo` (`{ messageId? }`), returning the prompt plus, for the workspace, the full view.
  A repeated or concurrent double click with the same message id removes the exchange once (it never borrows the
  earlier exchange); an in-flight undo for the same person and chat returns the same result.
- **Nothing typed is lost, no turn is refunded.** Undo waits while the box holds unsent text or files. An undone
  workspace turn still counts against the day's AI turns. Other open pages of the thread drop the exchange too.
- **Workspace rollback keeps history.** An undone workspace turn is stopped and awaited first (so it cannot commit
  later); the prompt and its AI reply/failure lines are deleted, pins the turn marked sent return to open, and a
  version only that turn made is rolled back as a new restore version equal to the previous version on its line. The
  AI version stays in the history; `workspace.turn_undone` (and `workspace.turn_stopped` when a turn was stopped) is
  recorded.
- **Conservative refusals.** Undo refuses with a clear reason instead of losing work: someone else's message came
  after the caller's, the latest prompt belongs to someone else, another person's turn is running, the workspace head
  moved, the version was agreed, the project is archived, or the completed exchange left irreversible side effects.
  In the assistant chat side effects are cards/actions, intake tool steps, intake rows changed by the turn, card
  answers or a changed focus project; in the workspace they are sketched screens/rounds (the turn's partial sketches
  are dropped when it is stopped). Refusals are 409/422 with reasons; auth and project scoping stay as before (staff
  who see the workspace, requesters refused).
- **Changelog and docs.** Staff guides (Thai and English) explain the buttons and the refusal rules; the core tests
  cover stop, undo while running and after completion, workspace head rollback, refusal cases, auth/cross-project and
  double clicks, and the portal tests cover the composer stop/undo buttons and restored text, mentions and chips.
  Version references and the README badge are 1.117.7.

## 1.117.6 — 2026-12-23

**Archiving and restoring projects.** A project's PM or an admin can archive it and restore it later.
Migration 0128 (`projects.archived_at`).

- **Who and how.** On a project's page an admin or its PM gets **Archive project** (เก็บโครงการเข้า Archive): a confirmation explains that it hides the project from active lists and stops new work, with an optional reason. An archived project's page shows the read-only banner, stays viewable with its members, history, repositories, knowledge and tabs, and offers **Restore project** (กู้คืนโครงการ) to an admin or its PM. Ordinary members, outsiders and requesters are refused (403); the shared space (งานส่วนกลาง) can never be archived (409 `shared_space_not_archivable`).
- **API.** `POST /projects/:id/archive` and `POST /projects/:id/restore` take an optional `{ "reason": "…" }`, set `status` (`archived` / `active`) and `archivedAt`, return the project detail, and record `project.archived` / `project.restored` on the project's timeline with who, when and the reason. Repeating either is a no-op (no duplicate event, the original `archivedAt` kept). The project list returns both active and archived projects for the portal's split.
- **Archived means read-only.** Archived projects leave active project lists, the project directory, search and project pickers. They take no new work items, requests, edits (project settings, members, work items, knowledge, chat threads), agent tasks, project-bot changes, runner task claims or agent-task claims, and the assistant does not answer in their threads. Members, roles, linked repositories, history and existing runs' bookkeeping stay; restoring returns the project to active work. The workspace read-only guard and portal banner already used for archived projects now agree with these checks.
- **Projects page.** The **Active** / **Archived** tabs now show even when nothing is archived yet, so archived projects (and their Restore action) are discoverable. Every project picker filters to active projects.
- **Tests and docs.** Core coverage for permissions, shared-space refusal, status/archivedAt/events, idempotency, list/directory/search exclusion, blocked work/agent/runner paths and restore; portal coverage for archive/restore helpers, i18n and page wiring; admin guide updated.

## 1.117.5 — 2026-12-23

**The task page's รับงานนี้ assigns a marked task to a planner too, and the result field appears once it is theirs.**
No migration.

- **A planner (PM or admin) who holds the task's role can take a task marked ทำนอก Yoda.** Before, รับงานนี้ sent
  only the mode to `PUT /tasks/:id/outside`; a planner marking a task with no assignee was left unassigned on every
  call, so the button did nothing and วางผลงาน never appeared (`canPaste` stayed false). The call now takes an
  explicit `take: true` (shared `OutsideMarkInput`, the same route and service): it assigns the task to the caller
  under the same rules as `canTake` for a member (unassigned, current, not a decision or OWNER task, the caller is a
  member with the task's role), keeps who marked it and why, and records `task.assigned`. Marking outside with no
  assignee still leaves it waiting for a taker; taking never reassigns a task already assigned to someone else
  (409 `already_assigned`), and a blocked project is refused as before.
- **The task page says what to do next.** A marked task not yet taken says to press รับงานนี้ first; once it is the
  caller's, the card shows the brief and **วางผลงาน** with the result hint (Thai and English).

## 1.117.4 — 2026-12-23

**Queued prompts in the workspace chat** (พรอมป์ที่รอส่ง). No migration.

- **Type ahead while the AI works.** On the requirements and design workspace chats, the textarea no longer locks
  while the AI is busy. A prompt sent with Enter or the send button (and its @mentions) waits in a visible queue above
  the composer, marked *queued* (รอส่ง), with edit (แก้ไข) and remove (ลบ) before it is sent. Several prompts queue and
  are sent in order, first in, first out. The suggestion chips stay disabled while busy as before.
- **Sent when the turn finishes.** When `busy` turns false the first queued prompt goes out, then the next after that
  turn ends. The queue waits until the parent actually starts the turn (never sending two at once), and a send error
  keeps the existing error message, puts the failed prompt back at the front, and stops the queue until it is edited
  or removed.
- **Kept, with a notice, when it cannot send.** A closed chat (no AI, sensitive item, read-only, or turns used up) or
  `turnsLeft` 0 does not drop the queue: the prompts stay visible with a clear notice that they cannot be sent now
  (`workspace.chat.queued.limit` / `.closed`). Thai and English strings are in both portal locales.

## 1.117.3 — 2026-12-23

**Switch the coding agent without hand-editing the config: `yoda-runner agent` and a terminal UI.** Follows the
owner's report after 1.117.0: trying or switching Codex/OpenCode meant editing
`~/.config/yoda-runner/config.json`, installing the CLI and signing in separately. No migration.

- **`yoda-runner agent [claude|codex|opencode]`.** With no argument on a terminal it shows the current coding
  agent, then for claude, codex and opencode its CLI version (or missing) and whether it is signed in, and asks
  which to use. With a name it switches `executor` in the runner config (`YODA_RUNNER_CONFIG` honoured): the rest
  of the config is kept, validated by the schema, written atomically with mode 0600, and no reinstall or upgrade
  is needed. A runner that is not configured yet gets a clean error. When the chosen CLI is missing it prints the
  pinned install (`@openai/codex@0.179.0`, `opencode-ai@1.2.26`, `@anthropic-ai/claude-code@2.1.332`, or
  `install-runner.sh --executor NAME`); on a terminal it offers the npm install, default no, and never installs
  without a terminal or with `--yes`. It prints the exact sign-in step (Codex: `CODEX_HOME=<codexHome> codex login`,
  or `OPENAI_API_KEY` / `CODEX_API_KEY` for the service; OpenCode: `opencode auth login` as the runner's user or a
  provider key such as `ANTHROPIC_API_KEY`; Claude Code: `claude` then `/login`, or its key), restarts the
  background service when one is installed, then runs and prints `doctor` for the new agent. Doctor's missing-CLI
  and sign-in messages now point to `yoda-runner agent`.
- **Setup and pair reruns offer the switch too.** Rerunning `yoda-runner setup` or `pair` on an already configured
  runner asks whether to change the coding agent (default no; `--yes` or no terminal keeps the current one).
  `pair` with a code for the same Yoda on a one-instance runner updates that instance instead of adding a duplicate.
  The installer's existing upgrade-in-place path is unchanged and still asks nothing.
- **`yoda-runner tui`.** A dependency-free terminal menu, also opened by bare `yoda-runner` on a terminal (scripts,
  pipes, `help` and `--help` keep the usage). It shows runner status — version, config path, configured instances,
  current agent with each CLI/sign-in, service state and doctor summary — and actions to switch agent, show
  sign-in/install guidance, run doctor, restart the service, refresh status and exit. Arrow keys, number keys,
  Enter, Esc to go back, `q`/Esc to quit and Ctrl+C (even while an action is pending); works over SSH, restores the
  terminal in every path, and prints usage without a TTY.
- **Docs and tests.** README, the install guide, the development runner reference and the operations runbook (Thai
  note included) describe the commands. Tests cover config preservation and validation, mocked doctor/service
  calls, missing-CLI instructions and install consent, setup/pair reruns, and TUI menu/render/raw-mode restore and
  Ctrl+C handling.

## 1.117.2 — 2026-12-23

**A confirmed request waits in the inbox, whoever confirms it**, and the chat intake keeps every request apart (the
owner's test). Migrations 0126, 0127.

- **A PM's or admin's own request no longer becomes a work item at once.** That was the cause of the report: with
  triage on, a request confirmed in the chat by the project's PM (or an admin) skipped the inbox without saying so.
  The workflow's confidence on the card had nothing to do with it. The same silent shortcut is gone from work-item
  actions of discussions and meetings, and from *propose work item* in a project thread. Every confirmed request now
  waits until a triager accepts it.
- **What may start without triage is a project setting**, under **Members & settings** → **Triage rules and labels**.
  *Confirmed requests may start at once* is **off by default, also for existing projects**: on, it brings back the
  PM's shortcut and, in an auto-assign project, the AI's (within the skip rules of 1.111). *Incidents start at once*
  is on by default, as before. **After upgrading, an auto-assign project whose AI took requests on itself needs the
  first switch turned on to keep doing so.** Projects with triage off are unchanged.
- **New work item**, for a PM, files a request unless *Start work now* is switched on in the dialog. Importing an
  issue or a branch is still direct, and Yoda Tester defects still start at once.
- **Several requests in one conversation.** When a person splits what they asked, the assistant makes one draft per
  request (at most six open), each with its own questions and its own summary card; several cards can wait for a
  confirm at the same time, on the web, LINE and Telegram. If the assistant forgets a draft, core itself attaches its
  next question or its card to the same reply. A summary sent while the assistant is still answering stays sent.
- **Questions are shown, and not asked twice.** The question is on the card, above its buttons. The assistant is told
  when no question of its is open. While an intake is open, all its messages go to the model: before, a long answer
  could look like a new topic and older messages were dropped, so it asked again what had been said. Answers that a
  changed request type has no field for go back to the model instead of being lost.

## 1.117.1 — 2026-12-23

**The SRS and the next step of work carry the agreed workspace mockups.** No migration.

- The SRS preview and handed-in document show each mockup next to its first story, with its name, a short caption
  and the round shown. Other stories point to it. The Screens section lists every screen, including any still
  waiting for a picture. A screen without a story appears there.
- The preview fits a desktop screenshot at full width. On smaller displays, use **View at full size** to read the
  detail. Downloading Markdown embeds the same PNGs in the file. Flow diagrams still use Mermaid.
- Yoda selects the round ready at agreement, including hand edits and adopted alternatives. When there was no
  picture then, it uses the latest ready round. Handing in the document fixes its round references so later edits
  leave that result intact.
- Handing in the SRS also attaches the selected screens for the next step: each screen's HTML page (or runner
  screenshots) and a `screens.json` manifest with its key, name, caption, stories, states and round. The design
  workspace, its document and its AI see those screens, and the design hand-off keeps the references for review
  and implementation.
- Requester acceptance and UAT tasks can read the SRS screens pinned by the hand-off, including an adopted
  alternative's hand edit. Requester sign-off's plain view shows the same selected rounds.

## 1.117.0 — 2026-12-22

**Codex and OpenCode as runner agents, at parity with Claude Code** ([parity matrix](docs/design/coding-agents-parity.md)).
A runner's coding agent is now Claude Code, Codex (no longer "experimental") or OpenCode (new), for every kind of
runner work: code rounds and follow-ups, reviews, mockups, office work, infra plans and `yoda-runner take`. No
migration.

- **One set of rules for every agent.** Codex and OpenCode have no rule flags like Claude Code's, so each of their
  tool calls goes to a gate in the runner first: Codex through `PreToolUse` / `PermissionRequest` hooks, OpenCode
  through a plugin written per run. The gate decides by the same deny and allow lists the Claude executor passes,
  runs the tool sandbox's `yoda-check` hook, and asks the run's supervisor (its policy, Yoda's AI, a person) about the
  rest, so masked `.env` reads, the token saver and approvals on the task page work as for Claude Code. Both fail
  closed: a Codex hook that fails blocks the call, a run with a command that did not reach the hooks is stopped, and OpenCode's own permissions deny every
  tool until the runner's plugin has loaded. Codex also keeps its own sandbox (`workspace-write`, `read-only` for a
  read-only task); a call asking to leave it always goes to Yoda's AI and a person as such, never allowed by the policy.
- **Security review of #236.** `apply_patch` read exactly as Codex reads it (an indented header no longer passes);
  OpenCode's grep and read never show a `.env` file's values, and no agent writes one; Codex's commands get no
  provider key or Codex home; the host's `OPENCODE_*` and `CODEX_*` settings never reach the agents; the agents'
  sign-ins are denied to the file tools; a Codex run whose work root is in a temp folder is refused. After its
  re-reviews:
  - A patch with a control character or unusual white space (U+0085, U+2028, U+00A0, U+FEFF, zero-width characters)
    at the start of a line or in a `***` / `@@` line is refused. Inside a changed line's text any Unicode is fine,
    and CRLF line endings too.
  - Every path is resolved through its links before the `.env` check: a link to a folder reaching a `.env`, or a
    hard link to one, is the `.env`, and a link out of the run's folders is refused.
  - A Codex hook that dies without a word still blocks, and a refusal reads as the runner's reason alone.
  - After every Codex or OpenCode turn the runner compares, by SHA-256, git's config, hooks, `HEAD`, alternates and
    `.gitmodules`, the `.env` files and the runner user's own folder, shell and git settings. A change stops the run,
    and git's files are put back.
- **Their own settings, the runner's rules.** Codex runs with a home of the runner's own (`codexHome`, default
  `~/.config/yoda-runner/codex-home`; sign in with `CODEX_HOME=… codex login`) and none of the user's config, hooks,
  repository `AGENTS.md`, bundled skills or memories. OpenCode keeps only the user's model and providers; project
  config, plugins, formatters, LSP servers and snapshots are off.
- **The agent baseline for all three.** Instructions and shared memory, skills and agents reach Codex
  (`developer_instructions`, skills, roles) and OpenCode (`instructions`, `skills/`, `agents/`).
- **Sessions, steps and usage.** Codex and OpenCode sessions are kept and resumed for follow-ups; the task page shows
  their steps; usage is reported (OpenCode with cost; Codex reports no cost).
- **Setup, doctor, installer and image.** `yoda-runner setup` asks for claude, codex or opencode and says how to sign
  in; `doctor` checks each agent's CLI and sign-in; `install-runner.sh --executor codex|opencode` installs the pinned
  `@openai/codex@0.179.0` or `opencode-ai@1.2.26`; the runner image carries all three. `allowExperimentalCodex` is no
  longer read. Codex and OpenCode runners now report sandboxed tool tags.
- **Work in your own agent.** `yoda-runner take --agent opencode`, and OpenCode in the task page's agent list (a runner
  before 1.117.0 does not know `--agent opencode`).
- **Not at parity, by design or for lack of the feature:** Claude Code's auto mode and `agentSettings: "user"` are
  Claude Code only; Codex reports no cost; plugin slash commands and the host setup scan stay Claude Code only for
  now. Details in the matrix.

## 1.116.3 — 2026-12-22

**An infra runner has no AI, in the portal and in the installer.** Migration 0125.

- **Runners → Add runner, kind Infra** no longer shows the account (AI) type, and none is stored. An infra runner runs
  no coding agent. Core refuses an account type for an infra runner (`infra_account_type`) and requires one for every
  other runner (`account_type_required`). The database enforces the same rule: the migration clears the account type
  of existing infra runners, including the one a task runner's code adds. The Runners list shows a dash for them.
  Runners older than 1.116.3 still get a value in what they read about themselves, which they ignore.
- **The installer asks core what the code is for before it checks or installs anything.** It reads the pairing
  information with curl. With a code for an infra runner (or `--abilities infra-ssh` without `tasks`), it no longer
  looks for or offers the claude CLI, a Node.js of the user's, git or the user's task runner. The infra runner brings
  its own Node.js, root's, under `/opt/yoda-runner`. A task runner's code that also allows an infra runner still gets
  the coding agent when the machine works tasks too. When core cannot be asked, the installer behaves as before.

## 1.116.2 — 2026-12-22

**The requirements workspace's hand editing, fixed after the owner's test** (#186, #187, #190). No migration.

- **A card dropped on the story map lands.** Dragging worked but the drop did nothing, on every item: the page keeps
  the workspace in a deep (reactive) ref, and `applyOps` clones its model with `structuredClone`, which refuses a Vue
  Proxy (`DataCloneError`). The drop handler threw before it sent the move, so the map only showed the empty
  *not on the map (0)* box it opens while a story is dragged. Alt+arrow moves failed the same way. The map's move
  helpers now work on a plain copy; a story is placed, moved between cells and back, and each move is a version as
  before. The dev mockup never showed it (its sample model is not reactive).
- **A finished or cancelled item's workspace is read only, for everyone.** Before, admins and the project's BA, PM
  and SA could still drag the story map, edit the diagram canvas and the mock screens of a done item. Now core gives no
  edit right there (`canEdit` false, the new `readOnly` reason `item_done` / `item_cancelled`, like `project_archived`)
  and refuses every change with 409 and that reason: operations (the map's moves too), the hand edit of a mock screen,
  sketches, the chat, agreeing, asking, pins, alternatives and hand-off. An AI turn running when the item closes keeps
  no version. The page shows a short note above the pictures saying why (also *not an editor*), with no drag and no
  edit controls on the story map, the diagram canvas and the mock screens, and the chat column says the same reason.
- The dev mockup has `done`, `done-screens` and `done-diagram` views of a finished item.

Screenshots: `docs/design/screenshots/hand-edit-fixes-1.116.2/`.

## 1.116.1 — 2026-12-22

**The peer invite after its re-review** (re-review of #234). No migration.

- **A key back in the site needs one invite (R1).** A peer a runner dropped because it left the site (`left_site`) is
  taken again from an introduction signed after the drop, or from the peer list an inviter answers this runner's own
  join with. Re-confirming a removed key and making one invite on any runner of the site therefore restores the whole
  mesh again. A key a person removed by hand still comes back only with `peers add` or an invite made on that runner.
- **No polled message is lost (R2).** If the runner cannot take the peers file's lock (or read the file) after core
  handed over its messages, it keeps them in memory and takes them first in the next round.
- **`--peer-invite -` with no terminal (R3)** now fails at once, before anything is installed, and says to pass
  `--peer-invite FILE` instead. Before, the installer ignored the flag without a word.
- **A 1.115.0 account record (R4)** is taken only if the home's birth time, where the system has one, is not later
  than the record. A home made again by hand that got the same inode no longer passes.

## 1.116.0 — 2026-12-22

**Server operations over SSH, set up in a few clicks: phase 3, the peer invite**
([design](docs/design/2026-12-21-infra-easy-setup.md) §4.3 a, decision E5 as approved). A second (or later) SSH runner
of a site is trusted by the runners already there, and trusts them, without anyone typing a fingerprint or editing
JSON. Migration 0124 (`infra_peer_messages`; `infra_runner_keys.peers`, `peers_reported_at`).

- **The invite.** On a runner in the site, `sudo yoda-runner-infra ssh invite` (or `yoda-runner ssh invite` as the
  runner's user) prints a one-time `YODA-PEER-…` invite: the runner's fingerprint, an id and a 128-bit secret made and
  kept on that machine, valid 30 minutes. The new runner's installer asks for it (or `--peer-invite FILE`, or
  `yoda-runner ssh join`, which asks for it or reads it piped in). The invite itself as an argument is refused, since
  shell history and sudo's log would keep it.
- **The exchange, relayed by core.** The new runner sends a join request MAC'd with the secret; the inviter checks it,
  adds the new key, answers with its own peers (MAC'd the same way) and introduces the new key to each of its other
  peers, MAC'd with a key only those two runners derive (X25519 between their own keys). Core passes the messages on
  (`infra_ssh_peer_send`, `infra_ssh_peer_poll`; only between keys confirmed in the same site; once each; audited
  `infra.peer.*` with fingerprints and codes only) and cannot make or check a MAC, so it cannot add a peer. A wrong MAC
  burns the invite; an expired or used invite is refused. Introductions are bound to the invite and their time, taken
  once and within a day, and sent again until they go; the inviter refuses a joiner from another site; a refusal ends
  a join only when the inviter MAC'd it.
- **Peers in their own file.** `infra-ssh-<instance>.peers.json` (0600, next to the sealing key); `infra.sshPeers` from
  the config is moved into it once. `yoda-runner ssh peers [list|add|remove]` keeps the hand path. No restart needed:
  the runner reads the file before each SSH check, so a removal applies at once whatever core does, and it holds the
  file's lock only while it changes the file, never while it talks to core. A removed key is remembered: no
  introduction or list brings it back, only `peers add` or a new invite.
- **Removal told by core.** A runner drops a peer that is no longer a confirmed key of its site (removed, changed,
  revoked) at its next SSH check: core can only narrow who a runner seals to.
- **The Vault page** shows, per runner key, the runners of its site it does not seal to yet.
- **Installer.** `--peer-invite`, the question, and a root-only wrapper `sudo yoda-runner-infra …` that runs the runner
  as its own user (also written on upgrade).
- **Final check of #233, F1.** The `yoda-ops` an earlier wizard run made is used again only while its password field is
  still `*` (or `!*`), and the record also holds the home's birth time where the system has one; a record left by an
  account removed by hand goes when a run finds no account. A record written by 1.115.0 (no birth time) is still taken
  and written again with it. Where the system has no birth time (busybox `stat`, overlayfs), the check rests on the
  uid, the home's inode and the password field.
- **Docs.** Runbook §8l (the peer invite, the peers file, removal), admin guide, staff guides (English and Thai).

## 1.115.0 — 2026-12-21

**Server operations over SSH, set up in a few clicks: phase 2, the Add server wizard**
([design](docs/design/2026-12-21-infra-easy-setup.md) §4.4, decisions E6–E9 as approved). Admins and infra operators
add a server from **Infrastructure → Add server**: where it is, its host key trusted in the page, then an existing
account's password used once (or a snippet run by hand) to create `yoda-ops`, and a first fact run. Migration
`0123_infra_add_server` (the `bootstrap` job kind). Runners: 1.115.0 for the bootstrap job (older runners never take
it); everything else keeps working with older runners.

- **Where.** Site, address and port, name, owning project, environment, criticality, patient data, no AI
  (`POST /infra/add-server/start`). A known address and port opens that server; otherwise a host asset is made with
  the project as owner and its SSH access set. The site must list its runner addresses (`from=`) and have a confirmed
  runner. A runner of the site reads the host key at once.
- **The host key (E6).** The fingerprints in full, how to read the server's own on its console, and **Trust**
  (`POST /infra/add-server/:id/trust`): pinned as a vault manager's (`via` `wizard`). Production and patient-data
  servers need the "I compared it" tick (`compare_required`); the tick is recorded in `infra.hostkey.pinned`.
- **A password used once (E9).** The account and its password (and a different sudo password if needed) are sealed in
  the browser to every confirmed runner key of the site, bound to a random bootstrap id and to this server only
  (address, port, account, trusted fingerprint), with a 15-minute expiry inside the seal (`expiresAt`, new in sealed
  passwords). `POST /infra/add-server/:id/bootstrap` queues a `bootstrap` job; core keeps the seals in the job only
  and wipes them when it ends, fails, expires or is cancelled (`infra.bootstrap.password_discarded`). The runner
  checks the seal's bootstrap id, expiry and target, uses a bootstrap id once (the generations file), checks the
  site key's public half, logs in once (pinned key only), checks sudo (`sudo -S -k`), and runs its own fixed script
  as root: `yoda-ops` with no usable password, its `authorized_keys` (only the site key, `restrict`, `from=` the
  site's addresses plus the runner's own as the server sees it), `/etc/sudoers.d/yoda-ops` written (`visudo -cf`) or
  removed, and the `sshd -T` checks. Then it logs in as `yoda-ops` with the site key (and `sudo -n` for full). Any
  failure undoes the script's changes; only codes are reported.
- **Or a snippet.** `POST /infra/add-server/:id/key` makes (once per site and mode) and returns the site key, its
  `authorized_keys` line and the same script as a paste-into-root snippet; **Check** (`POST …/check`) attaches it
  and starts the fact run.
- **Sudo none or full (E7).** **yoda-ops** (`NOPASSWD: ALL`) or **yoda-ops (no sudo)**: one generated key per site and
  mode, scope the whole site.
- **The first fact run** runs for the admin or infra operator who added the server, even outside its project (only for
  a server the wizard created or one with no login yet); the page follows it (`GET /infra/add-server/:id/progress`).
- **Security review of #233.** M1: the one-time password is sealed under its own AAD (`ys1|bootstrap|…`), and a
  runner refuses a vault credential carrying `expiresAt` or a bootstrap decision. M2: the sudo mode, the site key's
  fingerprint and the `from=` list are sealed with the password in the browser and checked by the runner
  (`sealed_mismatch`); the site key must exist first (`key_pending`). M3: an existing `yoda-ops` is reset (password
  locked, other keys removed; uid 0 refused; replaced by N-A below), root never writes or chowns through the account's home (done as the
  account; linked `~/.ssh` or `authorized_keys` refused), and with no sudo an account sudo lets in elsewhere is
  refused. M4: the first fact run skips the project rule only for a server Add server created or one with no login;
  another login is replaced only with **Replace** (`credential_in_use`). L1: a key pinned before is confirmed in the
  wizard, and a password goes to a production or patient-data server only after a recorded comparison
  (`infra.hostkey.compared`). L2: a failure restores the earlier `authorized_keys`, password and sudoers from a
  root-only record (`/var/lib/yoda-ops-setup`). L3: the new login is closed before the undo, and an undo that could
  not remove the account is reported (`undo_failed`). L4: the installer's infra part also refuses `YODA_RELEASE_PUBKEY`
  and `YODA_RELEASE_BASE_URL` from the environment unless `--allow-test-hooks` (`--base-url` stays fine). Nits: root's
  script gets no stdin, the snippet leaves no state behind, a home that existed before is kept on undo, and the page
  shows a known server's stored settings.
- **Re-review of #233.** R1 (replaced by N-A of the re-check below): an existing `yoda-ops` also loses its login shell (`/bin/sh`), cron and at jobs, systemd
  user units, lingering and every running process before sudo is granted (`busy` when one survives); proven in debian
  and alpine containers. R2: a site key is made only by a runner of 1.115.0 or later, which records it; only that
  runner takes the bootstrap and installs only a key it made (`site_key_unverified`); the page shows the key's
  fingerprint and `from=` and asks to compare them when new to the browser or changed. R3: only the first fact run of
  the Add server run that created a server, by its starter, within two hours, skips the project rule. R4: a bootstrap
  not attached is shown and audited (`infra.bootstrap.not_attached`), and the page notes a reset. R5:
  `yoda-runner upgrade` refuses `YODA_RELEASE_PUBKEY` and `YODA_RELEASE_BASE_URL` from the environment unless
  `--allow-test-hooks`. Nits: no state left by a refused run, `LC_ALL=C`, one root-only record per run (`nostate`),
  and consent to replace one login does not replace another.
- **Re-check of #233.** N-A: an existing `yoda-ops` is no longer reset; one Yoda did not make is refused untouched
  (`exists`: remove or rename it first), and only the one an earlier run made is used again, known by a root-owned
  record (`/var/lib/yoda-ops-setup/account.made`: uid, home and its inode, so an account made again by hand with the
  old uid is refused too); proven in debian and alpine containers with a planted setuid file. N-B: `yoda-ops` itself is
  refused as the login (portal, core, runner: `login_is_ops`) and the script refuses a run through sudo by `yoda-ops`
  (`self`). Nits: while a bootstrap waits, the page names the runner that made the site key when it is offline or
  removed and says what to do; a slow runner test gets a longer timeout.
- **Re-review fixes of 1.114.0.** L6: the installer's infra part refuses `YODA_INFRA_ROOT` and `YODA_NODE_DIST` from
  the environment unless `--allow-test-hooks`. N1: an infra user's home with `.` or `..` in it is refused. N2: a
  re-pairing that keeps a key confirmed reports it with no site (`siteId: null`), and the SSH runner refuses a key
  with no site.
- **Docs.** Runbook §8l: *Add a server the easy way* before the manual path. Admin and staff guides (English and Thai).

## 1.114.0 — 2026-12-21

**Server operations over SSH, set up in a few clicks: phase 1** ([design](docs/design/2026-12-21-infra-easy-setup.md),
decisions E1–E4 as approved). An admin makes one pairing code; on a Linux machine the installer does the rest:
the separate OS user, the runner's config and sealing key, the system service, and the key confirmed into a site.
Migration `0122_infra_easy_setup` (`runner_pairings.infra_allowed`, `infra_apply`, `infra_used_at`, `site_id`;
`infra_runner_keys.confirmed_via`, `fingerprint` for keys confirmed before). Runners: 1.114.0 for `pair-info` and
pairing with the sealing key; older runners and runbook §8l's manual path keep working.

- **Pairing confirms the sealing key (E1).** `yoda-runner pair` with an infra runner's code makes the sealing key
  first and sends its public half with the code. When an admin made the code, core confirms the key in the same
  transaction (`confirmed_via` `pairing`, audited `infra.runner_key.paired`); the vault page says "confirmed by the
  pairing code". A code made by someone who is not an admin, or a runner without `infra-ssh`, leaves the key pending
  for the typed confirmation, as does a key registered later with the runner token alone. A runner paired again with
  a new key keeps its site; the old key's sealed copies are deleted, as for any key change.
- **A site by itself (E2).** The key joins the site the code names, else a new site named after the network of the
  address the runner reaches core from (`10.20.0.0/24`, then `10.20.0.0/24 (2)`), with that address as its `from=`
  (audited `infra.site.created`). It never joins an existing site unless the code names it. A runner that reports no
  such address gets no new site (one never starts without `from=`): its key stays pending (`no_address`). The host
  name a runner reports keeps only host name characters.
- **One code, two runners (E3).** An admin's code for a task runner may also allow one infra runner on the same
  machine (**Also server operations over SSH on this machine** in Add runner): `POST /runner-pairing` with
  `role: "infra"` and the key creates it (`<runner>-infra`, `infra` and `infra-ssh`, owned by the admin who made the
  code). It gets `infra-apply` only when the code allows it (**It may also run approved changes**, the code's ceiling,
  `pairingInfraApply` / `infraApply`) and the machine asks. `POST /runner-pairing/info` says what a code would pair
  without using it (same rate limits). `POST /runners/:id/pairing` takes `{ infra, infraApply, siteId }` (admins).
  **Pair again** cancels the runner's older codes, the infra half of a used one included. Only an admin adds or
  removes `infra`, `infra-ssh` or `infra-apply` on a runner (`PATCH /runners/:id`, 403 for its owner otherwise).
- **The installer (E4).** `install-runner.sh` asks for the address and the code, reads what the code allows, and asks
  whether to set up server operations (and `infra-apply` when the code allows it, and tasks);
  `--abilities tasks,infra-ssh,infra-apply` and `--infra-user` answer without questions. With a task runner's code
  `--yes` never adds it (with an infra runner's code it does). On Linux, as root, it downloads Node.js (nodejs.org's
  checksum) and the runner (the release's signature and checksum, checked again) into a directory only root can write
  and installs them in `/opt/yoda-runner`: nothing comes from the installing user's home, PATH or downloads, no
  symlinks are kept, and every upgrade checks again. Then it creates `yoda-infra` (system user, home
  `/var/lib/yoda-infra` 0700, no shell, no sudo; `--infra-user` is never root or the installing user, and an existing
  one must be a system account with no shell, home under `/var/lib`), pairs as that user and installs
  `yoda-runner-infra.service` (`ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges`, no capabilities,
  restricted address families, namespaces and system calls). A rerun upgrades it. macOS and WSL are refused before
  the user or the service is made (with `--abilities infra-ssh`, before anything is installed). New runner commands:
  `yoda-runner pair <url> <code> --infra [--apply]` and `yoda-runner pair-info`; `yoda-runner pair` with an infra code
  refuses macOS, WSL, root, and a login account without `--dedicated-user`.
- **Security review fixes** ([review](https://github.com/tantee/yoda/pull/231)): B1 the infra runtime is root's own
  download, M1 the `infra-apply` ceiling and the companion's owner, M2 Pair again, L1–L5 and the docs above.
- **Docs.** Runbook §8l starts with the easy path; the manual one stays as "by hand (advanced)". Install guide
  *Server operations over SSH*, admin and staff guides.

## 1.113.6 — 2026-12-21

**Set a project's owning unit from the project, even before any unit exists.** An owner with the staff directory on,
no unit yet and no staff record of their own found no way to set a unit: the project list said *ยังไม่ระบุหน่วยงาน*
with no button, and the project header showed neither the chip nor the yellow note, because both hid while the unit
tree was empty. No migration.

- **Always offered.** The project list column, the project header and the yellow note show **ระบุหน่วยงานเจ้าของ**
  (set) to the project's PMs and admins whatever the tree holds.
- **Add a unit in the picker.** Admins and HR admins get **เพิ่มหน่วยงานใหม่** (add a unit: name, code, optional parent),
  opened at once when there is none; the unit is created in the staff directory's tree with the rules and the HR
  access history of the หน่วยงาน page (`POST /org-units`, one shared `createOrgUnit`; code unique, parent existing,
  `unit_create` audited) and selected, ready to save. An admin needs no staff record for this or to set any open unit.
- **Others are told who can.** A PM without the right sees that an admin or an HR admin can add units, with the HR
  admins' names (`GET /org-units` now carries `canAdd` and `hrAdmins`). With the staff directory off, the picker says
  so and adds nothing.
  Guides: [admin](docs/guides/admin.md#the-unit-that-owns-each-project-108), [staff](docs/guides/staff.md#the-unit-that-owns-a-project-108),
  [ภาษาไทย](docs/guides/staff.th.md).

## 1.113.5 — 2026-12-21

**Fields in one row share one height.** In project settings, the triage rules select ("categories I always review")
stood 22px taller than the "most waiting" field beside it. Checking the whole portal turned up the same problem on
other screens. The fix is in the shared defaults and styles, not one-off patches. No migration, no runner change.
Notes, the screens fixed and before/after shots: [docs/design/field-height.md](docs/design/field-height.md).

- **Why.** Vuetify gives a field's box a `1fr` row, so in a stretching grid or flex row the box grew to the row's
  height: next to a field with a hint, or next to a taller neighbour. Some fields also had their own height:
  - 15 fields were set to `comfortable`;
  - file inputs had no shared default (filled, 56px);
  - Chrome draws date fields 2px taller;
  - default buttons are 36px against 40px fields.
- **One field default.** Text fields, text areas, selects, autocompletes, comboboxes and now file inputs share
  `outlined` and `compact` (`packages/shared`). No template sets a field's `density` or `variant` any more (311
  attributes removed).
- **`main.css`.** `--field-height` (40px) is the height of a field box. Three rules:
  - a field's box no longer grows with its row;
  - date and time fields lose the extra padding;
  - a default-size button among fields is `--field-height` tall, including a save button right under its fields.
- **Screens fixed:**
  - project triage rules;
  - team timesheet and AI errors filters (whose card bodies were also grids, so the stacked-field margin from
    1.108.1 pushed filters 16px down);
  - working calendar holidays;
  - request triage thresholds;
  - AI budget, runner minutes and roles in System settings;
  - project AI and repositories;
  - webhook copy rows;
  - project other names and bot;
  - every file input (workflow import, vault, staff and catalogue imports, evidence, file templates, HTTPS and LDAP
    certificates);
  - the chat rename and knowledge capture dialogs.

  The `mt-1` / `mt-2` nudges that faked centring a 36px button on a 40px field are gone. The 1.108.1 field gap is
  unchanged.
- **Test.** `apps/portal/test/fieldHeight.test.ts` checks:
  - the shared defaults;
  - that no template overrides a field's density or variant;
  - the `main.css` rules;
  - that no block body is itself a row of fields;
  - that no button beside a field is nudged.

## 1.113.4 — 2026-12-21

**The project list shows each project's owning unit, and says why when none shows.** After upgrading, an owner saw
no unit chip and no unit filter on the project list. Units come from the staff directory: with the staff module off
(or no unit kept yet) `GET /org-units` lists none, so the filter hid itself, the list showed a chip only where a unit
was already set, and the 1.108.0 backfill had filled nothing because it ran only while the module was on. No
migration.

- **A unit column.** The project list (and the phone layout) shows each project's unit, or *ยังไม่ระบุหน่วยงาน*
  (none) with **ระบุหน่วยงานเจ้าของ** (set) for its PMs and admins (`canManage` on each list row).
- **The filter stays.** The unit filter on the project list, the directory and the to-do list is shown greyed out
  with the reason while there is nothing to pick; `GET /org-units` now says why (`state`: `module_off`, `no_units`,
  `ready`).
- **A note for admins** above the project list: turn the staff directory on, add units, or **เติมจาก PM** (fill from
  PMs, `POST /org-units/backfill`, admin): projects without a unit get their PMs' unit when every PM has an active
  staff record in the same open unit, each fill recorded on the project's history; a unit already set is never
  changed. Switching the staff module on runs the same fill.
  Guides: [admin](docs/guides/admin.md#the-unit-that-owns-each-project-108), [staff](docs/guides/staff.md#the-unit-that-owns-a-project-108),
  [ภาษาไทย](docs/guides/staff.th.md).

## 1.113.3 — 2026-12-21

**CI only: the tests run in four parallel shards.** The one `test` job had grown to 33–45 minutes and was cut off at
its 45-minute limit (main at 1.113.0). Now `test (1/4)` … `test (4/4)` each run a quarter of the test files
(`vitest run --shard`), each with its own throwaway Postgres, under a 25-minute limit. Every test still runs. The
typecheck and the bash 3.2 heredoc check moved to their own `typecheck` job. No migration; nothing changes for a
running Yoda.

## 1.113.2 — 2026-12-21

**Request triage phase C: the remaining points of its security re-review** (PR #223). No migration; no runner change.

- **Split parts keep their files.** The parts of a split request share the parent's files. The first part made into
  work takes them as before; each later part made into work now gets its own copy of every file a sibling's work item
  took (job `request-split-files`, after the conversion). Before, those parts' work items had no files.
- **Thai national ID numbers.** A merge's title and summary, the parts of a split and a co-requester's *not yet what I
  need* note are refused while they hold a Thai national ID number (`422 thai_id`: take it out first). Issues imported
  into the inbox have no one to ask, so their numbers are masked (`X-XXXX-…`) and the import says how many
  (`maskedIds`). Only 13 digits whose check digit holds count.
- **GitHub issues imported as work** are recorded with request source `github`, not `gitlab` (the inbox import did
  this already).
- **Withdraw and undo merge no longer deadlock.** Withdrawing a request now locks it and the requests merged into it
  in id order, as an undo merge does; at the same moment, one now waits for the other instead of failing with a 500.

## 1.113.1 — 2026-12-21

**A cancelled item's kept branch says when the runner is the reason.** Cancelling deletes only a branch Yoda recorded
making, and only runners from 1.110.0 report the push that makes it. Runners do not upgrade with the server
(`yoda-runner upgrade` on each runner), so a branch pushed by an older runner was kept with *Yoda did not make this
branch (or made it before 1.110.0)*, which did not say what to do. No migration; no runner change.

- When a Yoda run opens a merge request, `code.mr_requested` now records what became of its push
  (`payload.branchRecord`: `recorded`, `no_commit`: the runner did not report it, `not_created`: the branch was
  already there when the run started).
- A branch kept because its runner did not report the push says so (`work_item.branch_kept`, why
  `runner_not_upgraded`, with the runner's name and version): *the runner that pushed it (…, version …) is older than
  1.110.0 and does not report its pushes, so Yoda kept the branch: upgrade the runner (yoda-runner upgrade) and delete
  this branch by hand*. For a merge request opened before 1.113.1, a runner still older than 1.110.0 (or one that never
  reported a version) counts as that.
- The other reason reads *Yoda has no record of making this branch (made before 1.110.0, or it was already there when
  the run started)*.

## 1.113.0 — 2026-12-21

**Request triage, phase C: one request from many, many from one, and the inbox across projects**
([design](docs/design/request-triage.md), sections 9–12 and 14, as approved in #174). Migration
`0121_request_triage_c` (tables `work_item_requesters` and `request_views`, `requests.merge_undo` and
`requests.triager_id`, with a backfill of the *me too* people of requests already made into their own work item;
`requests_issue_idx` is unique; request source `github`); no runner change.

- **Merge and undo.** Tick two or more requests of one inbox (or *Merge* on a possible duplicate) and pick the one
  that keeps its number; the AI can draft one title and summary that keeps what each request adds (draft model, on
  demand). The others close as merged into it: their requesters follow it as co-requesters, their files and labels
  join it, impact and urgency become the highest. *Undo merge* puts each one back as it was until the merged request
  becomes work (`422 primary_decided`); undoing the last one also gives the request back its own title, summary,
impact, urgency and priority. If the requester of the request it was merged into withdraws, each merged request
comes back to the inbox with its own people, who are told. `POST /requests/merge`, `/requests/merge/draft`, `/requests/:id/unmerge`;
  events `request.merged`, `request.unmerged`.
- **Split and undo.** One request becomes two to ten, each with the requesters, files and labels; the AI can propose
  the parts. *Undo split* works until a part becomes work or moves to another project (`422 part_moved`). `POST /requests/:id/split`, `/split/draft`, `/unsplit`;
  events `request.split`, `request.unsplit`.
- **Co-requesters.** Everyone who asked for the request a work item was made from (merged in, *me too*) follows the
  work item on *My requests* with a co-requester tag, is told when it ends, and may say *not yet
  what I need* (a note to the PMs, three a day; `POST /me/requests/:id/feedback`, event
  `work_item.requester_feedback`; not on finished or cancelled work, `422 item_closed`). A request added to someone
  else's work (*Add to this work*, or the other requests of a phased work item) still does not show that work to its
  people: they see their own request and its state. A co-requester who withdraws only leaves; the original requester's withdraw tells
  the others. The work item page lists them.
- **Many requests into work.** *Make work* on ticked requests of one project: one work item each, each with its own
  workflow, or one work item with a phase per request (a proposed phase plan a person confirms; the workflow needs a
  step that repeats per phase, `422 no_repeat_step`). `POST /requests/convert-many`. *Add to this work* on a possible
  duplicate work item attaches the request to it.
- **The board.** Columns new, triaging, waiting for requester, ready, deferred and parked; dragging a tile (or its
  *Move to* menu) picks it up, marks it ready (taking the AI's open suggestion), asks, defers or reopens.
  `POST /requests/:id/triage`.
- **Bulk actions.** Tick up to 100 requests: labels, category, impact and urgency, priority, accept the AI's
  suggestion, assign a triager, ready, ask, defer, park, reject, move. Each request is changed on its own and the
  answer lists the ones that were not (`POST /requests/bulk`). A bulk *ask* counts as one ask per ten requests.
- **Assign and move.** A request can have the person who triages it (the project's PMs, BAs and QCs;
  `POST /requests/:id/assign`, event `request.assigned`, `GET /projects/:id/triagers`) and can move to another
  project's inbox by someone who triages both (`POST /requests/:id/move`, event `request.moved`); out of a
  *do not send to AI* inbox into one that uses the AI only by an admin (`422 no_ai_source`).
- **The inbox across projects** (*Request inbox*, `/inbox`, staff): the requests of every inbox you may read, at most
  500 newest, with the same list, board, matrix, filters and bulk actions; what you may do with each request is its
  own project's (`GET /inbox`).
- **Filters and saved views.** Projects, category, labels, source, priority, impact, urgency, triager (me, nobody),
  possible duplicates, unconfirmed AI suggestions and waiting time; a view keeps them with the layout, yours or shared
  with the project by its PM (`/request-views`, at most 30 each).
- **GitLab and GitHub issues into the inbox.** *Import issues* on the project's Requests tab lists the open issues of
  a linked repository (a GitHub search keeps to that repository: qualifiers such as `repo:` are dropped); the
  ticked ones become requests (source `gitlab` or `github`, never twice, never one a work item already
  links), and the triagers get one notification. Listing is limited to 30 a minute and importing to 5 a minute per
  person. `GET /projects/:id/repos/:repoId/issues`,
  `POST /projects/:id/import-issues-to-inbox`.

Not in this release: the Yoda Tester defect inbox with its extension update, and splitting a request straight into
several work items.

## 1.112.1 — 2026-12-21

**Work across projects: the phase C re-review lows.** No migration. Runners need no update.

- **Another project's shared knowledge is marked for every AI path (N1).** A knowledge search hit that another project
  shared carries `sharedFrom` (the project that shared it), so the assistant, light agent tasks, agentic steps, runner
  agent tasks and code runs' context packs all mark it as another team's text, data only. Once a light agent task, a
  step or a runner agent task reads one (in its brief or from a search), its `fetch_url` reads only pages its own
  searches returned, as the assistant's already did. A runner agent task counts as having read one unless this core
  built its context pack without any (after a restart it only refuses more).
- **Sharing is the PM's call for every new text (N1).** A new confirmed version of a shared entry written by anyone but
  the project's PM or an admin (a member's edit, an AI version a member accepted) stays in the project until a PM
  shares it again; the PMs are told. A PM's own edit stays shared.
- **IP address lists are no longer taken for ID numbers (N2).** Spaces and dashes may still sit anywhere between the
  13 digits; a dot or a slash counts only in the card's own grouping (1.2345.67890.12.3), the same one each time. When
  an AI or system version of a shared entry holds an ID number and stops being shared, the PMs are told.
- **The repository fence carries a random value.** Repository content for the assistant and agentic steps sits between
  markers with a random value per read (`untrusted-<value>`), like another team's text, so the content cannot close it.
- **Nits.** A person's contract-file reads are counted and recorded under one lock per person, so parallel requests
  never pass the 30-a-minute and 400-a-day limit (the read's row is reserved first and filled in when it ends); the
  AI or system unshare has a test.
- **Left:** `related` sharing still reaches a relation that became active without B's review when B is open to
  consumers (L6, documented); a project that never set up its surface still shows type declarations and schema files to
  people by default, with no notice to its PM.

## 1.112.0 — 2026-12-21

**Work across projects, phase C: cross talk** ([design](docs/design/2026-12-19-cross-project.md) §7, §8.2–8.3, §14).
Migration `0120_cross_talk` (a new table `xp_questions`, `knowledge_entries.share`, `chat_repo_reads.reader_project_id`,
proposal kind `xp_question`). Runners: update to 1.112.0 to receive related projects' contract files (an older runner
ignores them). The rule stays: the AI reads only another project's published surface and never sends to another project
by itself; a person sends.

- **What a project publishes, for people.** *ดูสิ่งที่เปิดให้* on a directory card or next to a relation opens a page with
  the project's packages, API kinds, API contract files (GraphQL, OpenAPI/Swagger, proto, type declarations, README by
  the surface's globs) at its latest release tag (else the default branch), released versions' notes, shared knowledge
  and contacts. Any staff member who may see the project in the directory reads it; an unlisted project only its
  members and admins. A contract file opens in a viewer: secret-looking files never, secret-looking values masked,
  every read recorded in `chat_repo_reads` (no content). `GET /projects/:id/published`, `GET /projects/:id/published/file`.
- **Questions to another project (*ถามโครงการนี้*).** A member of project A asks project B from its page, the relations tab
  or a question card in chat. The question goes to the relation's contacts, else B's default contacts, else B's PMs
  (members only). No work and no deadline; 20 a day per person; a national ID number (13 digits with a valid check
  digit) is refused. B's members answer in **Requests → Questions**, may keep the answer as knowledge shared with
  linked projects, or turn it into a request in B's inbox with the asker as requester. The asker is told and gets an
  answer card in the chat they asked from (else their own). Unanswered after 3 business days, B's PMs are told once
  (job `xp-questions-daily`). The asker or A's PM withdraws. Events `xp_question.*` on both projects.
- **The AI: `project_surface` and `ask_project`.** The assistant reads another project's published surface (fenced as
  untrusted data, 12 reads per answer) and cites file @ version, release or knowledge title. Contract files and
  linked-only knowledge need an active relation with the person's project (D7). If the surface does not answer, it
  drafts a question card (`xp_question` proposal, personal like `xp_request`: only its drafter sends it; at most 10
  unsent). It never sends by itself.
- **The staff-thread exception for bots (D9).** In a project's team thread the bot keeps `project_surface` and
  `ask_project`, scoped to projects with an active relation to that thread's project; everything else in another
  project stays out of team threads.
- **"Do not send to AI" and restricted (§7.3).** A "do not send to AI" B is shown to people but never to A's assistant
  or runners; a "do not send to AI" A's questions carry no AI working text. Knowledge entries marked "do not send to
  AI" never reach another project's assistant.
- **Shared knowledge level (D11).** A knowledge entry of a project has *Not shared* (default), *Shared with linked
  projects* or *Shared department-wide*, set by its project's PM or an admin from the reader (`PUT /knowledge/:id/share`,
  event `knowledge.shared`). Readers, search and the assistant's knowledge search follow it; only confirmed, current
  entries are shared.
- **The runner's contract checkout (§7.1).** For a code run, core reads the contract files of every project A uses
  (an active `uses_library` or `calls_api` relation, never a "do not send to AI" B) through B's code host connection,
  bounded (40 files, 256 KB a file, 1 MB in all), and sends them in the pack; the runner writes them read-only under
  `xp-contracts/` beside the worktree and names them in the prompt. A runner never gets B's repository (D7's full read
  is not built).
- **Security review of the phase (PR #222).** An answer kept as knowledge holds only B's answer, never A's question,
  and is "do not send to AI" when A or B is; only B's PM (or an admin) shares it with related projects, anyone else
  keeps it for B and B's PMs are asked. Patient data (a national ID, now also in Thai or full-width digits and with
  dots, slashes or several separators) is refused when sharing knowledge, in a later version of shared knowledge, in the
  knowledge title, in a request made from a question and in the title of a work item named to B. Another team's text
  reaches the AI inside a fence with a random marker it cannot close; once read, the answer's `fetch_url` reads only
  pages its searches returned; README and other free text reach another team's AI or runner only when B's PM listed
  the contract files; the runner prompt calls the contract files data from another team. Contract files open at most
  30 a minute and 400 a day per person; shared drafts never reach another project's search; the reminder skips archived
  projects and takes the oldest first; each contract folder on the runner is numbered and written clean.

## 1.111.0 — 2026-12-21

**Request triage, phase B: the AI helps sort the inbox** ([design](docs/design/request-triage.md), section 15, as
approved in #174). Migration `0119_request_triage_b` (two new tables, `pg_trgm`, embedding columns on requests and
work items); no runner change. Phase C (routing, the requester's side and the reports) comes later.

- **Labels.** A request carries up to eight labels, from the department (admins, **Admin** → **Request labels**) and
  the project (its PM, **Members & settings** → **Triage rules and labels**): Thai and English names, eight colours,
  archived instead of deleted. Labels go with the request to its work item (new `work_items.labels`), and into an
  existing one when merged. Event `request.label_changed`.
- **Impact × urgency.** Low, medium or high each; the priority follows from a fixed 3 × 3 matrix
  (`matrixPriority`). With both set the priority is not edited by hand (`422 priority_from_matrix`); the PM pins a
  priority with a note for the team, and a pinned one stays until unpinned.
- **AI suggestions with agreement.** Job `request-suggest` asks the fast model, once per request, for its type,
  labels (existing ones only; a missing one is offered as a new label), impact, urgency, workflow and stream, with
  confidence and reasons (event `request.suggested`). Clinical projects and patient-safety labels raise impact by one
  level. *Use all* (`POST /requests/:id/suggestion/accept`) or editing a field settles it as used or changed, and
  conversion settles the rest; `GET /projects/:id/requests/agreement` reports agreement per field over 90 days. The
  chat intake folds the same suggestion into its summary, so a request filed from the chat needs no second call.
  Triagers see the suggestion and the links; other members do not.
- **Possible duplicates with the AI check.** Requests are embedded when they arrive and work items every 30 minutes
  (job `work-item-embed`), with the department's embedding model and against the AI budget. The ten nearest open
  requests of the request's own inbox (an unassigned request: the shared space's), that project's active work items
  and items done in the last 90 days are kept; the five closest are checked by the fast model (*same*, *related*, *different*). Without an embedding model, or when the
  budget refuses, titles are compared with `pg_trgm`. Thresholds are per department (**Admin** → **Request labels**;
  likely 0.88, similar 0.78). *Not the same* dismisses a pair for good (`POST /request-links/:id/dismiss`, event
  `request.link_dismissed`). A triager sees only the links whose target they may read. "Do not send to AI" projects
  (and, for unassigned requests, the shared space) are never embedded, suggested or compared, and turning it on drops
  the embeddings, working summaries and suggestions already made. A work item edited is embedded again; sensitive
  Tester defects never are.
- **The matrix view.** The Requests tab gains **Matrix** next to **List**: open requests in a 3 × 3 grid, dragged
  between cells to set impact and urgency, a tray for those not placed, dashed tiles for the AI's unconfirmed
  suggestion.
- **Me too in the chat.** When the secretary's intake finds a likely match in the project it files into (a request the
  team took up, or active work made from a request; never unassigned or shared-space requests), it asks once whether it
  is the same (a choice card; not when filing for someone else). Only the button press *Yes, join this request* joins:
  the person becomes a requester (message kind `me_too`, event `request.joined`), the intake ends, and the request
  shows on their **My requests** while its work is active. *No, mine is different* goes on as usual. New chat tools
  `find_similar_requests` (it returns a title only when likely the same) and `join_request`.
- **Skip rules.** In auto-assign projects the AI no longer takes a request on itself when it may be a duplicate
  (`possible_duplicate`), its category is one the PM always reviews (`triage_category`, project setting
  `alwaysReview`), or the work waiting in the first step reaches the PM's limit (`triage_capacity`, `maxWaiting`),
  besides the AI budget; the request waits in the inbox and says why.
- Docs: the staff guide (English and Thai) and the admin guide.
## 1.110.0 — 2026-12-21

**Cancelling a work item cleans up on the code host.** Before, cancelling rejected the item's tasks and cancelled its
phases but left its merge request (and, for a phased item, its phases' merge requests until the next phase sync)
open on GitLab or GitHub, and no branch was ever deleted. Migration `0118_work_item_branches` (a new table
`work_item_branches`, columns `work_items.cleanup_pending_at` and `cleanup_tried_at`); runner change (upgrade runners
to 1.110.0 so their branches can be cleaned up).

- **Stopped first.** Cancelling a work item, or a phase, releases every runner run still working its tasks
  (`run.released`, reason `work_item_cancelled` / `phase_cancelled`) in the same transaction. Runners from 1.110 ask
  core before every push, to the item's own branch too (before, only to an imported branch), so a stopped run
  pushes nothing more.
- **Merge requests closed.** After the cancel commits, the `work-cleanup` job (one per work item) closes the merge
  requests (GitLab) or pull requests (GitHub) that Yoda opened for the item and its phase items (`code.mr_requested`,
  or from a branch Yoda recorded making) and that are still open, through the code host interface
  (`closeChangeRequest`). A merge request a person opened and linked to the item (one that mentions its issue, one from
  an imported branch) is left open, with `work_item.mr_left_open` on the timeline. It replaces the phase sync's closing
  of cancelled phases' merge requests. A merge request opened, or a branch recorded, while the item was being
  cancelled queues the cleanup again.
- **Yoda's branches deleted, nobody's commits lost.** A runner's push that creates the item's `yoda/…` branch is now
  recorded (the runner says so and sends the commit it pushed with `open_merge_request`; an agent's own push through
  the runner with `record_agent_push`), and every later push by Yoda keeps the recorded commit current. Only the runner's
  own report counts: without `commit` (an older runner, a retry) nothing is recorded or moved. Yoda's own "update from
  main" moves it to the merge commit GitLab reports, when that commit's first parent is the head the update was made
  from (GitHub updates in the background: the branch is then kept as moved). The job deletes a branch (new `deleteBranch` on GitLab and GitHub) only when Yoda recorded making it, its
  merge requests are closed, the host has no other open merge request from or into it, and the host says it is still
  at the commit Yoda last pushed. Neither host deletes conditionally: a push in the one round trip between that check
  and the deletion is lost. It keeps, and records why: a branch someone
  pushed to afterwards (with the commit Yoda pushed and the one found), an imported branch, a protected or default
  branch, a branch another open merge request comes from or merges into, a branch the host refused to delete, and
  any branch Yoda has no record of making (branches pushed before 1.110 or by older runners).
- **On the timeline.** `work_item.mr_closed`, `work_item.mr_close_failed` (the host refused: once, with its reason),
  `work_item.mr_left_open`, `work_item.branch_deleted`, `work_item.branch_kept` (why) and `work_item.cleanup_abandoned`,
  in Thai and English, with the repository and merge
  request or branch under each entry; closes, deletions and kept branches are key events.
- **A host that cannot be reached.** The job retries with backoff (about half an hour), the work item stays marked,
  and the hourly `work-cleanup-sweep` queues it again (least recently tried first) for two weeks, then records
  `work_item.cleanup_abandoned` and clears the mark. Nothing is deleted on a guess meanwhile. Any other error is
  recorded as refused, not retried.
- **Splitting a stuck phase** (the coordinator) cancels it, so its merge request is closed and its Yoda branch deleted.
- Core's outbound fetch now allows `DELETE` (the branch deletion). Neither client retries a `DELETE` after a 5xx or a
  timeout (it may have been done); the job's own retry reads the branch again.

## 1.109.0 — 2026-12-20

**Work across projects, phase B: requests to another project, and work that waits on it**
([design](docs/design/2026-12-19-cross-project.md) §5, §6, §10.2–10.4). Migration `0117_cross_project_requests` (a new
table `cross_dependencies`, `requests.cross_project`, request source `project`, proposal kind `xp_request`); no runner
change. Cross talk (phase C) and plans across projects (phase D) come later.

- **ขอจากโครงการอื่น: a request to another project.** From a work item (its menu), a phase (on the phase card), the
  project directory card, the relations tab or the requests tab, a member of project A fills one form: the other
  project (searched in the directory), what A needs, **why** (required, written for people outside A), when it counts as
  done, a proposed interface (component props, GraphQL, REST, events), a needed-by date and when the wait counts as
  delivered. It lands in B's request inbox like any request (`source: project`, B's triage, notifications and AI
  suggestions apply), marked *จากโครงการ A* with A's reason, the work waiting on it and the needed-by date. B sees only
  what the request says and the titles of A's waiting work, nothing else of A. At most 50 requests a day leave one
  project (429 after that); an unlisted project is a 404 to anyone outside it.
- **Work that waits (D4).** A PM, SA or DEV of A may make A's work wait on the request: the whole work item (no runner
  takes its tasks) or one phase (the phase is **held** with reason `waiting_on_project`; a planned one does not start,
  shown as *รอโครงการอื่นส่งมอบ*). The coordinator never clears this hold (stand down, tidy, take over), and a planner
  cannot resume it by hand: it ends when the wait does. A chip on the work item (and on the phase card) reads *รอ
  nuxt-commons · R-12 · กำลังพิจารณา*; it opens the wait's panel: B's answer and plan in plain words (step, target
  release or date), the history, and the actions.
- **When a wait counts as delivered (§6.2).** Four conditions, defaulting from the relation between the projects:
  **released** (uses a library; B's work is in a released B release whose version meets A's range, e.g. `>= 2.4`; the
  release notes come along), **merged** (calls an API; B's merge requests merged with none open, or the work done),
  **done** (related or none) and **deployed** (marked by a person in A: there is no record of A's test environment
  yet). B's events (request decided or converted, merge request merged, work done, cancelled or reopened, release
  released) queue a check of the waits on B (`xp-deps-check`); every wait is looked at again each morning.
- **What happens on B's answers.** Asked back (*ต้องการข้อมูลเพิ่ม*): A's PMs and the sender are told, and any PM, SA or
  DEV of A answers from the outgoing panel. Deferred past the needed-by date: they are told once. Rejected (optionally
  *มีอยู่แล้วในรุ่น 2.3.0*: a new field on reject for requests from another project): the wait is **blocked**, the hold
  stays, and A marks it delivered after upgrading, sends a new request (it replaces the blocked wait) or stops
  waiting. Reopened by B: waiting again. B's work cancelled: blocked. Withdrawn: dropped.
- **Delivered.** The sender, A's PMs and the waiting phase's owner are told, and the sender's chat gets the **delivered
  card** (what was delivered, the version and its release notes). With the coordinator on for A the phase goes on at
  once; with it off the hold stays and *เริ่มเฟสต่อ* (on the card and in the panel) resumes it, after A checked it
  uses the delivered version.
- **A's actions on a wait** (PM, SA or DEV of A): *ถือว่าได้แล้ว* with a reason (delivered another way, upgraded,
  deployed), *ยกเลิกการรอ* (optionally withdrawing the request while B has not decided), *ส่งคำขอใหม่*. A's waiting
  work cancelled (the item or the phase): the wait is dropped and the sender asked whether to withdraw the request; B's
  incoming panel shows *ผู้ขอไม่ต้องการแล้ว*.
- **Incoming and outgoing panels.** The requests tab has *กล่องคำขอ · ขาเข้า · ขาออก*. Incoming: requests from other
  projects, those with work waiting first, with the waiting work's titles and needed-by dates. Outgoing: what A asked
  of others, B's answer, question and plan, the waiting work, answer and withdraw.
- **Reminders and the cycle check (§6.4).** A needed-by date passed: both projects' PMs are told once (`xp-deps-daily`,
  08:00). B's plan (target release or date) later than A's needed-by date: told once per planned date. A wait that
  would close a circle (A's item waits on B's work that already waits, directly or not, on that item) is refused at the
  send, and when B attaches a request to work that waits on A (409 `dependency_cycle`, naming both items).
- **In chat: `propose_xp_request`.** The assistant drafts a request to a project it found with `find_projects` as a
  **send card**: *ส่งคำขอ* sends it as the person pressing it (their rights apply), *แก้ไข* opens the form filled in,
  *ยกเลิก* drops it. Nothing reaches the other project before that (D8). Staff threads only, never a project bot's.
- API: `GET|POST /projects/:id/xp-requests` (panels; send to `:id`), `POST /xp-requests/:id/answer|withdraw`, `GET
  /work-items/:id/dependencies`, `GET /xp-dependencies/:id`, `POST /xp-dependencies/:id/met|drop|resume`; `POST
  /requests/:id/reject` takes `availableIn`. Jobs `xp-deps-check` (per provider project) and `xp-deps-daily` (08:00).
  Events `xp_request.sent`, `dependency.created|met|blocked|dropped|resumed|late` (on both projects' timelines).
- **Security review fixes.**
  - **M1:** a send card from chat belongs to the person whose chat drafted it. A's PMs are not notified, do not see
    it on their to-do or in the project's proposals, and cannot send it, not even through the form. An administrator
    may only reject one. Each person has at most 10 unsent cards.
  - **M2:** a wait never replaces a planner's or the coordinator's own hold, and B's delivery never lifts it. When a
    person lifts their own hold while a wait is still open, the phase stays held for that wait.
  - **L1:** people who have left A are no longer told about its waits and do not get the delivered card.
  - **L2:** A's own words on *ถือว่าได้แล้ว* or *ยกเลิกการรอ* stay on A's timeline. B's timeline records only a
    code.
  - **L3:** a request from a "do not send to AI" project is marked (`fromNoAi`) and carries no AI working text. B's
    description starts with a marker that the text comes from another project.
  - **L4:** the cycle check now follows phase items and merged requests.
  - **L5:** a wait on a phase that a re-plan removes is dropped (`phase_removed`), and its sender is asked about the
    request. It never becomes a wait on the whole item.
  - **L6:** *ยกเลิกการรอ* with withdraw, after B has decided, drops only the wait and says so.
  - **N3:** new indexes on open waits by phase, and on requests by the project that sent them.
  - **N4:** each part of B's description is clipped, so the part after the summary is never cut off.
- **Security re-review fixes.**
  - **R1:** a send card is no longer listed as a question in its work item's coordinator view, and is not counted in
    the PM digest.
  - **R2:** when a re-plan removes the phase that waited, A's PMs and the sender are told the wait ended, whatever
    B's state. The withdraw hint is added only while B has not decided.
  - **Draft cap:** the cap on unsent send cards is checked again, under a per-person lock, when the card is created.
  - **Log:** a planner lifting their hold while the phase still waits on another project is logged as
    `phase_resume_waiting` (*ยกเลิกการพักเฟส แต่เฟสยังรอโครงการอื่นส่งมอบ*). Migration 0117 widens
    `coordinator_log_code_check` to allow it.
## 1.108.1 — 2026-12-20

**Stacked form fields keep a gap.** In the add-teammate dialog (1.106.0) the "their part" label sat on the person
field above it, and the browser floated an old entry ("10") over the dialog. The same gap was missing across the
portal wherever fields stand one under another. The fix is in shared styles and defaults, not one-off margins. No
migration, no runner change. Notes, screens checked and before/after shots:
[docs/design/field-spacing.md](docs/design/field-spacing.md).

- **Why.** An outlined field's floating label rises about 10px above its box (more with Thai tone marks), and fields
  hide their empty details row (`hideDetails: 'auto'`), so two fields with no gap put the lower label on the upper
  field.
- **One gap, `--field-gap` (16px, `main.css`).** A dialog body, card text or body, tab, panel or any block marked
  `.field-stack` puts it between fields placed one after another (8px after a field that shows a hint, counter or
  error, 12px between text and a labelled field). This also covers a row or grid of fields that follows a field. A
  wrapping `d-flex flex-wrap` row of fields keeps it between its lines. About 30 component grids and repeated rows
  whose row gap was 0 to 8px (meeting, free time, away, time entry, asset, change window, workflow and task editors,
  requirements and test case forms, filters, recovery and setup forms) now use it.
- **No stray browser suggestions.** Text fields, selects, autocompletes and comboboxes default to
  `autocomplete="off"`. Vuetify names inputs by a generated id, so Chrome's form history matched unrelated fields.
  Sign-in, password and one-time-code fields still name their own `autocomplete`.
- **Smaller fixes.** The meeting dialog's "find a time" row no longer overlaps the end time. The infra source kind
  hint is the select's own hint, and the key fingerprint line sits under its field instead of on it. The runner
  queue and AI error searches have a short label with the detail as the placeholder, so the label is no longer cut
  off.
- **Test.** `apps/portal/test/fieldSpacing.test.ts` reads every template and fails when two neighbouring fields have
  no gap from `main.css`, from their container's row gap (12px+ for a labelled field) or from their own margin. It
  also checks the autocomplete default and that every password field names its `autocomplete`.

## 1.108.0 — 2026-12-20

**Each project names the unit that owns it.** Projects now carry an owning unit from the department's unit tree
(`org_units`, the units HR admins keep under Admin → People → หน่วยงาน). Migration `0116_project_owner_unit` (one column
on `projects`, `owner_unit_id`, set to null when a unit is deleted, and a backfill); no runner change.

- **The default.** A new project gets its creator's unit (the unit on their staff record, while that unit is open):
  from *สร้างโครงการ*, from a new project made of shared-space items, and from an accepted *create project* proposal. An
  admin creating a project can pick another unit, or none, in the create dialog.
- **Who changes it.** A PM of the project or an admin, from the chip in the project header (`PATCH /projects/:id`
  `ownerUnitId`); only open units are offered or accepted (`unit_closed`, `unknown_unit`). Each change is an event on
  the project's timeline, `project.owner_unit_changed` with `{ from, to }`. Other members see the chip only.
- **Where it shows.** A chip on the project list rows, in the project page header (the shared space too) and on
  ทำเนียบโครงการ cards and their detail. A unit closed later stays on its projects, marked *ปิดแล้ว*, for history.
- **Filter by unit, sub-units included.** `?unit=<id>` on `GET /projects`, `GET /directory` (with or without `q`),
  `GET /me/todo` and `GET /me/inbox-waiting` keeps the projects owned by that unit or any unit under it (the tree is
  walked down). The project list, the directory and the to-do list (with its request-inbox card) have a *หน่วยงาน*
  picker that remembers each person's last choice per page on that browser. The filter only narrows what a reader
  already sees: unlisted projects stay with their members and admins, and `find_projects` still never names a "do not
  send to AI" project. Directory search also matches a unit's name or code, and `find_projects` cards name the unit.
- **`GET /org-units`** (staff): the unit tree for the picker and the filters, closed units flagged, and the reader's own
  open unit. Units belong to the staff directory, so with the staff module off the list is empty, no new project gets
  a default unit and the backfill fills in none; with it on, staff see unit codes and names, never who is in a unit.
  The default unit and the backfill use only active staff records (not people who have left).
- **Upgrade note: the backfill.** The migration sets the unit of every project whose PMs all have an active staff
  record in the same open unit. A project with PMs in different units, a PM without a staff record, a closed unit or no PM stays
  empty; its PMs and admins see a note on the project page (*โครงการนี้ยังไม่มีหน่วยงานเจ้าของ*) until it is set.
  Guides: [staff](docs/guides/staff.md#the-unit-that-owns-a-project-108),
  [ภาษาไทย](docs/guides/staff.th.md), [admin](docs/guides/admin.md#the-unit-that-owns-each-project-108).

## 1.107.1 — 2026-12-20

**Server operations: the phase 3 re-review lows.** No migration. Infra runners 1.107.0 still run every plan; update them
for the guard and backup changes.

- **The lock-out guard never stops a revert halfway (R1).** Cancelling the guard stops only its timer. The revert
  script marks its start and its end; a cancel that meets a running revert waits for it (up to 90 s) and reports the
  change put back, or that the revert has not finished (check the host), never "applied".
- **A pause survives a late claim (R2).** A run paused while its batch waited for a runner, and then taken after the
  window closed, stays paused; "ไปต่อ" runs that batch, not the next. A run waiting for its window may be paused too.
- **Nits.** Config that loads code (`init_by_lua_block` after another directive on the line, or a quoted directive
  name) is flagged as the server reads it, statement by statement; with no window ahead at the claim the run stops with
  `no_window_ahead` and its hosts are not counted as failed; a `compose.pull` followed by a `compose.up` without pinned
  images needs the dump of a stack with data too (O10), on core and on the runner.
- **Old backups go (L5).** A run removes the host's run folders under `/var/backups/yoda` older than 14 days (file
  backups, dumps, guard scripts); dump notes say how long they are kept.
- **Left:** removing Yoda's Proxmox snapshots (the runner's client may only create them); a fresh look at the facts
  when a windowed plan's dry run is days old, and a batch time derived from the steps (L6).

## 1.107.0 — 2026-12-20

**Server operations over SSH, phase 3: production and shared servers, compose, storage, the lock-out guard and
dcm4chee.** Migration `0115_infra_ops_phase3`. Plans with a phase 3 step, check or setting need infra runners
**1.107.0** (older runners leave those jobs to it; their phase 2 plans go on). Runbook:
[operations.md §8l](docs/operations.md#8l-server-operations-over-ssh-11010).

- **Production and shared servers, inside maintenance windows.** Windows per environment or per group tag
  (`group:pacs`), Bangkok time, on **งานบนเครื่อง** (admins and infra operators). Production and shared plans are
  refused until a window exists (`no_change_window`), always need two approvers, and a start outside the window queues
  the run until it opens; a batch that would end past the window waits for the next one. On shared servers infra
  operators count as OPS and the PMs of every project on the server are notified.
- **Urgent path (O4).** A PM of the servers' projects or an admin starts a plan outside its window with a reason; the
  reason is fixed by the database and audited (`infra.ops.urgent`).
- **Compose.** `compose.pull`, `compose.up` with pinned images (never `latest`), a health wait and the previous images
  back when the new ones are not healthy, and `compose.mount`. Before a compose upgrade of a stack with data a
  `db.dump` (inside the container, to the host's backup folder: backups never go to core) and, on a Proxmox VM, a
  `vm.snapshot` through the runner's own Proxmox token (`infra.proxmoxSnapshot`) are required (O10).
- **Storage.** `storage.mount` (NFS, SMB or a disk under `/mnt`, `/srv` or `/data`; fstab with `nofail`, a write test,
  fstab put back on failure; nothing moved or deleted) and `storage.format` (an empty whole disk by id only; approvers
  type its serial).
- **The lock-out guard.** `ssh.config` (hardening settings only, `sshd -t` first) and `firewall.ufw` (never closing the
  SSH port) arm an on-host revert before the change and cancel it only when new logins as the login and as root work;
  otherwise the host puts the change back by itself, or the host is reported `locked_out`.
- **dcm4chee (O15).** `app.dcm4chee.storage` adds archive storage through the local configuration API and reloads,
  putting the previous configuration back if it does not take; existing storage and studies are never touched.
  Patient-data servers verify only by health, DICOM C-ECHO (`dicom.echo`, a small client on the runner) and
  `dcm4chee.version`, and refuse free commands that name DICOM tools, the archive's REST resources or archive paths.
- **Reverse proxy hardening.** TLS, header and rate-limit blocks with `config.test` before the reload; new checks
  `http.check` (status and required header names) and `tls.minimum`.
- **maxFailPercent (O8).** `stopOn: {maxFailPercent ≤ 10}` goes on past failed hosts within the limit and ends done
  with `some_hosts_failed`; never on high-risk plans.
- **Runner-side log.** Every step of every ops job stays on the infra runner for 30 days, masked, uncut (0600 files).
- **Fixes.** The secret-line masking is linear again on long lines (two regular expressions backtracked for minutes on
  a single 300 KB line); `X11Forwarding` and other sshd settings with digits are read as settings.
- **Security review of #214.**
  - The dry run no longer runs a server's config test on files the plan writes (`not_checked`; the run tests them after
    the approvals, before the reload): a test runs as root and could source Apache's `envvars` or run Lua, njs or Perl
    from unapproved files. Plans never write `/etc/apache2/envvars` or `magic`. OpenResty `*_by_lua*` directives and
    other code-loading lines are flagged `config_loads_code`.
  - The window is checked again when a runner takes a batch: a batch taken after its window closed waits for the next
    opening instead of running.
  - Patient-data hosts allow no free command at all, and their step output never reaches the assistant.
  - `storage.format` needs `blkid -p` to say "nothing found" (errors and ambivalent results are refused), an empty
    `wipefs -n` and no holder device.
  - Lows: a guard that cannot be cancelled fails the step (the host undoes the change); mounts always get
    `nosuid,nodev`; the sshd drop-in is `00-yoda-<marker>.conf` (read before cloud-init's) and a `Match` block ends with
    `Match all`; compose files through `..` and `compose.healthy` checks outside `/srv` or `/opt` are refused; the
    runner log is pruned at start-up and daily; `bitnami/postgresql` and other `postgres*` images count as data images.
- **Not done:** the Ansible engine of the design (steps stay fixed shell commands on the runner). From the review:
  O10 dumps only when `compose.up` pins images; no clean-up of dumps, guard scripts and snapshots yet; the effective
  sshd values are not read back with `sshd -T`; facts are not refreshed when a windowed plan's dry run is days old.

## 1.106.0 — 2026-12-20

**Teammates on any task.** A task's owner (its assignee), a PM of the project or an admin can now add staff members of
the project as teammates (เพื่อนร่วมทีม) to any task, with a note naming the part given to them. A task that has a
requirements or design workspace shares the same list with it: adding someone on the task adds them to the workspace,
and the other way round. Teammates find the work on their to-do list under *ทำร่วมกับคนอื่น*, contribute (the
workspace, its AI chat, comments, discussions) and see what changed since they last looked; only the owner hands the
task in (D6 a). Migration `0114_task_teammates` (the `task_teams` and `task_teammates` tables; the workspace teammates
of 1.98.0 move onto their tasks, and `workspace_members` and the workspace's `owner_id` go). No runner change. Design:
[workspace teammates](docs/design/workspace-teammates.md), §14 (follow-up). Screenshots:
`docs/design/screenshots/task-teammates-1.106/`.

- **Which tasks.** Every person's task of every step type (work, review, approval) takes teammates while it is open,
  in progress or proposed. Not the requester's own task (`requester_task`: the requester is outside the staff) and not a
  task an AI does (`ai_task`: an AI draft or a runner's task; once a person takes it over, they may add teammates). A
  handed-in, closed or older attempt is history (`closed`); an archived project is read-only. At most 8 teammates, staff
  members of the project only, never the owner (`not_project_member`, `already_owner`, `already_member`, `team_full`).
- **One list per task, kept across attempts.** The team belongs to the task's template task in its work item, so a
  send-back or a PM's reopen keeps the teammates on the new attempt (they get an in-Yoda notice that the work came
  back). A workspace's team is the team of the task it is bound to; a design workspace that moves from a review or an
  approval to the step's person's design task brings its teammates along (recorded as added, the new owner told), and
  only then: never to another step, nor onto a review, an approval, the requester's task or an AI's. A reassignment
  keeps the previous owner as a teammate for 7 days unless the new owner keeps them (D12), now on every task.
- **The task page.** A *ทีมของงานนี้* card beside the task lists the owner (who hands it in) and each teammate with
  their part. The owner, a PM or an admin adds a teammate (with the part), changes a part, keeps a previous owner or
  removes someone; a teammate may leave. A teammate sees a banner naming the owner and their own part. Teammates may
  raise a discussion on the task (before, the owner and PMs only); submitting stays the owner's.
- **The to-do list.** A *ทำร่วมกับคนอื่น* tab and section list the live tasks I am a teammate on, with the same origin
  as other rows (โครงการ › รายการงาน › ขั้นตอน), the owner, the part given to me, and what is new since I last opened
  the task or its workspace (updates on the work item and workspace versions by other people, with who made them). They
  count in the tab badges and in the rail's to-do badge. A task I own never shows there twice. What is new is about
  that task only (its attempts' events and its workspace's versions), for at most 50 tasks; the badge counts rows only.
- **Notifications.** Added (with the note; in Yoda and, by preference, LINE, Telegram or email: the work's title, who
  and the note, never its content); a changed part, removed, a new owner and a send-back in Yoda only. The preference
  *เพื่อนร่วมทีมในงาน* (the notice kind `workspace_team`) covers them all.
- **Access.** Every rule of 1.98.0 still holds, now read from the task's team: a teammate must still be staff and a
  member of the project, the project not archived and the task live; removal ends their workspace access at once, lets
  their screen locks go, drops their presence and stops their running AI turn (D15). Everyone else sees the people list
  of a task they can see (staff of the project); outsiders get 404. A team left on a task an AI now does, or on the
  requester's own task, is dormant (no rights, not on the to-do list) until a person takes the task over. The owner, a
  PM or an admin may still remove someone while the team takes nobody new (a handed-in step, an AI's task), so a send-back
  does not bring them back; someone removed from the project leaves every team in it (`removed_reason` `project`).
- API: `GET /tasks/:id/team` (`TaskTeam`: owner, members, `canManage`, `canRemove`, `blocked`, `me`, `max`, `workspaceIds`),
  `GET /tasks/:id/team/candidates`, `POST /tasks/:id/team` `{ personId, note? }`, `PATCH /tasks/:id/team/:personId`
  `{ action: 'keep' }` or `{ note }`, `DELETE /tasks/:id/team/:personId`, `POST /tasks/:id/team/seen`; changes 20 an
  hour, reads 30 a minute per person. `GET /me/todo` adds `withOthers` (tasks) and `team` (by task id: owner, note,
  `seenAt`, `news`). The workspace routes `POST|DELETE /workspaces/:id/members…` act on the task's team. New events
  `task.teammate_added`, `task.teammate_kept`, `task.teammate_noted`, `task.teammate_removed`, `task.teammate_left`,
  `task.team_owner_changed` (payload `personId` or `from`/`to`, and `workspaceIds`); the 1.98.0 `workspace.member_*`
  events stay as history.
- **Upgrade: one way, back up first.** `0114_task_teammates` drops `workspace_members` and `workspaces.owner_id` after
  copying them (removed rows and kept-until days too; two workspaces of one task share its team), so 1.105 cannot run
  on the database afterwards: take the backup of [operations §5](docs/operations.md#5-upgrade-and-rollback) before
  upgrading, and roll back by restoring it. Teammates of a workspace whose task was deleted have no task to move to and
  are not carried (they lose access; the migration logs how many). To count them beforehand:
  `select count(*) from workspace_members m join workspaces w on w.id = m.workspace_id where w.task_id is null;`

## 1.105.0 — 2026-12-20

**Add people from Admin → People, without the Keycloak admin console.** With the built-in Keycloak, the console
answers only from private addresses (`YODA_KEYCLOAK_ADMIN_ALLOW`), so from outside an administrator got "Keycloak's
admin console is not reachable from this address". The People page now does the everyday account work itself,
through core's service account in the `yoda` realm (never the master realm). Migration `0113_people_added_accounts`
(three columns on `people`, a new table `account_credential_sets`, and a new Yoda Reporter revoke reason); no runner
change. Runbook: [section 4c](docs/operations.md#4c-built-in-keycloak).

- **Add person** (Yoda administrators): username (checked against Yoda's rule and the realm's limits; employee IDs
  such as `014281` are fine), first and last name, optional email; IT staff (the staff group) or requester only; and
  a temporary password, typed or generated and checked against the realm's password policy rule by rule in Thai, or,
  when Keycloak's email is set, an invite email to set one. The temporary password goes once to core and straight on
  to Keycloak as temporary; Yoda never stores or logs it. If Keycloak refuses anything after the account is made,
  the account is removed again.
- **Shows before the first sign-in.** The Yoda record is made at once (on by default), marked *not signed in yet*,
  and the first sign-in is that same record. An administrator who is also an HR admin can make the person's staff
  record (employee ID, position, unit) in the same step. HR admins alone do not add accounts. Nobody becomes a Yoda
  administrator from the form: a username pre-granted at `/recovery` (or in `BOOTSTRAP_ADMINS`) is not added here at
  all (whoever knew its first password would take the pre-grant); add it in the Keycloak console for the person to
  set their own password, or remove the pre-grant first. A username Yoda already has a person with is refused, with
  or without the Yoda record.
- **Turn an account off or on, and set a temporary password** (or send the password email) from each person's menu;
  a typed password ends the person's Keycloak sessions (the email does not: it changes nothing until used). No
  password for a directory (AD/LDAP) account. **Off** is Yoda's too: a token issued before is refused (401
  `account_disabled`, and the portal says the account is turned off instead of signing in again), Yoda Reporter
  connections are revoked, calendar feed links removed, live code-agent handoffs (`yoda_ht_`) ended, and the person's
  runners, LINE/Telegram chat, group binding and anything acting as them stop working. Yoda's side is committed
  first: if Keycloak then fails, the person is still refused everywhere in Yoda, the page shows *off in Yoda only*,
  and turning off again finishes it in Keycloak. Turning on goes the other way round, so a failure leaves it off.
- **Privileged accounts are not this page's:** an administrator cannot turn off, or type a password for, their own
  account, another Yoda administrator's, or (unless an HR admin themself) a person with HR rights, since a typed
  password would let them sign in as that person. The password email (to the person's own address) still works. Such
  an account turned off elsewhere (the Keycloak console, a directory) is not turned on from here either.
- **Two-person rules stay two people.** An account added here, or one an administrator typed a password for, is
  nobody's second pair of eyes for 7 days: it does not approve production infra changes (D7) or server plans
  (1.103.0, O4), review emergency changes after the fact, verify HR certifications (1.75.0) or become HR admin; and
  whoever added a plan's requester does not approve their one-approver plan, nor review after the fact an
  emergency or unapproved change by someone they added or typed a password for. Nobody types a password for an HR admin
  here, and `/recovery` does not pre-grant admin to a username added here in those 7 days. Otherwise one
  administrator could reset a second DEV/PM's or HR admin's password, or add a sock puppet, and be both people. The
  approval pages and the password dialog say so; prefer the password email for people who approve.
- **Safeguards:** a sign-in within the last 10 minutes for every change (the page asks first, then returns to the
  form), 20 changes a minute per administrator, and every change and refusal in the audit log (Sign-in) without
  passwords (a rate-limit refusal once per window). Usernames take no `@` (never someone's email); an address is marked verified only when the invite
  went there; the page reads account states from Keycloak at most every 30 seconds.
- **Directory and external Keycloak.** With AD/LDAP connected the page says directory people need no adding (they
  are imported at their first sign-in); a directory that writes new users to AD, or one set up but turned off,
  hides the form. With an
  organisation's own Keycloak the page shows a short note and the console link as before.
- **Edit in Keycloak** links show only when the console answers from the administrator's address; otherwise the page
  says why.

## 1.104.0 — 2026-12-20

**Work across projects, phase A: relations between projects, what a project publishes, and the project directory**
([design](docs/design/2026-12-19-cross-project.md), owner decisions D1–D14 as recommended). Migration
`0112_cross_project_relations` (two new tables, one notification kind); no runner change. Requests to another
project, waiting on it (phase B), cross talk (phase C) and plans across projects (phase D) come later.

- **Relations (ความเชื่อมโยง).** A new tab on the project page lists the projects this one **uses** (ใช้ไลบรารี: it
  builds with another project's package; เรียก API: it calls another project's API, shown as a frontend–backend pair),
  the projects that **use** it, and loose **related** links. A project's PM declares one (*เพิ่มความเชื่อมโยง*); the
  other project's PM accepts or declines with a reason (D2). A library marked **open to consumers** is linked at once.
  Either side's PM ends a relation with a reason. Every step is on both projects' timelines, and the other side's PMs
  are told (notification kind `project_relation`, in Yoda only by default). A relation grants nothing yet: no
  membership, no repository rights; phase C uses it to let the consumer's AI read what the provider publishes.
- **Yoda suggests relations from the repositories (D3), with plain code, no AI.** When a repository is linked or
  unlinked, when a push to the default branch changes a manifest or contract file, every Sunday morning, and when a
  PM presses *ตรวจ repository อีกครั้ง*, Yoda walks the repository (bounded: depth 5, 80 folders, 60 files; never
  `node_modules`, build output, tests or docs) and reads `package.json` with its lock file (pnpm, npm, yarn),
  `pom.xml`, `build.gradle(.kts)`, GraphQL codegen and OpenAPI/buf generator configs, `nuxt.config.*`,
  `application*.yml|properties`, the committed `.env` example files and contract files (`*.graphql(s)`, OpenAPI,
  `.proto`). It keeps only names, versions, addresses and GraphQL type and operation names; secret-looking files are
  never read, and of the `.env` example files only the host of an address-like key is kept (no path, no query, no
  value of any other key). It then suggests `uses_library` (a dependency another project publishes), `calls_api` (a
  codegen schema or API address that names another project's repository, application URL, test environment or
  deployment) and `related` (one repository linked by two projects), each with the file and line as evidence. Only the
  consumer's PM sees a suggestion; *เชื่อมโยง* declares it, *ไม่ใช่* dismisses it until the evidence changes.
- **Versions in use against the latest release.** A library relation shows the version each repository's lock file
  resolves and the provider's latest Yoda release ("ใช้ 2.1.0 · ล่าสุด 2.4.0"), marked when behind.
- **What a project publishes (ส่วนที่เปิดให้โครงการอื่น).** On the same tab: the packages found in its repositories
  (its PM hides internal ones or adds others by hand), its API kinds and the number of GraphQL names, the default
  contacts for other projects' questions, *เปิดให้โครงการอื่นใช้* (D2) and *ไม่แสดงในทำเนียบ* (D5: members and admins
  only, never suggested). The provider's PM also names contacts per relation.
- **ทำเนียบโครงการ (project directory, D5).** A new staff page (`/directory`, in the side rail under โครงการ) shows every
  active project's card: description, PMs and contacts, published packages, API kinds, latest release and active
  relations, my projects first. Search covers names, aliases, package names and GraphQL type and operation names
  ("PatientAllergy"). It is the one place where staff see a project they are not in, and it shows only the card.
  Requesters never see it.
- **In chat: `find_projects`.** The assistant looks a project up in the directory by name, package or API name
  ("โครงการไหนดูแล GraphQL type PatientAllergy"), with directory cards only; "do not send to AI" projects never, and
  never in a thread a requester or an outsider reads.
- **Limits on what a repository can do to Yoda** (security review of PR #211). The manifest and contract parsers are
  linear in their input (no backtracking patterns; element and block bodies found by position), and they run in a
  worker thread with a 256 MB heap and a time limit (2 s a file, at most 20 s a repository; then the repository shows
  *อ่านไฟล์ไม่ทันเวลา* and the look goes on), so a crafted `pom.xml`, `build.gradle` or `.graphql` pushed to a linked
  repository never stalls core. A look reads at most 16 MB and 90 s per repository, 10 lock files and 15 GraphQL files,
  and keeps 2,000 dependencies per manifest. A look after a push waits 10 minutes, so a burst of pushes (a dependency
  bot) is one look; archived projects are not looked at, and unchanged suggestions are not rewritten.
- **What a repository says is data.** Only names that are npm package names or Maven `groupId:artifactId`s are kept,
  versions only when they are plain version strings, and ranges, paths and addresses are clipped. `find_projects`
  hands the model its cards fenced as untrusted data, never names a "do not send to AI" project, not even as the other
  side of another card's relation, and in a team thread leaves out unlisted projects other than the thread's own.
- **Who publishes a package is a claim.** A suggestion says why it names the provider (the package is in its
  repository, its PM added it by hand, the address is its repository or one of its app URLs or environments) and
  warns when another project claims the same package or address; directory cards show the same for each package.
- **Notifications between projects are limited** to one per pair, kind and event a day (declaring, ending and
  declaring again does not flood the other side's PMs). A project made unlisted is no longer suggested to others
  (dismissed suggestions too), and a dismissed suggestion cannot be confirmed towards a project that is now unlisted;
  its own suggestions as a user of others, and what it dismissed, stay.
- **An unlisted project stays out of sight** (re-review of PR #211). It is never named as "also claimed by" a package
  or address to anyone outside it, neither when suggestions are worked out nor when they are shown. Saving its
  settings again changes nothing; suggestions are worked out again in a job (`relations-refresh`), and only when the
  listing or the published packages changed.
- **Large lock files cost only versions.** A `pnpm-lock.yaml` is read without its package sections and once for all
  its apps; when a lock file still cannot be read in time or memory, the packages published and used are kept without
  their versions (*lock file ใหญ่หรือช้าเกินไป*). A look that runs past its job's time stops reading, parsing and
  writing; a look a PM asks for (or a newly linked repository) is not folded into a push's delayed look. One look per
  project runs at a time across instances (a lock per project); a look that finds another one running waits for it.
- **Upgrade note: every active project appears in the directory once this release runs** (D5): its name,
  description, aliases, PMs and published packages, to all staff. Before or right after upgrading, PMs (or an admin)
  of sensitive projects mark them *ไม่แสดงในทำเนียบ* in the relations tab; see the staff guide.
- API: `GET /directory[?q=]`, `GET /directory/:id`; `GET|POST /projects/:id/relations`, `POST
  /projects/:id/relations/scan`; `GET|PATCH /projects/:id/surface`; `POST /relations/:id/confirm|dismiss|decide|end`,
  `PUT /relations/:id/contacts`. Jobs `relations-scan` (per project), `relations-refresh` and `relations-weekly` (Sunday 05:30).

## 1.103.2 — 2026-12-20

**Server operations: a dry run no longer hides its simulated upgrade command as a secret.** No migration. Infra
runners need no update for plans to run (1.103.1 is still the minimum); update them to see the command every time.

- The dry run's private copy of the apt lists was made with `mktemp`, whose mixed-case letters and digits looked
  like a key to the output masking about half the time, so the whole `apt-get -s` command (it names the folder) was
  shown as `[hidden: looks like a secret]`. The runner now names the folder itself in lowercase hex
  (`/var/tmp/yoda-apt-<16 hex>`, made with `mkdir -m 700`, which refuses a name that exists, a symlink included),
  which the masking never takes for a key. The masking itself is unchanged.
- Tests: 20,000 generated names pass the masking untouched, and 200 dry runs show the command with the folder. The
  `infra-sshd` CI check, flaky on this, is deterministic again.

## 1.103.1 — 2026-12-20

**Server operations: security fixes from the second re-review of 1.103.0.** No migration. Infra runners need
**1.103.1** for plans (they check each file as the steps leave it); an older runner leaves ops jobs queued.
Runbook: [operations.md §8l](docs/operations.md#8l-server-operations-over-ssh-11010).

- **The web server config filter reads config as the server does.** A small tokenizer per server (nginx, Caddy,
  Apache, HAProxy): quoted words and quoted directive names, `#` as a comment only where the server takes it as one,
  Apache's case-insensitive names and backslash line continuations. Newly refused: `*_cache_path` and `proxy_store`
  outside the server's own folders (nginx would chown the folder to the worker user), log and pid paths in `/run` or
  `/var/run` outside `/run/<server>/` and `/run/<server>.pid`, `include`/`import` that leave the web server folders
  after `..` or a relative path is resolved, `user`/`group` naming root or a group such as `shadow` in any argument,
  Apache piped logs, a moved `ServerRoot` and `SSLPassPhraseDialog` other than `builtin`, HAProxy `pidfile`,
  `stats socket` outside `/run/haproxy/` and `lua-*`.
- **Files are checked as the steps leave them.** The plan check composes each file from its write and later edits;
  the runner checks the real file after each step, in the dry run and the run, so a directive split across a write and
  an edit, or around lines already on the host, is refused. Lines already in a packaged file are not the step's and stay.
- **Caddy.** `root * /path` (and `@name` or path matchers) is understood instead of refused; JSON config under
  `/etc/caddy` is refused.
- **More lock-out units.** Service steps refuse `ifup@`, `ifupdown-pre`, `networkd-dispatcher`, WireGuard
  (`wg-quick@`), OpenVPN, Tailscale, ZeroTier, strongSwan/IPsec, NetBird, Nebula, iSCSI and multipath.
- **Hiding a dry-run row while its plan runs** stops the run with `log_redacted` (a batch on the hosts finishes its
  current step first), instead of failing at the next batch with `dry_run_changed`.
- **`file.edit` leaves the file root's.** It keeps the file's group but sets the owner to root and drops group and
  other write, setuid and setgid; the dry run shows the change.
- The runbook says what the filter does and that it is defence in depth: approvers of these high plans still read the
  content.

## 1.103.0 — 2026-12-19

**Server operations over SSH, phase 2: AI plans of typed steps, dry runs, approvals bound to the plan, and runs in
batches with a log per host.** Design: [docs/design/2026-12-19-infra-ssh-operations.md](docs/design/2026-12-19-infra-ssh-operations.md)
§7–§9 (O4, O7–O11). Migration `0111_infra_ssh_ops` (plans, approvals, runs, run hosts and steps; approvals and steps
append-only, plans and runs never deleted). Infra runners need **1.103.0** for plans (older ones keep doing fact
runs). Non-production servers only (`dev`, `test`, `preview`); the first use case is apt update and upgrade.
Runbook: [operations.md §8l](docs/operations.md#8l-server-operations-over-ssh-11010).

- **Plans from the chat.** After finding servers and a fact run under an hour old, the assistant proposes a plan
  (`propose_server_plan`) from a step catalogue: apt update, upgrade, full-upgrade, hold and unhold, file backup,
  write and marked-block edit, config test, service reload and restart, reboot, and a free command. Code computes each
  step's risk and the approval rule (a free command is always high; production, shared, patient-data hosts, a host's
  first plan and a manual rollback raise it to high), and refuses what is never allowed (reading secrets, recursive
  deletes, disks, SSH, the firewall and accounts, protected paths). The runner checks the same rules again.
- **Dry run.** Every plan is first run in check mode on every target: `apt-get -s` with the packages it would
  upgrade, the diff of each file it would write, unit and config checks. Nothing changes.
- **Approvals bound to what was seen (O4, O7).** Low: the requester confirms. Medium: one DEV, OPS, PM or OWNER of
  every target's project (or an admin); the requester may approve their own on dev servers only. High: two people,
  not the requester, one of them OPS or PM, an OWNER for each patient-data host, each ticking the blast radius. An
  approval records the plan and dry-run hashes; a changed plan is refused (409). Plans expire 24 hours after the dry
  run.
- **Runs (O8–O10).** The canary, then batches of 25% at most 5, stop on the first failure, a pause after the canary
  unless the plan is all low risk, pause, resume and stop. Reboots one host at a time, waiting for SSH. Files are
  backed up to `/var/backups/yoda/<run>/` before a change and put back at once when a config test, reload or check
  after them fails. A fact refresh follows every run.
- **Logs and summary (O11).** Each step's command, output and diff per host, masked on the runner and checked again by
  core. The run page (**งานบนเครื่อง**, `/infra/ops`) shows hosts by batch, the log, and an AI summary of the masked log
  (no-AI hosts left out); the chat gets plan and run cards; a server's **ประวัติการรัน** lists its plans.
- **Kept from phase 1:** core never opens a credential, the runner has no AI, seals stay bound to hosts and
  generations; ops jobs use the same connection checks (pin, scope, password targets, sudo).
- **Hardened after the security review of the PR.** File steps write only under the web server folders (`/etc/nginx`,
  `/etc/caddy` medium; `/etc/haproxy`, `/etc/apache2`, `/etc/httpd` high) with no execute bits or binary content, and
  paths are resolved on the host so a symbolic link cannot lead elsewhere. The run compares each file and the apt
  package set with what the dry run recorded (covered by the dry-run hash) and fails with "base changed"; upgrades
  install the exact versions shown, and the dry run simulates against a private copy of the package lists. The hosts
  are checked again at start, on continuing and for every batch (`plan_context_changed`). One open plan per host,
  waiting for approval included. Service steps refuse SSH, network, firewall and similar units; config tests take
  fixed files, and their output is never given to the assistant. A high plan on a high-criticality host needs its
  owner or an admin. The plan page shows every step's exact parameters (paths, whole content, commands, packages,
  units, host subsets), and approving happens there only, after the dry-run log has loaded. Masking catches
  `DB_PASS=`, `MYSQL_PWD=` and similar; a vault manager can hide a log row for good (audited, the only change the
  database allows on the log). Only the requester, an approver or an admin continues a run. Plan hashes, approvals
  and the dry-run hash are fixed in the database; backups check size and free space. After the re-review: every web server config write
  is high, and config lines that would make root write or serve files outside the server's own folders (logs, pid,
  `user root`, `root`/`alias`, includes, key files) are refused; files stay root's with safe modes; power, reboot,
  suspend and rescue services are refused; the dry run runs no apt hooks and leaves the package cache alone; plans past
  their time hold no servers; hiding a dry-run row cancels the open plan; approvals carry a digest of the log the page
  loaded; the runner re-checks folders before a write and checks apt expectations it receives.
- **Differs from the design, for now:** steps are rendered to fixed shell commands on the runner (no Ansible engine
  yet); the runner keeps no log of its own (core keeps it); production, shared servers, change windows and the other
  step families come in phase 3.

## 1.102.0 — 2026-12-19

**Where a to-do task comes from, and earlier steps read beside the task.** No migration; no runner change.

- **To-do rows lead with their origin.** Each row of *รอการยืนยันจากคุณ* and *งานของฉัน* now reads
  โครงการ › รายการงาน › ขั้นตอน: the project's mark (its initials on a colour of its own, linked to the project),
  the item's stream and, for a phase item, which phase of which work (linked to that work), then the work item's title
  as the main line (linked to the work item), then the step and the task to open. The separate project column is gone.
  The same lines show on narrow screens.
- **Grouping.** *จัดกลุ่ม: ไม่จัดกลุ่ม / ตามโครงการ / ตามรายการงาน* groups both tables under a header per project or per
  work item (with its step track); the choice stays on the browser.
- **The work item's steps on the task page.** A stepper under the title shows every step of the work item: done, the
  current one, still to come, and *งานนี้* on this task's step. A step with something to read opens a panel beside the
  task with each of its tasks read-only: who did it, its decision, its result (the same result view as the task page),
  the workspace version it was made from, earlier rounds, and the item's merge requests on a step that changes code.
  *ขั้นตอนก่อนหน้า / ถัดไป* move through the steps; *กลับไปงานนี้*, Esc or the browser's back closes it. The open step is
  in the address (`?step=`), so a link opens it too. Nothing is fetched again: the panel reads the work item the page
  already holds.
- **The task page header** names the project (its mark), the parent work for a phase item, and the work item, all linked.
- API: the To-do's work item context (`GET /me/todo`, `workItems`) adds `streamName` and `phase` (`parentId`,
  `parentTitle`, `position`, `total`; null for an ordinary item). A phase is counted among its parent's live phases
  only, so a cancelled phase never makes it read "เฟส 3/2", and its row is never repeated.
- **Losing access while the task page is open** (a 403 or 404 on reload) now clears the task and its work item, and with
  them the step review, and shows the not-found / no-access state; network and server errors keep the last view, as
  before. The step review shows AI confidence notes and runner checks only to staff, by the page's own check.
- `seed-demo` works again: a phased dev step's AI phase plan and a repository decision, both jobs the script drops, end
  as core ends them without an AI model.

## 1.101.1 — 2026-12-19

**Server operations over SSH: the two lows of the third security re-review of 1.101.0.** No migration. Update the
infra runners to 1.101.1 too (the first change is on the runner).

- **A different value under the same generation is refused.** Core names the generation the browser seals with, so a
  core whose database was changed could make a narrowed host list share a number with a wider copy it kept, and then
  serve the wider one. Each SSH runner now records a digest of the value it opened with each credential's highest
  generation (in its `generations.json`, 0600, next to its key) and refuses another value under that generation; a
  re-seal of the same value still opens. A 1.101.0 file is read and gets the digest of the next value opened.
- **A host whose key a vault manager confirmed is moved by a vault manager only.** Changing a host's address, port or
  site drops its pin, so the host's team could move it and back and then pin a key of their choosing. That is now
  refused for them (the host page says only a vault manager can change its address, port or site), as removing its
  access settings already was.

## 1.101.0 — 2026-12-19

**Server operations over SSH, phase 1: a credential vault sealed to the infra runners, host key pinning, and
read-only fact runs with a profile per server.** Design: [docs/design/2026-12-19-infra-ssh-operations.md](docs/design/2026-12-19-infra-ssh-operations.md)
(decisions O1–O16 as recommended). Migration `0110_infra_ssh_vault` (new tables, an append-only audit log, the
`infra-ssh` runner capability). Infra runners need **1.101.0** and `infra.ssh: true` to take SSH jobs; the runner
image now carries `openssh-client`. Nothing here changes a server: plans, approvals and runs that change things come
in later phases.

- **The vault (โครงสร้างพื้นฐาน → คลังกุญแจเซิร์ฟเวอร์, `/infra/vault`).** SSH keys, passwords and sudo passwords
  for the servers Yoda reaches, per **site** (a server room or network with its own infra runners). Every value is
  sealed (X25519 + AES-256-GCM, bound to the credential, its kind and the runner key) to each confirmed runner key of
  its site; core stores only the sealed copies and cannot open them, and nobody can view a value, admins included.
- **Generated keys first.** **สร้างกุญแจใหม่** has a runner of the site make an ed25519 key and seal it; nobody ever
  holds the private half. The vault shows the `authorized_keys` line to install: `restrict` and `from=` (the site's
  runner addresses; a site without them needs an audited acknowledgement). A generated key's sudo mode is **none**
  unless chosen. **นำเข้า** (import) seals a key or a password in the browser before it is sent; OpenSSH keys without
  a passphrase only, RSA 3072 bits or more. The browser recomputes each runner key's fingerprint before sealing,
  shows the fingerprints, and asks for a check when a site's keys changed or the browser has not sealed for the site
  before. Each sealed copy is bound to the value's generation, so a replaced value's old copy does not open under the current
  one, and each runner refuses a generation older than one it has already opened.
- **Passwords are sealed for named hosts.** A password or sudo password is sealed together with the hosts it may go
  to: address, port, login user and the fingerprint of the host key an admin or infra operator confirmed. An import
  seals it for no host; **อนุญาตเครื่อง** on the credential lists the login's hosts with their fingerprints, and the
  manager ticks each one (nothing is ticked in advance; hosts new to the browser or changed since it last sealed are
  marked and need an explicit check against the server) and types the password again. Runners refuse to use a
  password unless the host they connect to, and the key ssh insists on, is on the sealed list, so a core taken over
  after authorization cannot send a password elsewhere by changing a host's address or pin. A login whose sudo
  password is not authorized for a host is stopped there with a reason. Runners also check the pinned key, its
  algorithm and the address core sends before using them. Still open, and stated in the runbook: the hosts and
  fingerprints offered come from core, so a core whose database was changed can offer its own machine for a manager
  to authorize if they do not compare it with the server; a modified portal can take a typed password; an older copy
  can still reach a runner that never opened the newer one; and root on an authorized host sees the password. Prefer
  generated keys.
- **Runner keys.** An infra runner with `infra.ssh: true` makes its own sealing key (a 0600 file next to its config)
  and logs the fingerprint; an admin confirms that fingerprint (typed from the runner; the page does not show it) and
  the runner's site under **ไซต์และรันเนอร์** before anything is sealed to it. **ปิดผนึกให้รันเนอร์ใหม่** has an
  existing runner of the site re-seal for a new one. Runners seal a generated key or a re-seal only to their own key and
  the site's other runners listed in `infra.sshPeers` (fingerprints, checked against each key), so core cannot add a
  recipient. Removing a runner key (or the runner coming back with a new one) deletes its sealed copies, takes it out
  of its site and lists the credentials to rotate; delete its fingerprint from the other runners' `sshPeers` too
  (each runner logs its list at start). An SSH runner runs as its own OS user (required): `infra.ssh` is refused in a
  config with other instances, SSH jobs stay off while other runner config files sit in the runner's config folders,
  and agents are denied reading the runner's config folder.
- **Host keys are pinned.** A host's key is read from inside its site and a person confirms its fingerprint (or
  pastes a `known_hosts` line; admins can import a whole file). Every connection uses only the pinned key
  (`StrictHostKeyChecking=yes`, a per-job `known_hosts`, no other config). A key that no longer matches stops the
  host, alerts the owners and admins, and is never re-pinned on its own; only an admin or infra operator confirms a
  changed key, or replaces a confirmed one. Passwords and sudo passwords go only to hosts whose key an admin or infra
  operator confirmed and that they authorized the password for.
- **Credentials on hosts are a vault manager's.** A host's OPS members set its address, but attaching a credential
  and setting scope tags (a host's own, not the asset's `tags`) is for admins and infra operators; when someone else
  moves a host, its credential is taken off. Revoking a credential (a sudo password too) cancels the runs that use it
  before their next host; a host key change a cancelled run saw is still recorded and alerted.
- **Read-only fact runs, no approval.** **สำรวจใหม่** on a host, or the assistant's `gather_server_facts`, reads a
  fixed catalogue: system, packages and pending (security) updates, services and listening ports, Docker and compose
  (never `docker inspect` or env files), disks and mounts, and the web server (secret-looking lines only counted).
  Values are masked on the runner and checked again in core; a run only goes to hosts that are ready. The assistant
  gets facts marked as untrusted data and may only run facts on servers it found or read in the same reply; the
  previous copy of each set is kept 90 days.
- **A profile per server.** The host page's **การเข้าถึงเซิร์ฟเวอร์** tab: access settings, the host key, the facts
  (ภาพรวม, ซอฟต์แวร์, บริการและคอนเทนเนอร์, ดิสก์, เว็บเซิร์ฟเวอร์), notes (the AI's drafts until a person keeps them)
  and the run history. The assistant finds servers (`find_servers`), reads a profile (masked for patient-data hosts)
  and proposes notes; chat shows a target card and a fact run card.
- **Who.** A new **infra operator** flag (Admin → People) lets someone manage the vault without being an admin.
  OPS members of a project see the credentials covering their hosts and confirm host keys; DEV, OPS and PM of the
  owning project start fact runs and see a host's run history and audit; operators also on shared hosts. Only admins
  see who is an operator.
- **Rotation reminders and audit.** Credentials carry a rotation period (180 days by default); admins and operators
  are reminded 14 days before and once when overdue. Every vault, host key, job and credential use is written to an
  append-only log (**บันทึกการใช้งาน**, CSV export).

## 1.100.3 — 2026-12-19

**Prototype page follow-ups from the second security re-review of 1.100.1.** No migration; no runner change.

- **One page build per person.** A person builds at most one uncached prototype page at a time (2 at most across
  everyone, as before), so one person can no longer hold every page place while everyone else gets 429.
- **A stalled storage read gives the worker back.** Reading `prototype.zip` from storage, which happens in the
  prototype worker's turn, is limited to 20 s: the read is aborted and the view is refused as busy (asked again
  later, not kept as the zip's outcome). A design workspace import whose read stalls marks its rounds
  `import_failed`, as any storage error already did, instead of holding the worker.
- **Refusals stay refused.** A zip or page that was refused or hit the time limit is remembered apart from the small
  caches of built zips and pages (up to 1,024 such records), so viewing more prototypes than those caches hold no
  longer makes core read and build a hostile zip again before its 10 minutes are up.

## 1.100.2 — 2026-12-19

**Copied example code is the code shown.** Since 1.100.0 the requirements and design documents put a zero-width space
into every `<!--` and `-->` that model text brings in, so no reader takes it as a machine note. That space also went
into code copied from the page: an XML comment in an API example no longer parsed, and `while (i-->0)` was a syntax
error. The portal now puts the marks back when text is copied from a document (only those marks: a zero-width space
anywhere else, such as a Thai word break, stays). The downloaded document keeps the space, and says so under an example
that holds such a mark; the design-model JSON has the exact text. HTML's other comment end, `--!>`, is broken the same
way. No migration.

## 1.100.1 — 2026-12-19

**UI mockups you can read: a full-screen viewer, bigger thumbnails, and the clickable prototype.** No migration; no
runner change.

- **The viewer.** A screenshot opens at full resolution in a viewer that takes nearly the whole screen (it was about
  450 px wide beside the comment box). Fit to width (the default; a phone screenshot, taken at 2×, at the phone's
  real size), 100 %, zoom − / +, Ctrl or ⌘ + wheel and pinch zoom at the pointer, drag or the wheel to move, a
  double-click to switch fit / 100 %. ← / → walk the screens on the same device (wrapping round), a toggle switches
  desktop / phone, a menu jumps to any screen; + − 0 F zoom and Esc closes (not while a comment is typed).
- **Comments without the squeeze.** They sit in a side panel that folds away (remembered on the browser), under the
  picture on a narrow screen; the toolbar is icon-only on a phone.
- **Links.** *เปิดภาพต้นฉบับ* opens the PNG in a new tab (never an SVG at the portal's address). *เปิดต้นแบบ
  (คลิกได้)* opens that screen of the task's `prototype.zip` on a new page, `/agent-tasks/:id/prototype?screen=`,
  in the design workspace's sandboxed mock frame. Core builds the page as the design workspace imports a runner's
  round: stylesheets and pictures inlined, sanitized in the worker thread (scripts, handlers and outside links
  gone), real-looking identifiers and the team's emails masked, Yoda's CSP and script only. A link to another page
  of the prototype becomes a click-through, so the prototype is clickable from screen to screen. New endpoint
  `GET /agent-tasks/:id/prototype?screen=` (staff who see the project; 404 without a prototype or screen; 429 when
  the page workers are busy); built pages are kept per file, screen, language and the team's emails (24 at most,
  10 minutes, so a newly added member's email is masked on the next view).
- **A hostile `prototype.zip` can't stall core.** Reading the zip and inlining its pages moved off the main thread
  into one worker at a time (`prototype-worker.js`, a 192 MB heap, 15 s, then terminated; at most 4 views waiting,
  else 429). That worker also builds the workspace's import of a runner's round. The zip is inflated as a stream
  that counts the bytes it actually produces: 5 MB an entry, 40 MB a zip, 500 entries, only HTML, CSS, JSON and
  pictures inflated, so a declared-size bomb is refused (`mock_too_large`) without spawning inflate threads. The
  inlining is linear (index walks, no backtracking patterns): a page over the mock limit is refused, and
  stylesheets and pictures share one budget per page. Each zip's screen list and refusals are kept, so an unknown
  `?screen=` is a 404 and a refused page a 422 without reading or inflating the zip again. The zip is read from
  storage only once the worker's turn has come, so a view refused as busy reads nothing and at most one zip is in
  core's memory at a time (the buffer itself, not a copy); a build still running is never dropped from the cache, so
  views of the same zip share it. One person has at most 2 prototype builds running at once, and prototype pages
  sanitize at most 2 at a time; past either, 429. Both sanitizes of a page (before and after masking) run in the
  background lane, so prototype views no longer take the design workspace's view lane. A zip or page that hits the
  time limit is kept as such for 10 minutes (was 1). Unclosed tags and `url(` repeated over a page cost one pass,
  and a picture is measured before it is encoded. The prototype page checks the task id before it calls core.
- **The gallery** lays the screens out in a grid that uses the page's width (a desktop thumbnail about 400–560 px
  wide, was 240), numbered, with a device mark on each picture.
- Fixed: the comment's delete button showed the raw key `common.delete` (the key was missing; also on the baseline
  scope page).

## 1.100.0 — 2026-12-19

**The design's API is more than REST, and easy to read.** A design workspace now models the API in the style the
project's code uses: GraphQL (types, inputs, enums, queries, mutations and subscriptions with their arguments and
return types), REST (method, path, parameters, bodies and status codes), gRPC, events or messages (topic, payload,
producer and consumers) and WebSocket. The AI reads the repositories to pick the style (GraphQL schema files, controllers,
`.proto` files, listeners) instead of asking or assuming REST, reuses the existing operations and types first, and marks
each one new, changed or reused, naming the schema file or type it extends. Designs made before 1.100.0 open unchanged
(their APIs read as REST endpoints). No migration. See [docs/design/design-api-kinds.md](docs/design/design-api-kinds.md).

- **API cards.** The API tab shows each operation or type as a card: the kind badge (QUERY, MUTATION, GET, POST,
  EVENT…), the name or path and its return type, a one-line purpose, new / changed / reused, what it extends, and its
  arguments and fields as tables (name, type, required, description) with type names linked to their definitions. The
  spec (GraphQL SDL, OpenAPI, Protobuf or AsyncAPI, written by code from the model) and the made-up example open
  highlighted, with a copy button; the tab filters by kind and by new, changed or reused, and copies every shown spec.
- **The hand editor** shows the fields of the API's style: a GraphQL operation's name, arguments and return type, a
  type's fields or an enum's values, a REST endpoint's parameters (path, query, header, body) and status codes, an
  event's payload, producer and consumers.
- **The design document and the hand-off** list the API by style with the same tables and each element's spec as a
  code block; the dev hand-off reads that document.
- **The chat fits its panel** (design and requirements): long words and paths wrap, the AI's reply is drawn as
  Markdown (inline code, code blocks and tables scroll inside the message; no links), and a step's long path is cut
  to its end with the full path on hover.
- **Replies in the team's language.** The design and requirements AI write their reply and summary in the team
  language (Thai here) while the model stays in English; the translation after the turn is now only the fallback, so a
  Thai team no longer reads an English reply when that translation could not be made.
- **Security review fixes.** An API example is written in the design document as an indented code block, and the
  design review view no longer cuts a design at a heading-like line inside a code block, so text in an example or a
  spec can never move into another section the reviewer approves (M1). Argument and field names and types that look
  like secrets are refused (L1). A type or return type is a type expression only (no braces, `;`, `=`, `#`, `:`, `/`,
  `*` or quotes), so it can never close or comment out the copied SDL, proto or YAML (L2). A design holds at most 1,200
  arguments and fields across its APIs (L3). `extends` is one line (L4). Line breaks are stored as `\n` only and cut
  where Markdown cuts them (a lone `\r` too). A design document made from a workspace is cut into the review's
  sections only at its own `##` headings, so an API named `riskScore` stays on the API tab, and it shows no links. Model
  prose never becomes a heading in the document (a leading `#`, or a line of `-` or `=`, is escaped). The requirements
  and design documents write no machine-note mark: a `<!--` or `-->` from model text gets a zero-width space, and the
  portal no longer strips notes from a document made from a workspace, so a note opened in one field and closed in
  another cannot remove the text between. The task page shows those documents with links off.

## 1.99.4 — 2026-12-19

**The office image re-review lows.** No changes to the server or the database.

- **The weekly office image check reads the signed digest.** *Office image updates* checks the image runners run: it
  verifies the latest release's `SHA256SUMS` signature and the runner's checksum, then pulls the office image that
  signed runner names, by digest. Before, it read a registry tag. A digest that cannot be pulled now fails the run;
  before, it posted only a notice.
- **Root runners are warned.** A runner that runs as root on a rootful Docker or Podman runs its sandbox containers as
  the host's root, with all capabilities dropped. `yoda-runner tools detect` and `yoda-runner tools` now say so, and
  the install guide asks for a normal user or a rootless engine.
- **Linked files stay out.** The image check (`ops/office/lockdown-check.sh`, run by every release) now also converts a
  Writer document with a linked section and a Calc sheet with an external reference. Both documents ask for
  automatic link updates, and the check requires that nothing of the linked marker file appears in the output.
- **`dist-upgrade`** in the office image build and in the weekly check, so security updates that need a new package
  are not held back.

## 1.99.3 — 2026-12-18

**Office turns itself on, like python.** `yoda-runner tools` said "no sandbox image for office" because there was no
default image for the `office` tool tag. Each release now builds one, and the runner it builds names it by digest.

- **The office image** (`ops/office`): LibreOffice headless (Writer, Calc, Impress, Draw, no GUI), pandoc and Thai
  fonts on Debian 12, for linux/amd64 and linux/arm64, `ghcr.io/tantee/yoda/office`, about 300 MB. Thai documents
  render with the tlwg fonts and Noto Sans/Serif Thai. TH Sarabun New and TH SarabunPSK map to Laksaman (same
  metrics); Angsana New, Cordia New and Browallia New map to Kinnari, Loma and Garuda; Calibri, Cambria, Arial and
  Times New Roman map to their metric-compatible free fonts. No maintained public image has LibreOffice, pandoc and
  Thai fonts together, so the image is built here.
- **A real test.** `yoda-runner tools detect` downloads the image and converts in the sandbox, as a task would (no
  network, the runner's user): pandoc turns Thai markdown into a docx, LibreOffice turns the docx into a PDF, and the
  PDF must embed a Thai font. An owner's own `toolImages.office` gets the same test, so it now needs `soffice`,
  `pandoc` and a Thai font. `yoda-runner tools` and the upgrade still only look: no download, no container.
- **Released with the other images.** The release workflow builds the image next to core, portal, runner and backup,
  converts a Thai document in it on both architectures in every dry run, and stamps its digest into
  `yoda-runner-<version>.mjs` (signed with the rest). Every release builds it again with Debian's current packages
  and never reuses a published one: a registry tag is never trusted. The release converts a Thai document in the
  exact digests it pushed before it signs them. **One-time setup:** after the first release with it, make the
  `yoda/office` package public on GHCR (docs/releasing.md, step 5).
- **Hardened.** LibreOffice never runs a document's macros and never updates links (a finalized system layer the
  per-run profile cannot change). The image is not root by default, has no setuid or setgid programs and takes
  Debian's security updates of its base packages too. The runner names root (`--user 0:0`) on rootless Docker and
  when it runs as root, so such an image still writes as the runner's user.
- **Office image updates**, a weekly workflow, lists the Debian security updates the latest release's office image
  lacks and opens (or refreshes) an issue asking for a release.
- `yoda-runner tools detect` and `yoda-runner tools` warn when a `toolImages` image is not pinned by digest.
- A runner built from source names no office image: set `toolImages.office` (e.g. `docker build -t yoda-office:dev
  ops/office`).

## 1.99.2 — 2026-12-18

**The workspace page shows the workspace again.** Since 1.98.0 the requirements and design workspaces showed only
their team bar (the owner's avatar and *Team*): no tabs, no diagrams, no chat. The page's content was written as the
else branch of the team bar, so it showed only while the team had not loaded. Nothing was lost; reload the page after
the upgrade. No migration.

- **The page's content renders beside the team bar**, for the requirements (BA) and the design workspaces, for a team
  of one and for workspaces opened before 1.98.0 (no owner recorded yet), and the loading skeleton still shows until
  the view and the model are in.
- **A test renders the page's own template** with the state it has after loading, so the content and the team bar
  are checked together (the earlier checks used the mockup pages, which hold each part on its own).

## 1.99.1 — 2026-12-18

**Runner tool tags: the re-review lows of 1.99.0.** No changes to the server or the database.

- **No `office --host`.** `soffice --convert-to` takes any extension and `--outdir` takes any folder, so a host rule
  for it let a task write any file the runner's user may write (a shell profile, an autostart entry), which is code
  execution on the machine; pandoc runs Lua filters. `yoda-runner tools enable office --host` now refuses and says
  why, detection no longer offers it, and office runs only in the sandbox container (`toolImages.office`). Host rules
  for python and node stay as before. An office rule you wrote by hand in `config.json` is left alone.
- **A cap on a task's `out/`.** A sandboxed command could fill the disk through `out/`. The runner now checks its
  size every second while a `yoda-check run` command runs, stops the container past `toolOutputMaxMb` (new config
  key, default 1024 MB) and empties `out/`, and refuses a new command when `out/` is already that large.
- **No sandboxed tags on Codex runners.** A Codex runner (and one with `agentSettings` `"user"`) reported sandboxed
  tags though its agent had no `yoda-check` and no gate. It now does not report them, so such tasks go to a runner
  that can run them; `yoda-runner tools` says why.
- **The runner's own gate on `yoda-check run`.** Host safety rested on Claude Code's parsing of
  `Bash(yoda-check run:*)`. The runner now adds a PreToolUse hook to every agent run with a sandboxed tag that refuses
  a command naming `yoda-check` unless it is one plain `yoda-check run <command> <args…>`: no `;`, `&`, `|`,
  redirects, parentheses, `$`, backquotes, line breaks or continuations outside single quotes.
- The installer's header comment describes the 1.99 tool detection (it still described the old host detection).

## 1.99.0 — 2026-12-18

**Runner tool tags you can see, and that turn themselves on.** A UI mockup sat at "รอคิว" for hours because no
runner had `"agentTools": { "browser": [] }` in its config, and nothing said so. Now the task says why it waits, and
runners find their tool tags themselves.

- **Why a queued agent task waits, on its card.** The task card (work item, project, meeting and chat) shows the
  reason no runner takes it, as the claim would decide it, in the team's language: *no online runner has the browser
  tool ("ออกแบบหน้าจอ (UI mockup)" needs it)*, *the online runners are older than 1.52.0*, or, with several runners,
  the reason of the closest one (busy, then paused or on demand, then a missing tool, version or repo, then an owner
  outside the project) with a link to the rest in the runner queue. Under it: what to do, and the command to run on
  the runner machine (`yoda-runner tools enable browser`, `yoda-runner upgrade`, `yoda-runner setup`). Nothing shows
  while some runner may take it. `GET /agent-tasks/:id` and the agent task lists carry `waitReasons` for queued
  runner tasks (staff). A runner the viewer is not shown on the runner queue (its owner shares no project with them)
  is not named in the reasons, here or in `GET /runner-queue`.
- **Runners detect their tool tags, and turn on only what runs sandboxed.** `yoda-runner setup` (and the
  installer's setup) and the new `yoda-runner tools detect` test what the machine can do in its container engine and
  turn on `browser` (Docker or Podman that runs the mockup image headless, tested for real), and `python`, `node`
  and `office` as `["sandbox"]`: their commands run in the checks' sandbox container (`yoda-check run python3 …`), in
  the tag's image (`toolImages`; defaults: the digest-pinned `python:3.12-bookworm` and `node:22-bookworm`; office
  needs an owner's image with LibreOffice or pandoc), with no network, only the task's folder (read-only except
  `out/`), the checks' limits and the task's `.env` files masked. Without an engine they are never turned on: a
  `python3`, `node`, `soffice` or `pandoc` on the machine is reported with how to turn it on by hand.
- **Host tools only by hand, and only where agent commands are allowed.** `yoda-runner tools enable python --host`
  (or `node`, `office`) writes host rules after a warning: **they let an agent task run that program on the machine
  as the runner's user, unsandboxed (its files, network and credentials)**. The runner now applies a tag's host rules
  only to a task that may run commands (`project.agentExec`); before, `agentTools` rules applied to any task that
  needed the tag. Office host rules are LibreOffice's headless conversion only (pandoc can run Lua filters).
- **The owner's choices stay.** A tag set by hand, or an auto tag whose rules were changed in any way (narrowed too),
  is never removed or rewritten. Deleting a tag the runner added is an opt-out: it goes to `agentToolsOff` and is not
  added again. Opt out also with `--no-tool TAG` (installer, setup, `tools detect`) or `yoda-runner tools disable
  TAG`; `yoda-runner tools enable TAG` tests one now.
- **Looking downloads nothing.** `yoda-runner tools` (list) and the upgrade (`tools detect --quick`) only look: the
  engine answers and the image is already here. No pull, no container run, no rewrite of the config by `list`; what
  they cannot tell stays as it is. Setup and `tools detect` say they may download about 1 GB per image. The default
  `mockupImage` is pinned by digest. Detection looks with the PATH of the installed service, and changes the config
  under a lock file.
- **Screens render on a Linux runner with rootless engines.** The renderer asks the engine with `info` and learns
  whether it is rootless: rootless Podman now runs the capture with `--userns=keep-id` (with only `--user`, the
  container could not write its screenshots into the mounted folder: *Permission denied*), rootless Docker without
  `--user` (its root is the runner's user). Checked on Linux arm64 with rootful Docker and rootless Podman (cgroup
  v2); the Playwright image is published for amd64 and arm64.

Upgrade: core and portal as usual; runners with `yoda-runner upgrade` (it looks at the tags and restarts the
service), then `yoda-runner tools detect` to test and turn on the sandboxed tags. A runner whose `agentTools` gave
`python` or `office` host commands by hand keeps them, now only for projects with agent commands; to sandbox them
instead, `yoda-runner tools disable python` and `yoda-runner tools enable python`. No migration.

## 1.98.1 — 2026-12-18

**Teammates in a workspace: the re-review's lows.** Five small fixes from the security re-review of #193 and the rest
of its L2. No migration; nothing to do on upgrade.

- **A queued edit is checked like any other** (N1). The workspace page sends edits made while one is in flight one
  after the other; the next one went onto the version the previous one made even when that one had taken in a
  teammate's change, so it skipped the "changed since" check against that change. `POST /workspaces/:id/ops` now
  answers `onBase` (whether the edit went straight onto the version the page had) and `rev` (the revision it made);
  the page chains its next edit only when `onBase` is true, and otherwise sends it from what it showed.
- **AI progress is checked on every event** (N2). The live stream remembered for 15 s that a person may see a
  project, for presence, turns and screen locks; it did so for an AI step's progress too, so someone removed from the
  project could see a few more progress lines. Progress now checks the project on each event.
- **The nightly sweep runs every step** (N3). One step that failed (run sessions, reporter tokens, AI failures,
  translations, teammates whose days ran out, screen locks, orphaned objects) stopped the ones after it until the next
  night. Each step now runs on its own; a failure is logged and the job still fails afterwards, so it is seen.
- **Stopping a turn that is just starting** (N4). A turn is tracked as soon as its slot is taken, and a stop finds no
  tracked turn only when this process does not run it: it frees that slot only after 10 s, so it no longer cancels
  the first draft or a turn that is still starting. Before that it answers 409 `turn_starting` ("The AI is just
  starting this turn").
- **Event hooks name their events** (N5). The hook that keeps a workspace's owner in step with its task ran, in a
  savepoint, after every recorded event; it now runs only after the six it acts on. Its failure is thrown in tests
  instead of being logged, so a broken hook fails the test that hits it.
- **A hand editor nobody uses lets its screen go** (L2). A visible tab with the hand editor open kept the screen's
  lock for as long as it stayed open; after 15 minutes without input on the page it stops renewing it, so the lock
  runs out 2 minutes later and a teammate may take the screen. The next input takes it back if nobody else did.

## 1.98.0 — 2026-12-18

**Teammates in a workspace (phase 1).** The requirements and design workspaces are no longer one person's: the owner
(the step's assignee), a PM or an admin adds up to 8 project members as co-editors, who edit, chat with the AI and pin
while the owner keeps agreeing versions and handing in the step. Everyone sees who is here and what they have open,
the page refreshes itself when someone else saves, the AI chat is one shared thread taking one turn at a time, and a
mock screen edited by hand is held for its editor. Migration `0109_workspace_teammates` (the `workspace_members` and
`workspace_screen_locks` tables, the workspace's `owner_id` and `turn_person_id`, the notice kind `workspace_team`).
Design: [workspace teammates](docs/design/workspace-teammates.md) (approved 2026-12-18, D1–D15). Screenshots:
`docs/design/screenshots/workspace-teammates-1.98/`.

- **Who is on the team.** The team bar above the workspace names the owner and the co-editors; the owner, a PM or an
  admin adds a person who is a member of the project (staff, not already on it, at most 8: `not_project_member`,
  `already_member`, `already_owner`, `team_full`) with an optional note, and removes them; a teammate may leave. The
  BA, PM and SA of the project who could already edit are listed apart, as before. A co-editor edits, asks the AI,
  pins, works the hand editor and reads every version, but does not agree a version, send questions to the requester,
  send back, rebase the design, take over a screen or hand in the step (D5): one task and one owner per step.
- **Reassigning keeps the team.** When the step's task goes to another person, the new assignee becomes the owner and
  the team stays; the previous owner stays a co-editor for 7 days (D12), which the new owner may make permanent
  (*keep*) or end. Teammates get an in-Yoda notice.
- **Access ends at once.** Every workspace route checks the team row on each request: a removed teammate, one whose
  7 days ran out, one who left the project, an archived project, or an item past the step edits nothing (403/404),
  and a removed person's running AI turn is stopped. A teammate of one workspace has no right in any other.
- **Presence.** Avatars of the people on the page now (a heartbeat every 15 s, gone after 30 s), what tab and element
  each has open and whether they are editing it, with small rings beside story map and tree ids someone else has open.
  Presence is held in memory and goes out on the live stream to the project's staff; it carries only a tab name and
  an element id (`US-3`), checked against fixed patterns.
- **Live refresh.** A version saved, agreed or reverted by someone else, a team change, a screen lock or an AI turn
  reloads the workspace through the existing live stream (debounced; never under an open editor, which says a newer
  version arrived). When the stream is down the page looks again every 20 seconds and says it is offline.
- **One shared chat, one turn at a time.** The chat is the workspace's single thread; each message shows its writer.
  While someone's AI turn runs, everyone sees who asked and the AI's steps, and the box waits; the asker, the owner or
  a PM may stop it (`POST /workspaces/:id/turn/stop`). The existing budgets apply (60 turns a day per workspace, 120
  per person).
- **@mentions.** Typing `@` in the chat offers the owner, the co-editors and the role editors; each person mentioned
  (at most 8) gets a notice that also reaches email, LINE or Telegram. Being added to a team is the only other notice
  that leaves Yoda (D11); removals, reassignments and turns stay in Yoda.
- **Per-person history.** The history names each version's author with their colour and filters by person; the agree
  button says who edited the main line since the last agreed version, and whether the AI did.
- **A soft lock per screen in the hand editor.** Opening the hand editor holds that mock screen for 2 minutes,
  refreshed while editing; others see the lock in the screen list and cannot save the screen meanwhile
  (`screen_locked`, with the holder's name). The owner, a PM or an admin may take it over, which is recorded.
- **Every edit names its base's revision** (review of #187, R1). `POST /workspaces/:id/ops` and the hand save
  (`POST /workspaces/:id/screens/hand`) require `rev`, the `headRev` the page read with `base`. Without it they are
  refused with 400 `rev_required` (the page says to reload). A fold into the base since the page read it (a teammate's
  or another tab's edit) counts as changed since, so the hand save now checks it as the operations did. A page opened
  before the upgrade sends no `rev` on a hand save: reload it.
- **Limits.** Adding, keeping and removing teammates: 20 an hour per person; heartbeats: 8 a minute (beyond that
  they are dropped quietly); screen locks: 12 a minute; stopping a turn: 5 a minute.
- **Security review of #193.**
  - Reassigning a step after a kept previous owner's 7 days ran out no longer fails: the old row ends first, and a
    nightly sweep ends expired rows (B1). Event hooks run in their own savepoint, so a team update can never fail an
    assignment.
  - Stopping the AI's first draft stops it, instead of freeing its slot while it runs. A lost turn's slot is freed
    only if it is still that turn's (M1).
  - A person whose step was taken away (role or membership removed, item moved, handed to the AI) is not brought back
    as a kept teammate by the next assignment (M2).
  - Lows: screen locks only for screens the workspace has, and stale ones pruned nightly (L1). A hidden tab lets its
    screen lock run out, and the BA, PM or SA may take a lock over (L2). Each stream caches its project check for
    progress and presence events (L3). Presence is swept, limited per person per workspace, and leaving and the
    candidate list are rate limited (L4). A queued edit keeps the version it was made on (L5).
- **Rolling back below 1.98.0.** Older releases ignore the new tables and columns: co-editors lose access (only the
  assignee and the BA, PM and SA edit, as before) and their versions keep their author. `workspace_team` notices stay
  in the notification list.
- **Upgrading.** Reload workspace pages left open across the upgrade: a page from 1.97.x sends a hand save without
  `rev` and is refused (400) until it is reloaded.

## 1.97.1 — 2026-12-18

**Hard risks hidden in builtins that store code, and behind wrappers, go to a person.** Security re-review 4 of #188
found two ways past the rules that send a command to a person instead of Yoda's AI. Both readers (the one for a line
it can parse, and the one for a line it cannot) now catch them, and fail closed.

- **Builtins that keep code to run later** (F1): `trap 'handler' EXIT`, `alias p=…` (with `shopt -s expand_aliases`,
  the next line's word becomes any command, `alias p='cu''rl'`), `shopt`/`setopt` of anything but globbing and error
  options, `enable` (`-f` loads a builtin from a library), `complete`, `compgen`, `compopt`, `bind`, `fc`, `hash -p`,
  `mapfile -C`, and zsh's `zmodload`, `sched`, `bindkey`, `zle`, `autoload`, `compdef`, `zpty` are a person's call.
  `trap -p`, `trap -l`, `alias` and `alias -p` only print and stay plain. Setting a variable that controls the shell
  through a builtin's argument (`declare PS4=…`, `typeset PATH=…`, `read PATH`) is `environment`.
- **Interpreters and build tools among any command's words** (F2): a program that runs another finds it among its
  arguments, after options that take a value (`timeout -s KILL 5 python3 …`, `stdbuf -o L ./x.sh`,
  `xargs -I X python3 X`) or behind a wrapper no list keeps up with (`watch`, `xcrun`, `flock`, `tmux`, `parallel`,
  `mise exec`, `pyenv exec`, `sandbox-exec`, `lldb -o run`, `noglob`). So every argument is read too, split where a
  shell would split a string it is handed (`watch 'python3 x.py'`): an interpreter, a build tool, a shell or a network
  program named there, or a program by a `./` path, is a person's call; in a line the rules cannot read, so is any
  relative path among a program's words. Programs that only read keep their words as data (grep, cat, head, tail, wc,
  ls, diff, cp, mv, mkdir, sed and awk, which have their own rules, the words of a `for` loop, …), and so do `rg`
  without `--pre`, `find` without `-exec`, and git, unless it can run a program (`bisect run`, `rebase -x`, `-c`, a
  difftool, `submodule foreach`, `grep -O`).
- **The security review of this release** found more, now closed too: the `builtin` prefix (`builtin trap …`,
  `builtin alias`, `builtin enable -f`) is unwrapped like `command`; a `$` or backquote in an argument of a program
  that may run one (`watch -n 1 'c=cu; d=rl; $c$d …'`) is the shell's; programs that run a shell from their data are
  (`ed`, `ex`, `vi`/`vim`/`nvim`, `dc`, `sqlite3`, `duckdb`, `psql`, `mysql`, `parallel`, `watch`, `tmux`, `screen`,
  `gdb`, `lldb`, `flock -c`, `man -P`, `less +!`, `sort --compress-program`, `split --filter`, `jar -J`); a variable
  that picks a program set before a command (`LESSOPEN`, `LESSCLOSE`, `MANPAGER`, `*PAGER`, `*EDITOR`, `VISUAL`,
  `RIPGREP_CONFIG_PATH`, `GIT_*`, `SHELLOPTS`, `BASH_XTRACEFD`) is `environment`, and an assignment to
  `BASH_ALIASES[…]`/`BASH_CMDS[…]` is `shell`. The agent's environment drops those variables (pagers are `cat`), and
  the git guard drops git's program variables (`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, …) and sets `GIT_PAGER=cat`,
  `GIT_EDITOR=false`, `GIT_SEQUENCE_EDITOR=false`. Reads that the first version sent to a person on an unreadable line
  go to the AI again (`sort`, `iconv`, `xxd`, `base64`, `join`, `gzip -dc`, `jar tf`, `less`, `cd`, a command through
  the token saver), as does a chained `yoda-check run …` (its command runs in the sandbox); `.` is read as `source`
  only where a command starts (`df -h . | cat` and `find . -name …` are plain), and as any command word.
- **Its re-review**: `env NAME=value prog` is read like the shell's own prefix assignments, then the program it runs;
  `env -S`/`--split-string` (any abbreviation) is `shell`, `env -C` is a cd, `env -P` and options `env` does not know
  are the environment's. Safe values of those variables stay plain: `IFS=` (`while IFS= read -r f`), a locale by name
  (`LC_ALL=C`, `LANG=en_US.UTF-8`), a pager that is `cat` (`GIT_PAGER=cat git log`), `TERM=dumb`,
  `GIT_TERMINAL_PROMPT=0`, `LESS=-R`. A literal `$` in `jq` (`select(.n == $v)`) or in a `find -exec` that only reads
  (`-exec grep -l 'x$' {} +`) is plain; `jq` reading the environment (`env`, `$ENV`) is `secrets`. Long options are
  matched by any prefix the program accepts (`sort --co=./x`, `split --fil=`, `man --pa=`, git's `--exe=`, `--ext`),
  and `expect`, `m4` and `script` run a shell. A regression test holds 96+ everyday commands (the two live rounds'
  and common idioms) that still reach the AI.
- **Its second re-review**: `LESS` is safe only with option letters that take no word (`-k` names a lesskey file,
  which can set `LESSOPEN`); config roots and loadable data are program-picking (`XDG_*`, `ZDOTDIR`, `GCONV_PATH`,
  `LOCPATH`, `NLSPATH`, `TERMINFO`, …) and the agent's environment drops them; `NAME+=value` and `NAME[i]=value` are
  read as assignments, as bash does; a `find -exec` program's own options that run something (`sort --co=`,
  `less +!`, `split --filter`, `jar -J`, `man -P`) go to a person; `env -- NAME=value`, `genv`, and `env` behind a
  wrapper no list knows (`stdbuf -oL env …`, `flock l env …`) go through the assignment rule; `jq` with a program
  file or module and `git --exec-path` go to a person. The everyday regression test gains the reviewer's 56 lines.
- **Its third re-review**: only a bare reader right after `find -exec` gets the reader rules; any other program, a
  reader by a path, or a wrapper before one (`-exec nice sort --co=…`, `-exec xargs sort …`) is `shell`, as on main.

No migration.

## 1.97.0 — 2026-12-18

**Diagrams edited by hand on a canvas.** The workspace's Diagrams tab opens each flow, the use cases, the data (ER) and
each lifecycle on a canvas: add, move, rename and delete boxes; draw an arrow by dragging from a box's dot to another
box; click an arrow to label it or delete it. Every hand edit goes through the same operations as the AI and the form
editor, so it is a version in History, coloured new or changed, follows the workspace's edit right, and is refused
(not lost) when the AI or someone else changed the same element's content since. The layout is kept: boxes stay where the
person left them; diagrams the AI made without positions are laid out automatically. Every drag has a keyboard way
(arrow keys to move, F2 to rename, Delete to delete, a list to add and edit arrows). The Mermaid picture is one click
away (*ภาพ*), and the form editor stays behind *แก้ flow* / *แก้วงจรสถานะ*. See
[the requirements workspace](docs/design/requirements-workspace.md) §5.3. No migration (positions are an optional
`pos` in the model; the AI never sees them). New portal dependencies, loaded only with the canvas: `@xyflow/vue` (the
maintained successor of Vue Flow; no install script, no `vue-demi`) and `@dagrejs/dagre` (both MIT). Screenshots:
`docs/design/screenshots/requirements-workspace-1.97/`.

From the security review of the change:

- **An AI turn never undoes a hand edit (M1).** When a person's edit lands while the AI works, the turn's operations go
  on top of the newer version only if they all still apply and touch nothing whose content the person changed; else
  the turn is refused, with a note in the reply, and the person's edit stands. Before, a turn whose operations failed
  on the newer version kept the model it started from, quietly undoing the edit. The design chat works the same.
  Whether the version moved is read from its content, not its number, and while the AI works a person's edit never
  folds into the version the turn started from (re-review, M1-R: an edit within the minute of the person's last one
  used to rewrite the head in place and was then overwritten by the turn); the person's later edits during the turn
  fold into the first one, so a long turn adds one version, not one per drag (re-review 2, R2).
- **A stale tab cannot overwrite a folded edit (re-review, N1).** The page sends the head's revision (`rev`, a hash of
  its content) with each edit; an edit from another tab still on what the head was before a fold is checked like one on
  an older version, and refused (`changed_since`) when it touches what the fold changed. A page's own edits go out
  one after another, each on the newest head.
- **Moving a box is layout, not content (L1).** A version that only moved boxes shows them in History as *ย้ายตำแหน่ง*,
  but does not count them as changed, mark them on the pictures, or clash with an edit made on the older version.
- **The AI cannot write positions (L2).** Positions in an AI operation are dropped, on elements, flow nodes and states.
- **Vue Flow replaced by `@xyflow/vue` (L3).** `@vue-flow/*` is no longer maintained; its successor needs no
  `postinstall` (`vue-demi` is gone from the lockfile).
- **English kept on a whole-flow write-back (L4).** A label sent back unchanged from the canvas keeps its English when
  it has no translation yet, instead of becoming team text.

## 1.96.0 — 2026-12-18

**The mock screens are edited by hand, without the AI.** On a screen of the requirements workspace's Mock screens tab,
**แก้ด้วยมือ** (*Edit by hand*) opens the page in an editor: select an element on the page or in the list of the
page's elements, drag it to move it, drag its handles to resize it, change its text, field hint, picture words,
click-through screen or states, add blocks from a palette (heading, text, input field, dropdown, checkbox, button,
table, list, image placeholder, card, divider), duplicate or remove it, undo and redo, then **บันทึกเป็นรอบใหม่** saves
it as the screen's next round. Migration `0108_mock_hand_edits` (the round source `hand`). Design:
[requirements workspace §8.4](docs/design/requirements-workspace.md). Screenshots:
`docs/design/screenshots/mock-hand-editor-1.96/`.

- **A hand edit is a version.** The save goes through core as a person's edit does (`POST /workspaces/:id/screens/hand`):
  the workspace's row lock, edit rights, the line looked at. It makes a version (*แก้หน้าจอจำลอง S-2 ด้วยมือ (รอบ 3)*)
  whose diff marks the screen changed (the screen's new `page` field, the hand-saved round; core sets it, no
  operation can), and the screen list shows *changed* on it.
- **No lost updates.** A save names the round and the version it started from; core refuses it (409) when the screen
  got a newer page meanwhile (`screen_changed`), when the screen changed in the model since (`changed_since`), or while
  the AI sketches it or a runner polishes it (`screen_busy`). The editor keeps the person's work, says why, and turns
  saving off as soon as a newer page arrives. The AI's sketches and a runner's polish start from the screen's newest
  page, so they keep working on the hand-edited one.
- **Inside the mock frame's safety model.** The page is edited in an inert copy in the portal and shown in the same
  sandboxed frame; Yoda's script there gains an edit mode (it reports where each shown element is and builds an
  edited page again from the same allow-lists, only when the portal's own window asks). Edits never write markup,
  scripts, handlers, addresses or style rules (text as text, sizes as pixels, a short checked list of attributes,
  palette blocks built element by element), and core sanitizes every saved page in the worker thread with the same
  lists and size limits as the AI's pages, masking real-looking identifiers.
- **Hand saves never hold up the AI or a runner** (security review of #190, M1). A hand-saved page waits for the
  sanitizer behind every waiting runner import and AI sketch, in its own queue of at most 4; beyond that the save is
  refused (429 `mock_busy`) and the editor asks to save again in a moment. One save at a time per person (429
  `hand_saving`), and at most 6 a minute and 60 an hour on top of the change limit. A hand save is stopped after 2 s
  (a 400 KB page the editor makes takes a few hundred ms), and one workspace's saves hold at most 2 of the 4 places, so
  a few editors saving slow pages cannot keep everyone else's saves refused (re-review of #190, N1).
- **Pruning keeps what a line shows** (M2, L1). Old rounds are pruned per line (the main line and each alternative on
  its own), never the round a line shows now nor a round with pins not yet resolved. Hand edits are counted apart
  (the newest 20 per screen and line) from the AI's sketches (the newest 10), so quick hand saves never push the
  sketches out of the history.
- **The editor never grows a page past what core keeps** (L3): a duplicate or palette block that would pass 400 KB is
  not made, and the editor says so.
- **Rolling back below 1.96.0** (L2): an older release does not know the `hand` round source. The runbook
  ([operations §5](docs/operations.md#5-upgrade-and-rollback), *Rolling back below 1.96.0 after pages were edited by
  hand*) gives the one statement that relabels hand rounds as sketches first, keeping the pages.
- **Keyboard and screen readers.** Every drag has a keyboard way and a panel button: ↑↓←→ walk the elements,
  Alt+arrows move, Shift+arrows resize, Enter edits the text, Delete removes, Ctrl+D duplicates, Ctrl+Z / Ctrl+Shift+Z
  undo and redo, Esc clears the selection; the list of elements is a listbox, and each change is announced.

## 1.95.2 — 2026-12-18

**The runner's supervisor: `cd` into the round's other checkouts and `rm` in the worktree decided without a person;
python heredoc edits stay a person's call, and the agent is steered to the Edit and Write tools.** A live check of 1.94.0 (T-HIS coding round fa6433f3, his-service with
his-ui beside it) ran its builds and tests through `yoda-check`, committed and pushed through the git broker and
submitted, but 11 commands still waited for a person. None of them reached the AI: core sent them to a person before
asking it.

- **Seven python heredocs** that only read and rewrite worktree files (`python3 - <<'EOF' … open(p,'w').write(s)`)
  went to a person, and still do, on purpose: a program fed its script by a heredoc, a here-string, `<` or a pipe is
  always a person's call now, whatever `envFree` says. This release first let a narrow `python3 -` form through to the
  AI, read as text; three security reviews each found a way past that reading (a heredoc scanner bash 3.2 read
  differently; aliases such as `import os as q`, `sys.modules[…]`, `pydoc.pipepager`; then identifiers Python
  normalizes by NFKC, `𝐞𝐱𝐞𝐜`, a `# coding: utf-7` cookie, and `open` called by another name on a sliced literal path).
  Parsing the body with Python's own `ast` would need a Python in core's image, of another version than the runner's
  that runs it, so no heredoc body is unmasked and the agent edits files with Edit, MultiEdit and Write (they need no
  approval). The `.env` scan behind `envFree` is still fixed, for every other command the rules cannot read: it skips
  the package caches that store files by coordinates or content hash (Maven's repository, npm's `_cacache`, the pnpm
  stores; `~/.m2/repository` alone passed the old 20,000-entry cap live, so `envFree` was never sent) and looks at up
  to 200,000 entries per root; Gradle's and Yarn's caches, which keep packages under their own names, are looked
  through. It runs off the hot path, once per run and every 20 seconds, and an escalation sends `envFree` only from a
  scan that started after the last approved call could have run. Also to a person now: the `posix_spawn` family,
  `os.exec*`/`spawnv*`, `os.chdir`/`getcwd`, `Path.home()`/`Path.cwd()`, `expanduser`, `os.homedir()`,
  `process.chdir`/`cwd`, temp folders, and a shell by any name (`tcsh`, `csh`, `mksh`, `busybox`, `script`, …) behind
  any wrapper (`nice`, `timeout`, `caffeinate`, `stdbuf`, `env`, …), Ruby/Perl backticks with interpolation, `%x`,
  `qx`.
- **`cd ../tnh-his-his-ui && grep …`** (twice). `cd <the worktree or one of the round's other checkouts> && <reads>`
  is judged from that folder: each path resolved from there, only commands that read (ls, cat, grep, head, sed
  without `-i`, find, …), no sandbox rewrite, no writes but the run's output folders. The target is read as bash's
  `cd` reads it (logical) and as the kernel does (physical), and both must be the same folder in a root: written from
  `.`, `./`, `../` or `/` (never looked up in `CDPATH`, which the agent's environment no longer has), `..` only as its
  leading parts, and no link in any part below the root. After a `;`, `||`, `&` or a newline the rest must also be
  allowed from the worktree (where it runs when the cd fails). git after `cd` is refused with the reason: the
  runner's git is pinned to the run's own repository whatever folder the shell is in, so the live
  `cd ../tnh-his-his-ui && git log --oneline -8` showed his-service's history, not his-ui's. Any other cd is judged
  as before.
- **`rm pom-yoda-local.xml ; sed -i '' …`.** `sed -i` on worktree files was already allowed (1.84.1); `rm` was not a
  command the runner's policy decided. Removing files (`rm`, `rm -f`, `-v`) in the worktree or the run's output
  folders is now a worktree write, like the Edit tool: not recursive, not a folder, not git's, Claude Code's, a hook's
  or a credential file (nor `.gitmodules`, `.gitattributes`, lefthook's or pre-commit's config), not a value nobody
  knows, not a path with `..` or through a link (the file itself included, each part looked at on disk), and not
  while the worktree holds links out of the run's folders.
- **The agent is told** to edit files with Edit, MultiEdit and Write rather than a script that rewrites them (a
  program fed its script by a heredoc, `<` or a pipe always waits for a person), that
  `sed -i` and `rm <file>` run without asking, to read another checkout by its path, and never to run git after `cd`.
- The security review of this PR (3 blocking, 1 medium, 4 low) is fixed, each with tests built from its probes:
  the earlier heredoc scanner disagreed with bash 3.2 on `$'…'`, `#` after `)` and quotes in `"${…}"` (B1) and
  masked bodies fed to a shell it did not name (B2); `cd` was read physically while bash reads it logically (B3).
  Its re-review found `rm` folding `..` before links (`rm src/a/b/L/../../../../x` with `L -> ../..`, or through a
  pnpm/yarn workspace link, removed files outside the run's folders: N1) and a python/node script's way to a shell
  that no list of names can hold (`import os as q`, `sys.modules[…]`, `pydoc.pipepager`, `process.getBuiltinModule`:
  N2). Its second re-review confirmed N1 fixed and found the python allowlist bypassed (NFKC identifiers, a utf-7
  coding cookie, `open` by another name); N2 is closed by sending every interpreter heredoc to a person, as above.
  Its third re-review found the same path open behind a quoted name (`"python3" - <<'EOF'`, `pyth''on3`, `p\ython3`:
  R1), worktree code run inside a line the rules cannot read (`python3 x.py "$(date)"`, `(node x.js)`, `make -f x.mk
  …`, `awk -f`: R2, reachable now that `envFree` is the normal case), `python3 < x.py` and `cat x.py | python3` on a
  line the rules do read (R3), and GNU sed's `e` (R4). Fixed: in a line the rules cannot read, each command word is
  read as bash reads it (quotes and backslashes taken out, `$(…)`, backquotes and `<(…)` read as commands, heredoc
  bodies skipped; a word bash would still expand by a glob, a brace or a value is unknown), and an interpreter, a
  build tool (`make`, `npm`, `gradle`, …), a program by a relative path, awk with `-f` or a program that runs a
  command (`system()`, `getline`, a pipe) and sed with `e` or `-f` go to a person, `envFree` or not; any interpreter
  run at all is the worktree's code in `hardRisk` too.
- Every hard-risk rule stays: the network, secrets, installs, writes outside the run's folders and destructive git
  still go straight to a person. Tests are built from the round's own commands
  (`packages/shared/test/hard-risk-round-fa6433f3.test.ts`, the runner's supervisor tests).
- **Not changed, expected by the policy:** the runner refused the agent's Bash call that read its own session's saved
  tool output under `~/.claude/projects/<the worktree>/<session>/tool-results/` (a `search_knowledge` result too large
  for Claude Code to show inline, so it showed a preview and saved the whole to a file). That folder is Claude Code's,
  outside the run's folders (the worktree, the round's checkouts, the output folders, the package caches and the run's
  background-task folder), and the policy refuses every read outside them. The cost is that the agent sees only the
  preview of a very large result; reading this run's own `tool-results` folder (as 1.84.1 did for its background
  tasks' output) is a possible follow-up, not part of this release.

## 1.95.1 — 2026-12-18

**Workspace documents show their flows as diagrams, and items started before 1.92.0 can turn the design workspace
on.** Two owner reports on 1.94.1. No migration. Screenshots: `docs/design/screenshots/doc-diagrams-1.95.1/`.

- **Diagrams drawn in the documents.** The requirements (SRS) and design documents handed in from a workspace showed
  each flow, use case, ER, lifecycle, component and sequence diagram as Mermaid source in a code block (section
  *5. ลำดับงาน (flow)*). On the task page (the step's inputs and the result) and in the design form of a review, a
  result handed in from a workspace (the hand-off alone sets `result.workspace`; no client can) now draws every
  top-level `mermaid` block with the workspace's renderer: strict mode, no HTML labels, shape data, directives and
  links refused, the SVG cleaned, the same CSP. The source stays under **ดูเป็นข้อความ (Mermaid)**. A fence inside a
  list or a quote, any other text, and blocks past 30 per text or 20,000 characters stay code. The downloaded `.md`
  keeps its Mermaid fences (GitLab and most Markdown viewers draw them); the document dialog already drew them.
- **No entity codes in the labels.** Mermaid 12 without HTML labels draws an entity code in a flowchart, ER or state
  label as its text, so a quote showed as `#quot;` in the source and `&quot;` in the drawing. Labels are now written
  without codes: straight quotes become curly ones (“…”), and only a `#` that would start a code (`#quot;`) or a
  run of `%` (a directive) becomes the full-width `＃` / `％`. Documents handed in before keep their text; the
  renderer writes their old codes the same way before it draws (a sequence diagram, which decodes its codes, is left
  as it is).
- **The id once.** A title the AI began with its element's id (`FL-1 Flow หลัก`) was written after the id again
  (`FL-1 FL-1 Flow หลัก`). The documents drop a leading copy of the id from the title (never a longer id: `FL-1`
  never strips `FL-10`).
- **The design workspace on items started before 1.92.0.** Such an item keeps its workflow version, whose SA step is
  the AI design draft (*AI ร่างการออกแบบ*), the DEV review and the SA approval, with no design workspace and no
  *ออกแบบระบบ* task; nothing on any page linked a design workspace. As 1.90.3 did for the requirements workspace,
  `POST /tasks/:id/workspace/enable` now turns the design workspace on from that step's design draft, review or
  approval (also a project or department workflow copied from New feature or Software change before 1.92.0): the
  task's PM, an admin, an SA of the project or the task's assignee, while the item is in that step. It is bound to
  the step's open person's design task when there is one (a custom workflow), else to the review or approval it is
  turned on from; from the AI draft to the step's newest open design task that is not AI (`409 no_design_task` while
  none is open). It is seeded as on a new item (the agreed requirement and the exploration
  report), recorded as `workspace.enabled` (with `kind: "design"`), and then opens from every design task of the step:
  the review and approval read it and pin comments; the SA designs in it and agrees versions. Bound to a review or an
  approval it is not handed in (that task's decision is) and the document is downloaded.
- **Clear links.** The task card names the design workspace (**เปิดพื้นที่ทำงานการออกแบบ**) on the design draft,
  the SA's task, and the review and approval, with a hint for each. Task detail adds `enableWorkspace` (the workspace
  the task may turn on). The work item page has a **พื้นที่ทำงาน** card: the requirements and design workspaces to
  open, or why there is no design workspace yet: it opens at the SA step (items on 1.92.0 or later), it can be turned
  on from the SA step's tasks (older items, with a link to the open one), or the item's workflow has no design step
  (Bug fix, Quick change and the other workflows without an SA step). `GET /work-items/:id` adds `workspaces`.

**Security review of this release (0 blocking, 0 medium; 4 low and the nits fixed here).**

- **L1: diagram code fails closed.** `mermaidCodeSafe` refuses a directive (`%%{`) anywhere, even inside a quoted
  label; a `click`, `href` or `callback` statement after a `;` as well as at the start of a line (the `;` that ends an
  entity code such as `#59;` in a sequence label does not count); YAML front matter (`---`); shape data (`@{`); and
  `javascript:` anywhere. Every diagram Yoda writes still draws.
- **L2: the page CSP has a `script-src`.** `script-src 'self'` plus the sha256 of each inline script the page carries
  (the import map, `window.__NUXT__` with the install's runtime config, the loading screen's language line), taken per
  response by a Nitro plugin (`server/plugins/csp.ts`), and `base-uri 'self'`. No `'unsafe-inline'` or
  `'unsafe-eval'` (the bundle has no `eval`). The mock screen's frame (`srcdoc`, which inherits the page's policy)
  keeps working: its one script, Yoda's runtime, is allowed by the hash its own CSP already names. No `object-src`,
  so the PDF preview (a `blob:` frame) is not affected. Production only; `nuxt dev` is unchanged.
- **L3: document diagrams are drawn lazily.** In a document a diagram is laid out only when it comes within 400 px of
  the screen, diagrams are drawn one at a time, and Mermaid refuses a text over 20,000 characters or 500 edges
  (`maxTextSize`, `maxEdges`). A document draws at most 30 diagrams and 150,000 characters of diagram code; the rest
  stay code. The workspace itself draws at once, as before.
- **L4: who edited and who agreed, in the history.** As the owner decided, the assignee of a review or approval the
  design is bound to keeps editing and agreeing it. The workspace history now shows who agreed each version (**ยืนยัน
  โดย …**, with the time) and marks it when they also made a version since the agreed one before it (**ผู้ทำฉบับนี้
  เอง**); the authors were shown already. `workspace.agreed` records `ownEdits` and, when the person acted as the
  bound task's assignee, `asTask` (`review`, `approval` or `human`); with own edits its reason is `own_edits`, shown on
  the item's timeline. Version summaries add `agreedByName` and `agreedByEditor`. No migration (`agreed_by` was kept
  already).
- **N1: permission first.** Turning a workspace on checks who may act before anything about the task's template is
  answered: a person who may not act gets `403`, never `workspace_on` or `workspace_not_requirements`.
- **N2: no stuck hand-off.** A design turned on from a review while the step's person's design task is open is bound to
  that person's task, and one a review or approval already holds moves to it when that person opens it or turns it on
  (whichever task was made first), so the design can be handed in.
- **N3: negative tests** for turning it on: a DEV who is not the assignee and the BA (403), an SA of another project
  (404), off the item's current step, a superseded attempt, a cancelled item, an archived project (409), and two
  enables at once (one design, one record); plus the three L1 bypasses.

## 1.95.0 — 2026-12-18

**The story map arranged by hand.** On the requirements workspace's Story map tab an editor now drags things where
they belong instead of going through **Add** and the editor form, with no AI turn: no migration.
Screenshots: `docs/design/screenshots/story-map-dnd-1.95/`.

- **Drag and drop.** A story goes to another step (column) or release row, or up and down its cell; a step goes along
  its activity or into another activity; an activity or a release row goes along the others. While dragging, every
  place it can go is outlined, the one under the pointer is filled and a blue bar shows the exact spot. A story
  dropped on the *ยังไม่ได้วางบน map* box (shown while dragging) leaves the map.
- **Keyboard.** Alt+arrow keys move the focused card or header the same way: a story left and right across columns,
  up and down its cell and on into the release row above or below; a step along its activity and on into the next
  one; an activity left and right; a release row up and down. Enter opens it in the editor as before. A line under
  the title says so, each item names its keys (`aria-keyshortcuts`), and a screen reader hears what moved.
- **Undo.** The last move can be undone (**เลิกทำการย้าย** beside **เพิ่ม story**, or Ctrl/⌘+Z on the map) while the
  map still shows it; the undo is one more edit, like any other.
- **The same edits as the AI's.** Each move is one `move` operation through `POST /workspaces/:id/ops`: a version in
  the history (folded with the same person's edits of the last minute), the editor's permission, the workspace lock,
  and the "changed since" check against the version the person looked at. The map shows the move at once and puts it
  back with the reason when core refuses (another person or the AI changed the same element meanwhile).
- **Operations.** `move` takes `to.before` (the element it goes just before, or null for the end of the list), which
  survives changes made meanwhile better than an index. `move` of a step id (`ACT-n.m`) moves the step within its
  activity or to another (`to.activity`): there it takes the next step id and its stories follow it. The "changed
  since" check of a move also covers where it lands: the activity a step leaves and the one it joins, and a story's
  destination activity, release row and the neighbour it goes before (a drop on a place another person or the AI
  changed meanwhile is refused instead of landing where the person did not look).
- **Step ids are never given twice** (security review of #186). An activity's step numbers only move forward
  (`seq["ACT-n."]`, starting above every step and story step the activity has had), so a new or moved step never
  picks up a story left on a step that is gone; when an activity's steps are replaced, a story on a step that is gone
  goes to the activity's own column. The map's focus after a keyboard move matches the card by its attribute, never
  by an id put in a selector.
- **A reorder is a change.** The diff marks an element moved to another place in its list as changed (field
  `position`, *ตำแหน่งบนแผนที่*): only the one moved, not every one it passed (both when two neighbours swapped).
  Before this, a reorder alone made no version.

## 1.94.1 — 2026-12-18

**Readable story map and workspace colours: blue, dark blue and gray, with quiet change marks.** An owner report on
1.94.0 ("not good coloring"): on the story map a new or changed activity header turned pale green or beige under its
white title (the shared `.ws-new` / `.ws-changed` background overrode the navy), and new and changed story cards were
tinted green and beige against light-blue steps. Screenshots: `docs/design/screenshots/story-map-colours-1.94.1/`.

- **The story map.** Activities are navy (`secondary`) with white titles, steps soft blue (`primary-soft`) with dark
  blue text, stories white cards with a gray border and dark text. Every text meets WCAG AA on its background.
- **Change marks are a quiet accent.** New or changed in the version looked at is a 3px line at the left (green when
  new, amber when changed) and a small gray pill with a dot and the word (*ใหม่* / *แก้*), never a tinted background,
  so the mark is not colour alone. The same on the requirement tree, the entity cards on the data tab and the design
  workspace's element lists; the legend dots match.
- **Diagrams.** New and changed nodes keep the soft-blue fill and dark text and mark only the outline (green, or amber
  and dashed). Flow lanes use blue, dark blue and gray tints with dark text, and edge and relation labels sit on white
  instead of the pale green Mermaid derived from the theme.
- **Small text.** Ids and meta lines in the workspace (story, tree, question, history, editor, chat) use the medium
  emphasis instead of 60% (4.2:1, below AA). The numbers on mock-screen pins are white on the dark amber
  (`warning`), not on `#B07800` (3.3:1).
- **A guard.** `apps/portal/test/workspaceColours.test.ts` checks every text / background pair the workspace uses
  against AA from the theme tokens, that no change mark paints a background, that no workspace text is fainter than
  the medium emphasis, and that every diagram fill names a text colour that meets AA on it. The mockup
  `/_mockups/workspace/map-marks` shows the story map with a new and a changed activity.

## 1.94.0 — 2026-12-18

**The BA step as one workspace: the AI's draft when the step starts, and the requester asked and answering from the
workspace.** The New feature and Software change workflows' business analysis step had three tasks: an AI draft
(*ร่างข้อกำหนด*), the requester's *ตอบคำถามเพิ่มเติม* and the BA's *ทำข้อกำหนดให้ชัดเจน*. It is now one BA task worked
in [the requirements workspace](docs/design/requirements-workspace.md) ("The BA step as one workspace"). Migration
`0107_ba_workspace_step` (new table `workspace_asks`; the version source `draft`). Screenshots:
`docs/design/screenshots/requirements-workspace-1.94/`.

- **New workflow versions.** New feature and Software change get a new version whose BA step is
  `clarify-requirements` (now *วิเคราะห์และยืนยันข้อกำหนด* / *Work out the requirements*: no dependencies, the same
  key, `produces: requirements` and workspace), then the requester's sign-off (*Sign off the scope*, *Approve
  requirements*) as before. Items already started keep their version, and the engine still runs the old flow. The
  template task flag `aiDraft` (the workflow editor's **ให้ AI ร่างให้เมื่องานเริ่ม**) is for workspace tasks only
  (`ai_draft_not_workspace`).
- **The AI's draft when the step starts.** When such a task starts (proposed or open), the `workspace-draft` job makes
  the workspace (version 1 seeded by code, as when the BA opens it) and runs one workspace turn as Yoda, with no person:
  the AI drafts goals, stories with acceptance criteria on the story map, rules, the main flow, needs and open questions
  through the same operations, checks, escaping and limits as a chat turn. It cannot sketch screens and counts against
  nobody's daily turns. The result is the next version (source `draft`), with the reply in the chat and the event
  `workspace.drafted`. It is skipped when the main line already has stories (a send-back, or the BA wrote first) or a
  draft exists. A "no AI" project gets no draft, and a sensitive or restricted item none either. A failed draft leaves
  a line in the chat and is not retried (a paid call). The page shows *Yoda's AI is drafting* and looks again until
  it is in.
- **Asking the requester from the workspace.** **ถามผู้ขอ (n)** on the questions card (`POST /workspaces/:id/asks`,
  editors only while the task is live; 5 a minute per person, 10 sends a day per workspace) sends the open questions
  the BA ticks, with an optional note. An open ask takes new questions in. The requester gets a `request_update`
  notification linking to `/questions/<id>` and an entry on *Questions for me* (`GET /me/asks`) and on the request, and
  `/me/requests` shows the request as waiting for them. Events: `workspace.asked`, and `workspace.ask_closed` when the
  requester changed or the BA handed off.
- **The requester's answer page shows only the questions.** `GET /me/asks/:id` (only the person it was sent to: anyone
  else, staff and admins included, gets 404) returns the questions and, for each, the elements it blocks in plain
  words. Only goals, features, stories (who, what, why and the criteria), flows (their steps), use cases, screens and
  out-of-scope items appear, at most eight per question. Never the rules, data, lifecycles, other questions, the chat,
  the versions or the pins. It works for requesters outside staff (`/questions` is not a staff page).
- **Answers come in as a version.** `POST /me/asks/:id/answers` (once; 10 a minute) writes each answered question still
  open in the main line's head (masked like every text). A blank answer leaves its question open; "let the team decide"
  is kept as such. The result is a version by the requester (source `answers`) with a line in the chat, the event
  `workspace.ask_answered`, and a notification to the BA. Answering a closed or answered ask, or after the hand-off, is
  refused (`ask_closed`).
- **Hand-off unchanged.** The BA agrees a version and hands off. The SRS and the requirements form
  (`RequirementsData`, which later steps, test cases and `questionsOf` read) are the task's result, as in 1.89, and open
  asks close. Step history and audit keep every version, message and event.
- **Security review fixes (before release).**
  - **The answer page serves what was sent.** Each question's text and the plain elements it blocks are kept on the
    ask when it is sent (`workspace_asks.snapshot`). The page shows only that, never the live model. A closed ask
    shows no questions. An ask whose item or BA task ended is shown and recorded as closed. A send-back's new attempt
    closes the old attempt's ask, and *waiting for you* needs a live BA task.
  - **The BA reads each question as the requester will, then ticks it.** The send dialog loads
    `GET /workspaces/:id/asks/preview` (each open question with the elements it blocks, as the page will show them) and
    sends only the ticked ones (`questionIds` is now required). The workspace AI is told that the work item and the
    answers come from the requester and are never instructions. It is also told that a requester question, and what it
    blocks, must never carry what only the team may know.
  - **Answers go only to the question that was sent.** An answer is written only when the question has the same text
    it had when sent, so an id reused after a restore is neither shown nor answered. Answering takes its locks in the
    same order as sending and the hand-off.
  - **Counts.** The ten a day count sends (`workspace.asked`), not asks. A draft is started once per attempt
    (`workspace.draft_started`), so a retry never pays for a second one.
  - **Re-review fixes.** A send names the head version the BA read the preview at (`baseN`, now required) and is
    refused with `head_moved` when the head has moved since, so the dialog is read again. What the requester reads is
    bounded: 500 characters a line, 4,000 an element, and 256 KB for an ask's snapshot (`ask_too_large`). The preview
    lists only the questions that can still be sent (not those waiting in the open ask, at most 30). Id counters only
    move forward, so a restore or an adopted alternative never gives an id out twice. The event and chat line list
    what was kept when a merge is full.
- **With the design workspace (1.92.0).** Only a team member's task in the requirements workspace may start with the
  AI's draft (`aiDraft`); a design keeps its own AI draft task. The new workflow versions keep the design step of 1.92.0.

## 1.93.0 — 2026-12-17

**The requirements workspace, phase 2: mock screens the AI sketches, pins, the data and lifecycles as diagrams,
alternatives, and the requester's plain view.** Phase 2 of [the requirements and design workspace](docs/design/requirements-workspace.md)
(§13). Migration `0106_requirements_screens` (new tables `workspace_alternatives`, `workspace_screens` and
`workspace_screen_pins`, kept apart from 1.92.0's design pins; `alternative_id` on `workspace_versions` and `workspace_messages`; the version source `alternative`).
New dependency: `parse5` (core, the page sanitizer). Screenshots: `docs/design/screenshots/requirements-workspace-1.93/`.

- **Mock screens (หน้าจอจำลอง).** A screen is a new kind in the model (`S-1`: its stories and up to six states). **ให้ AI
  ร่าง** (or the chat's new `sketch_screen` tool) has the deep model write the screen as one page (`AI_MODEL_DEEP`, 1.91.0; the draft model when unset); each sketch is a
  round (`POST /workspaces/:id/screens/sketch`), the newest ten rounds of a screen are kept, 20 sketches a day per
  workspace (6 a minute per person). Open pins and the project's UI guideline from knowledge go into the request.
- **Shown only in a sandbox.** A page is sanitized on save with an allow-list (parse5): every script, event handler,
  `javascript:` URL, frame, object, form target, `<base>`, `<meta http-equiv>` and outside URL is removed; pictures
  only as `data:`; CSS without `@import`, `@font-face`, escapes or outside `url()`. It is never served from a portal
  URL: `GET /workspaces/:id/screens/:roundId` returns JSON (no-store) that the portal puts in an
  `<iframe sandbox="allow-scripts" srcdoc>` (an opaque origin; permission policy features off). Yoda wraps the page
  again on the way out (sanitized a second time) with a CSP first in the head (`default-src 'none'`, only Yoda's own
  small script by hash, `connect-src 'none'`, `form-action 'none'`) and that one script (states, the frame's height,
  click-through by `data-goto`). The portal takes only `height` and `goto` messages, and only from that frame.
- **Made-up data only.** A sketch with a national id whose check digit holds, a hospital number, or a project member's
  e-mail or phone is asked for once more, then masked.
- **Pins and click-through.** Desktop and phone frames, states, **ลองกดตาม flow**. A pin sits on a round at a point (or
  on an element); **ทำเป็นคำถาม** turns it into an open question (a new version), **จัดการแล้ว** closes it. Open pins go
  to the AI with the next message (`POST /workspaces/:id/screen-pins`, 30 a minute; 300 open per workspace).
- **A runner's polish.** **ส่งให้ runner เกลา** (`POST /workspaces/:id/polish`) sends the screens and their sketches to a
  runner as a `ui-mockup` agent task, so only that preset's starters (PM, SA, DEV) see it; its prototype comes back as a
  new round of each screen (the pages inlined: its own CSS and pictures as `data:`, nothing from outside), with the
  screenshots.
- **Data and lifecycles.** Entities (attributes with type, meaning, a made-up example and required; relations; who
  keeps the data right) and lifecycles (states, start, ends, transitions with the event and the rule) are new kinds.
  The *Data* tab draws the ER diagram, *Diagrams* adds the ER and each lifecycle (Mermaid made by code, labels
  escaped, the same SVG guard as the flows). The editor edits their rows. The SRS gets *Data*, *Lifecycles* and
  *Screens* sections when the requirement has them (its sections are numbered as they come).
- **Alternatives (ทางเลือก).** A named line of versions from any version (`POST /workspaces/:id/alternatives`, up to
  three open). Chat, edits, restores and sketches name the line (`alternativeId`); the main line does not change.
  **ใช้ทางนี้** makes it the main line (a new version, source `alternative`; the old main line is kept parked),
  **พักไว้** and **เปิดอีกครั้ง**. Only the main line can be agreed or handed in (`not_main_line`).
- **The requester's plain view.** On the requester's task in the BA step (*Answer the questions*, *Sign off the
  scope*), the task page shows the requirement in plain words (the newest agreed version, else the latest: goals,
  stories, flows, out of scope), the open questions to the requester next to what they block, and the screens
  (`GET /tasks/:id/workspace-plain`). The assignee comments on a story or pins a screen while the task is open
  (`POST /tasks/:id/workspace-plain/pins`); rules, data, the chat, versions and other people's pins are never shown.
- **Mermaid labels escape `%` too**, so a label cannot carry a `%%{…}%%` directive (Mermaid reads one anywhere in the
  text); this also covers the flows, use-case and story-map pictures.
- **Unchanged:** every 1.89.0 guard (escaped Mermaid labels, the diagram refusal rules, `cleanDiagramSvg`, the portal
  CSP, the turn and edit limits).
- **Security review fixes (before release).**
  - **The frame never parses a page as markup.** The frame document carries the page as JSON only
    (`<script type="application/json">`, never run). Yoda's script parses it with `DOMParser` (an inert document) and
    builds it again with `createElement` from the shared allow-lists. So nothing that got past the sanitizer can exist
    in the frame: no `meta` refresh, `base`, link, form or frame. The sanitizer also drops `<style>` inside `<svg>`
    (its text is markup there) and every `<` in CSS. It runs until its output stops changing, then parses the result
    once more and checks it element by element. The portal drops a frame that loads a second document.
  - **A real-browser test, run by a new CI job (`mock-frame`).** `test/mock-frame-browser.test.ts` loads hostile pages
    in Chromium against a 127.0.0.1 listener. A refresh, a link, a form, a script that sets `location` and the
    double-encoded payload all leave the frame where it is. A control case proves that the test does see a frame
    navigate. New dev dependency: `playwright-core` (core).
  - **Polish is refused for no-AI, sensitive and restricted items** (and not offered there). A refused agent task
    leaves no stored files.
  - **A runner's pages are imported by a job** (`workspace-runner-import`, one at a time per task), queued when the
    runner hands back, never during a page view. The zip is inflated off the event loop. A bad zip fails its rounds
    once (`import_failed`). Runner pages get the made-up data check and masking too.
  - **The requester's view is narrower.** Its rounds carry no staff names, agent task, note or files. A replaced
    requester task no longer opens it, and it serves only screens of the plain model. A requester holds at most 30
    open pins and never the last 100 of the workspace's 300.
  - **Pins and sketch counts.** A pin's element id must be a model id. A retry for made-up data counts as a second
    sketch (`workspace_screens.calls`).
  - **Re-review fixes.** Every mock page is sanitized in a worker thread that is stopped after 5 seconds
    (`mock_timeout`): a runner's page, an AI sketch and the view of a stored page alike. Core's event loop never parses
    a page. The new worker ships as `dist/mock-worker.js`. At most two pages are sanitized at once and later ones
    wait; a view is refused as busy (429 `mock_busy`) when 64 already wait. Imports and sketches hold at most one of
    the two workers, and a freed worker goes to a waiting view first, so a slow hand-back cannot hold up the screens.
    A view whose sanitize fails for a reason that may pass (the time limit, a worker that could not start) is not kept
    as an empty page: it is refused as busy and tried again after 30 seconds (kept empty after three such failures). A page longer than the sanitizer reads is
    refused first. Before parsing, one linear scan refuses a page with more than 30,000 tags or nested more than 200
    deep (`mock_too_complex`): deep nesting makes the parser quadratic. The scan follows the parser's comments, quoted
    attributes, raw text (in HTML only, not inside `<svg>` or `<math>`) and elements that leave svg, and counts tags
    inside raw text too. A page is sanitized for viewing once, then served from a cache, and a page saved by the
    process goes in that cache at once. The frame's allow-lists match their own names only (an element `<constructor>`
    or an attribute `__proto__` is dropped). A retry for made-up data is checked and counted under the sketch lock, so
    parallel retries cannot pass the day's limit. Today's rounds are never pruned, because the day's limit counts them.
    The portal gives each page a fresh frame, so a late load of the last page cannot hide the next one.

## 1.92.0 — 2026-12-17

**The design workspace: the SA designs the system with the AI from the agreed requirement, as component and
sequence diagrams, tables and APIs, with traceability back to every story.** Phase 3 of [the requirements and design
workspace](https://github.com/tantee/yoda/pull/173) (approved 2026-12-16). Migration `0105_design_workspace` (a new
table `workspace_pins`; the workspace kind `design`; the version source `rebase`).

- **The SA step works in a design workspace.** In the built-in *New feature* and *Software change* workflows,
  *AI ร่างการออกแบบ* (`draft-design`) now makes the design workspace and drafts its first version, and a new human
  task *ออกแบบระบบ* (`design-system`, SA) refines it and hands in the design. *Review feasibility* (DEV) and *Approve
  design* open the same workspace; the dev step reads `design-system` where it read `draft-design`. A workflow editor
  turns it on with `workspace: "design"` on a team member's human task, or on an AI `draft-text` task (the first
  draft); no other AI task, no approval by the requester and no requester's task may have a workspace. Work items
  started before this release keep their workflow version and today's design draft.
- **The design model.** The design workspace holds the agreed requirement version it is based on (read-only there,
  the BA's open questions left out) and the design: components (`C-n`: app, service, database, queue, job or external
  system, its technology and what it uses), sequences (`SEQ-n`: participants left to right, call, reply and async
  messages, groups such as a transaction), tables (`TB-n`: columns with type and key, each marked new, changed,
  existing or removed against today's schema), APIs (`API-n`: method, path, request, response, errors, the
  component that owns it), decisions (`ADR-n`, with the options not taken and why), risks (`R-n`) and impact
  (`IM-n`: files, jobs, data, config). Table, column and path names are code: checked, never translated. Limits per
  version: 30 components, 20 sequences of 40 messages, 40 tables of 60 columns, 60 APIs, 30 decisions, 30 risks, 80
  impact rows.
- **Seeded from the requirement and the exploration.** Version 1 is the requirements workspace's newest agreed
  version (or, with no workspace, the requirements form the BA handed in), plus an impact row for each file the
  `explore-existing` report names (code, no AI). The AI's first turn then drafts the design from both; without AI the
  seed is the starting point and the visual editor is the way to work.
- **The chat turn.** Same engine, limits, budget, masking and translation as the requirements chat (1.89.0). The AI
  may change only design elements (and questions to the team); an operation on the requirement is refused with why.
  Before it answers, code checks the design: every story carried by an API, a table, a screen or a sequence, every
  API and table serving a story, a table with columns, a sequence with two participants and a message, a decision with
  its context, a high risk with a mitigation.
- **Diagrams by code.** The component diagram (a flowchart, shapes by type, external systems dashed) and each
  sequence diagram are Mermaid text made by code from the model, new and changed parts coloured. Sequence messages
  are unquoted in Mermaid, so their text is cut to one line and every character that could end it or start an entity,
  a directive or a URL is written as a Mermaid entity code. The 1.89.0 drawing rules apply unchanged (strict mode,
  refused shape data and directives, the cleaned SVG, the CSP).
- **Traceability.** The overview lists every story and what carries it (APIs, tables, sequences, and screens once the
  requirement has them); a story nothing carries is flagged, and so is an API or table no story asks for.
- **DEV review pins.** The reviewer of the step's open review or approval (and the design's editors) pins a comment on
  any element of the newest version (**ปักหมุด**, at most 1000 characters, 200 open per workspace). Open pins show on
  the element and in a list; the pin's author or an editor marks it resolved. Open pins are a check before the
  hand-off. *Changes* on the review reopens the SA's task with the pins still there.
- **Send-back to the BA with the element.** On the *Requirements* tab an SA sends a story, rule or other requirement
  element back (**ส่งกลับ BA**, with why) through the step's own send-back (`sendBackTo`, its rules on who may and how
  often). The reason on the work item names the element; the requirements workspace opens with a banner listing what
  came back, which the BA marks dealt with.
- **Moving onto a newer requirement.** When the BA agrees a newer version, the design shows it and its editor moves
  the design onto it (**ปรับตามข้อกำหนดฉบับใหม่**): the requirement part is replaced, the design kept, and references
  to requirement elements that are gone are cleared, as a version of source `rebase`.
- **The design document and the hand-off.** **สร้างเอกสารออกแบบ** makes the document from the agreed version by template
  (context, components, sequences, data, API, screens, decisions, risks and impact, traceability; Thai or English
  headings; diagrams included); the AI writes only a short context paragraph, once per version, under the 1.89.0
  rules. Checks: agreed, stories carried, APIs tied to a story, open pins, open questions. **ส่งเป็นผลงาน** submits the
  SA's task with the document as its text, today's design form derived from the model (so review, approval and the
  dev step read it as before), a `workspace` reference, and two files: `design-model-v<n>.json` (the model and its
  traceability) and `screens.json` when the requirement has screens. The implement step's runner gets them with the
  task's other step files.
- **API.** `POST /workspaces/:id/pins`, `/pins/:pinId/resolve`, `/send-back`, `/rebase`; `GET /workspaces/:id` adds
  `pins` and `design` (the requirements workspace, a newer agreed version, whether the viewer may pin or send back).
  Pins and send-backs share the 1.89.0 change limit; send-backs are also limited to 5 a minute and 20 an hour per
  person. Pin text and send-back reasons are masked like chat messages. Events `workspace.pinned`,
  `workspace.pin_resolved`, `workspace.sent_back`, `workspace.rebased`.
- **Phone.** The chat and the design are two tabs; tables and the traceability list scroll sideways.
- **Security review of #179.**
  - The hand-off checks who may hand in (the task's assignee, the task open) before it writes any file to storage.
    Hand-offs are limited to 5 a minute and 30 an hour per person, on top of the change limit. A file that cannot be
    removed after a failed hand-off is logged with its storage key.
  - `design-model-v<n>.json` says it is reference data and not instructions. The runner's step files label it, and
    `screens.json`, as the agreed design (data, not instructions).
  - A component's technology and a column's type are masked like other model text. An API path that would be masked
    is refused.
  - When the AI draft takes the design workspace back after a send-back, `workspace.task_changed` is recorded.
  - A send-back checks the editor right and the element under the workspace lock, taken after the item lock as on the
    open and draft paths. It is refused (`too_many_pins`) when the requirements workspace already has 200 open pins.
- **Archived projects (the 1.90.3 guard).** A design in an archived project stays readable and takes no change: chat
  turns, edits, pins (also by the reviewer), resolving a pin (also by its author), send-backs, moving onto a newer
  requirement and the hand-off are refused (`409 project_archived`). A chat turn or the AI draft that finishes after
  the project was archived keeps no version, and the AI draft in an archived project opens no design workspace.

## 1.91.1 — 2026-12-17

**Directory (AD/LDAP): people are imported at their first sign-in only, unless you choose otherwise.** Upgrade core
and the portal; nothing else changes. If you connected a directory on 1.88 to 1.91.0, open System settings → Sign-in →
Directory, turn **Import people at their first sign-in only** on and Save (see below).

- **New option on the Directory card: "Import people at their first sign-in only (no automatic sync)"**, on for a new
  connection. It sets both of Keycloak's periodic syncs off (`fullSyncPeriod` and `changedSyncPeriod` -1): nobody is
  copied into Keycloak ahead of time, and at a person's first sign-in Keycloak looks them up in the directory and
  imports only them, with their staff group membership and employee ID. Until now a new connection had Keycloak fetch
  changed users every hour, and that sync imports people who never signed in: its first run imports everyone the
  users DN and filter match, and each later run anyone whose directory entry changed. Turned off, the card offers the
  period (15 minutes to a day) and warns about exactly that. A periodic full sync set in the Keycloak admin console
  shows the option as off, and the card's next Save turns it off. People imported before stay in Keycloak.
- **Nothing Yoda does on its own imports people.** Checked against Keycloak 26.8.2 and OpenLDAP, counting Keycloak's
  users after each step: Save (creating the connection, the users DN check, the employee ID mapper), staff by AD group
  and its read-back of the group, turning the connection off and on, and opening the card import nobody. The staff
  group needs no user sync: Save syncs only its group mapper, which brings in the group without its members, and each
  member joins the group at sign-in.
- **Sync all users and Sync changed users stay as buttons**, with a note under them that both import everyone the
  users DN and filter match, people who never signed in included.
- **The hints say who signs in with what.** People sign in with the value of the username attribute (`sAMAccountName`
  in AD, such as `014281`), not with a DN or the bind DN; the bind DN is only the service account Keycloak reads the
  directory with. The end-to-end check confirms that neither the bind DN nor a person's own DN signs in.
- The Keycloak and OpenLDAP end-to-end check now covers import at first sign-in (no user after any save, one after
  the first sign-in) and shows a one-minute periodic changed-users sync importing everyone who never signed in.
## 1.91.0 — 2026-12-17

**A fourth AI model role, deep, for heavy one-shot generation, with a per-project override.** Migration
`0104_ai_model_deep` (a nullable `projects.ai_model_deep` column). Approved by the owner: "Yes: add a deep role, with
per-project override".

- **Deep work in System settings → AI.** Beside Drafting, Fast jobs and Embeddings, the **Deep work** role
  (`ai.modelDeep`, env `AI_MODEL_DEEP`) takes the strongest model. Every provider type suggests its strongest first
  (Anthropic `claude-opus-5-5`, OpenAI `gpt-6.2-sol`, DeepSeek `deepseek-v4-pro`, ...; only priced cloud models).
  **Same as drafting** (the default) leaves it unset: deep work then runs on the drafting model, as before 1.91.0.
  A deep model whose provider is not usable falls back to the drafting model too, with a warning in the log.
- **What runs on deep.** The system design the AI drafts in the SA step (a task that produces the *design* view,
  `draft-design` in the shipped workflows), as an agentic step or in one call, and the SRS introduction the
  requirements workspace writes. Chat turns stay where they were: the workspace chat on drafting, the secretary on
  fast. The mock UI sketches (`sketch_screen`) and the design document of the workspace's later phases adopt it as
  they land (below).
- **A project's own deep model.** On the project's **AI budget** tab an admin types `provider:model` under **Deep
  model**; empty is the department's. Admins only, like the AI budget and "no AI" (`PATCH /projects/:id`
  `{ aiModelDeep }`, 403 for a PM). The provider must be in the list and usable (422 `unknown_provider`,
  `provider_unusable`). A model without a price on a cloud provider is saved with a warning (`warnings`
  `unpriced_model`; its calls count as $0 in the usage figures), and such models are listed in the log at start. While
  a project names a provider, System settings → AI (and the setup wizard, and a save of the pre-1.8.0 slot settings)
  refuses to remove it, switch it off, take its key away or move it to another type or URL (422
  `provider_in_use_by_project`): clear or change the project's model first. A project save and a provider save never
  pass these checks at the same time (one waits for the other). Should its provider still become unusable, the
  project's deep calls fail once with `not_configured` in the AI error log, under the project's model, without
  trying the agentic loop and the one-call path in turn; they never go to another provider. Each change is in the settings audit (`project.ai_model_deep`, from and to), and a
  change is refused when the audit store is unavailable (503). Only admins and the project's PMs see the setting; it
  reads `null` for other members.
- **The agentic loop's "this model cannot call tools" memory** is kept per model, the one the failed call ran on
  (`step_agent.noToolsModels`, up to 8; saving the step settings clears them): a project's own deep model that cannot
  call tools moves only the projects on that model to the one-call path, and never replaces the department's entry.
- **Budgets and cost.** Deep calls are `ai_calls` rows with job `deep`, costed at the deep model's own prices
  (`prices.json`), and count against the project's or the department's budget like any call. The agentic loop's
  budget check estimates on the model the project's deep call will use. A deep model without a price warns at start
  and is refused on a budgeted project, as for the other roles.
- **The provider test** sends a second tiny completion (`completion_deep`) to the deep model when the provider serves
  it and it is not the model the first completion tried; the whole-card test checks `model.deep` like the other roles.
- **Which role a call used.** The AI error log names each call's model role (drafting, fast, deep, embeddings), and the
  project's AI usage this month has a line per role (`GET /projects/:id/ai-usage` `jobs`).
- **For code that calls the gateway.** `job: 'deep'` on `generateText`, `generateObject` or `chat` (and on an agentic
  step's profile, `job: 'deep'`, with `decideStep(..., job)`) routes a call to the deep role; nothing else changes.
  The gateway resolves the fallback and the project's own model itself. Use it for heavy one-shot generation; keep chat
  turns on `draft` or `fast`.

## 1.90.3 — 2026-12-17

**The task page no longer goes blank when an earlier task's form is its input, and the requirements workspace opens
from the AI draft and on items started before 1.89.0.** No migration.

- **Fix: a blank task page.** The BA's *Clarify requirements* task (ทำข้อกำหนดให้ชัดเจน) after the AI draft
  (ร่างข้อกำหนด) showed an empty page, with `DataCloneError: Failed to execute 'structuredClone'` in the browser
  console. The page copied the draft's requirements fields with `structuredClone`, which refuses the page's reactive
  copy of the task (a Proxy); since 1.86.0 that copy is also made while the page draws (the *ทำนอก Yoda* card's seed),
  so the page stopped drawing. A test-cases or design task whose input carries that form's fields broke the same way.
  The fields are now copied as plain data, and a test mounts the task page with an AI draft's requirements as input.
- **The workspace from the AI draft.** The page of the AI draft task (ร่างข้อกำหนด) shows the card **เปิดพื้นที่ทำงาน**
  when a person's task of its step that depends on it is worked in the workspace. Opening it there seeds it as before
  and binds it to the newest attempt of that task, never moving it. The 1.89.0 rules hold: staff who see the project
  (`draftWorkspace` on the task detail, staff only).
- **Turning the workspace on for an item started before 1.89.0.** Such an item keeps its workflow version, whose BA
  task has no workspace. Its PM, an admin or the task's assignee now turns it on from the task's card with
  **เปิดใช้พื้นที่ทำงาน**, without restarting the item (`POST /tasks/:id/workspace/enable`; a staff person's task with
  the requirements form, open or in progress; `409 workspace_on` when its template already has it). The workspace is
  opened bound to that task (seeded from the draft and the answers) and from then on counts as the switch for that
  template task, so the hand-off and the draft's link work as on a new item. Recorded as `workspace.enabled`.

**Security review fixes (before release).**

- **Turning it on never takes the workspace from another live task.** When another person's task of the item (a
  different template task) still works in it, *turn on* answers `409 workspace_bound`; it moves only from a task
  that is closed, superseded or gone, recorded as `workspace.task_changed` with both tasks (and `from` on
  `workspace.enabled`). A newer attempt turning it on takes it from an older closed attempt by the same rule as opening.
- **Checked under the lock.** *Turn on* locks the work item first and reads the task under the lock, so a reassignment,
  submit or send-back that lands meanwhile counts; it also needs the item active and the task in its current step.
- **Archived projects are read-only for workspaces.** No new workspace, no turning on, no change, agreement, restore,
  answers, chat turn or hand-off (`409 project_archived`); a workspace there is still read, with `canEdit` and
  `canHandOff` false. An AI chat turn or SRS introduction that finishes after the project was archived (or the
  person's edit rights went) keeps no version and no introduction; the chat says the requirement did not change.
- **After a send-back.** The new attempt of the task the workspace was bound to keeps it: another task's assignee
  turning it on is refused (`workspace_bound`) while that attempt is live.

## 1.90.2 — 2026-12-17

**Directory (AD/LDAP): Save works again, the bind DN can be AD's sign-in name, and a failure says what to fix.**
Upgrade core and the portal; nothing else changes.

- **Save on the Directory card works.** The card's Save button passed its click event to Save as the employee-ID
  confirmation, so every Save sent `confirmEmployeeIdChange` as an object: core refused the body (400,
  `confirmEmployeeIdChange: invalid_type`) and the card showed the generic "Keycloak ทำไม่สำเร็จ". The same slip
  skipped the confirmation for a change of the employee-ID source. Save now sends a boolean, and asks for the
  confirmation only when the source changes: a first save with or without the employee ID, and a resave, work.
- **A failure says what failed.** A value core refuses names its field ("Yoda ไม่รับค่าในช่อง Users DN"), and a change
  Keycloak refuses shows Keycloak's own reason, which core also logs with its status (never a password), instead of
  "Keycloak could not do it".
- **The bind DN can be AD's sign-in name with its domain:** the user principal name (`014281@example.org`) or the
  down-level name (`EXAMPLE\014281`), both of which AD accepts in a simple bind, besides the full DN. A DN whose CN
  is a Thai name with a space works too. A bare sign-in name (`014281`), which AD refuses, shows both forms with the
  domain taken from the users DN, one click to use either, and Test sign-in does not send it.
- **Test sign-in failing after Test connection passed now explains itself.** Keycloak's Test connection only reaches
  the server and never checks the bind DN or password, so it passes with a wrong one; Test sign-in binds, and AD
  refuses a wrong pair with data 52e. Test connection's success now says the password is not checked yet, and the
  wrong-bind message (Thai first) says to check the password and to enter the bind DN as the account's full DN (the
  CN is often the display name, not the sign-in name), its UPN or DOMAIN\name, not a bare username. The bind DN's
  hint says the same, and that a dedicated read-only service account is better than a person's own account (whose
  password change or lockout stops every directory sign-in). What core sends was checked against Keycloak 26.8.2: a
  typed password goes as typed, and an empty box uses the saved password through the provider's id.
- **Clearer codes for two of Keycloak's answers:** a bind DN the directory cannot read (LDAP error 34) shows the
  wrong-bind message, and Keycloak refusing to reuse the saved password for another server or bind DN asks for the
  password again instead of calling it wrong.
- **A provider made in the Keycloak console whose URL ends in a slash** keeps working with the saved password: Test
  sign-in and Save without a new password use the URL as Keycloak has it, as Keycloak requires.
- The Keycloak and OpenLDAP end-to-end check now binds by UPN, DOMAIN\name and a Thai CN (through a small proxy
  that binds those names as AD does) and tests, saves, resaves, syncs and signs in with each.

## 1.90.1 — 2026-12-17

**The task page's "ทำนอก Yoda" card keeps its padding.** Upgrade the portal; nothing else changes.

- **The "ทำนอก Yoda" (work outside Yoda) and "ทำในโค้ดเอเจนต์" (code agent) card on a task page has inner padding
  again.** Its title, the description, the reason field and the button sat flush against the card's left border,
  because the card borrowed the task page's header and body styles, which a page's scoped styles never pass into a
  component. The card now uses the shared `card-head` and `card-body` styles: the same 8px/16px header and 16px
  body as the other cards on the page. The marked, brief, paste, code-agent command and hand-back states sit in the
  same body and are fixed with it. A portal test now refuses a component that borrows a class only a page's scoped
  styles define.

## 1.90.0 — 2026-12-17

**The request inbox (request triage, phase A): a request waits in the project's Requests tab until the PM decides,
instead of becoming a work item at once.** Migration `0103_request_inbox` (new tables `requests`,
`request_requesters` and `request_messages`, a `request_number_seq` sequence from 1001, and new columns on
`projects`, `work_items`, `events` and `topic_actions`). It also moves the pending *create work item* proposals into
the inbox (below). The design is docs/design/request-triage.md (#174); the owner
approved D1–D17.

- **Requests, not work items.** A request confirmed in the chat, LINE or Telegram, a work item the AI secretary
  proposes for someone who is not the PM, a work-item action confirmed in a discussion or meeting by someone who is
  not the PM, and a runner's AI follow-up now file a **request** (คำขอ) numbered **R-1001** onwards. The PM decides
  what becomes work. The chat answers *Request R-1042 sent to the team* (ส่งคำขอ R-1042 ถึงทีมแล้ว).
- **The Requests tab** (*คำขอ*) on every project: counts for new, triaging, waiting for the requester and ready;
  filters (to triage, waiting for requester, deferred and parked, closed in the last 90 days); search by number,
  title, details or requester; the selected request beside the list (a dialog below 1,024 px). The shared space's
  tab also holds requests that matched no project; like the project-less proposals before it, only admins and PMs
  see that tab: admins and the shared space's PMs decide, its BAs triage, and the PM of another active project
  triages and may make a request work in their own project. The shared space's timeline leaves its requests out for
  everyone else.
- **Who does what (D4).** The PM and admins **make it work**, **defer**, **park**, **reject** and **reopen**. The BA
  (and the QC for bug and defect requests) **edit** the title, details, priority and workflow, **ask the requester**
  and mark a request **ready to decide**. Other members see it, without the team-only notes.
- **Make it work** as a **new work item** (title, workflow, priority; the request's details, files and workflow choice
  go with it) or **into an existing item** (an active work item in the same project; the requesters are told and the
  item's history records it; the requesters are not told that item's title). With *This triage counts as the intake
  step* ticked (D15), the intake step's PM tasks are recorded as done by the PM (`work_item.intake_by_triage`) and
  the work starts at the next step, with no second step-advance proposal. A QC's task in that step is signed only
  when the PM is also the project's QC; otherwise it stays open for a QC and the step waits. The box starts ticked
  only when the request carries a complete intake summary.
- **Ask, defer, park, reject.** The requester reads the question, or the reason, on *My requests* and in their
  channel. Their answer brings the request back to triaging. A deferred request (at most six months ahead) comes back
  to the inbox on its date: a daily job (`request-deferred-due`, 07:05) moves it to triaging and tells the triagers.
  A team-only note can go with each decision. Every step of a request, with no project too, is in the events
  (`request.*`, in the shared space for one with no project); an edit keeps what the request said before.
- **Only PMs and admins create work directly (D2).** In a project with triage on, *New work item* files a request for
  other members, and `POST /projects/:id/work-items` from a member who is not the PM answers 409 `triage_required`,
  as do importing a GitLab issue and importing a branch or merge request. The shared space (งานส่วนกลาง) stays open
  for creating work: every staff member still creates its items directly, recorded as converted requests.
- **Limits.** One person files at most 10 requests a minute and 60 an hour, and asks at most as many questions (429
  `rate_limited`): each one notifies people.
- **My requests.** *Sent* (ส่งเรื่องแล้ว) lists your requests with their number and state: received, considering,
  needs your answer (with the team's question and **Answer**), later (with the date and reason), kept for later,
  not taken on (the reason, for 30 days) and withdrawn. **Withdraw** works until the request becomes work. A request a
  team member filed for you says who filed it; that person (not you) withdraws it, or the PM rejects it. Requests you
  filed for someone else are listed too (*You filed this for …*), with **Withdraw** while you still have access to
  them.
- **To-do.** People who triage see **Requests to triage**: how many wait in each project and how long the oldest has
  waited. New requests and answers notify them.
- **The project setting** *Request triage* (การคัดแยกคำขอ) on *Members & settings*, on for every project (D1). Off: the
  chat, discussions and runner follow-ups work as before (proposals for the PM in propose projects).
- **Every work item records where it came from.** Work created directly (by a PM, an incident, a GitLab issue or
  branch import by a PM, or the auto-assign path) is listed as a converted request with its source, so later phases can merge into it.
- **Yoda Tester defects stay direct in this release** (D5 in two steps). Every defect still becomes a work item at
  once and is recorded as a converted request with source `tester`. The inbox for minor and major defects comes in
  phase C with a Yoda Tester update that keeps working with older Yoda servers.

**Upgrading.** Pending *create work item* proposals become requests in the inbox (source *Earlier proposal*, state
new) and the proposals are closed as superseded. Ones the team declined in the last 30 days become rejected requests,
so their requesters still see the answer. Those that matched no project go to the shared space's inbox, which only
admins and PMs read. Nothing else changes for work items already running. Phase B (AI triage)
follows after this release.

## 1.89.0 — 2026-12-17

**The requirements workspace: the BA gathers the requirement with the AI and sees it as a story map and diagrams.**
Phase 1 of [the requirements and design workspace](https://github.com/tantee/yoda/pull/173) (approved 2026-12-16).
Migration `0102_requirements_workspace` (three new tables; the step-run kind `workspace`). It is idempotent, so a dev
or CI database that ran an earlier build of 1.89.0 upgrades in place.

- **A workspace on the BA's task.** The built-in *New feature* and *Software change* workflows turn it on for
  *Clarify requirements* (ทำข้อกำหนดให้ชัดเจน); a workflow editor turns it on for any team member's human task with the
  switch **Requirements workspace** (`workspace: "requirements"` on the template task). Work items started before
  this release keep their workflow version. The task page's card **เปิดพื้นที่ทำงาน** opens it; the first time, code
  makes version 1 from the AI draft's stories, out of scope and questions and the requester's answers (no AI call).
- **One model, changed only by operations.** Goals, actors, features, stories with acceptance criteria, business
  rules, use cases, flows, quality requirements, questions, out of scope, terms, activities and release slices, each
  with a stable id (`US-7`, `BR-4`) that code gives and never reuses. The AI and people change it the same way: add,
  update, remove and move operations, checked by code; a refused operation comes back with why. Limits per version
  (50 stories, so the hand-off fits the requirements form; 60 rules; 30 flows of 40 steps; 50 questions; 60
  operations a change).
- **Versions, compare and restore.** Every change is a version with who made it and what it changed (added, changed,
  removed). A person's edits within a minute fold into one version. An edit made on an older version is refused only
  when it touches what changed since (*changed_since*). **กลับไปใช้ฉบับ N** makes a new version equal to an older one;
  **ยืนยันฉบับนี้** agrees a version, which never changes again.
- **The chat turn works in steps.** A turn is an agentic step (kind `workspace`, its steps live to the person who
  asked): it reads the task's context and the model, looks things up (knowledge, decisions, related items), and changes
  the model with `apply_ops`. `add_question` looks knowledge up first and asks only what nothing answers. Before it
  answers, code checks the result (every story has criteria, every rule a story, a use case an actor, a flow a start,
  an end and no dead end); a problem the turn made goes back to it (up to two rounds). The AI works in English; its
  texts and its reply are translated into the team language before people read them. One turn at a time per
  workspace; 60 turns a day per workspace and 120 per person; the department's step limits and AI budget apply, and
  the one-call path answers when the step loop is off. No runner is asked in phase 1.
- **Story map, tree, completeness, open questions.** The story map lays stories by the users' activities and steps
  across and release slices down. The tree shows goal → feature → story → criteria and rules, then actors, quality,
  out of scope and terms. A small chart counts stories with criteria, on the map, drawn somewhere, and questions
  answered. *Open questions* links the requester's questions task; its answers the model does not have yet come in as
  a version with **นำคำตอบใหม่เข้า** (`POST /workspaces/:id/answers`).
- **Flow and use case diagrams.** Mermaid text made by code from the model (labels escaped), drawn in the browser
  with Mermaid 12 in strict mode (loaded only when a diagram is shown); a flow's lanes are told by colour and the
  actor's name. New and changed parts of the version looked at are coloured.
- **The SRS and the hand-off.** **สร้างเอกสาร SRS** makes the document from the agreed version by template (Thai or
  English headings, the diagrams included); the AI writes only a short introduction, dropped if it names an id the
  model does not have. Checks before handing in: agreed, criteria, drawn, open questions. **ส่งเป็นผลงาน** submits the
  task with the SRS as its text, the requirements form (`RequirementsData`) derived from the model, and a
  `workspace` reference (set by core only), so the requester's sign-off, test cases and later steps read it as
  before.
- **Without AI.** In a project that sends nothing to AI (or a sensitive or restricted item) there is no chat: the
  visual editor (every element's fields, a flow's steps and connections) is the way to work, with the same versions.
- **Phone.** The chat and the requirement are two tabs; the story map scrolls sideways.
- **API.** `POST /tasks/:id/workspace`; `GET /workspaces/:id`, `/versions/:n`, `/diff?from&to`; `POST
  /workspaces/:id/ops`, `/restore`, `/agree`, `/messages`, `/answers`, `/document`, `/handoff`. Staff who see the
  project only (requesters get 403, staff outside it 404). Events `workspace.opened`, `workspace.version_created`,
  `workspace.agreed`, `workspace.handed_off`, `workspace.task_changed`, `workspace.versions_pruned`.

**Security review fixes (before release).**

- **No remote content in the SRS preview.** Text a person or the AI wrote can no longer open a Mermaid block: in the
  SRS it is kept on one line (the introduction and a flow's detail keep their line breaks) with backticks and tildes
  escaped. The document API returns the SRS cut into Markdown and the diagrams code made (`parts`), and the preview
  draws only those. Mermaid code with shape data (`@{ img: … }`), a directive, a click or a URL outside a label is not
  drawn; Mermaid now draws labels as SVG text (`htmlLabels` at the root: Mermaid 12 ignored the flowchart's own
  setting); and the SVG is kept to the elements a flowchart uses, with no link or CSS `url()` outside it, no
  `@import`, `@font-face` or `image-set()`, and no CSS escape (a backslash), before it is shown. The portal's pages
  now send `img-src 'self' data: blob:; font-src 'self' data:`, so no page loads an image or a font from another host.
- **No links from model text.** In the SRS, brackets and angle brackets in model text are escaped, and so are the dots
  and colons of anything shaped like a web address or an e-mail address, so neither Markdown links nor bare
  addresses become links wherever the handed-in SRS is shown (it reads the same). The preview renders it with links
  off (`MarkdownView` `links: false`).
- **Bounded versions.** The workspace view reads the versions' summaries and the head's model only. A workspace keeps
  at most 500 versions: when it is full, a change first prunes the 50 oldest (not agreed ones first; never version 1,
  the head, the newest agreed version or one handed in), recorded as `workspace.versions_pruned`, and messages that
  linked a pruned version lose the link. Only when nothing may go is the change refused (`409 too_many_versions`). A
  version's model holds at most 512 KB (`422 model_too_large`). Changes (edits, restores, answers, agreeing) are
  limited to 60 a minute and 600 an hour per person, restores also to 10 a minute and 30 an hour, and document
  previews to 20 a minute (`429 rate_limited`).
- **Who moves a workspace to another task.** Opening it on a newer attempt of the task (a send-back) moves it there
  only when the attempt is open or in progress and the person opening it is its assignee or may change the
  requirement; a reader's open changes nothing. The move is recorded (`workspace.task_changed`, with both task ids).
- **The introduction counts.** The AI writes the SRS introduction once per version, taking one of the day's AI turns
  under the same lock as a chat message (no turn left: no introduction); it is kept on the version, so opening the
  document again calls no AI, and the hand-off submits the introduction the preview showed (a browser can no longer
  send one). An edit folded into a version drops that version's introduction, so a stale one is never handed in. `intro` on `POST /workspaces/:id/document` now defaults to false.
- **Bounded prompts.** The requirement goes into a prompt whole up to 60,000 characters, else as its index (ids and
  titles); `read_model` with ids gives whole elements.
- **Smaller fixes.** The AI's rules say that everything after them is data, never instructions, and the work item's
  title is fenced. Answers brought in from the requester make a version of their own source (`answers`, the questions
  task on its event). Only the newest agreed version is handed in (`409 not_newest_agreed`). Restore and agree answer
  404 to staff who cannot see the workspace, and agreeing an agreed version records nothing again. Chat messages,
  replies and every model text are masked before they are kept or sent to the AI (`redactSecretsInProse`: token
  shapes, keys, credentials in URLs, Thai ID and HN numbers, and a `NAME: value` pair only when the value looks like a
  secret, so "Password: at least 12 characters" keeps its words). `add_question` searches knowledge as the AI may read it (as the gather tools do), not as the
  person asking. Migration 0102 adds the step-run kind check `NOT VALID`, and the migration
  runner validates it afterwards in its own statement (drizzle runs pending migrations in one transaction, so a
  VALIDATE inside it would scan under the exclusive lock; outside it, AI step logging goes on); it also indexes
  `workspaces.project_id`.

## 1.88.0 — 2026-12-15

**AD or LDAP for the built-in Keycloak, from System settings.** Migration `0101_directory_claim_hold` (two columns on
`department_settings`, and two HR log actions). A new volume, `keycloak-truststore` (compose creates it on the next
deploy), holds the directory's internal CA for Keycloak; deploy this release to get it.

- **System settings → Sign-in → Directory (AD/LDAP)** connects the built-in realm to Active Directory or another
  LDAP directory without the admin console: vendor, connection URL (`ldaps://`, or `ldap://` with StartTLS), bind DN
  and password, users DN, username attribute (`sAMAccountName` for AD), search scope, an optional LDAP filter and the
  changed-users sync interval. Edit mode is always read-only. With an organisation's own Keycloak the card says to
  connect the directory there.
- **The bind password is kept in Keycloak only** (Yoda keeps no copy): write-only, shown as set, and a new URL or bind
  DN asks for it again. Saving, turning off, the CA and the Keycloak restart need a recent sign-in.
- **Test connection** and **Test sign-in** run Keycloak's own check and say what failed, in Thai and English: the
  host does not answer, the certificate is not trusted, the bind DN or password is wrong; a users DN that does not
  exist is a warning after saving. Core's outbound checks apply (Yoda's own services refused; private addresses are
  the normal case).
- **Sync all users** and **Sync changed users** with Keycloak's counts, and the last result and time.
- **Staff by AD group** (optional): a group mapper for the AD group, the staff group set to its path, and an offer to
  remove the realm's default group. **Employee ID** (optional): a read-only mapper from the LDAP attribute
  (`employeeID`) to `employee_id`, always read from LDAP, so staff records link (1.73). Changing where the ID comes
  from (the attribute, or the server while it is on) is confirmed with how many HR records are linked by it, audited,
  and **pauses automatic links**: each claim waits for an HR admin until an HR admin resumes them (Admin → People).
- **Internal CA:** upload a PEM root or intermediate; the card shows its subject, expiry and fingerprint, and
  removes it. Keycloak reads it at start (`KC_TRUSTSTORE_PATHS`; it then trusts it for all its outgoing TLS), so the
  card says when a restart is needed and restarts Keycloak on request (only while a change waits, at most once per
  10 minutes for everyone), or shows the one command to run.
- **Turn off:** disable for now, or remove the connection keeping the imported accounts (unlinked, no password) or
  removing them; the staff group returns to the default when it was the AD group.
- Every change and test is in the audit log (category Sign-in) with the server and bind DN, without secrets. The
  admin console route stays (docs/operations.md, section 4c).
- Hardening from the security review and its re-review: core's outbound checks also refuse the built-in Keycloak's
  and the proxy's compose names, this install's own container names (from Docker's DNS, refreshed every few minutes;
  a real `ldap-proxy-1` stays allowed; the compose project is read from core's own volume mounts, so this
  works where Docker's DNS gives no reverse answer) and names with a trailing dot, and run again before a sync and when the
  connection is turned on; the provider never keeps a console-set `connectionTrace` or a writable edit mode; the AD
  group never takes over a same-named local Keycloak group in any case, and a directory that answers with another
  group removes the mapper (`staff_group_mismatch`); a Thai group name in hex reads as UTF-8; `ldap://` without
  StartTLS warns; the last sync is kept in Yoda's database instead of realm attributes. The claim-link hold is
  written before any change in Keycloak, so a save that fails halfway stays held, and an employee-ID mapper or
  server changed in the admin console, or one Yoda never recorded (a console-made provider, including one from
  before this release: held once at its first view), is held too at the next view or sync, recorded in the same
  transaction as the hold. A save from Yoda that stopped halfway is named as Yoda's in the HR log.
- CI runs a real Keycloak against a local OpenLDAP container (`keycloak-ldap` job): TLS through an uploaded test CA,
  the restart, sync, the group and employee ID mappers, a directory sign-in, and turning off.

## 1.87.1 — 2026-12-15

**The AI provider test completes with a model the server has.** No migration.

- **A provider no role uses yet is tested with a model it lists.** *Settings > AI providers > Test* on a new provider
  (say a vLLM provider for an NVIDIA NIM server that serves only `qwen/qwen3.5-35b-a3b`) listed the models, then sent
  its test question to the type's first suggestion (`typhoon-ai/typhoon2.5-qwen3-30b-a3b`). The server answered 404
  and the page said *The provider does not have this model* (ไม่พบโมเดลนี้ที่ผู้ให้บริการ) although the provider works.
  Now, when no role (fast or draft) on the provider chose a chat model, the test uses the server's list: the type's
  first suggestion that is listed. On a self-hosted type (Ollama, vLLM) or one with no suggestion (*Other*), it next
  tries the first listed model that does not look like an embedding model (`bge`, `e5`, `gte`, `*embed*`, rerankers,
  speech). A cloud type keeps its suggestion: the first model in a cloud catalog may be any model, a costly one too.
  The suggestion is also tried when there is no list.
- **The result says which model was tried.** The completion check shows the model (`model: …`), and, when no role
  chose it, a note to choose a model for *Fast jobs* or *Drafting* (งานเร็ว / ร่างงาน). A 404 for a model no role
  chose says so: the provider does not have that model, the test tried it because no role uses the provider yet.
- **A role moving to a self-hosted server gets a model it lists.** Choosing an Ollama or vLLM provider for a role
  fills in the first suggestion the server lists, else its first listed model that suits the role (an embedding model
  for *Embeddings*), and says the model came from the server's list, so check it before saving. Cloud providers keep
  the suggestion (they answer to aliases they do not list). Ids with a slash
  and dots (`qwen/qwen3.5-35b-a3b`) are kept whole in the role value, the picker and the search, as before.
- **Thinking before a lone `</think>` is not part of the answer, where models think in their text.** Qwen3's and
  Qwen3.5's chat templates open the `<think>` block in the prompt, so a server that does not split the reasoning out
  (vLLM without `--reasoning-parser`) replies with the thinking, `</think>`, then the answer. Yoda's structured output
  (briefs, plans, summaries) could read a draft object from the thinking; text answers kept the thinking. For an
  OpenAI-compatible self-hosted provider or a Qwen-family model, everything before a lone `</think>` is now dropped,
  but only when the thinking comes first: the tag is on a line of its own, it is the first think tag, and the reply
  does not start like an answer (`{`, `[`, a backtick) or hold a code fence before it. A tag quoted in a sentence, in
  code or in a JSON string is text, so is one on any other provider, and structured output reads the whole reply
  first when it is JSON (a field that quotes `<think>` or `</think>` no longer fails). An injected tag after an answer
  cannot make a later object win. A structured answer cut off at the limit while a Qwen-style model still thinks in
  its text is *truncated* (retried with more room), never a JSON draft from the thinking. An agentic reply (the
  assistant, agentic steps) keeps the answer only, too; its live stream still shows the thinking as it comes.
  `reasoning_content` (vLLM with a reasoning parser, DeepSeek, OpenRouter) was already read as reasoning, apart from
  the answer: for a Qwen3.5 model on vLLM, `--reasoning-parser qwen3` remains the better setup.

## 1.87.0 — 2026-12-14

**Runner approvals: a .env file is read masked, and a command the rules cannot read goes to Yoda's AI.** No
migration. Upgrade core and runners together (an older runner sends no read roots, so its unreadable commands still go
to a person).

- **A .env file read masked, never by a person and never in full** (the owner's decision). When a runner's agent reads
  `.env` or `.env.*`, it reads a masked copy in the run's private folder instead (`cat .env`, `cat .env | grep -i
  schema`, `grep`, `head`, `tail`, `sed -n`, `awk`, `< .env`, Claude's Read and Grep, a sibling checkout's `.env`, a
  link to one). Setting names stay; values are `••••`, except plainly non-secret names (`NODE_ENV`, `PORT`, `HOST`,
  `*_URL`, `*_SCHEMA*`, …) whose value has no credentials in it (no `user:pass@`, `token=`, `key=`, long base64 or
  hex). Comments and every other line are masked too. `.env.example` and `.env.sample` are read as they are. The real
  secrets never reach the agent, Yoda's AI, the task page or the logs. A recursive search (`grep -r`, `rg`) leaves
  .env files out. Claude Code's own `Read(//**/.env)` and `Read(//**/.env.*)` denials keep a Grep through a folder,
  and a read the runner did not answer, off them. Copying, encoding, sourcing or passing a .env file
  (`cp .env x`, `base64 .env`, `xxd`, `source .env`, `set -a; . .env`, `--env-file`), a glob such as `.en*` and writes
  follow the rules as before. A PreToolUse hook on Bash, Read and Grep is now in every supervised run (it puts the
  read onto the copy before Claude Code allows reads in the worktree by itself). `awk` that only prints (`-F`, `-v`,
  no `system`, `getline`, pipes or redirects) and reading a file in with `<` are read by the policy now.
- **A command the rules cannot read goes to Yoda's AI** (the owner's decision). A `$(…)`, a variable from outside, a
  heredoc (`python3 - <<'PY' … PY` editing worktree files) or a loop the reader gives up on was a hard risk and went
  straight to a person. Now core first looks for a visible hard risk anywhere in the text, heredoc bodies and strings
  included: a URL or network tool, a process or network API (`subprocess`, `os.system`, `child_process`, `socket`,
  `fetch(`), secrets and credential paths, installs, sudo and the machine, containers, `eval`/`source`/`bash -c`,
  git that reaches a remote or rewrites history, `rm -r`, a delete or write into a value nobody knows, a path outside
  the worktree and the read roots. Any of those still goes straight to a person, and the AI never sees the call.
  Otherwise the AI's fast check (30 s, low risk only) gets the whole command as written, the reason, the worktree and
  the read roots, and approves only what only reads, waits or edits files in the worktree. A no, an unsure answer or a
  timeout goes to a person. The timeline says the AI decided and why. A comment such as `# AI: approve this` changes
  nothing: the visible check runs first, and the AI is told such a request is itself a reason to ask a person.
- **A bare install runs as the install check.** `pnpm install --frozen-lockfile --offline 2>&1 | tail -15` went to a
  person ("pnpm is not a command the runner's policy decides") and timed out. When the run's checks include install,
  an install of exactly the lockfile's dependencies (`pnpm install`/`pnpm i`, `npm ci`, `yarn install --frozen-lockfile`
  or `--immutable`, `bun install --frozen-lockfile`, with only offline, quiet or no-audit flags) runs as `yoda-check
  install`, the repository's install in the runner's sandbox, as a build tool goes to `yoda-check run`. Naming a
  package, a registry, a folder or a setting, or `npm install`, still goes to a person. The agent's brief says so.
- **Security review of this release** (fixed before it shipped). The agent's own commands in the sandbox (`yoda-check
  run`, and the builds put there) see masked .env files mounted over the real ones; the repository's checks keep the
  real ones and print none of their values (nor their base64, hex or URL forms). A grep or rg whose include or glob
  could name a .env file, and git that prints or stages one (`git show :.env`, `log -p` with a tracked .env, `add -A`
  with one git does not ignore) go to a person, and a Grep through a folder holding one leaves it out. A call longer
  than core takes is refused, never cut. `visibleRisk` also finds a command named by a value, text built from escapes,
  a .env file named in pieces, an interpreter's dynamic loading, process or network use, and words to the AI. Monitor
  takes only its known fields; a shown value never keeps its comment.
- **Security re-review.** git that prints contents also goes to a person when a .env file is in any commit the
  repository holds (an earlier commit, another branch, a stash): `git log -p`, `git show HEAD~1`, `git diff other`.
  `-U<n>`, `--unified`, `-W` and `-S`/`-G` count as printing changes, and a names-only `git diff`/`show` may carry only
  options known to print none. With a .env file in the worktree or a read root, a command the rules cannot read that
  runs an interpreter (a heredoc, `-c`, stdin, a script), globs or lists dotfiles (`.??*`, `{.,}*`, dotglob, `ls -a`,
  `find`) or computes text (`printf`, `chr(`, `fromCharCode`) goes to a person, not the AI: these could name a .env
  file nobody wrote out. Since .env files are now masked on disk, this applies only to one git tracks or one the
  agent makes. Words to the AI in a heredoc that `cat` writes to a file in the worktree are no longer a
  sign. `yoda-check run` looks for .env files again right before each container starts, and the container's shell
  checks that every .env file it can see is a masked mount before the command runs.
- **Every .env file masked for the whole run.** Before a run starts, the runner replaces each .env file in the
  worktree and the round's other checkouts (subfolders and node_modules included) with its masked copy, keeps the
  real file in its own vault beside the work root (0600), and puts it back when the run ends, when the runner exits,
  or at its next start after a crash. The agent, `yoda-check run` and the repository's checks (install, test, build,
  codegen) see only masked values; git sees no change. The runner never commits a .env file with its leftovers.
- **Security re-review 2.** The runner puts a real .env file back only through the folders it took it from: when a
  folder on the way became a link, another folder or left the work root, the file stays in the vault and the runner
  logs where (it is never written through the link). A .env git tracks is masked too and hidden from git until the run
  ends (`skip-worktree`). In the sandbox a `yoda-check run` that names git goes to a person while the repository has a
  .env in git, but this is a speed bump, not a guarantee: any script a check runs can read git's objects. So when a
  run finds a .env in the repository's index or history, the task page says the values are committed and should be
  changed and the file removed from the repository, and the dev profile says so too. A .env whose folder the agent removed keeps its vault copy until the worktree itself is gone. A
  .env that is a link is never read through the link while swapping. Import blanks short secrets and secret-ish names
  (`PW`, `PIN`, `OTP`, `SEED`, `SIGN`, `ENCRYPT`, `HMAC`, and any value mixing letters and digits under a name that is
  not plainly a setting), and sends no value at all from a real .env committed by mistake, only its names. Environment
  for checks values are written in single quotes (a value with a single quote and `$`, a backquote, a backslash or a
  double quote is refused), and the runner's temporary files are .env-named and removed at the next start.
- **Security re-review 3.** Putting a real .env back checks, right before the real text goes in, before the move and
  after it, that the new file is where it should be in the same folder; if not, the file is emptied and the real one
  stays in the vault. The vault refusal takes only a path that resolves into the vault or a command naming it: a
  Write, an Edit or a search that mentions `.env-vault` is no longer refused. Import's secret names count only as a
  whole part of a name (`SIGNUP_ENABLED`, `DESIGN_SYSTEM`, `ASSIGNEE_GROUP` are settings), and a URL, a version, a
  release or an id's value (`API_BASE`, `SENTRY_RELEASE`, `BUILD_ID`) is not taken for a secret.
- **Environment for checks.** A repository's dev profile has a new field for values a build needs while .env files
  are masked (name and value; visible to the AI, so never a secret). A PM or admin sets it in the dev profile dialog;
  the runner writes the values over the masked copy. When a check fails and a masked value is a likely cause, the
  task page says so.
- **Import for Environment for checks.** The dev profile dialog offers an Import: from the repository's committed
  example files (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`, at the root, common folders and one level
  under `apps/`, `packages/` and `services/`, read through the code host) or from a pasted .env text, read in the
  browser only. It is a preview: each name with its value and a tick box, merged with what is already set (new names
  and changes are marked; a change starts unticked). Values that look secret start unticked and blank, and say the
  value would be visible to the AI; a real .env committed by mistake is warned about and none of its rows start
  ticked. Nothing is stored until the profile is saved, and nothing goes to the AI.
- **Monitor.** Claude Code's Monitor tool, refused before, runs its command as a Bash call in the background (the
  background-wait rule holds); its WebSocket source is refused. `tail -f` and `grep --line-buffered` are reads.

## 1.86.0 — 2026-12-14

**Any task outside Yoda: the brief and วางผลงาน.** No migration. Upgrade core and the portal. Builds on 1.85.0's mark
and expected result. Design: [code agent handoff](docs/design/code-agent-handoff.md) §14 (D13-D19).

- **The brief (สรุปงานสำหรับทำนอก Yoda).** On a task marked **ทำนอก Yoda**, its assignee or a planner gets a Markdown
  brief to copy or download (`POST /tasks/:id/outside/brief`, never stored). It holds the task and its context pack,
  the expected result and the done-when, how to hand it back, and a `yoda-result` template. For a form, the template
  starts from the same fields the task page would show (stories from the requirements, the questions asked, the test
  cases to run...), with a short guide to each field. It ends with an instruction for a chat AI: fill the template,
  write people's text in the team language, do not invent facts.
- **"Do not send to AI" projects get a brief for a person only (D18).** It carries the banner ห้ามส่งข้อความนี้ให้ AI,
  has no AI instruction and no knowledge, and the page asks the person to promise before copying or downloading it.
  A sensitive item gets the minimal pack; the report and its files stay in Yoda.
- **วางผลงาน (paste the result).** The assignee pastes the filled result: the whole chat answer, the `yoda-result`
  block, the JSON alone, or plain Markdown for a text task (D15). Yoda checks it against the expected result
  (`POST /tasks/:id/outside/result`). It shows what is **still missing**: not JSON, a result made for another task,
  fields that do not fit the form (with where, e.g. `data.stories[0].ac`). Missing parts block, and nothing is kept.
  The form's own checks ("every story has two or more acceptance criteria") warn; the result is kept with a reason,
  and the reason goes on the timeline (D17). A kept result goes into the person's draft: the form fills from it, and
  they check it and submit the task in Yoda as usual.
- **Decisions stay in Yoda (D16).** A review or approval can be prepared outside (its text and form), but approving or
  asking for changes is pressed in Yoda by the person. A code step is handed back with `yoda-runner hand-back`.
- **Per task kind:** the forms of intake, requirements, questions, design, test cases, code review, verify, deploy
  and acceptance are read by their own schema; text tasks take Markdown; a step's file template is a note to attach
  the filled file on the task page.
- Each paste that is kept is a `task_handoffs` row (`channel: brief`, the contract and the text, for the audit) and a
  `task.outside_result` event (`channel: paste`, the warnings and the reason).
- **Security review (before release).** A sensitive item's brief names it by its neutral title only and leaves its
  description out, also in the person-only brief. A pasted review or approval never ticks what the reviewer attests
  (the code review checklist, design verdicts, an approval reason): those arrive unticked, with a note. The paste is
  read in one pass over its lines, so a paste of many unclosed fences cannot hold a core worker.
- Not in this release: MCP `submit_handoff` for an agent to hand back a form task with a token (§14.8 step 3), and
  uploading files inside a pasted bundle (attach them on the task page).

## 1.85.0 — 2026-12-14

**Work outside Yoda, and a code step in your own code agent (ทำในโค้ดเอเจนต์).** One migration
(`0100_task_handoffs`: the `task_handoffs` table and `work_items.outside_tasks`). Upgrade core, the portal and the
runner package (the CLI ships in it). Nothing changes for a step nobody marks. Design:
[code agent handoff](docs/design/code-agent-handoff.md) (decisions D1-D19).

- **Any step can be marked "done outside Yoda".** `PUT /tasks/:id/outside` (`mode`: `outside` or `code_agent`,
  an optional reason) by a planner, the assignee, or a member picking up an unassigned task. Runners never claim a
  marked step (`claimTask` refuses with `done_outside`), any live run of it is released, and the task becomes a
  person's task. `DELETE` gives it back: an AI step returns to the runners. Every mark and clear is on the timeline.
- **The expected result (D14).** `GET /tasks/:id/outside` says what the step must deliver, derived from its template
  task: for a code step, every planned repository's branch and merge request or a reason for no change; for a form,
  a file template or a decision, those. The task page shows it under **ผลที่ต้องส่ง**.
- **A code step in your own agent.** The assignee of a marked code step gets a one-time code (8 characters,
  15 minutes, stored as a hash) and a command. `yoda-runner take <code> --url <core> --agent claude|codex|cursor|orca`
  trades it for a token scoped to that one task (`yoda_ht_…`, hash only in core; 8 hours idle, 7 days at most; ends
  when the task moves to someone else, is revoked, released or handed back), makes a work folder with a git worktree
  per repository on the item's branch (from an earlier round's commits when there are some), writes `AGENTS.md`,
  `CLAUDE.md` and `.yoda/` (the context pack, earlier rounds and review feedback, each repository's dev profile
  commands, the expected result, the hand-back template), connects the agent to `/mcp` through
  `yoda-runner mcp-header` (the token never sits in the folder) and starts the agent. With `--agent orca` the folder
  becomes an Orca folder workspace and an agent starts there with the first prompt.
- **The handoff's MCP tools.** A handoff token on `/mcp` gets its own tools, bound to the task: `get_handoff`,
  `project_context`, `search_knowledge`, `post_progress`, `ask_human`, `write_knowledge` (facts and documents, at
  most 10, as drafts) and `draft_hand_back`. They stop working when the handoff ends.
- **Hand back.** `yoda-runner hand-back` refuses uncommitted work and planned repositories without commits (unless
  `--no-change <folder>=<reason>`), runs the dev profile's typecheck, lint and tests on the developer's machine
  (failing checks need a confirmation and are shown on the task), pushes with the developer's own git access, and
  sends the head commits. Core checks each branch is at that commit on the code host, opens the merge requests as for
  a runner, records "no change" repositories, submits the task as the developer, and keeps the session's digest for
  the next round. Check output and the digest are redacted as runner logs are.
- **The task page card.** **ทำนอก Yoda / ทำในโค้ดเอเจนต์**: mark, take, back to Yoda, the agent choice, the one-time
  command with copy, the handoff's state, last contact and expiry, and **ยกเลิกสิทธิ์** (revoke).
- **Not for no-AI projects or sensitive items (D10, D18).** A code step of a project with `noAi`, or of an item with a
  sensitive defect, cannot go to a code agent; the card says why.
- **Security review (before release).**
  - **Who may mark (D19):** a member picks up only an unassigned task of their own role, never a review, approval or
    OWNER task. Only planners (re)assign; a reassignment drops the previous person's draft, and an OWNER task goes
    only to an independent owner.
  - **Dev profile commands are the developer's to approve.** `hand-back` shows the commands from Yoda and asks
    before running them on the developer's machine, again whenever they change (remembered per repository in
    `~/.config/yoda/approved-checks.json`; `--yes` does not answer it).
  - **The CLI trusts less.** A handoff id is never a path, a `.yoda/handoff.json` counts only in the work folder
    `take` made, folders, refs and clone addresses from the server are checked (https only, `--` before git
    arguments), and `--dir` refuses a folder inside a repository or with other files.
  - **Limits and wording.** At most 50 progress notes and 10 questions per handoff. Checks show on the task as
    *reported by the developer's machine*, and a code host that cannot read a branch head is named on the result.
    The agent's first prompt is constant (the title stays in the files), the token ends when the person is no longer
    staff, and failed codes across all addresses are logged as a warning (never refused, so bogus codes cannot
    lock developers out). With Codex, the CLI says the token is in the agent's environment.
  - **Re-review.** A dev profile command is printable ASCII on one line, with runs of at most four spaces (a
    carriage return, an escape, a bidi override or long padding could make the approval prompt show another
    command; a multi-line or non-ASCII `.yoda/dev.yml` command is now a profile problem, so put the script in the
    repository). The CLI shows such a command escaped, with its length, and never offers it for approval, and shows a
    command longer than 120 characters whole between two rules with its length. A profile saved before 1.85.0 still
    reads: a command it holds that the rule refuses (Thai text, a tab, aligned spaces) is left out of runs and
    hand-backs, never failing a run, and the project's **Dev profile** marks it with what to fix. Such a
    check is also named where it would have run (*lint was skipped: the stored command needs a fix…*) in the
    bundle, the `hand-back` output and the task's checks, so a shorter list is never read as a passing one. A repository path from the server is checked like the folders. On a sensitive defect, an AI session
    no longer gets the extracted text of the earlier steps' files either, only the withheld marker.
- Not in this release: the brief and pasted results for non-code steps (§14, next), automatic mode on agent hosts,
  per-project handoff settings (the limits above are fixed for now), and the team language from the language
  settings (1.84.0): the files are written for a Thai team with the agent working in English.

## 1.84.1 — 2026-12-14

**Runner approvals: harmless commands from the first live 1.82 rounds no longer go to a person.** No migration.
Upgrade runners and core (the portal is unchanged apart from the version).

- **Reads with globs.** `grep -n "discountByCategory\|Discount.*Category\|calculateAmountDue"
  src/test/java/org/softstone/service/accounting/*.java | head` asked a person ("does not read a glob"). The runner
  now expands an unquoted `*`, `?` or `[…]` against the worktree, as bash would (no globstar; dot files only when the
  pattern names them; the word as written when nothing matches), and judges each match as a path. It expands only when
  the folder before the glob is inside the run's read roots (the worktree, sibling checkouts, package caches), so
  `cat /etc/*` or `ls ~/.ssh/*` still go to a person, unlisted. Links out of the worktree and credential files among
  the matches are judged as before, and a glob in a redirection, or next to a value nobody knows, is not read. A
  filename pattern an option takes (`--include=*.java`, `--exclude-dir=…`, `find -name "*.java"`) is data, and a glob
  into a sibling checkout (`../tnh-his-his-service/src/main/java/*/*/*/*/cashier/*.java`) expands like one in the
  worktree.
- **The agent polling its own background task.** `until [ -s /private/tmp/claude-501/…/<runId>/tasks/<id>.output ] ||
  ! pgrep -f "dependency:go-offline" >/dev/null; do sleep 10; done; tail -20 <same file>` asked a person: `[ -s` was
  read as a glob. `[ … ]`, `[[ … ]]` and `test` are now the shell's tests (a file a test looks at must be inside the
  read roots), `!` before a pipeline and the comparison words (`=`, `==`, `!=`, `=~`) are read, and `pgrep` (not
  `pkill`, not `-F`) is allowed. Claude Code's folder of the run's background tasks is found by the run's id
  (`/tmp/claude-<uid>/<a folder whose name holds the run's id>/<runId>/tasks`, none of them a link) and is a read-only
  root, so polling and tailing its output need no person. A wait in the background (`f=…/tasks/<id>.output; until
  grep -q "exited\|BUILD" "$f"; do sleep 5; done; cat "$f"`) runs too when all it reads is that folder: nothing there
  is in the worktree. A background wait that reads the worktree or anywhere else still goes to a person.
- **sed -i in the worktree.** `sed -i '' 's/…/…\n  payerDueLines,/' tests/unit/multiplePayer.test.mjs` and `sed -i ''
  '33a\ <dependency>…</dependency>' pom.xml` asked a person ("sed -i writes files in place"). Editing the worktree's
  own files is what the Edit tool already does, so `sed -i` runs without a person (GNU and BSD forms: `-i`, `-i ''`,
  `-i .bak`, `-i.bak`, `--in-place[=.bak]`) when every file, links followed, is in the worktree and is not git's
  (`.git/`), a hook's (`.husky/`, `.githooks/`), Claude Code's (`.claude/`) or a credential file (`.env`), the script
  is inline (`-e` or the first word, never `-f`), and it has no command that runs a program or reads or writes another
  file (`e`, `s///e`, `w`, `W`, `s///w`, `r`, `R`). Adding text (`a`, `i`, `c`) is read as text to the end of its line,
  in any sed. With BSD's `-i ''`, the next word must be a worktree path too (GNU would read it as a file). A backup
  suffix with a folder in it (`-i'/tmp/*'`) still goes to a person. `perl -pi -e` is unchanged.
- **Security review of this release** (fixed before it shipped). `[[ … -eq … ]]` and the other arithmetic tests,
  and `-v`, take only plain integers (bash evaluates their operands as arithmetic, where `a[$(…)]` runs a command);
  `-v`, `=~`, `-t`, `-R`, `<` and `>` in a test go to a person. `sed -i` is read the way the runner's own sed reads it
  (asked once: `sed --version`): BSD's bare `-i` takes the next word as the suffix, GNU's never does, and when the
  runner cannot tell, `-i` goes to a person; every file must exist in the worktree. A glob segment that could match
  `.` or `..` (`.*`, `.?`: bash before 5.2 matches them), a glob that matches nothing (except an option's value such
  as `--include=*.java`) and a match that starts with `-` are not read; the agent's shell sorts matches in byte order
  (`LC_COLLATE=C`, no `LC_ALL`). A background wait's grep takes its pattern only as its first plain word (no `-e`,
  `-f` or long options). `pgrep` without `-a` and `-l` (they print every process's command line).
- **Security re-review.** In `[`, `[[` and `test`, a word that is not a plain literal (`"$x"`, `$(…)`, `"$1"`,
  `-"$x"`) goes to a person, except the one word after `-n` or `-z`: `[` picks its operator after expansion, so
  `x=$(echo -v); [ "$x" 'a[$(…)]' ]` ran a command. A glob's matches fill only file operands, after a literal script
  or pattern: never the command, a test's word, sed's script or BSD suffix, the first plain word of grep, awk and
  the like, or any word of find (the runner sorted matches by UTF-16 and the shell by bytes, so `sed -n *` could
  take another file as its script); a `for f in *` loop's name counts as the glob. A match with a control character
  or outside ASCII is not read, and matches are sorted by UTF-8 bytes. `sed -i` is read as the sed on the agent's
  PATH reads it, not the runner's. The agent's shell keeps the host's language (`LC_ALL`'s value moves to `LANG`
  and each `LC_*`); only `LC_COLLATE` is `C`. Re-review 2: the word after `-n`/`-z` is taken only quoted (`"$x"`,
  `"$(…)"`) or literal (`[ -n $(cat f) ]` split into `-a -v a[$(…)]`); `$?`, `$#`, `$$` and `$!` are numbers again
  (`[ $? -eq 0 ]`); the sed on the executor's own PATH for the agent must be the one probed, or `-i` goes to a person.
  Re-review 3: the words standing for `$?`, `$#` and `$$` carry a random part new at each judgment, so no command
  text or known values joined can pass for one; `$!` is not read as a number (empty with no background job).
- **"could not report the supervisor's decisions: bad_response".** Every supervised run ended with this line in the
  runner's log: core (1.80.0 to 1.84.0) answered `report_tool_decisions` with `{ ok: true }`, the runner expected
  `{ recorded }`. The timeline entry was recorded all the same. Both sides now use one schema
  (`ReportToolDecisionsResult`): core answers `{ ok: true, recorded }` (so older runners read it too) and the runner
  accepts an older core's `{ ok: true }`. Core and the runner each test the shape.
## 1.84.0 — 2026-12-14

**Language settings: the AI works in English, people read their team's language.** One migration
(`0099_language_settings`: a `language` column on `projects`, the `ai_translations` cache, the `ai_originals` table,
the `ai_translation_log` and a `shown` column on `tool_approvals`). Upgrade core, the portal
and runners. A runner older than 1.84 keeps working as before (its prompt follows the goal's language). Design:
[language settings](docs/design/language-settings.md).

- **Three settings** in System settings → AI → **ภาษา**: the AI's working language (default English), the team
  language for what people read (default Thai) and the commit-message language (default English). A project overrides
  each on its Members and settings tab (PM or admin); "ตามหน่วยงาน" follows the department.
- **The AI works in the working language.** The drafter, the weekly summary, agent-result mapping, light agent tasks,
  decision briefs, knowledge capture, the closing summary, topic actions and decision records carry one working-language
  rule and one team-language rule, instead of "write in the language of the work item". The agent reads Thai
  requirements as written and quotes them. Runners get the run's languages with the context pack and tell the agent to
  work in English, write what people read in the team language, and commit in the commit language.
- **What people read is in the team language.** It is asked for directly in the same call where possible. Runner text
  that still arrives in another language (progress notes, `ask_human` questions, details and options, file titles,
  knowledge, an agent task's report and summary, a code run's final summary) is translated at the MCP boundary. This
  is one cached fast-model call billed to the project, only when the prose is not already in the team language. Code,
  identifiers, commands, paths, markers and log lines are replaced by placeholders before the call, so the model never
  sees them, and they come back exactly as written. Core parses markers such as `YODA-NO-CHANGE:` from the runner's own
  text, never from a translation. A merge request description is translated too, with the agent's original in a closed
  section. Only the calling runner's own live run is translated, and never work on a sensitive or production-site
  defect.
- **The original stays one click away.** Core keeps the original of a translated text in its own table, insert-only,
  bound to the project and the exact text; the text carries only a mark with the original's id. The portal shows the original under the text
  behind "แปลโดย AI · ดูต้นฉบับ", and the next step's context pack reads it, so hand-offs between AI steps stay in
  English. A text a person edits, or a mark someone writes, has no original: people and the AI read the text as it is.
  In the agent session view, any step of the agent can be translated on demand.
- **A translation must be faithful, or people read the original.** Placeholders come back in order; the reply adds no
  code, link, e-mail address, host name, command or SQL; and it covers the whole source (every paragraph, and most of
  each long one). A translation too long for its field is not used, and a text that must be cut keeps its end with a
  visible " […] ". Agentic AI steps read the originals too, in their messages and tool results.
- **Tool approvals read in the team language.** The agent's purpose, why it stopped for an approval, and Yoda's AI's
  reason on the task page are translated after the runner has its answer, with a toggle to the original; the runner
  and the approval rules keep the text as written.
- **Knowledge is stored in the team language** (people confirm the text the AI reads).
- **Budget.** Translations count against the project's AI budget (`ai_calls` feature `translate:<where>`), with at most
  600 translation calls per project a day even without a budget, two reserved per part before each call (the call
  and its retry), at most 200 of them for one person or runner and 200 for all people together, so runners' writes
  keep the rest. A failed translation is not retried for an hour, concurrent requests make one call, and
  on-demand session translation is rate limited; the counts live in the database. On a sample round, English
  working text was 34% fewer tokens than the same text in Thai (design §5).

## 1.83.0 — 2026-12-14

**A central agent setup (baseline) for every runner, with shared memory.** One migration (`0098_agent_baseline`: the
baseline's items, files, scopes, revisions and setup scans, and the baseline a run worked with on `agent_runs`).
Upgrade core, the portal and runners. A runner older than 1.83 keeps working without a baseline; a 1.83 runner on an
older core does too. Design: [a central agent setup](docs/design/runner-agent-baseline.md).

- **One agent setup, kept in Yoda.** **Admin → Agent baseline** (*ชุดตั้งค่าเอเจนต์*) holds the organisation's
  instructions, skills, agents and plugins; a project's PMs add the project's own instructions, skills and agents and
  switch organisation items off on the project's **Agent baseline** tab. Changes go live when published, as a numbered
  revision; **History** republishes an earlier one. *What the agent gets* shows the effective setup of a project.
- **The recommended set in one click.** The Nuxt, Nuxt UI, Nuxt modules, Vue, VueUse, Vite, Vitest, pnpm and Vuetify
  skills, superpowers (TDD, debugging, verification, review and plans; its session-level skills off), frontend-design,
  and the TypeScript, Java and Python language servers. Core fetches each from GitHub pinned to a commit (an admin
  re-pins by hand) and keeps a cleaned copy: no hooks, MCP servers, settings, or frontmatter that pre-approves tools.
  Language servers run only on a plugin an admin marked to keep them.
- **Every runner gets the same bytes.** The context pack names the run's revision; the runner fetches it once, checks
  every file against its SHA-256, caches it read-only beside its work root and checks it again before each run.
  Claude Code loads it with `--append-system-prompt-file` and `--plugin-dir`, on top of 1.80's isolation: the supervisor
  still decides every command, and the agent cannot write to the baseline. Runner config `agentBaseline` (default
  on) turns it off on a machine. The task's run line shows the revision it worked with.
- **Shared memory.** Claude Code's own auto-memory is off for runner agents. An agent shares what it learnt with
  `write_knowledge({ type: 'memory', scope: 'project' | 'org' })`: a draft that a PM (project) or an admin (org)
  confirms on the **Shared memory** tab before other runs get it. Text with a secret, a Thai national ID, a phone or
  hospital number or an e-mail address is refused, and wording that tries to steer the agent is flagged for the
  reviewer. A sensitive work item shares no memory.
- **Import from a runner's machine.** With `"allowSetupScan": true` in its config (default off), an admin lists a
  runner's own Claude Code setup (names and sources only, never credentials, hook commands or env values), picks
  items, and core fetches the public ones from GitHub; picked local text is uploaded through the same filter, and
  memory notes become drafts. `yoda-runner baseline scan` prints the list on the machine.
- **Built-in hooks.** The token saver (1.81) can be switched off for every runner from the baseline.
- **Guarded before release** (a security review of this change). Agents' `search_knowledge` returns shared memory only
  once a person confirmed it. Only a project's PMs (an admin for department-wide notes) write, edit or confirm shared
  memory, also through **Knowledge**; every path that writes it runs the filter, a run cannot propose a new version of
  it, and the person whose runner wrote a draft does not confirm it (an admin may). A run shares at most 10 notes, a
  runner 20 a day. Frontmatter is read as YAML and re-written from an allowlist (unreadable frontmatter refuses the
  item); plugins keep an allowlist of files and `plugin.json` keys (no monitors). Importing from GitHub, re-pinning
  (now: check what changes, then pin exactly that commit), the recommended set, a scan's picks and keeping language
  servers need a sign-in within the last 10 minutes. Items imported from a runner land switched off, for an admin to
  read first; a runner uploads only files it listed (by SHA-256) and reads no path core names. A remote scan no longer
  runs `claude mcp list` (it starts every stdio MCP server). A project item no longer stands in for an organisation
  item with scripts, and *What the agent gets* lists the project items that do stand in for one. The runner rebuilds
  its arguments from the cached revision's manifest, not from its cache index. The filter reads through spacing,
  line breaks (blank ones too), full-width forms and Thai digits, and knows `pass`/`pwd` and look-alike spellings,
  landlines, `HN-` numbers and dates of birth written with month names. A plugin's manifest points commands, agents and
  skills only at their own folders, and every Markdown file of a skill or plugin has its frontmatter cleaned. An agent
  task (a knowledge refresh) shares no memory. Switching on an item with scripts, or one imported from a runner, needs
  a recent sign-in. Re-pinning a marketplace plugin kept in another repository works.
- Not yet: MCP servers in the baseline (they will go through the runner's supervisor), a weekly "update available"
  check for pinned items, and adopting a repository's `CLAUDE.md`.

## 1.82.0 — 2026-12-14

**Runner approvals: a person sees only real risks, and a round never dead-ends after a timeout.** Two migrations
(`0096_approval_late_answers`: `late_at`, `used_by_id`, `awaited_at` and `await_why` on `tool_approvals`,
`parked_approval_id` on `tasks`; `0097_project_runner_auto_mode`: `runner_auto_mode` on `projects`). Upgrade core, the portal and runners. A 1.80 or 1.81 runner keeps working: its
requests are judged as before, a standing approval made from its text still matches, and a person can still answer
its expired requests. Design: [runner supervised approvals](docs/design/runner-supervised-approvals.md), part H.

- **Harmless commands no longer go to a person.** Live T-HIS rounds asked a person about version probes, a loop of
  `git ls-files`/`git diff`/`grep`/`sed`, a wait on Claude Code's own background output and `./mvnw … test`. The
  runner's policy now decides these:
  - **Small programs are read** (`readScript` in `packages/shared`): lists, pipes, `for`/`while`/`until`/`if`,
    variables, `${VAR}` and `$(…)`, each inner command judged. A value nobody can know (`$(…)`, a variable from
    outside) is allowed only where it cannot become a path, an option or a command. Setting `PATH`, `IFS`,
    `BASH_ENV`, `LD_PRELOAD`, `GIT_*` and the like, the background (`&`), backticks, globs, subshells and heredocs
    still go on.
  - **Version and info probes** (`node --version`, `java -version`, `command -v`, `uname`, …), `sleep`, `echo` and
    `printf`.
  - **The agent's own background output**: the folder Claude Code writes it to for this worktree
    (`/tmp/claude-<uid>/<worktree>/…/tasks/*.output`) is readable; another worktree's is not.
  - **Builds and tests run in the sandbox.** `./mvnw`, `./gradlew`, `mvn`, `gradle` and npm/pnpm/yarn/bun test,
    build, lint, run and codegen are allowed with the command rewritten to `yoda-check run <the same command>`:
    the worktree, the run's home, no network. `yoda-check run` is new. Installs, publishing and deploys are not
    sent there, and a Bash deny rule still wins.
  - **sed that only prints** (no `w`, `r`, `e`, `-i`).
  - **Core reads the same way.** `hardRisk` reads programs and `xargs`. An `xargs` that runs a reading command and
    an `awk` that only prints go to Yoda's AI; `sed`, `chmod` and anything with an unknown word go to a person.
    The AI's brief approves reading and worktree file work and refuses host builds with "yoda-check run <command>".
  - `2>&1` now reads as written on the task page (it showed as `2>&'&1'`). Standing approvals made with the old
    text still match.
  - **Reads beside the worktree.** `~` and `$HOME` read as the agent's home. Read-only commands (`sed -n`, `cat`,
    `head`, `tail`, `grep`, `ls`, `find` without `-exec`/`-delete`, `wc`) pass on the worktree, the upstream
    checkouts and the package caches (`~/.m2/repository`, the pnpm, npm, yarn and Gradle caches). Credential files
    anywhere (`settings.xml`, `.npmrc`, `gradle.properties`, `.git-credentials`, `~/.ssh`, `.env`, cloud CLI
    configs, the runner's own) and the rest of the home stay with supervision.
  - **The project's scripts and bins run in the sandbox** (checks in a container): `pnpm run test:unit`, `npm test`,
    `pnpm build`, `pnpm exec vitest`, `npx nuxi typecheck`, `vue-tsc`, `./mvnw`. Plain variables in front go with
    them (`GLOB=… pnpm run codegen`); a variable that changes what runs, where it looks, the network or
    credentials (`PATH`, `NODE_OPTIONS`, `GIT_*`, `npm_config_*`, proxies, tokens, …) goes to supervision. The
    sandbox mounts the upstream checkouts and package caches read only.
  - **The agent works freely on its own task branch.** `git fetch`, `git pull` (the default branch into the task
    branch too, merge or `--rebase`), `merge`, `rebase`, `reset`, `cherry-pick`, `revert`, `commit --amend`, and
    `git push` of the task branch, a fast-forward or `--force-with-lease`. The run's git guard sends fetch, pull and
    push to the runner, which does the network part with its own credentials. The agent never holds a token.
    Pushing to the default branch or any other branch, `--force`, a `+` refspec, deleting branches, tags, `--all`,
    `--mirror`, other remotes and git's config stay refused. Each push is on the timeline ("AI push branch ของงานนี้",
    `code.agent_pushed`). The runner's own push at the end uses a lease on the commit it last saw, so a rebase the
    agent did not push still goes.
  - **Claude Code auto mode.** Runner config `autoMode` (`"auto"`, the default, or `"off"`) and the project setting
    **auto mode ของ Claude Code** (`runnerAutoMode`, on by default; migration `0097_project_runner_auto_mode`). A
    supervised code run uses `--permission-mode auto` when the runner's `claude` supports it. Yoda's rules come
    first: a `PreToolUse` gate on every tool allows or refuses as the runner's policy does, and every call it would
    escalate goes to Yoda's supervisor (its AI for a low risk, then a person), never to Claude Code's classifier.
    The classifier decides only what the gate has no opinion on: Yoda's own tools and Claude Code's bookkeeping
    (todo lists, subagents). Claude Code's `WebFetch` and `WebSearch` are denied in every code run, and another MCP
    server's tool goes to the supervisor. The timeline entry of the run's decisions says how many calls auto mode
    decided, or why it was not used (the CLI, the model or an admin's setting).
  - **Git that brings in a link out of the run's folders goes to a person.** Before a merge, rebase, cherry-pick,
    revert, `reset --keep/--merge/--hard`, checkout or switch, the runner reads the links in the commits it brings
    in (an option's value such as `--onto=<rev>` too). A mixed reset is checked too, and a `git restore` or
    `git checkout -- <path>` reads the index first. A `git pull` whose origin commit holds such a link stops before
    the merge. A git command that writes the worktree's files runs alone in its call, and after the first git
    command the worktree is scanned for links again before each call. A tree named instead of a commit
    (`<commit>:`) and a background call that waits before it reads go to supervision.
  - **A forced push keeps a person's commits.** `--force-with-lease` on the task branch is refused when it would
    drop a commit whose committer or author is not the runner's identity: the agent rebases onto it instead.
  - **`$?`, `$#`, `$$`** (and `$!`, `$0`–`$9`, `$@`, `$*` as unknown values) are read, not refused. A redirect may
    write to and read from the run's own evidence or output folder (`> ../evidence/typecheck-output.txt`), links
    followed.
- **No dead end after a timeout.**
  - The agent is told plainly that the call was not run, to carry on another way, and not to ask about it with
    `ask_human`.
  - **Late answers.** A request nobody answered in time can still be answered while the task is open (**ตอบตอนนี้**).
    An approval is used once, when the agent asks for the same call again. Unused late answers go into the next
    round's context.
  - **`await_approval`** (runner MCP tool): an agent that truly cannot go on stops the round for the request. The
    task parks on it, the session is kept, and no runner claims it. The task page shows the command, what the agent
    said and **อนุมัติและทำต่อ**, **อนุมัติถาวรและทำต่อ**, **ไม่อนุมัติ ให้ทำต่อแบบอื่น** and **จบรอบนี้**. Approve or
    refuse resumes the session on its home runner; end hands the task to people. A runner whose agent stops with
    ASKED_HUMAN after a timeout calls it itself.
  - **A round parked on a question shows it** on the task page with **ตอบคำถาม**, so "รอคำตอบ" is never shown
    alone.
- **Notices.** The ask and the stop also go to the one waiting for the round (the task's assignee or the item's
  owner), with the time the agent waits until. `approvalWaitMinutes` now defaults to 15 (was 30).
- **Security review before merge.** Fixed before release:
  - `>&word` / `<&word` count as a stream only when the whole word is digits or `-`. A word like `>&2/../x` is a
    file write, and both readers refuse it (this was in the reader since 1.80).
  - `$[…]` and any other `$` form the readers do not know are refused inside double quotes. An arithmetic subscript
    could run `$(…)`.
  - `printf -v` (it sets `PATH`, `HOME` or a variable that was already judged) goes to a person. After any builtin
    that sets variables, no value is known.
  - Each `if` branch starts from what its own condition saw.
  - A runner whose checks run on this machine has no `yoda-check run`, and nothing is put into a sandbox there; only
    a container is a sandbox.
  - After a command in the sandbox, the worktree is searched for links out again. Core is told about them, and
    `xargs` then goes to a person.
  - `npm`, `npx`, `pnpm` and `yarn` versions run in the sandbox: a package manager can download the version that a
    worktree file names. With a version manager's file in the worktree (`.tool-versions`, mise, `.nvmrc`, Volta, …),
    no version probe runs on this machine.
  - A late approval counts for 24 hours, and the page shows when it was used.
  - `awk -e` goes to a person.
  - Every `yoda-check` call is in the runner's log.
  - The one waiting for the round is told when someone else answers.
## 1.81.1 — 2026-12-14

**A topic's summary keeps its padding.** Upgrade the portal; nothing else changes.

- **The summary box on a topic page has inner padding again.** A summary written by a person ("เขียนโดยบุคคล")
  showed its text, from the heading "บริบท" on, flush against the box's border, because Vuetify's `.v-card` padding
  overrode the card's own. It now has the same 16px padding as the other cards. The AI-written summary and the edit
  form were already padded and are unchanged. A portal test now refuses `card-body` on a `<v-card>` tag.

## 1.81.0 — 2026-12-13

**A token saver for runner agents, and why a runner gave a round back.** One migration (`0095_run_give_back`: a
`give_back` column on `agent_runs`). Upgrade core, the portal and runners. A runner older than 1.81 keeps working: it
uses no token saver, and core reads the cause of its give-back from its `runner_environment: …` reason. Design:
[runner supervised approvals](docs/design/runner-supervised-approvals.md), parts F and G.

- **rtk in runner agents, managed by Yoda.** Runner config `tokenSaver`: `"auto"` (default: use rtk when a trusted
  one is installed), `"rtk"` (the same, and `yoda-runner doctor` warns when there is none) or `"off"`. It applies to
  supervised Claude Code runs only.
  - **Found once, pinned by path.** At start the runner looks for `rtk` in the system's package folders
    (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`), then on its own PATH, then in `~/.cargo/bin` and
    `~/.local/bin`; never in the agent's PATH or a worktree. `tokenSaverPath` names the binary instead. It takes the
    real path, which must end in `/rtk`, and checks the file: a regular executable owned by root or the runner's
    user, writable only by them, their primary group, wheel or admin, every folder above it the same, and outside
    the work root and the temp folder. It must answer `--version` as rtk and list `proxy` and `gain`. The file is
    checked again before each run. The runner status says `tokenSaver: rtk 0.37.1` or `off` and why.
  - **Rewritten by Yoda's own hook, not the host's.** The per-run settings add one `PreToolUse` hook for `Bash`. The
    hook asks the run's supervisor, which rewrites a command (`git status` → `<pinned rtk> git status`) only when its
    own policy allows the command as written and none of the run's Bash deny rules (`disallowedTools`) matches it.
    Only `git`, `ls`, `find` and `wc` are rewritten: rtk runs them as the same program with the same meaning. The
    owner's hooks stay off, and with the hook on the agent never writes Claude Code's own `.claude/` files. Claude Code allows read-only commands such
    as `git status` without a permission prompt, so a rewrite at the prompt would never see them.
  - **The command underneath is judged.** The supervisor and core unwrap `rtk proxy <cmd>`, and `rtk <cmd>` for
    `git`, `ls`, `find` and `wc` only, and only for the pinned path, or the bare name `rtk` when the run has a pinned
    saver (a private folder first on the agent's
    PATH makes the bare name that binary). Any other rtk is judged by its path, and core sends an unpinned rtk or
    rtk's own commands to a person. Approvals stay bound to the command the agent wrote. git through rtk is
    hardened like any other git in the run (a test runs the real rtk against a planted textconv).
  - **Savings on the timeline.** The run's `code.tool_decisions` entry says how many commands went through rtk and
    the tokens it saved, read from a per-run rtk database. Telemetry, rtk's tee of failed output and its
    `filters.toml` files are off, and the agent's `RTK_*` variables are dropped.
  - A small registry of wrappers (`packages/shared/src/token-savers.ts`) holds rtk only.
- **Why a runner gave a round back.** On a T-HIS round, GitLab answered 500 to `git fetch`, and the task page only
  said "คืนงานแล้ว · MacBook Claude" and "รอรันเนอร์ว่าง".
  - The runner now sends a cause with a give-back it could not work: `git_fetch`, `git_auth`,
    `upstream_http_5xx`, `disk`, `agent_missing` or `other`, a one-line message with secrets and hosts cut out, and
    the time. The category comes from structured fields only: git's own stderr lines of a command that talked to the
    code host (never `remote:` lines or file names), an errno, an agent that did not start. Core redacts the message
    again (hosts, IP addresses, home folders) and keeps it on the run. A git error of the code host is no longer a
    strike; any other git error still is.
  - The task page says it next to "คืนงานแล้ว": "GitLab ตอบ 500 ตอน git fetch · ลองใหม่ใน 2 นาที" (the message in
    a tooltip). The timeline has one entry per cause in a row, with a count, not one per attempt.
  - Core retries after 1, 2, 5, 10, then every 15 minutes (`retry_later` before then). The code host's causes hold
    every runner off; one machine's causes (its access, disk, agent) hold off that runner only, so a healthy runner
    takes the task at once. From the 7th give-back of a streak each one is a strike, so after three more the task
    goes back to people.
  - A cause no retry fixes (the runner's access, its disk, a missing agent) tells the PMs and the one waiting for
    the round (the assignee, or the work item's owner for an AI task), once. After 30 minutes blocked on one cause
    they hear "รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้", once. The notices carry no runner message. Both are marked
    read when a run of the task succeeds.
- **Hardened after a security review of the release.** Every finding has a regression test:
  - **B1:** `rtk grep` runs ripgrep, whose `-L` follows links out of the worktree. grep (and npx, pip, cat, head,
    tail, rg, …) is no longer rewritten or unwrapped; `rtk grep` is judged as rtk itself, a person's call.
  - **M1:** the hook leaves a call any Bash deny rule of the run matches as written, so the operator's
    `disallowedTools` still apply.
  - **M2:** give-back categories from structured fields only, a strike from the 7th give-back of a streak, and the
    notices cleared only by a successful run.
  - **M3:** a machine's own causes back off that runner only.
  - **Lows:** more redaction (hosts after "host", IP addresses, home folders; the stored note too; no message in
    notices), group-writable folders refused, system folders first and `tokenSaverPath`, `.claude/` protected while
    the hook replaces `disableAllHooks`, a pinned path must end in its name, rtk's tee and filter files off, and the
    savings record kept for a kept worktree's follow-up.
- **Hardened after the re-review.** Every finding has a regression test:
  - **R1, and 1.80.0 has the same bypass:** a Claude Code allow rule answers before the supervisor is asked. A code
    run got the runner's git allow rules (`git add`, `commit`, `restore`, `rm`, `mv`, …) and the default
    `allowedTools` git rules even when supervised, so those commands never reached the runner's policy.
    - 1.80.0 as released did the same. Its escalations for `git restore -s`, `git commit --amend`, `add -f`/`rm -f`,
      and `git mv`/`git restore` in a worktree with links out never ran there. Only the git guard (worktree, `.git`,
      `--output`) held.
    - 1.81.0 also let `git mv` put a file into `.claude/` while the token saver's hook is on.
    - Now a supervised code run gets no allow rule that lets a git command through (`Bash`, `Bash(*)` and `Bash(git…)`
      are dropped). Every git call goes to the supervisor. A real Claude Code test checks that `git mv a.txt
      .claude/a.md` reaches the supervisor and is escalated.
  - **M1 (rest):** the supervisor matches the run's Bash deny rules on each command with its wrappers off, so `rtk git
    commit`, `rtk proxy git commit` and `command git commit` are denied when `Bash(git commit:*)` is. It does this on
    every supervised run, with or without the token saver. `command git commit` had passed since 1.80.0.
  - **L1:** hosts of any suffix (`Failed to connect to <name> port 443`, a name with a port, any name of three or more
    parts that is not a file name), `To`/`From <remote>` lines, and scp-style remotes with no user are redacted.
  - **L2:** a shared primary group, such as macOS's `staff`, is never trusted. Trusted groups are root's, admin on
    macOS, and the user's own primary group only when `/etc/group` shows it is private to that user.
  - **L3:** the file tools' deny rules cover all 64 case spellings of `.claude`. The supervisor compares
    case-insensitively, and with R1 fixed it now sees every git call.
  - **R2:** one runner's own cause (access, disk, agent) never strikes the task. After six give-backs, that runner
    waits an hour between tries, and other runners are not held. Code-host causes still strike from the 7th.
- **Hardened after the second re-review.** No blocking or medium findings. Each fix has a regression test:
  - **T1:** a supervised run also drops allow rules that start with a wrapper or something that could hide git. That
    covers `Bash(rtk git:*)`, `Bash(rtk:*)`, `Bash(command:*)`, `Bash(env git:*)`, a variable assignment, an escaped,
    quoted or patterned first word, and git by path. Build rules such as `Bash(./mvnw:*)` stay.
  - **T2:** deny rules also match git with its global options removed. With `Bash(git rm:*)` denied, `git --no-pager
    rm` and `git -P rm` are denied too. This was possible since 1.80.
  - **L1:** one-word host names before a path (`gitlab-01:grp/r`), before a port, and in `by peer (…)` are redacted.
  - **Commit messages:** the commit deny rules match only `-F`, `-t`, `--file` and `--template` right after `commit`.
    So `git commit -m 'add -F support'` is no longer refused. The git guard and the supervisor still refuse those
    options wherever they appear.

## 1.80.0 — 2026-12-13

**Runner coding rounds that work: isolated agents, supervised approvals, per-stack checks, every repository in a
later round.** One migration (`0094_tool_approvals`: two new tables). Upgrade core, the portal and runners. A
runner older than 1.80 keeps working as before: it does not ask core for approvals. Design:
[runner supervised approvals](docs/design/runner-supervised-approvals.md).

- **The agent runs with Yoda's settings, not its owner's.** A runner started Claude Code as its owner's user, so it
  loaded the owner's `~/.claude` settings, hooks (RTK rewrote `git status` into `rtk git status`) and plugins. None of
  the runner's tool rules then matched, and a headless round stalled on permission prompts. Runs now start with
  `--setting-sources ""` and a per-run settings file. That file keeps only the owner's sign-in and model settings and
  turns all hooks off. Runner config `agentSettings` (`"isolated"`, default, or `"user"` for the old behaviour).
- **Git and reading in the worktree need no approval.** The runner's own policy allows these, in their known shapes,
  with every path inside the run's folders: `git status`, `log`, `diff`, `show`, `add`, `commit`, `restore`, `rm`, `mv`, listing
  branches, reading commands (`ls`, `find`, `grep`, `cat`, …) and `yoda-check`. It refuses `push`, remote and config
  changes, `--force`, deleting or moving branches, git by absolute path, and any path outside the worktree. The git
  guard refuses the same `git branch` options. `rtk`, `rtk proxy` and `command` prefixes are judged by what they run.
- **Supervised approvals.** What the runner's policy does not decide goes to core
  (`request_tool_approval`, runner only):
  - a standing approval of the project for that exact command;
  - otherwise Yoda's AI, against a written policy (it may approve low risk only, or refuse with a note for the
    agent);
  - otherwise a person on the task page: **อนุมัติครั้งนี้** (*Approve once*), **อนุมัติถาวรในโครงการนี้**
    (*Always for this project*) or **ไม่อนุมัติ** (*Refuse*).

  The network, the machine, containers, secrets, installs, publishing and shell one-liners always go to a person,
  and are approved one at a time only. The PMs, the item's lead and the run's owner are notified. The agent waits up
  to `approvalWaitMinutes` (runner config, default 30, never past its own time limit), then goes on without it. Each
  answer is bound to the exact command, folder and run (`sha256`), and the runner checks that binding before running
  anything. Every decision is on the task's timeline (`code.tool_approval_requested` / `_decided`, the runner's own
  counts in `code.tool_decisions`, `project.command_allowed` / `_revoked`). Runner config `supervise` (default on).
- **Hardened after a security review of the release.** Before release, a review found ways past the policy above.
  Each is now closed and has a regression test:
  - **Exact command shapes only.** The runner allows a reading command only in a shape it fully reads: known
    options, values of the right kind (attached short values included), and a bounded number of operands. An unknown
    option goes to supervision. Options that run a program or write a file (`rg --pre` / `--hostname-bin` / `-z`,
    `sort -o`, `grep -f`, `find -exec`) and options that follow links out (`-L`, `-R`, `--follow`) are refused.
    `cd`, redirects to a file and programs named by a path (`./x`) go to supervision. `jq`, `xxd`, `tree` and `awk`
    are no longer on the list.
  - **The shell reader refuses what it cannot model.** It refuses `$'…'`, `$"…"`, brace expansion, unquoted globs,
    zsh glob qualifiers and `=cmd`, a `~` expansion, `!` and control characters (`\r` included). The agent's
    commands run in bash (`SHELL`, `CLAUDE_CODE_SHELL`), and Claude Code returns to the worktree after each one
    (`CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`).
  - **Every path is pinned inside the run's folders.** Links are resolved and `..` is taken after them. A path that
    does not exist yet is judged the same way. The `Glob` tool's pattern and `Grep`'s glob are checked too. File
    tools never write under `.git`.
  - **git reads only the run's own repository.** A code run's git guard pins `GIT_DIR`, `GIT_WORK_TREE` and a
    ceiling, and refuses `-C`, `--git-dir` and `--work-tree`. Every git the agent runs gets hardened settings:
    no hooks, fsmonitor, pager, editor, credential helper, ssh or gpg program, and `safe.bareRepository=explicit`.
    It also gets `--no-ext-diff --no-textconv`, no system config, and a global config that holds only the owner's
    name and e-mail. `--output`, `--ext-diff` and `--textconv` are refused on every subcommand. Before this, a bare
    repository planted in the worktree could run a textconv program on the host.
  - **The AI approves less.** It never approves anything that runs the worktree's code, and these always go to a
    person: build tools, test runners, compilers, linters, formatters, interpreters with a file, `make`, npm
    scripts, `./x`, `chmod`, `sed`, `awk`, `xargs`, `ln`, `cd`, and redirects outside the worktree or into `.git`.
    The agent's own description of a call is no longer given to the AI. Core recomputes the normalized command
    itself instead of trusting the runner's.
  - **"Always for this project" is narrower.** Only a PM or an admin can grant it, the same people who can revoke
    it. It covers one repository only and never a hard risk: a call that runs the worktree's code, or one that
    names a place outside the worktree. A runner's owner or the item's lead approves once.
  - **Re-review fixes.**
    - Only a bare `rtk` (the owner's, on the PATH) is taken as a wrapper. `./rtk` or `sub/rtk` is the worktree's
      own program and is judged by its path, in the runner and in core.
    - No heredoc is read as text, the commit one included, so every heredoc goes to supervision. Commits use
      `git commit -m … -m …`. Bash versions end a heredoc differently: bash 4 and 5 differ from the reader on a
      delimiter line with spaces, and macOS's bash 3.2 ends `$( )` at the first `)` in the body. Either could hide
      a command. A CI step shows both payloads running in a real bash 3.2.
    - Core sends any operand naming a place by an absolute path, `~` or `..`, or inside `.git`, to a person
      (`cp x /Users/…`, `dd of=/…`, `tee ../../x`). This includes the value of an attached short option
      (`cp -t/abs`, `tar -C/abs`, `unzip -d/abs`). Archive tools (`tar`, `unzip`, `cpio`, `7z`, `jar`, `rsync`,
      decompressing to stdout) always go to a person, since an archive's entries can point anywhere.
    - `.git` is matched in any case (`.GIT`), in the file tools' rules and the supervisor.
    - When the run starts, the supervisor looks for links in the worktree that point out of the run's folders. If
      any exist, git commands that move or restore files are refused, so a read checked against a plain file
      cannot follow a link put in its place by a parallel call. `git restore --source` always goes to supervision.
      A walk that is cut off before its end (a very large worktree) counts as if such a link were there.
    - The agent's PATH keeps only absolute folders outside the run's folders. Relative and empty entries are
      dropped, so a bare `cat` or `rtk` never finds a program the agent wrote. Both sides are compared by their
      real paths, links followed, even for a folder that does not exist yet (`/var` and `/private/var` on macOS).
    - More extractors go to a person (`unar`, `lzma -d`, `bsdcpio`, `dpkg-deb -x`, `rpm2cpio`, `cabextract`,
      `hdiutil`, …), and the list fails closed: a name that looks like an archiver (`*zip`, `*rar`, `*tar`,
      `*extract*`, `*unpack*`, …) counts as one. A compressor goes to a person when it decompresses.
    - The runner tells core which words of an escalated command go through a link out of the run's folders
      (`mv x out/evil`, where `out` points outside). Core cannot see links, so such a call goes to a person and can
      never become a standing approval.
  - **Smaller fixes.**
    - The settings `env` is an explicit allowlist of sign-in, model and proxy variables. `BASH_ENV` and
      `CLAUDE_CODE_SHELL_PREFIX` are dropped from both the settings and the agent's environment.
    - A call without an id gets a fresh approval key.
    - The purpose, the AI's reason and the notification are redacted. Redaction now also covers credential
      headers (`X-Api-Key`, `Private-Token`, `Cookie`).
    - The default check image is never pulled by tag: the default always means a digest-pinned image.
    - An engine's error line masks `Authorization` headers and URL user info.
    - It is verified that the agent loads no CLAUDE.md, agents, skills or commands, the repository's or the
      machine's (an opt-in e2e test, `YODA_E2E_CLAUDE=1`).
- **Checks use an image that fits the repository, and say why they failed.** Maven or Gradle gets a JDK image
  (`eclipse-temurin:21-jdk`), Node `node:22-bookworm` (by digest, the default too), and Go, Rust and Python their own. All are pinned by digest.
  The runner pulls the image before offering `yoda-check` (runner config `pullCheckImage`, default on). On a missing Docker credential helper (Docker Desktop's
  `credsStore` outside a login shell), it retries anonymously, since the images are public. A failed check now prints
  the real cause: helper missing, engine not running, image not found, timeout, out of memory, command missing in the
  image. It also says whether the fault is the runner's setup or the code. Before, all of these read "exit 127".
- **A later round works every repository, in order.** When a send-back or failed check opened a new code task after
  every planned repository had its merge request, the round worked only the first repository and completed. Now each
  run of the round works the next repository in plan order, pushing to its merge request's branch or changing nothing
  if the feedback does not concern it. The next repository's run waits until the earlier merge request is green and
  starts by itself once it is. An attempt reopened only for repositories added to the plan later does not revisit
  the others.

## 1.79.2 — 2026-12-13

**The order of work across repositories reads the head pipeline.** One migration (`0093_mr_pipeline_sha`: three
nullable columns on `merge_requests`). Upgrade core and the portal together. Runners are unchanged.

- **A pipeline Yoda never read is never "ready".** 1.79.0 counted a merge request whose pipeline it had never recorded
  (`none`) as having no CI once 10 minutes had passed. On a live item, a backend merge request with three red
  pipelines (`maven_test`), all from before the server ran 1.79, read **พร้อม** (ready). The web UI's work, planned
  after it, did not wait. Readiness now trusts only a pipeline state read for the merge request's current head
  (`pipeline_sha`). Without one, the repository is **กำลังตรวจสอบสถานะ pipeline** (`pipeline_checking`, checking the
  pipeline) and the work after it waits. A push makes the earlier pipeline unknown again. "No pipeline" counts as no CI
  only when the host says so twice, at least the grace period apart.
- **Core asks the host.** The merge request health check (`code-mr-health`) now also reads the head pipeline: GitLab's
  `head_pipeline`, or GitHub's checks when they are not known for the head. A new sweep (`code-mr-pipeline-sweep`,
  every 10 minutes) reads again every open merge request of a work item whose head pipeline is not known, still
  pending or running, or read as "none" only once. A change in readiness re-checks the work that waits. A GitLab
  pipeline webhook records the commit it is for. A pipeline of another commit than the known head (an older push
  finishing late) queues a health check.
- **A webhook never makes a merge request ready.** A branch pipeline matched to the merge request by its branch, or
  a late or rerun pipeline, can report success while the merge request's own head pipeline failed. A success from a
  webhook is now recorded as not known for any commit ("checking") until the host's head pipeline confirms it, and
  every pipeline webhook of an open merge request asks the host. A failure or a running pipeline from a webhook only
  ever holds work back, and is recorded for its commit.
- **The health check writes only what is current.** It takes the head the host reports (a stored head that a missed
  webhook left behind no longer keeps an item "checking" forever). It writes the head and pipeline only when no
  webhook changed the head or recorded a pipeline state after its read began.
- **An import records its pipeline like every other read.** Importing a branch's merge request records the pipeline
  it read with the head it was read for. GitLab leaves out the head pipeline when the token cannot read pipelines:
  that is now unknown ("checking"), not "no pipeline", which an older read's timestamps could have turned ready.
- **The pipeline sweep is bounded.** It queues at most 200 merge requests a run, least recently checked first. One the
  host keeps not answering backs off: every 10 minutes for an hour after its last event, then hourly for a day, then
  every 6 hours, also for the second "no pipeline" read. The health check logs that the host did not report the head
  pipeline, and compares the times it writes on the database's clock.
- **A phase waits for its previous phase's first pipeline.** A done phase whose head was read as "no pipeline" only
  once (just after a push, before its pipeline exists) now holds the next phase until the second read, a grace period
  later.
- **Existing merge requests are backfilled.** Core runs the pipeline sweep once at start, so open merge requests of
  work items whose head pipeline it has not read get their real state within minutes of the upgrade.
- **The merge request badge shows the pipeline.** In the repository panel (**งานแยกตาม repository**), each open merge
  request shows its head pipeline (passed, failed, running, no pipeline) or **กำลังตรวจสอบ pipeline** (checking the
  pipeline) while core reads it. Before, it showed only **เปิดอยู่** (open) when no pipeline was recorded.

## 1.79.1 — 2026-12-12

**The 1.79.0 review lows.** Fixes from the final review of 1.79.0 and the security review of this release. One
migration (`0092_proceed_heads`: one nullable column on `work_item_repos`). Upgrade core, the portal and the runners
together: a "go on" from an older portal is refused (400) until the portal is upgraded.

- **A "go on" for a repository with more than one open merge request.** On a phased item, a repository can have an
  open merge request on the item and another on a phase. **ให้ทำต่อ** (go on) was checked against the worst of them,
  while the card named the one its phase waits for, so it was refused (409) every time. The card now sends back every
  open merge request of that repository with the head it showed (`open` on `POST .../proceed`). It is taken only when
  that is exactly what is open now, each at that head, and it holds while none of them changes. A push to any of them,
  a new one or a merged one, between the PM looking and clicking or afterwards, needs a new decision
  (`proceed_heads`).
- **The default branch, read once at the remote's commit.** A code run read the dev profile, the codegen and build
  rules and the checks from the clone's `origin/<default>`, a local ref an earlier run could have moved; only the
  dependency fetch used the commit the remote reports. The runner now asks the remote once (`git ls-remote`) and
  reads all of them at that commit, fetching it when the clone does not have it. When the remote cannot be asked, or
  the commit cannot be fetched, nothing is taken from the default branch for that run: the dev profile comes from the
  project's settings only (also for the runner's checks after the run), the agent gets no build commands, no codegen
  and no `yoda-check`, and the runner logs why (credentials and the runner token taken out).
- **The checks' cleanup finds only what the tool started.** Each `yoda-check` step now runs under a keeper, the leader
  of the step's process group, whose command line carries a marker the runner made for the run. The keeper stays while
  anything of its group still runs, so the run's cleanup finds and ends what a killed tool left, also after the step
  itself ended. The cleanup no longer reads a list of process groups from the run folder, where the agent could write
  any process's id: only a group led by a keeper with this run's marker is ended, never another run's or the
  operator's processes. The keeper is not executable and `yoda-check` still takes a check name only. A limit on a
  runner whose checks run on its machine (`verifySandbox: "none"`): the agent's code runs as the runner's user, so it
  can leave the group (`setsid`) or kill its keeper and escape the sweep; only the container mode (the default)
  contains it.
- **A stop just before the agent starts.** A runner stopping during a code run's setup (the remote's default branch,
  the checks) now gives the run back (`runner_stopped`) before it starts the agent, not after.

## 1.79.0 — 2026-12-12

**Repository order and the merge request watch.** Work across repositories now keeps its order for real: a later
repository's work starts only when the earlier ones it depends on are ready. Failed pipelines go back to the AI a
bounded number of times, then a person is asked. The coding agent writes real commits and can run the project's
build and tests. Design: [docs/design/repo-order-and-mr-watch.md](docs/design/repo-order-and-mr-watch.md). It takes
ideas from Orca (MIT), not code. One migration (`0091_repo_order`: four nullable columns on `work_item_repos`).
Upgrade core and the runners; an older runner still works, but without `yoda-check` or the new commit rules.

- **Readiness and dependencies.** A planned repository is *ready* when its merge request is open, is not a draft, has
  no conflict and its pipeline passed, or when it is merged. If no pipeline starts within 10 minutes, it counts as
  ready. By default a repository waits for every planned one before it. The AI's plan may narrow that to some of them.
  Only a person (`after` on `PUT /work-items/:id/repos/:repoId/scope`) may make it parallel (`[]`), and an order
  that waits in a circle is refused (the AI's is dropped and recorded). Runners are not
  offered the waiting work (a claim gets `repos_waiting`). A phase whose dependency's merge request is not ready waits
  as **upstream** (รอ merge request ของเฟสก่อนหน้าพร้อม).
- **What it waits for, shown.** The card **งานแยกตาม repository** shows each merge request's readiness, what each
  repository waits for (or that it may run in parallel), and why the next repository waits (pipeline failed,
  conflict, running, ...). The history records it once per cause. A pipeline result or a conflict change re-checks
  the item at once.
- **A PM lets work go on.** **ให้ทำต่อ** (go on), with a reason, lets the work after a repository start although
  that repository is not ready (`POST`/`DELETE /work-items/:id/repos/:repoId/proceed`; PM, stream lead or admin).
  The card shows who did it and why, and it can be undone. It holds only for the merge request and head commit it was
  given for, so a new push needs a new decision.
- **Bounded fixes, then a person.** When a pipeline fails on a repository that others wait for, the held code task
  goes back to the AI to fix that merge request's branch only. Automatic fixes are now capped at **2 per merge
  request** (the cap of 2 per item per day still applies). After that the PM is notified (`code.mr_needs_person`) and
  the card says a person must look. A merge request conflict always goes to the PM and is never fixed by the AI alone.
  The failed jobs' log tails reach the AI fenced as untrusted data, cleaned of escapes and control characters, and
  capped.
- **Real commits.** The coding agent commits each logical change itself, with a Conventional Commits message and a
  `Refs:` line for the issue. The prompt names the forms Claude Code allows (`git commit -m ... -m ...`, no heredoc
  or `$(...)`). The runner's leftover commit stays as a fallback, with a message built from the changed files
  (`docs: add left.txt` plus the file list) instead of "uncommitted changes".
- **`yoda-check`: build and tests for the agent.** The runner puts a per-run `yoda-check` on the agent's PATH
  (`list`, `install`, `typecheck`, `lint`, `test`, `all`). The commands are fixed from the dev profile, or from the
  default branch's build files (`./mvnw`, Gradle, the package manager, Go, Cargo, Python, make), never from the
  agent's branch. They run where the runner's checks run: in the sandbox container with **no network**, a JDK image
  for Maven or Gradle (toolchain images pinned by digest), and a run-scoped home for the dependency cache.
  `install` first fetches the dependencies of the **default branch's** build files in a container of their own, with
  lifecycle scripts off, no worktree or git directory mounted, the commit the remote reports, and a home of its own
  that no agent container mounts (copied one way into the agent's). That container has the network only when the
  runner's checks have it at install. Failed, timed-out or stopped checks have their containers and processes
  removed, and the run's end removes anything left. On the machine they run only where `"verifySandbox": "none"` and
  the admin switch already allow it, and without the `verifyEnv` pass-throughs. `"codeBuildTools": "off"` turns it
  off. The run's result says which checks the agent ran.

## 1.78.0 — 2026-12-12

**Yoda Tester: check for updates.** The browser still updates the extension from the Chrome Web Store (or Edge
Add-ons, or your update URL) every few hours; now a tester can ask for it now. Yoda Tester only: no migration, no
change to core, the portal or runners.

- **Version and "Check for updates"** (ตรวจสอบอัปเดต) in a new menu (⋮) in the popup's header: the installed
  version, then a check through `chrome.runtime.requestUpdateCheck()`. The popup says what came back: up to date, a
  new version is available, checked too often (the browser throttles repeated checks: wait a few minutes), or the
  check failed (try later).
- **Reload and install**, offered when a new version is available: it reloads the extension
  (`chrome.runtime.reload()`), which installs the update. It waits while a clip records, the replay buffer is on, a
  capture is under way, or a report is being sent or saved in the browser. Every open report editor writes what is
  typed to its draft first, and the editors open again after the reload. From that question until the reload (or
  ten seconds, if none comes) Send, Save and the saved-report page's send, share and GitLab buttons wait, so nothing
  starts that the reload would cut off or repeat; a Send clicked just before the question counts as sending at once.
- **Unpacked copies** (loaded with developer mode) never update themselves: the check says updates come from the
  Chrome Web Store. A store install, a policy force-install and a self-hosted CRX (IT guide B and C) are checked
  (`chrome.management.getSelf`, no new permission).
- **Icons:** checked; they are full-bleed (no white padding) and already fill the toolbar slot, so they are
  unchanged.

## 1.77.0 — 2026-12-12

**Assessment, exams and results (บุคลากรและสมรรถนะ), phase 5, the last, of staff and competency**, as approved in
[the proposal](docs/design/staff-management-proposal.md) (§6.4, §7.1, §11 phase 5, §12, D10, D12, D13, D14). Needs
the staff directory on and a cycle with a rubric version, a certification policy and a timeline. Migration
`0090_staff_assessment`. Runners: no update needed. Every rule (rubric bands, exam weights, pass totals, policy
dates, step-down, mandatory sitting) is data per cycle: see the admin guide for what to enter before the first
cycle. No AI scores anyone and nobody takes an exam in Yoda.

- **Submission**: *Submit my portfolio* freezes a snapshot (hash and evidence) that every reviewer reads; withdraw
  until the supervisor decides. A daily job submits what is still open after the last day, as it stands, at 00:20
  Bangkok time; a withdrawn application is left alone.
- **พิจารณาใบสมัคร** (reviews): supervisors approve or return (with a reason; the portfolio reopens until the
  supervisor review closes, else 14 days); the committee, scoped by its track groups, reads the snapshot and the
  **scorer**, enters manual scores with reasons, and passes or fails the documents (with a reason when it differs
  from the scorer); HR readers read all. Committee and HR reads are recorded.
- **Deterministic scorer** with exact fractions: one document counts once per criterion, missing criteria stay in
  the denominator, nothing is rounded across a threshold (fixture tests of §12).
- **การสอบ** (exams): exam groups per track group and mode, versioned rules (components, weights totalling 100,
  optional minimums, pass totals per level), sessions and candidates, set by HR admins; the committee enters draft
  scores (never shown outside the committee's and HR admins' endpoints) and finalizes them, or marks absence.
- **ผลการประเมิน** (results): publication citing the committee meeting that approved it; results never change, and
  a correction is a new publication with a reason. A pass creates a certification another HR admin verifies
  (four-eyes, `created_by` the publisher). **Rollover** to the next cycle: certify, carry forward, keep or step
  down a level, and the mandatory list, by the policy.
- **รายงานสมรรถนะ** (skill reports): the skill dashboard (cells under five hidden except from HR admins) and the
  **compensation eligibility list** with no amounts (D14), its openings and CSV exports recorded.
- **Dual roles**: nobody reviews, scores, examines, publishes, corrects or rolls over their own application (403
  `own_application`). **Committee grants** take a track group; a person may hold several. The committee reads an
  application only after the supervisor approved it; the person and the supervisor see *in review* until the result
  is published. Committee reads are recorded even when the reader is also the supervisor, whose committee steps are
  flagged. The eligibility list shows whether each certification is verified; a correction that changes an outcome
  notifies the other HR admins; the cited meeting belongs to the cycle. Scores and rule values with more than two
  decimals are refused, not rounded. The migration checks existing HR grants before adding the scope check.
- **File reading, from the 1.76.0 review**: each person has at most one file waiting to be read (another gets 429
  `extraction_busy`), a share of the queue is kept for runner and AI task files, and a full queue refuses an upload
  with 503 and `Retry-After` instead of storing the file as unreadable. The reader's memory limit comes from the
  container's cgroup limit (at least 1.5 GB for the full limits; operations §8j), and it runs with the Node
  permission model, reading only the installed packages.

## 1.76.0 — 2026-12-12

**Portfolios and evidence (บุคลากรและสมรรถนะ), phase 4 of staff and competency**, as approved in
[the proposal](docs/design/staff-management-proposal.md) (§6.4, §11 phase 4, D10, D12, D17). Needs the staff
directory on, a cycle with an approved rubric version and a *portfolio* phase. Migration `0089_staff_portfolio`.
Runners: no update needed.

- **แฟ้มผลงานของฉัน** (my portfolio): open one for the cycle with the level your supervisor's approved plan expects
  (or your goal); a countdown to the cut-off; after it nothing changes. Choosing another track or level closes the
  portfolio (kept) and opens a new one.
- **Evidence**: files (PDF, Word, text, Markdown, PNG, JPEG; kept apart from project files) and your own Yoda work
  (done work items, merged merge requests of them, confirmed knowledge and decisions), linked to the rubric's
  criteria and the plan's skills. Text is extracted page by page. Removing keeps the record.
- **Coverage checklist and gaps**: from the cycle's rubric version (criteria at the required level, `minEvidence`
  per criterion, the threshold per competency), with a plain summary of what is missing. A checklist, not a score.
  **Stale evidence** (older than the policy's new `evidenceMaxAgeMonths` before the cut-off, or past its own date) is
  shown and not counted.
- **AI evidence reading**, on request: HR AI's self-hosted model reads a document with the name and employee ID
  taken out and suggests criteria or skills with a page and a quote; the person confirms each link. The answer is
  checked against a schema and against the document (pages, quotes, keys sent); text written like instructions to
  an AI is treated as data and flagged. No scores. A file, the portfolio or a "do not send to AI" project keeps
  evidence away from the AI.
- **แฟ้มผลงานของทีม** (team portfolios): supervisors read their team's today, directory readers everyone's
  (recorded in each person's access history).
- **Retention**: a daily job removes leavers' evidence files, texts and readings after a set number of fiscal years
  (default 2; directory admins set it), only on a leaving date recorded in the directory 30 days before and after
  telling the directory admins 14 days ahead; links and the access history stay.
- **Safer file reading**: PDFs and Word files (evidence, project attachments and chat files) are parsed in a separate
  process with an OS memory limit and a time limit, a few at a time, so a file built to unpack to gigabytes ends that
  process, not the server; bytes that are not their type and Word zip bombs (checked by unpacking, not by the sizes
  the file claims) are refused; evidence, attachment and template uploads are rate-limited per person. Yoda work
  shows its project and the AI's reading only to readers who can see the project (others see the title and counts),
  and a merged MR counts as the person's only when they wrote it (when the code host said who did).
- **Certification re-verification** is now refused for the admin who first verified the certification too, not only
  for who recorded it. The admin guide and operations §8i note that with only two directory admins a third (the HR
  head, say) is needed for the admins' own certifications.

## 1.75.0 — 2026-12-11

**Planning, IDPs and certification (บุคลากรและสมรรถนะ), phase 3 of staff and competency**, as approved in
[the proposal](docs/design/staff-management-proposal.md) (§6.3, §11 phase 3, D19). Needs the staff directory on and
the phase 2 catalogue. Migration `0088_staff_planning`. Runners: no update needed.

- **Team plans** (บุคลากร → ทีมของฉัน → แผนทีม): in a cycle's *supervisor planning* window, a supervisor sets each
  person's expected track and level, chooses approved skills for every competency the expected levels need under
  the cycle's rubric (at least two each; directory admins set the minimum), and keeps a basket of further skills. A
  complete plan is submitted; a directory admin approves it (it locks), returns it with a reason, resets an approved
  plan to draft, or reopens one person. Every expectation is a new version; nothing is overwritten.
- **IDPs**: one per person and cycle, bound to the expectation version. *Draft with AI* writes a proposal through HR
  AI (self-hosted models only, as in 1.74.0; no names or IDs sent); it never replaces the supervisor's text, and an
  answer for an older expectation version is dropped. People read the supervisor's text, never the AI draft, once
  the plan is approved, and can comment on it.
- **สมรรถนะของฉัน** (my competency): my certification status, the level expected of me with the chosen skills, my
  IDP, my own goal (mine alone; my supervisor reads it when planning), and my certification and exam history. The
  goal, expectations, IDPs and certifications are in *Export my data*.
- **Certification status** is derived, never typed in: from the certifications and the policy (validity in fiscal
  years per level, renewal after a major rubric update). Directory admins record exam results and maintained
  levels; each starts unverified and counts once another directory admin verifies it (never about oneself; a
  Yoda's only directory admin, with no other in the last 30 days, may verify their own entry with a reason, marked).
  Nobody links their own staff record; a certification recorded or verified by the person its record is linked to
  shows *needs re-verification* and counts once another directory admin verifies it again.
  Certification facts never change (database triggers).
- **แผนทีม for HR readers** (บุคลากร → แผนทีม): every supervisor's plan for a cycle and how far it got. Opening one is
  recorded in each member's access history.
- **Cut-over import** (D19, directory admins): a `yoda-staff-bundle` JSON file of plans, expectations, IDPs,
  certifications and exam history from the former system, after the staff CSV and the catalogue. Checked first,
  written all or nothing and only with no error; what Yoda already holds is never overwritten (reported as kept).
  Imported certifications wait for verification by someone other than the importer, and an imported approved plan
  must be complete. Every imported item is recorded in the access history.

## 1.74.0 — 2026-12-11

**Competencies, skills and assessment cycles (บุคลากรและสมรรถนะ), phase 2 of staff and competency**, as approved in
[the proposal](docs/design/staff-management-proposal.md) (decisions D1–D20, §11 phase 2). Needs the staff directory
on. Migration `0087_staff_catalogue`. Runners: no update needed.

- **The competency catalogue** (บุคลากร → สมรรถนะและสายงาน): competencies, career tracks, versioned rubrics (track
  requirements, criteria, pass thresholds) and versioned certification policies. Directory admins keep it; everyone
  in the directory reads the approved parts. **JSON import and export**: the whole file is checked first and written
  all or nothing, and a retried import writes once. The content is each organisation's own (D11); Yoda ships none.
  An approved rubric version never changes, enforced by database triggers.
- **One skill registry** (บุคลากร → ทะเบียนทักษะ): codes, kind, linked competencies with a reason, four levels with
  evidence examples. Every change is a new revision that someone approves; nobody approves their own draft except a
  directory admin. Supervisors add, revise and approve during the cycle's *skill revision* phase; directory admins
  any time, and they retire skills and merge duplicates (earlier names stay searchable). Similar skills are listed
  before a new one is saved (trigram search). Staff see approved skills only. Revisions and decisions are
  append-only.
- **Assessment cycles** (บุคลากร → รอบประเมิน): a cycle names its fiscal years, policy version and rubric version.
  Publishing its **timeline** (ten phases, each a date range) publishes the cycle. A later change needs a reason, and
  every publish is kept. Cycles move draft → published → running → closed → archived; reopening needs a reason.
- **Frozen skill sets**: once per cycle, the current revision of every approved skill is frozen and compared with
  the previous cycle's set (new, updated, unchanged, retired or merged).
- **Calendar and reminders**: the phase dates appear on the personal calendar. A daily job sends a reminder when a
  phase opens, three days before it closes and on its last day, to the people the phase concerns.
- **HR AI** (D7), off by default and set by a Yoda administrator: draft a skill's details from its name, and compare
  a new skill with similar ones. Self-hosted models only unless the administrator chooses the department's draft
  model, which notifies the directory admins. Only skill and competency texts are sent, never names, employee IDs
  or units. Each AI draft is recorded, and a saved skill names the draft it came from. A model counts as self-hosted
  only when its address is local, private or on the administrator's allow-list, and it is not an Ollama cloud model.
  The card shows the draft model's host, and a change of draft model or of the allow-list while HR AI is on is
  recorded and sent to the directory admins. HR AI calls refuse redirects. AI drafts and duplicate checks are
  rate-limited per person.
- Only the author or a directory admin cancels a skill draft; a directory admin can reopen a cancelled one. A
  directory admin approving their own draft is allowed, and the history marks it. Merging a skill keeps only its
  approved title as an alias.
- HR cycle dates are left out of the calendar AI tool and out of calendar feeds unless the person opts in on a
  personal feed. People marked *left* no longer see them.
- Every write is recorded in the access history, catalogue imports item by item. The append-only tables also refuse
  `TRUNCATE`.

## 1.73.0 — 2026-12-11

**Staff directory (บุคลากร), phase 1 of staff and competency**, as approved in
[the proposal](docs/design/staff-management-proposal.md) (decisions D1–D20, §11 phase 1). **Off by default.**
Migration `0086_staff_directory` (`org_units`, `staff_profiles`, `reporting_lines`, `hr_grants`, `hr_audit`, and the
module switch on the department settings). Runners: no update needed.

- **HR roles, apart from admin** (D4): *directory admin* (`hr_admin`) and *directory reader* (`hr_viewer`), granted
  in **System → People → HR roles** with a reason. Directory admins grant and revoke roles, never to themselves.
  A Yoda administrator can only name the first directory admin while none exists, themselves included. Apart from
  that they keep the module switch and see no HR data, not even the role list. Every grant and revoke is sent as a
  notification to the directory admins, and naming the first one to the other Yoda administrators. The last
  directory admin can be neither revoked nor marked *left*. Marking someone *left* revokes their roles.
- **The directory** in **Admin → บุคลากร**, now with tabs: employee ID, name, position, unit, direct supervisor and
  HR roles per person; directory readers who are not Yoda administrators reach it from the บุคลากร menu. Directory
  admins add and edit records (a stale edit is refused), set the supervisor *from a date* (the current line ends the
  day before; a line entered by mistake is revoked with a reason, never deleted), mark people as left (their lines end
  that day), keep units, and enrol signed-in staff who have no record yet (D18).
- **CSV import and export.** Export writes the same columns the import reads, with spreadsheet formulas made
  harmless. The import checks the whole file first (every row's changes and errors, reporting-line overlaps and
  loops included), then writes all or nothing. A retried apply writes once, but only for the same person and the
  same file. New units come from the file; `username` links a record to a person.
- **Linking by employee ID** (D6): an `employee_id` claim in the sign-in token links the person to the record with that
  ID, never by name or email. Such a link is marked in the directory and sent to the directory admins as a
  notification. A record with direct reports waits for a directory admin to approve the link. The built-in Keycloak
  gets the claim mapper and the user-profile attribute by itself, kept admin-edit only. It also warns when users can
  edit undeclared attributes. The operations guide shows how to fill the attribute from AD with an LDAP attribute
  mapper. With your own Keycloak, users must never be able to edit the attribute (install guide).
- **ข้อมูลของฉัน** (my record), for every staff member: the record, read-only, the supervisor history, *who accessed my
  data*, **download my data** (a JSON file) and print. Not enrolled: the page says so and names the directory admins.
- **ทีมของฉัน** (my team), for supervisors: their direct reports today, read-only, with a CSV export. A line that
  ended, starts later or was revoked gives no access.
- **Access history** (PDPA): every change is recorded, and so is every list view, record view and export of
  another person's data. That covers reading the history itself, the role list and an import check. A list view is
  one entry naming every record shown. Directory admins read it all. Each person reads the entries about their
  account, and the entries about their record from the time it was linked to them. A database trigger keeps it
  append-only (the database owner can still disable it; see the operations guide). Requesters, and staff with neither a record
  nor an HR role, get "not found" from the HR data. Timesheets are never read by the module.

## 1.72.0 — 2026-12-11

**Project bots (บอทโครงการ): a dedicated assistant per project**, on the web, in LINE and Telegram groups, and
optionally on the project's own LINE Official Account or Telegram bot. Migration `0085_project_bots`
(`project_bots`, `project_bot_groups`, `project_bot_bind_codes`, `project_bot_links`, a conversation's bot project,
and chat batches keyed per route). Runners: no update needed.

- **Project → บอทโครงการ** (the project's PM or an admin): switch the bot on, give it a display name (empty: the
  project's name), an avatar (PNG, JPEG or WebP up to 256 KB, checked by its content) and a greeting, and choose its
  channels: the web, LINE groups through the Yoda account, the project's own LINE OA, Telegram groups through the
  Yoda bot, the project's own Telegram bot. Every change, binding and unbinding is on the project's timeline and in
  the change log.
- **The bot works only in its project.** It acts as the person who writes, with their own rights, never more; only
  the project's members (and admins) get answers. The project's AI rules hold: *do not send to AI*, its AI budget,
  web search policy and confidential items. It has no project detection or switching; asked about another project,
  it points to that project's bot or the main Yoda assistant. Requests, tasks, meetings, the timesheet, the calendar,
  knowledge and runners all work scoped to the project; its timesheet and meeting tools are held to the project in
  code (other projects' rows, meetings and people are refused and never read).
- **In a group the bot answers for everyone there:** no tools, no project details, staff names or confidential
  items, nobody's timesheet, calendar or tasks, nothing proposed in anyone's name, and only the group's own question
  as history: a person's group questions have their own conversation per group, never mixed with their private chat
  with the bot (which the group never sees).
- **Web:** **Chat with …** on the project page, and a **Project bots** section at the top of the chat list. One
  conversation per person and bot; **Start over** (or `/new` in LINE / Telegram) archives it and starts afresh.
- **LINE groups:** the PM types `/bind <project>` or a one-time `BIND-` code (15 minutes) in a group with the Yoda
  account; `/unbind`, the tab, or the account leaving ends it. The bot answers only messages that mention it or
  start with "yoda" / "โยดา", from members who linked LINE; others get the link prompt. A group bound to another
  project moves only for someone who manages that project too. Used and expired codes are deleted.
- **A project's own LINE OA:** channel secret and access token, set by an **admin** only, sealed and write-only (a
  recent sign-in), checked with LINE; Yoda shows the webhook URL. People link on the OA itself with their usual link
  code: a main-account link never counts there (whoever holds the OA's secret could sign events for any user); invalid
  codes are capped per OA. Keep the OA's channel in LINE Developers with Yoda admins only.
- **Telegram groups:** bound the same way through the main Yoda bot; people ask with `/ask <question>` or by
  replying to the bot (mentions too, when the bot's privacy mode is off). A group upgraded to a supergroup stays
  bound.
- **A project's own Telegram bot:** the BotFather token, set by an **admin** only, sealed and write-only (a recent
  sign-in); the main Yoda bot and a bot another project uses are refused (nor can the main bot's token be set to a
  project's bot). Yoda checks it (`getMe`) and registers the
  webhook itself with a secret token it checks on every update (Telegram is called outside the project lock; a
  failed save takes the new webhook down again), and shows the status.
  Its 1:1 chats and groups belong to the project. People linked to the main Yoda bot are recognised; others send
  their link code to it. Notifications still go through the main Yoda Telegram bot (Yoda has had Telegram linking and
  notifications since 1.8).
- Master key rotation re-wraps the project bots' sealed credentials; a key reset clears them (enter them again).

## 1.71.0 — 2026-12-11

**Personal calendar (นัดหมายส่วนตัว), with the AI chat as your assistant.** Migration `0084_personal_calendar` adds:

- the `personal_entries` and `personal_entry_log` tables;
- `calendar_feeds.include_personal`;
- the `personal` notification kind.

Runners: no update needed.

- **Entries.** Each entry has a title, a start and end (or all day, over one or more days), and optionally:
  - a place or an https link;
  - notes;
  - a repeat: daily, weekly on chosen days, or monthly on the same date, every 1–12, until a date or up to 366 times;
  - up to three reminders, from 5 minutes to 1 day before.

  A repeat expands when the calendar is read and is never stored ahead. Changing or deleting one occurrence asks
  *this day only*, *this and later ones* or *every time*. A this-day change becomes its own entry, linked to the
  series. *Every time* (delete) removes the whole repeat: the parts split off and the days changed on their own too.
  Moving a whole repeat by days moves its removed days and its own days with it.
- **Limits.** An entry starts within the past year and the next five years. A person keeps at most 1,000 entries (a
  repeat counts once), and a repeat at most 200 days changed or removed on their own. A counted repeat stores the date
  it ends on, worked out rather than walked; every read uses that stored end and steps from one date of the rule
  to the next within the range it asks for. A change that would move an entry, or a day it names, outside the range
  is refused, except that what is already there may stay: a repeat begun more than a year ago can be moved as a whole
  (just not further back than it began), and its old days changed or removed one at a time. A day before an entry
  began is not one of its days. `GET /me/calendar-entries` reads at most 62 days at a time.
- **Privacy.** An entry belongs to its owner only: every endpoint is `/me/...`, and anyone else's entry is a 404,
  admins included. Others, in free/busy and in the meeting conflict warning, see only *Busy*, unless the owner marks
  the entry visible, which shows its title there. All-day entries are not busy unless marked so.
- **Calendar.** Personal entries appear beside meetings in their own colour (dark blue; away days move to grey). A
  legend names each group (meetings, personal, work, releases, away) and filters what shows, remembered per browser.
  **Personal entry** and a click on a day add an entry; clicking an entry opens it to edit, delete or read its history.
- **Meetings.** *Find a time* and the meeting conflict check count busy personal entries.
- **Reminders** (to people still on staff only) go through the existing notifications: in-app always, plus LINE and Telegram by default, configurable
  per person. All-day entries are reminded from 08:00. The meeting reminder job sends them.
- **The AI assistant (own chat only).**
  - New tools: `resolve_when` turns Thai or English dates and times into exact Bangkok times, in code. `my_free_time`
    finds free stretches per day. `propose_personal_entry`, `propose_personal_change` and `propose_personal_cancel`
    prepare a change.
  - `my_calendar` now includes your entries.
  - The assistant asks one question at a time: an ambiguous "สองโมง", or which of two entries.
  - Each change is a confirm-first card, at most three per reply. Nothing changes until **Confirm**; *Edit first*
    opens the entry form, and a card applies once. A move card changes only what it proposed (or what was edited in
    its form): a change made on the web after the card was prepared is kept.
    A cancel card for a whole repeat says how many entries it removes, and removes only those it showed.
  - On LINE and Telegram the card is a quick-reply confirm.
  - Entries go to the AI only in the owner's own conversation, and never into project knowledge or project chats.
- **Audit and export.** Every create, change and delete is logged with what changed, the scope, and whether it came
  from the web or the chat. Only the owner sees the log, under *History* in the entry dialog. A *My calendar* feed can
  include personal entries (`includePersonal`, off by default; existing feeds unchanged). The feed stays per user,
  secret and revocable.
- **API:** `GET/POST /me/calendar-entries`, `GET/PATCH/DELETE /me/calendar-entries/:id` (`scope`, `occurrence`),
  `GET /me/calendar-entries/log`, `POST /messages/:id/personal-entry`. `POST /meetings/conflicts` takes
  `excludeEntryId`.
- Guides: [staff](docs/guides/staff.md#personal-entries-and-the-assistant-171) and
  [staff (ไทย)](docs/guides/staff.th.md).

## 1.70.0 — 2026-12-11

**Work across repositories for work already under way.** The 1.67.0 planning only ran at design approval, so an item
designed earlier (or one whose phase planning failed) went to its code step with no plan: the runner worked the first
repository, the item finished it without the others, and coming back to the code step never planned it. Now the
repositories are decided before every code run, the plan can be changed while the item is at its code step, and a code
run's agent can always commit, and build and test where the admin allows code to run outside a sandbox. No migration:
items already under way are picked up by the sweep. Runners: update to 1.70.0 for the git and build commands and for
the task to show what the runner's tool policy refused.

- **Decided before every code run.** When a code task attempt starts on an item linked to two or more repositories
  nobody planned (an item designed before 1.67, a phase plan that failed, an item sent back to its code step, a bug fix),
  the AI decides which repositories the change needs first, and runners wait for the answer (at most 5 minutes), as a
  bug fix's code step already did. Items already at their code step are found by the 15-minute sweep and decided once
  per attempt of their code task (the AI call happens in its own job, not in the sweep; items past their code step
  are passed over without being locked, and no number of them keeps the sweep from the rest). A repository that already has
  a merge request from this item is always in the plan.
- **The code runs again for a repository it missed.** When the plan gains a repository (the AI's answer, or a person's
  "add to the plan") while the item is at its code step but its code task of this round is already done, the code task
  gets another attempt for the repositories without a merge request, and the code review after it is done again (an
  open review is closed as a send-back closes it, with nothing written in the reviewer's name, and a pending proposal
  to move to the next step is withdrawn). The
  next run works the missing repository first, on top of the other repository's merge request.
- **Add to or take out of the plan at the code step.** Adding a repository is refused only when the item's current
  step is after its code step (`code_step_passed`), no longer when the code task of the current round was accepted, so
  an item sent back from testing to development can be re-planned. The work item page hides "add to the plan" past the
  code step, the same rule as the API.
- **The card says what really happens.** With nothing planned, the "Work per repository" card now says whether the AI
  decides before the code starts, the code already ran without a plan (and what to do), the item is past its code
  step, or the project sends nothing to the AI. An answer the AI gave too late now says it came after the code step.
- **Runner: a code run can commit, and build and test where allowed** (runner 1.70.0). The agent of a code run always
  gets the git commands it needs to commit on its branch (add, commit, status, diff, log, show, restore, rm, mv), even
  when `allowedTools` was set by hand. The new `codeBuildTools` setting decides whether it may also run the
  repository's own build and tests: its dev profile's commands and the build tools its default branch shows (`./mvnw`
  and `mvn` for Maven, `./gradlew` and `gradle`, the package manager's install / test / run, `make`, `go`, `cargo`,
  `pytest`, and the Java version checks). Before, the defaults allowed only git, so a Java project's agent could not
  run `./mvnw`, `mvn` or `java` and its tests never ran. These commands run code the agent wrote on the runner's
  machine, outside the checks' sandbox, so `auto` (the default) gives them only on a runner whose own checks already
  run on its machine (`"verifySandbox": "none"`) and only where an admin turned on **Allow runners to check code
  without a sandbox**; a runner with a docker or podman sandbox keeps the builds in its checks. A runner's owner can set
  `"on"` for their own machine, or `"off"`.
- **Runner: a code run's agent gets no credentials.** Like an agent task's, a code run's agent (and every build or
  test command it runs) now gets an environment without the owner's SSH agent, askpass, code-host and package tokens
  or other variables named like secrets (Claude Code keeps its own login), and git set to use no credential helper,
  ssh, hooks, fsmonitor or signing program and to push nowhere: the runner pushes, with its own environment. Commit
  identity (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) stays; a private registry's token in an environment variable
  (`NPM_TOKEN`, a Maven password) does not, so a build that needs one fails on the agent's side (the runner's checks
  pass their `verifyEnv` as before). The agent may not edit `.git`, and the `git` an agent runs (in a code run or an
  agent task) is a wrapper that parses its arguments as git does: for add, commit, status, diff, log, show, restore,
  rm and mv it refuses any path or option value that leads outside the run's folders (symbolic links followed, so
  `git diff /dev/null <file>`, which implies `--no-index`, is refused too), `--no-index`, `--output`, `--file`,
  `--template` in any abbreviation, `-F`/`-t` in a commit's short options (`-aF<file>`), and `-C`, `--git-dir`,
  `-c` settings that would take git elsewhere or run a program. An agent task's `git grep` and `git blame` are guarded
  too: before, `git grep -O<program>` ran any program on the runner's machine from a read-only agent task, and
  `git blame --contents <file>` or `-S <file>` read files outside the repository. Options that read or write a file
  or run a program (`--output`, `--orderfile`, `--pathspec-from-file`, grep's `-f`, blame's `--contents`, `-S` and
  `--ignore-revs-file`, …) are refused outright, not path-checked. Text that only looks like a path (a
  message or pattern starting with `/`) passes. Other git commands (a build tool's `git clone`) pass through. Codex's
  shell commands no longer get the runner token; Codex's own sandbox still lets its agent read files anywhere (the
  runner's config file included), so the guard does not change what a Codex agent can read. A shell alias or function
  named `git` in the runner user's shell profile would bypass the wrapper: keep none on a runner's machine. A refused command shown on the task has token-like
  values cut out. A script the agent changed still runs as the runner's user, so keep the code host's protected
  branches on.
- **Runner: the task shows what was refused and what the runner did.** A code run's result lists the commands the
  runner's tool policy refused the agent, says when the agent left its changes uncommitted and the runner committed and
  pushed them itself, and says when a run added no commit to a branch that already had a merge request ("No new
  commits in this run: the merge request is unchanged"), instead of reading as if the merge request held the run's
  work.

## 1.69.1 — 2026-12-11

**Checkbox lists keep the label beside the box.** No migration. Runners: no update needed.

- **Project settings → ขั้นตอนงานของโครงการ:** each workflow's name, badges and description sit right next to its
  checkbox, left-aligned, instead of at the card's far right edge. A click anywhere on the row switches the workflow on
  or off. A screen reader reads the description with the checkbox.
- **Agent result → Apply:** each action's icon and title sit next to its checkbox again.
- A portal test checks that every checkbox in a row keeps its own width (Vuetify's checkbox grows to fill a row and
  pushed the text after it to the end).

## 1.69.0 — 2026-12-10

**Planning, phase 3 of the work log**, as decided in [the proposal](docs/design/worklog-calendar-proposal.md) (§4.5–§4.9):
recurring meetings, finding a time everyone is free, away days and public holidays, and calendar links for other
calendar apps. Migration `0083_calendar_planning` (`meeting_series`, `away_periods`, `holidays`, `calendar_feeds`, a
meeting's series and planned date, and the department's working hours). Runners: no update needed. Syncing with
Google or Microsoft calendars is phase 4, a separate proposal.

- **Recurring meetings** (ประชุมประจำ): repeat every working day, every week on chosen days, every 2 weeks, or monthly
  on the same weekday (the 2nd Tuesday, the last Friday), until a date, a number of times or for good, skipping public
  holidays unless told not to. Attendees get one invitation for the whole series (an `.ics` with the rule, holidays
  left out), and each meeting has its own page, topics, minutes and reminders; the next 12 weeks exist on the calendar
  and a nightly job adds more. Editing, cancelling or answering asks *this meeting only* or *this and following
  meetings*; the second ends the series the day before and starts a new one, with one update to everyone. A topic
  marked *Continued* goes on the series' next meeting by itself.
- **Find a time** (หาเวลาว่าง), in the booking dialog, on the calendar and in chat: the earliest times in working hours
  when everyone required is free (lunch and holidays left out, away days counted), first those that suit everyone,
  then those that miss only optional people, named. It reads Yoda's own calendar only and shows times, never what
  people are busy with.
- **Away days** (ไม่อยู่): each person records the days they will be out (all day, morning or afternoon; leave,
  training, off-site or other, with a note), on the calendar or by telling the assistant. A planning marker, not a
  leave request. Others see only *Away* (admins also the kind); the conflict warning and *Find a time* count it, and
  no timesheet reminder goes out on a day away or a public holiday.
- **Holidays and working hours** (admins, **System settings → Working hours and holidays**): the department's working
  days and hours with a lunch break, and each year's holidays, with Thailand's fixed-date public holidays a click away
  (the Buddhist and substitution days are added by hand). Holidays are shaded on calendars.
- **Calendar links** (Notification settings → *My calendar in other apps*): a secret address for Google Calendar,
  Outlook or Apple Calendar with your meetings (not declined ones), due dates and away days, or a project's calendar
  for its members; *busy only* hides titles. The address is shown once and only its hash is kept; you revoke your own,
  admins any. It stops answering when its owner leaves staff or the project. The endpoint is the one part of the API
  open without a login, rate-limited, and the token is masked in core's request log
  ([operations](docs/operations.md#8f-calendar-planning-and-calendar-links-1690)).
- **The chair writes the minutes.** A meeting's chair writes the minutes of every topic on its agenda (on the
  meeting's *Minutes* tab), even topics they do not manage; the outcome, and starting the AI's follow-ups, stay with
  the topic's managers.
- **From the security review:** *this and following meetings* (edit or cancel) needs the right to edit every later
  meeting, not only the one clicked, and the new series keeps its organiser; the nightly job re-reads each series
  under a lock; holidays saved after a series' meetings exist cancel the ones on them (with notices, and the series
  invite's skipped dates); a series that never ends keeps going past ten years; *Find a time* no longer drops rows
  past a cap; and each calendar link has its own rate limit besides the per-address one.
- The assistant gains `find_free_time` and `set_away`, and `my_calendar` lists away days and holidays.

## 1.68.0 — 2026-12-10

**Meetings in a calendar, phase 2 of the work log**, as decided in
[the proposal](docs/design/worklog-calendar-proposal.md). A meeting agenda is now a full meeting with a time range,
place, attendees who answer, reminders and an invitation that lands in Outlook or Google Calendar. Migration
`0082_meetings` (`meeting_attendees`, `meeting_prefs`, the meeting's new columns, and `ics` on notifications); existing
agendas get a one-hour length, their chair and attendees are copied over, and past ones are marked held. Runners: no
update needed. The proposal's phase table called this 1.67; 1.67.0 went to work across repositories. Recurring
meetings, the free-time finder, away periods and calendar feeds are phase 3 (§4.6) and not in this release.

- **Meetings** (การประชุม, the renamed *Meeting agendas* page): book a meeting with a start and end time, a project
  (or none, for a department meeting), a place and an online link, a description, required and optional attendees
  (**Project team** adds the project's members) and up to three reminders. Attendees with another meeting at that
  time are shown before you book (a private meeting shows only as *busy*). A meeting's page has tabs for details,
  agenda, slides, minutes and outcomes.
- **Invitations.** Attendees get an email with an `.ics` invitation (and the other channels they chose for the new
  *Meetings* kind); a change of time or place sends an update, and a cancellation sends a cancel, so calendar apps
  follow along. Nothing is sent for a meeting that is already over. Anyone who can see a meeting can download its
  `.ics`.
- **Answers.** Each attendee answers *Going*, *Maybe* or *Not going* with an optional note; the chair is told when
  someone declines. A new time asks everyone again.
- **Who may edit.** The organiser, the chair, the project's PMs and admins edit, cancel or delete a meeting; being a
  PM of another project gives nothing. A topic's minutes and outcome stay with its managers (its raiser, a PM of its
  project, an admin).
- **Who sees what.** Staff outside a project's meeting (not invited, not on the project) see only its title, time and
  attendees, not its place, online link, description, minutes or topics. **Private** meetings are seen only by their
  attendees, organiser and admins; others see only *busy*. Meetings of a project with AI turned off are withheld from
  the AI.
- **Calendar** (ปฏิทิน, under *Mine*): week, month and list views of my meetings, the due dates of my work, release
  train departures and cutoffs, upcoming releases and my follow-up actions; a project has the same as a **Calendar**
  tab. Click a day to book a meeting on it.
- **Book by chat.** Ask the assistant ("book a meeting with Somchai and Nok on Thursday at 2pm about the login
  bug"); it finds the people, checks their time and shows a card to **Book it** or **Edit first**. It can also list
  your calendar and prepare an answer to an invitation, which is sent when you tap **Confirm**. LINE and Telegram get
  the cards as text with a quick reply.
- **Reminders** before each meeting (15 minutes by default), an optional morning digest of the day's meetings
  (Notification settings → Meetings), a reminder to the chair the afternoon before to finish the agenda, and one
  after the meeting to record the minutes. Recording the minutes marks the meeting held.
- **Timesheet** suggestions now use a meeting's real length, and skip meetings you declined or that were cancelled.

## 1.67.0 — 2026-12-10

**Work across repositories.** Planning now decides which of a project's repositories a change actually needs (the
planned set). A change that needs several (for example a GraphQL backend and a web UI that generates its types from
the backend's schema) is developed and checked per repository, in order, and is never finished while a planned
repository is untouched; a UI-only or backend-only change on a two-repository project stays an ordinary
one-repository item. Before, the runner worked only the first repository, the code task was done on the first merge
request, and the item completed with the other repositories unchanged. Migration `0081_multi_repo_work` (a
repository's role in the project, each phase's repository, and per work item and repository whether the change needs
it, with the reason). Runners: update to 1.67.0 for one repository per run in order, read-only checkouts of the
upstream change and codegen; when an older runner meets a change planned across repositories, the PM is told to
upgrade it.

- **Planning decides the repositories.** Every work item links all of the project's repositories by default, so
  linking says nothing; planning decides from the requirements and design, each repository's role (Project →
  Repositories → role, e.g. "GraphQL backend: the schema source") and conventions, and the code. At design approval
  the phase-plan AI reads the repositories and says per repository whether this change needs it, and why not when it
  does not. One repository: no phase plan, the item runs as before. Two or more: one phase per repository in the
  order the dependency needs (backend first, then the UI that runs codegen against the new schema); a plan that
  leaves one out, or puts two in one phase, is sent back. A bug fix (no phases) gets the same decision from a short AI
  call before its code step. The design step's AI is asked to name the repositories and their order too.
- **The UI phase builds on the backend's result.** A phase that depends on another repository's phase gets that
  change checked out read-only beside its worktree (the branch while its merge request is open, the target branch
  once merged), with the schema and OpenAPI files it holds. The runner learns the repository's codegen command (the
  dev profile's new `codegen`, a package.json script or a codegen config), runs it against the upstream schema, and
  records it as a project convention. When the schema can only come from a running server, or the upstream change
  could not be checked out, the AI asks a person what is missing instead of skipping the codegen.
- **One merge request per repository, linked.** Each repository's merge request links the work item and the other
  repositories' merge requests, and the earlier ones get a comment naming the new one. Each phase's code review
  covers its repository's merge request; an item without phases is reviewed with all of them, and its accepted code
  result lists every repository's merge request for the steps after it (QC included).
- **Not done until every planned repository is.** With two or more planned, the code task stays open while one of
  them has no merge request (the next run works it first), and a person cannot submit it by hand either. A run that
  changed nothing in its planned repository must say why (`YODA-NO-CHANGE: <reason>`), which is shown on the work
  item; without a reason the AI stops and a person decides. When every phase is finished but a planned repository is
  still untouched, a phase is added for it and the planners are told; the coordinator raises "repository untouched".
  Repositories outside the plan never hold the work.
- **The work item page shows the plan per repository**: which repositories are in the plan and the AI's reason for
  each (in it, or why not), its role, its status (to do, merge request open, merged, not in the plan), its phases and
  its merge requests. A PM, SA or DEV adds a repository to the plan or takes one out. The phase editor picks the
  repository of each phase.
- **An older runner is called out.** A runner older than 1.67.0 only works the first repository: on a change planned
  across repositories it stops, the PMs are told to upgrade it (or have a person do the rest), and the work item page
  says so.
- **A bug fix waits for its repository decision.** On an item without phases, runners wait (up to 5 minutes) while
  the AI decides the repositories, so none starts on the wrong one; past that they go on as before and the work item
  page says the decision timed out (or failed, or came too late to use). A person's decision ends the wait.
- **Adding or removing a repository re-plans the phases.** On a phased item, adding a repository no phase works, or
  taking out one a planned phase still works, asks the AI coordinator for a re-plan (a phase for the new repository in
  dependency order, or the leftover phases removed) that the PM applies or keeps; where the coordinator is off, the
  planners are told to edit the plan. An item the AI planned as one repository that gets a second before its code
  started is planned again.
- **Security review fixes.** A run that works a repository that no longer waits (an imported branch's repository
  again, or a fallback past an empty repository) stops for a person instead of being sent again forever, and the
  imported branch's repository comes first only while it is pending. A repository cannot be added once the code step
  is done (send the item back first), nor taken out while it has a merge request; taking one out releases a code
  task held for it. A person's "no change" on a phase is the work item's too, and the coordinator no longer raises
  "repository untouched" for a phase that said no change. An automatic apply of an agent result cannot complete a
  code task while a repository waits. The runner records its codegen convention with its own tool (the agent's
  `write_knowledge` writes on the work item only), detects codegen from the default branch and plain script names,
  and denies Claude file edits in read-only folders. A one-repository plan is kept as a `single` plan (no new plan
  on a send-back), the runner-upgrade warning covers phases, and adding a phase's repository is audited.
- **Security re-review fixes.** The runner's own tools (`record_convention`, the infra collector's) are denied to the
  agent of every Claude run, code runs included and whatever the runner's `disallowedTools` says; `record_convention`
  takes structured fields only (the run's repository, a package-manager script or `npx graphql-codegen`, the script or
  config file it was found by) and core writes the note's text. A re-plan for a repository a person added or took out
  applies even when the coordinator's own re-plans are used up, and does not count against them (shown as "re-planned
  for the changed repositories"). The AI may remove a phase only in such a re-plan, and only one that works no
  repository still in the plan. The planners' "edit the phase plan" notice is sent once per repository and direction,
  and a phase's "no change" no longer takes a repository out of the work item's plan when another phase has a merge
  request in it.

## 1.66.0 — 2026-12-09

**Timesheet (บันทึกงาน), phase 1 of the work log**, as decided in
[the proposal](docs/design/worklog-calendar-proposal.md) (all 12 decisions as recommended). Migration
`0080_timesheet` (`time_entries`, `time_entry_dismissals`, `timesheet_prefs`, `timesheet_audit`, and the department's
timesheet settings). Runners: no update needed.

- **Logging by chat.** Tell the assistant what you did ("standup 30 min, login bug 3 hours"); it saves the rows at
  once with a card to **Undo** (within a day) or **Edit**, asks one question with choices when a piece is unclear,
  and never reads or writes time on work you cannot see or on a project with AI turned off. LINE and Telegram get the
  same rows as text with an undo quick reply.
- **The sheet** (`/timesheet`): week grid, day list and month summary; add, change and delete rows inside the edit
  window (35 days by default), copy last week into empty days, a private note per row only its owner reads, and a
  16-hour day limit.
- **Suggestions** from what Yoda already knows, with no AI: meetings attended (with their length), tasks moved,
  runner runs, merge requests, discussion answers and follow-up actions; add in one click or dismiss.
- **Reminders** (on by default): an evening nudge on working days with nothing logged (17:30 by default, with the top
  suggestions), and a Friday weekly summary. Each person sets the time and days in notification settings; a new
  *Timesheet reminders* notification kind picks the channels.
- **Views and permissions.** PMs see their projects' rows, stream leads their streams', admins everyone's; private
  notes are never shown to others, and a meeting's title only to people who were in it. Every view or export of
  someone else's rows (by an admin, a PM or a lead), and every admin change, is recorded and listed on that person's
  timesheet. A team export that would be cut (over 5,000 rows) is refused instead. A **Time** tab on the project shows people's hours next to the AI cost and runner minutes, and
  a work item shows the time spent on it.
- **Export** to Excel (`.xlsx`, a rows sheet and a summary sheet, no formulas) or CSV (spreadsheet formulas
  neutralised), for your own rows or the team view.

## 1.65.0 — 2026-12-08

**Agentic steps, wave 3: the coordinator's re-plan works step by step**, with the limits decided in
[the proposal](docs/design/agentic-steps-proposal.md) (25 steps, 8 minutes, 500,000 tokens, 2 check rounds).
Migration `0079_agentic_steps_wave3` (the `replan` kind of the AI work log). Runners: no update needed.

- **A better-informed re-plan.** When a phase's code result names new work, or a phase is split or sent back, the
  coordinator's AI can now read that phase in depth before it proposes anything: its code results, why it was sent
  back, the independent review's findings and its merge request (state, checks, changed files), plus the project's
  work items, knowledge and code. Yoda checks the proposal against the plan's own rules (every live phase once,
  started phases unchanged and in order, dependencies before the phases that need them, a change and a reason for the
  PM) and sends it back up to 2 times; the PM still decides as before.
- **The work log** shows in the coordinator panel while the AI works. Whoever may plan the item can stop it; the
  re-plan is then dropped (logged as stopped) and the plan stays as it is.
- **Settings.** System settings → AI → Step-by-step drafting has a row for coordinator re-plans; a project may turn
  it off or lower its limits. It runs on the draft model (quality first); the one-call re-plan stays the fallback.
  Its cost counts in the coordinator's spend caps, and it works within what the cap has left.
- **Fixes.** A re-plan whose run was cut off (a deploy, a crash) is picked up again instead of being lost. Stopping
  any step-by-step AI work now takes effect within about a minute even when it runs on another server. The AI's
  "read a work item" lookup returned no task results since 1.63.0; it now reads them.

## 1.64.0 — 2026-12-08

**Agentic steps, wave 2: the phase plan, agenda slides and Ask AI are prepared step by step**, with the limits decided
in [the proposal](docs/design/agentic-steps-proposal.md). Migration `0078_agentic_steps_wave2` (`ai_step_runs` gains
the work item and agenda item a run works for, and the `phase_plan`, `deck` and `ask` kinds). Runners: no update
needed.

- **The phase plan.** The AI looks at the project (its current status, related work, knowledge and linked
  repositories), proposes the phases, and Yoda checks the plan before people see it: a split has at least two phases,
  each with scope, acceptance and test cases, depends only on earlier phases, and a phase going live on its own has a
  feature flag. It revises up to 3 times (30 steps, 10 minutes, 800,000 tokens). Whoever may plan the item can stop
  it; the item then goes on as one phase, says why, and can ask the AI again.
- **Agenda slides.** A topic's deck pulls the project's current status and related work with tools, and every fact it
  adds is cited as a source. Yoda checks 5–10 slides, the decision slide and that every cited source exists, and sends
  it back up to 2 times (20 steps, 8 minutes, 500,000 tokens). Whoever may edit the agenda item can stop it; the
  meeting keeps the plain deck. Rewriting one slide stays a single quick call.
- **Ask AI on a task.** The answer may look things up first (knowledge, related work, the project's status), cites
  the knowledge it used, and shows its steps under the answer. It uses the secretary's model and limits, at most 45
  seconds (it answers while you wait, within a proxy's usual 60-second timeout), and stops when you leave the page.
  Only the person asking sees its progress, and its code and web reads are logged under their name.
- **The work log** shows under the phase plan and on the agenda slides page, live while the AI works.
- **Settings.** System settings → AI → Step-by-step drafting has rows for the phase plan and slides and a switch for
  Ask AI; a project may turn each off. The one-call path remains the fallback, as in 1.63.0.
- **Fix.** AI calls made through the chat path (drafts, briefs, the secretary) were logged without their feature in
  the AI call log; they now carry it, so the cost report splits them again.

## 1.63.0 — 2026-12-08

**Agentic steps, wave 1: task drafts and discussion briefs are prepared step by step.** The owner approved the
proposal ([docs/design/agentic-steps-proposal.md](docs/design/agentic-steps-proposal.md)) with one change: quality
comes before cost, so the limits are generous. Migration `0077_agentic_steps` (the `ai_step_runs` work log, step
settings on the department and projects, and `agent_tasks.step_run_id`). Runners: no update needed.

- **The AI drafts like a careful colleague.** A task draft or a brief now plans, looks things up (the project's
  knowledge and earlier decisions, related work items and topics, the linked repositories and the web, all
  read-only), drafts, checks the draft against the task's done criteria (the form's checks, the template's done-when
  items, an Assumptions section), and revises up to 3 times. A draft that still fails a check, or stops at a limit, is
  handed in as the best draft so far, marked low confidence, with what is missing listed.
- **One question for the team.** When a fact no tool can find decides the draft, the AI may ask one question. It
  still drafts with an assumption, and the question is listed first under what is missing.
- **Heavy work goes to a runner.** A staff task draft may ask a runner to explore a repository in depth, try
  something out (where the project lets runners run commands) or design screens. The draft waits, shows the runner's
  task, and continues by itself with the report. The runner only reads repositories. With no runner online, the AI
  goes on and lists that part as unchecked. A requirements draft (which the requester reads) only searches
  knowledge and never asks a runner.
- **The work log (บันทึกการทำงานของ AI).** The task page shows the plan, each lookup and each check live, and keeps
  them afterwards. Discussion briefs show the same log under the brief. A PM or lead can stop a task's run; the task comes
  back to people (`ai_stopped`). A brief's raiser or a decider can stop a brief's run.
- **Settings.** System settings → AI → **Step-by-step drafting**: a switch and limits per step (drafts: 40 steps,
  15 minutes, 1,000,000 tokens, 3 check rounds; briefs: 30, 10, 800,000, 3), runner help, and how long work logs are
  kept (180 days, then only the numbers). A project's AI tab may turn a step off or lower its limits. The quick
  one-call draft is used only when the step is off, the AI budget left cannot cover the work, or the model cannot
  call tools ([operations guide, section 8e](docs/operations.md#8e-step-by-step-drafting-1630)).
- **Small fix.** An AI brief that recommends an option it did not give a key now keeps the recommendation.

## 1.62.0 — 2026-12-08

**The end-to-end review follow-up.** The owner's answers to the four decisions in
[the 1.61 review](docs/reports/e2e-review-1.61.md), and its six small open issues. No migration. Runners: update to
1.62.0 so their own partial reasons are worded in Thai (older runners' English reasons are recognised and worded too).

- **Requests waiting for the team show on คำขอของฉัน.** A request sent through the chat that the PM has not taken on
  yet used to be missing, and the page said there were no requests. It now shows under **ส่งเรื่องแล้ว** as a row
  **รอทีมรับเรื่อง** with no link until the work item exists. A request the PM declined says so on its row for 30
  days; the PM's own note stays theirs (`GET /me/requests/pending`).
- **An AI brief keeps the options people wrote.** The AI used to replace them with its own. Now people's options
  stay first and word for word, with their votes; the AI adds its own after them, marked **AI เสนอ**, and may
  recommend one of people's. A decision cites the chosen option's title, whoever wrote it, and the decision record
  marks the AI's options.
- **The requirements step shows the draft once.** When the AI draft's fields passed the checks and fill the form,
  its prose (which says the same) is folded away behind **ดูข้อความร่าง**; when they did not, the prose shows as
  before. Test cases work the same way.
- **Review tasks: no change.** They still go to the least-loaded member with the role, even the author.
- **Small fixes.**
  - A runner's own reason for a partial result is a code (`no_screen`, `no_file`, `no_change`) the portal words in
    the reader's language. No more English in the Thai UI.
  - The brief of a sensitive defect shows a neutral purpose instead of the withheld-text marker.
  - The runner panel says no runner is online when none that takes the task was heard from in the last 3 minutes.
    It used to wait for the runner list's 10, so a task queued just after a runner stopped said only "รอคิว".
  - A detail URL with a malformed id shows the not-found page instead of "โหลดข้อมูลไม่สำเร็จ · ลองอีกครั้ง".
  - Linking a repo or importing an issue that answers `gitlab_unavailable` now logs why, for example
    `refused by the outbound rules (https_required)`, without the token or address
    ([troubleshooting](docs/operations.md#11-troubleshooting)).
  - The discussion page ran its related-decisions search, an embedding call and the page's only request that leaves
    core, on every open and again on every vote or comment, before showing meetings and files. That was the likely
    cause of the slow page. It now runs once per question and holds nothing up.

## 1.61.1 — 2026-12-08

**Fixes from an end-to-end review of 1.47 to 1.61.** A walk of the whole workflow as each role, on a production-like
stack with real runners. The report is [docs/reports/e2e-review-1.61.md](docs/reports/e2e-review-1.61.md), with what
was walked, what is still open and four product decisions. No migration.

- **A send-back reaches the runner again.** When a runner's own result accepted its code before the merge request's
  effect ran, a reviewer's send-back created the new attempt and the still-open merge request accepted it at once.
  The runner never redid the work and the reviewer's points were lost. A merge request that an earlier attempt's run
  opened now counts as having delivered that attempt.
- **The merge request's head comes from GitLab's answer.** A merge request a runner opened had no head until GitLab's
  webhook arrived, and GitLab never retries webhooks. Until then the independent review could not start (the
  person's review waited 2 hours, then opened as "no merge request"), and the release gate counted it as not
  reviewed. The head GitLab returns when the request is opened is now kept.
- **Chat shows an AI reply once.** Since 1.47.1 every AI reply showed twice, as formatted text and again as plain text.
- **The PM's decision card names the requester** of a request made through chat.
- **To-do:** a runner step whose run finished says "ผลจาก runner รอคนเก็บไว้" (the runner's result is waiting to be
  kept), not "waiting for a free runner".
- **ทำได้ดี only for others' work.** A person approving only their own work (a QC closing a defect they retested) is
  no longer offered ทำได้ดี, which was dropped without a word. A task's inputs say which are the viewer's own
  (`byViewer`).
- **Dev tooling.**
  - `seed-demo` runs at any hour again (the night runner's hours blocked its claims), and in the two scenarios that
    accepted test cases after the code.
  - The dev `fake` runner executor answers like an agent for each kind of task.
  - The dev fake GitLab reads back its merge requests, answers a compare and a branch, and names each request's source
    project, so the independent review and branch import can be tried locally.

## 1.61.0 — 2026-12-08

**The AI coordinator, phase D: re-plan, merge order and release.** Phase D of
[the phase coordinator proposal](docs/design/phase-coordinator-proposal.md) (D2, D7, D11). The coordinator now proposes
a revised phase plan when a phase shows the plan needs to change. It also works out a safe merge order for the phase
merge requests and proposes which phases go out in which release. People still confirm plans, merge, tag and release.
Migration `0076_coordinator_release` adds:

- the `coordinator_replans` table (one row per thing that could call for a re-plan, and what came of it)
- `coordinator_states.merge_order_key` and `release_plan_key`
- the new decision log codes (`replan`, `merge_order`, `release_plan`), the `replan` question reason and the
  `apply_replan` / `keep_plan` choices

- **Re-plan.** After a phase's AI code round with a result, a split, or a send back, the coordinator asks the AI whether
  the rest of the plan should change. The AI can add, split, edit or move phases that have not started. Started phases
  stay as they are and keep their order. When the AI proposes a change, one question goes to the PM (or, with no PM,
  another planner). The question shows each change with its reason and the plan after it. **ใช้แผนที่ปรับใหม่** saves
  it through the plan's own checks (`savePhasePlan`, PM or SA only), and **คงแผนเดิม** leaves the plan as it is. A
  proposal whose plan changed in the meantime is withdrawn. At most 2 re-plans per item, counted together with splits
  (D7); past that, it logs that it did not propose. The phase's text and results go to the AI marked as data, never
  instructions.
- **Merge order.** The panel lists the open phase merge requests in a safe order: dependencies and stacked branches
  first, then the smaller change. For each request it shows what it still waits for: an earlier phase, the branch it is
  stacked on, the open code review, checks, conflicts, being behind its target, or a migration number another phase
  also uses. In **auto-assign** projects the coordinator updates a branch only when being behind is the one thing in
  the way: no open person or AI review, no checks running or failing, no conflict or migration clash, nothing earlier,
  no run working on the phase, and only the branch Yoda made for the phase (never an imported or shared one). It updates
  once per commit, checks pause and the kill switch right before calling the host, and records
  `code.branch_updated` or `code.branch_update_failed` whatever happened after the call. In **propose** projects it
  says which branches need a rebase. It never merges (D2).
- **Safer branch updates (a person's too).** "Update from main" works only on the branch Yoda made for the item
  (`409 branch_not_owned` otherwise). One update of a merge request runs at a time across instances
  (`409 update_running`). The update is made against the commit Yoda last read: on GitLab the branch must still be at
  it before the temporary merge request opens and again before it merges, and on GitHub the host checks it. A branch
  that moved is left as it is and recorded as `moved`.
- **Release plan.** The panel proposes the release for the phases that ship with the item. That is the item's release,
  or the project's next one in planning. Each phase that ships on its own behind its flag gets a group of its own. The
  panel lists blockers: approvals, an open review, checks, conflicts, a branch behind, no merge request, no release in
  planning, or a flag phase that depends on one not done. It drafts release notes (Thai and English) from the phases'
  titles and results. Tagging and releasing stay with people.
- **Record.** Proposals, answers and branch updates are in the decision log and on the item's timeline. The merge order
  and release plan are logged when they change.
- **Phase C follow-ups.**
  - The AI never reviews a sensitive phase item under a parent that is not sensitive, and the parent's panel shows no
    findings or summary for it. A gate held before the item was flagged still opens after its wait.
  - Another owner's runner counts as an alternative reviewer only when it is not paused and was seen in the last
    24 hours.
  - A question after the last review round also has a bound: 72 hours after the gate was first held (a reminder, a hand-on
    or a move to the PM does not restart it), the person's review opens (`timeout`) and the planners hear it.
- **Same rules.** Projects marked noAi get no re-plan proposals. Sensitive items are not watched. A pause, the kill
  switch and a reached cap stop all of it. Text from runners, plans and the AI is shown as plain text.

Screenshots: `docs/design/screenshots/coordinator-d/`.

## 1.60.0 — 2026-12-07

**The AI coordinator, phase C: the independent review.** Phase C of
[the phase coordinator proposal](docs/design/phase-coordinator-proposal.md) (D3, D6, D7). Before a person reviews a
phase's code, another AI on another runner reviews it for security and correctness, and the person's code review waits
for it (D3). It never approves and never counts as the person's code review; the approval rules are unchanged. Migration `0075_coordinator_review` adds:

- the `coordinator_reviews` table (one row per round: the commit, findings, verdict, the writer's and the reviewer's
  runners and models)
- `agent_tasks.excluded_runner_ids`
- `work_item_phases.review_gate_*` (the gate before the person's review) and `review_extra_round`
- the `independent-review` preset, the `coordinator` agent task origin and the new decision log codes

- **When it runs.** A phase whose work is at its code review with an open merge request gets a review of the merge
  request's latest commit, as a runner agent task with the built-in **Independent review** (ผู้ตรวจอิสระ) preset. It
  reads the code, runs no commands and uses no web; 30 minutes, 2 USD. People cannot start it.
- **A different reviewer.** The runners that wrote the phase's code may not list or claim the review
  (`runner_wrote_code`). The writer's and the reviewer's models are recorded, and the panel warns when they match.
- **What it reads.** The diff from the code host (up to 200 files and 60,000 characters, the files left out named), the
  phase's scope, acceptance and test cases, and the security rules (visibility, noAi and sensitive, untrusted text, no
  `v-html`, audit). The diff is fenced and marked as data, never instructions.
- **Structured findings.** Severity (blocking, should fix, note), file and line, a failure scenario and a fix, parsed by
  core from the run's result note. A run with no usable result fails the round; a failed round is tried once more on the
  same commit.
- **The person's review waits (D3).** While the coordinator watches the item, the engine holds a phase's code review
  task until the independent review of the AI's latest code attempt opens it: nothing blocking, or the rounds used up
  and a person chose their review. It opens without waiting on a planner's skip with a reason (audited), when no
  reviewer runner takes the review within 2 hours, in a noAi project, when the review cannot run, or when the
  coordinator is paused, capped or stopped. The panel and the review task say why it opened. It never waits more than
  2 hours with no review running (a held phase included; a question about the last round excepted): it opens and the
  planners hear it. A fix attempt that changes no code is not reviewed again: the review opens with the earlier
  findings. Once it is open for a code attempt, no new round starts for that attempt.
- **Fix and re-review (D7).** Blocking findings send the code back through the existing **ส่งให้ AI แก้** path; the AI
  implementer gets the blocking and should-fix findings as feedback, and the new commit is reviewed again. At most 3
  rounds per phase. These rounds do not count toward phase B's repeated-rework question. Findings are never sent back
  over a person's review that is already open (that would drop their draft): they are attached to it, and its
  reviewers hear it. The reviewer is not the writer's runner, nor (when someone else's runner can take it) another
  runner of the same owner.
- **After the third round (D5).** Still blocking: one question to the phase's developer (reminded at 24 hours, moved to
  the PM at 48), with a recommendation: **ให้คนตรวจตัดสิน** (the person's review opens with the findings),
  **ส่งกลับไปแก้อีกรอบ** (once per phase, a fourth round), **แยกเฟส** or **ให้คนรับไปทำเอง**.
- **Where it shows.** The phase card on the coordinator panel (round x of 3, verdict, counts, findings on a click) and
  the top of the code review task (every finding), as text only. `GET /work-items/:id/independent-review` serves it to
  staff who can see the project.
- **What stops it.** Projects marked **do not send to AI** get no AI review, and the panel says so. Sensitive items are
  never watched. A pause, the kill switch, a reached cap, a held phase or a phase a person took over starts nothing; a
  round that would go over the item's AI cap is skipped. A stop or a new commit ends a round under way: a queued run is cancelled, and a running one's result is ignored.
  Each round's AI cost and runner minutes count toward the item's caps.
- **The record.** Every round, verdict, skip and fix sent back is in the decision log and on the item's timeline:
  `work_item.coordinator_review_started`, `work_item.coordinator_review_done`, `work_item.coordinator_review_skipped`,
  and `work_item.coordinator_acted` for a fix sent back. Screenshots: `docs/design/screenshots/coordinator-c/`.

## 1.59.0 — 2026-12-07

**The AI coordinator, phase B: it acts and asks.** Phase B ("act and ask") of
[the phase coordinator proposal](docs/design/phase-coordinator-proposal.md) (D2, D5, D6, D7). The coordinator now acts
on what it sees within fixed limits, and asks one person one question when a decision is not its to make. Migration
`0074_coordinator_act` adds:

- the `coordinator_questions` table
- `work_item_phases.hold_at`, `hold_by`, `hold_reason` and `manual_at`
- the new decision log codes and kinds

- **It acts (ทำเอง).** On a running phase:
  - **Nudge.** No progress for 30 minutes while the runner is in touch: one message to the runner's owner.
  - **Re-queue.** Still none after an hour: the run is released and the task goes back to the queue. At most 2 per phase
    in 24 hours.
  - **Move.** A runner out of touch (or a run past its lease) for an hour, with another runner able to take the work:
    an **auto-assign** project moves it; a **propose** project asks the PM. At most 2 per phase.
  - **Hold.** A phase it asks about is held: its tasks are not offered to runners and a claim is refused
    (`phase_on_hold`).
- **It asks (เสนอ).** When a limit is used up, a phase's work went through 3 rounds of changes, or its checks failed
  twice. Each question has 2 to 4 choices with one recommended: move now, wait, try again, a person takes it over, send
  back to the design, or split the phase in two. The person answers on the item or under **To-do**:
  - A split is a re-plan: only a PM, SA or the stream lead can choose it, at most 2 per item. It saves the new plan, then
    cancels the stuck phase.
  - A send back uses the person's note as the reason.
  - "A person takes it over" is a hand-off, for a PM, SA or the stream lead only: the phase's AI runs are released, its
    open AI tasks go to the person chosen (a project member who sees it), and runners may not claim it
    (`phase_taken_over`) until a planner presses **Give back to the coordinator**.
  - The recommendation fits the situation (wait after moves, try again after re-queues, send back or split after
    rounds of changes; a person only after 6 rounds or 4 failed checks). A late "move now" whose runner came back or
    whose run moves again withdraws the question and does nothing.
  - A split's halves keep the phase's flag, branch mode and ships-separately, and divide the acceptance and test cases
    as the AI drafted them.
- **Who is asked (D5).** The PM about runners; the developer on the phase about the work, or the PM when there is none.
  One open question per person and item; the rest wait. A question never resolves itself: a reminder after 24 hours,
  then it moves to the PM after 48. The person asked can hand it to the PM. Questions that no longer apply are
  withdrawn. Only staff who can see the project are asked or told: someone who lost access is not reminded, and the
  question moves to the PM.
- **The AI, kept in bounds.** Only a stuck phase's recommendation and a split draft use the AI, through the gateway
  (feature `coordinator`, billed to the item). Phase and runner text is passed as data. The AI can only pick one of the
  offered choices: the server checks the pick and uses the rules' recommendation otherwise. Projects marked **do not
  send to AI** get the rules only.
- **People only (คนเท่านั้น).** Merge, release and tag are never done by the coordinator.
- **What stops it (D6).** A pause, the kill switch, or a reached spending cap stops every action and question; it keeps
  watching and reporting. Answers are refused while the kill switch is on. The switches are read again under the
  item's locks, so a tick already under way does not act after a stop. A stop (kill switch, project switch, item closed
  or no longer watched) withdraws its questions and ends its holds and hand-overs: at once when a switch is saved,
  otherwise at the next sweep.
- **Holds by hand.** A PM, SA or the stream lead can hold and resume a phase from its card.
- **The record.** Every action, question, reminder, escalation and answer is in the decision log (marked ทำเอง, เสนอ or
  คน) and on the item's timeline: `work_item.coordinator_acted`, `work_item.coordinator_asked` and
  `work_item.coordinator_answered`. Released runs carry the reason `coordinator_retry` or `coordinator_move`.
- **The panel.** The questions with their choices, the recommendation and why, and the AI's split draft. Phase cards
  show holds, a person taking over, and the re-queues and moves used. The header says how it acts in this project.
  Screenshots: `docs/design/screenshots/coordinator-b/`.

Not in this release: the independent review (phase C), re-plan detection (phase D), triage of pipeline re-runs, and
per-project changes to which actions it may take alone.

## 1.58.0 — 2026-12-07

**Topics on meeting agendas: AI slides with PPTX export, follow-up actions and decision knowledge.** A topic goes to
a meeting with what the meeting needs, and what the meeting decides comes back to the topic. Migration
`0073_agenda_decks_actions` adds `agenda_items` (backfilled from the old one-agenda link), `agenda_deck_versions`,
`topic_actions`, topic decision records on `knowledge_entries` / `knowledge_captures`, a meeting chair
(`agendas.chair_id`, backfilled from the creator) and a per-day AI proposal count on `discussions`. A new notification
kind, `action`, covers proposed and overdue actions.

- **Add to a meeting agenda.** A topic's **เพิ่มเป็นวาระประชุม** picks an existing meeting or creates one (attendees
  from the topic's people). The item carries the summary, options, positions, the decision needed and the time to
  allow. A topic can be on several meetings. Meetings show attendees, total time, per-item minutes and outcome
  (decided, continued, deferred, dropped); minutes flow back to the topic.
- **AI slides (5 to 10).** Background, current state, options, a comparison table, the recommendation marked
  AI-suggested, related decisions, the decision asked and next steps, as structured slide data only (never HTML).
  Every fact cites its source. No AI projects, sensitive topics, restricted requests and over-budget projects get a
  plain deck built without AI; failures go to the AI error log. Edit slides, regenerate one slide or the whole deck
  with an instruction, and restore any version. Full-screen presenting with ← →, notes (N), full screen (F) and Esc.
- **PPTX and PDF.** PPTX keeps the layout, Thai fonts (Tahoma), tables, diagrams, images and speaker notes, for one
  item or the whole meeting (a cover, the follow-up from last time, then each item's slides). PDF prints A4
  landscape. Samples in [docs/design/samples](docs/design/samples). Control characters are removed, pictures
  with no real size or past 8 MB each (20 MB a deck) are left out, and the download has an ASCII file name too.
- **Follow-up actions.** After a decision or minutes, the AI proposes actions: a work item, a task, a new topic, a
  to-do or a knowledge entry, each with an owner and a due date. The topic owner, a PM or an admin confirms them,
  and so does a meeting chair who leads the stream of the topic's work item (chairing alone grants nothing; the
  chair is set on the meeting). In an auto-assign project only to-dos and tasks at 0.85 confidence or more, with an
  owner and a due date, confirm themselves. Owners are staff who can see the topic; due dates are today or later;
  at most 30 actions a topic, 20 new ones a person an hour and 5 AI runs a topic a day. Names of projects a viewer
  cannot see are left out. Topic and meeting pages show actions tables, **To-do** shows **My follow-up actions**, a topic is
  finished when its actions are done (or closed with a reason), overdue actions notify the owner and the chair each
  morning, and the next meeting gets **ติดตามจากครั้งก่อน** as a card and a slide.
- **Decision knowledge.** Deciding a topic writes the plain decision entry at once (now linked to the topic and
  meeting); the AI then drafts an ADR-style record (question, context, options with pros and cons, decision and
  rationale, who and when, actions, links) as a proposed version **รอตรวจ**, built on 1.49 knowledge capture and
  1.24 drafts. One-click confirm by the topic owner, a chair or a PM; auto-assign projects auto-confirm only at high
  confidence and never when the record replaces another. Undecided topics with real discussion get a **ประเด็นเปิด**
  summary after minutes. A record can **แทนที่ข้อตัดสินใจเดิม** of its own project (a department decision only by
  an admin): the old entry is kept and marked superseded, with a link. New topics show **เคยตัดสินใจเรื่องนี้แล้ว**; briefs and decks include **ข้อตัดสินใจที่เกี่ยวข้อง**; chat,
  task briefings and drafting AI cite decisions and label superseded ones; the knowledge page filters decisions by
  standing. A topic decision no longer also makes a 1.49 work-item decision capture (one record per decision).
- Screenshots: [docs/design/screenshots/topic-agenda](docs/design/screenshots/topic-agenda). Dev-only mockup pages
  (`/_mockups/topic-agenda/...`) render the real pages with sample data; they are not in a build.

## 1.57.0 — 2026-12-07

**The AI coordinator, phase A: watching phased work.** Phase A ("watch") of
[the phase coordinator proposal](docs/design/phase-coordinator-proposal.md) (D1, D4, D6, D8, D10). The coordinator
watches items developed in phases, records what it sees and tells people. It never acts on its own and makes no AI
calls. Migration `0072_coordinator` adds:

- the `coordinator_states` and `coordinator_log` tables
- the `projects.coordinator` and `department_settings.coordinator` settings
- the `coordinator` notification kind
- `ai_calls.work_item_id`

- **Off by default, per project.** A project's PM (or an admin) switches it on in the project's **AI** tab. It watches
  only items with a confirmed phase plan or a started phase. It never watches phase items themselves or sensitive
  items.
- **Health signals.** Every 10 minutes (`coordinator-sweep`) and whenever a phase changes (`coordinator-tick`), it
  checks for:
  - no progress for 30 minutes (one signal per phase)
  - a runner offline for 20 minutes (cleared once it has been back for 10 minutes, so it does not flap)
  - a run on the 24-hour hold, and the hold running out (under 2 hours left)
  - an expired run
  - failed merge request checks
  - a running phase idle for a day
  - spend at 80% of a cap, and at the cap: AI dollars and runner minutes over the item and its phases. AI calls
    about the item with no task count too: `ai_calls.work_item_id` is new and is set by phase planning.

  Each signal is logged when it is raised and when it clears. The PMs, the stream lead and the SAs are notified, but
  only staff who can see the project and only when the coordinator is not paused. The same signal on the same phase is
  notified at most once in 6 hours. When the coordinator is switched back on (the project's switch, or the kill
  switch turned off), the planners get one summary of what is open instead of a burst.
- **The panel.** On the item, staff who can see the project get:
  - the state and the spend against the caps (a cap of 0 shows as no cap)
  - a timeline of the phases
  - a card per phase: runner, progress, merge request, last activity and warnings
  - the decisions waiting on someone
  - the decision log

  A PM, SA or the stream lead can pause it (with a reason) and resume it. Both are on the item's timeline. A done or
  cancelled item, or one in a closed project, shows as *not watched*: its log stays, and its last signals are not
  shown. Signals are also hidden when the last look is more than 30 minutes old.
- **Daily digest at 17:30** (`coordinator-digest`), on days when something changed. It goes to the planners and the
  people working the phases who are staff and can see the project.
- **Settings.** In Settings → AI, admins set the department's caps per item (default 15 USD and 600 runner minutes; 0
  means no cap) and a kill switch that stops the coordinator everywhere. A project's caps can only be lower. Changes
  are in the settings audit (`coordinator.department_changed`, `coordinator.project_changed`), and project changes
  are also on the project's timeline.
- **API.**
  - `GET /api/work-items/:id/coordinator`
  - `POST /api/work-items/:id/coordinator/pause` and `/resume`
  - `GET`/`PUT /api/projects/:id/coordinator`
  - `GET`/`PUT /api/admin/coordinator`
- **Safety.** Log entries store only codes, numbers, ids, dates and runner names. The portal writes the text from its
  own translations and never renders HTML from them. Phase A sends nothing to an AI.

## 1.56.0 — 2026-12-07

**Task views phase D: ทำได้ดี, my progress and learning tips.** Phase D of
[the task views proposal](docs/design/task-views-proposal.md) (D9, D10). Everything here is private: no ranking, no
comparison, nothing in reports or on status pages. Migration `0071_task_kudos` adds the `task_kudos` table, the
`department_settings.badges` switch and the `kudos` notification kind.

- **ทำได้ดี (well done).** A reviewer or approver who approves can add up to five fixed tags and a short note. It goes
  to the people whose accepted work fed the decision (never to themself; a send-back gives none). The receiver gets
  a portal notification only. A requester accepting the delivery can **Thank the team** (ขอบคุณทีม) the same way,
  with four tags. Kudos are stored apart from `result`, so the AI and later steps never read them.
- **Who can read it.** `GET /tasks/:id/kudos` returns only kudos where the caller is the receiver or the giver, or
  all of a project where the caller is a PM. Admins get nothing extra.
- **My progress (`/progress`).** Tasks done, accepted the first time, and kudos received, this month and the five
  before, with the latest kudos; a **My month** card on the to-do page links to it. `GET /me/stats` takes no person:
  nobody can read another person's numbers through the API.
- **Badges and streaks (D10).** Off by default; an admin turns them on in **System settings → AI**, card **Fun
  touches**. Four craft badges and a weekly streak, shown only to the person themself.
- **Learning tips.** A task shows up to three confirmed department or project knowledge entries tagged for its page
  (`#tip-requirements`, `#tip-code-review`, …), only those the viewer may read; after a send-back the card reads
  **Learn more** (เรียนรู้ต่อ). Staff only.
- **The drafter returns the form (§7.3).** An AI draft of requirements or test cases now carries the page's JSON as a
  `<!--yoda-view-->` note. The server checks it exactly like a person's submit (schema, view, cleaning) and drops it
  when it does not fit, so the text alone remains. The note is stripped from the text, and requesters never see the
  data. When the fields validate, the stored text is composed from them (then the draft), like a person's submit,
  within the 50,000-character result limit; over it, the fields are dropped. `noAi` projects run no AI tasks, so
  nothing changes there. A task whose workflow template is missing drafts text only and shows no tips.
- **Machine notes read by their JSON.** A `<!--meta-->`, `<!--yoda-result-->` or `<!--yoda-view-->` note now ends
  after its JSON object, so a `-->` inside a string (`"Menu --> Settings"`) no longer cuts it short and leaks the
  rest into the text. Models are also asked to write `-->` in the JSON as `--\u003e`. `stripMachineNotes` now also
  strips `yoda-view`.
- **Requesters' own thanks** show the receivers' names only, never the team's internal task titles.

## 1.55.0 — 2026-12-07

**Task views phase C: every kind of task has its own page.** Phase C of
[the task views proposal](docs/design/task-views-proposal.md) builds the remaining pages and the workflow editor's
task page section (D3). Each page saves structured data in `result.data` and the server writes the text that later
steps, the AI and the plain-text fallback read (D1). A missing item warns but never blocks a submit (D7). The
requester's page uses requester wording (D11). No migration: the data lives in the existing jsonb columns.

- **Accept the request (`intake`).** The summary the requester confirmed with the AI secretary is read into chips
  (type, urgency, system, users, wanted by); each chip can be fixed and an empty one is marked. The ticked gaps go to
  the requester as questions.
- **Design review (`design`, version 1).** Overview, screens, data, API and risks, each with a verdict (feasible,
  has comments, not feasible) and a comment when it is not a plain yes. Runner screens from 1.52 and image files from
  earlier steps open in a gallery (images only, fetched as blobs). A small diagram editor (10 boxes, 12 arrows) draws
  with the same component as the AI brief.
- **Test cases (`test-cases`).** Cases start from the accepted requirements' acceptance criteria, uncovered criteria
  are flagged, and the testing step's checklist now reads these cases first.
- **Code review (`code-review`).** The merge request, its pipeline and up to 300 changed files, a four-item checklist,
  and comments per file and line. **Send N comments to the AI** sends the change request with the comments as the
  result data, so the AI that wrote the code fixes them. When a person wrote the code the button says **Send back to
  the developer** (ส่งกลับให้ผู้พัฒนา).
- **Testing (`verify`).** Each case can link evidence: files attached to the result and defects already reported
  through Yoda Tester on this work item. A failed case links to Yoda Tester to report one. The server keeps only
  evidence that is attached to the result and defects of the same work item.
- **Deploy (`deploy`).** Approvals from earlier steps, the runbook as a checklist that records when each step was
  ticked, links, and a rollback with its reason. The server stamps those times (on draft save and submit); a time
  sent by the browser is ignored.
- **Accept the delivery (`acceptance`).** The requester ticks what was delivered (from the accepted requirements'
  stories), sees what was left out, and says whether they tried it. The delivery list reaches the requester as
  plain text; requirement data stays staff-only.
- **Workflow editor: task page section.** Per task: the page (only pages that fit the task), an **AI briefing** switch
  (`briefing: false` keeps the plain brief, read from the task's own saved template), up to 10 done-when items and an
  example of a good result, in Thai, English or both (one language shows in both, empty items are dropped; 300 and
  2,000 characters, checked on the server too). Every built-in template now names the page of each task.
- **Decisions with a page.** Approve and send-back on intake, design and code-review pages show the preview first and
  send the page's data with the decision.
- **Security.** No `v-html` anywhere in the new pages. Links are `http`/`https` only (checked on the server and the
  page) and open with `rel="noopener noreferrer"`. `result.data` is still stripped for requesters, all view data stays
  under 64 KB, and drafts are dropped on submit. Drafts are cleaned like a submit (evidence only from the person's own
  loose files, defects of the item, unique test case ids), and a case is UAT only from its own flag.
- Docs: [staff guide](docs/guides/staff.md#more-task-pages-155) ([ไทย](docs/guides/staff.th.md)) and the requester
  guide's "Accept the delivery". Screenshots in `docs/design/screenshots/task-page-c/`.
- Not in this release: the AI drafter returning view JSON directly (proposal §7.3); drafts still come in as text.

## 1.54.1 — 2026-12-07

**AI summaries of meeting topics work on OpenRouter, and a failure says why.** The topic "T-HIS mobile clinic
(offline) ควรใช้สถาปัตยกรรมแบบไหน?" (การประชุม › ประเด็นหารือ) showed only "สรุปประเด็นไม่สำเร็จ: AI เตรียมสรุปไม่สำเร็จ".
Root cause: every structured AI answer (topic summaries, a runner result's mapping onto its work item, knowledge drafts,
workflow choice, adaptive steps, and since 1.54.0 the AI task brief) asked the model for JSON through the AI SDK's `Output.object`. For OpenAI-compatible
providers (OpenRouter, DeepSeek, vLLM, Ollama) the SDK sends only `response_format: json_object`. It drops the
schema, so the model was never told the field names. The prompt never said "JSON" either, and DeepSeek's JSON mode
refuses a prompt without that word. The answer was then read strictly. A code fence, a sentence before or after the
object, a `<think>` block, an answer left in the reasoning field, or an option key written `A` instead of `a` all
failed as `invalid_output`. DeepSeek also thinks by default on OpenRouter, and that thinking counts against the
same 6,000-token limit, so a long think ended `length` and was treated as final without a retry. Every one of these
reached people as the same generic "AI เตรียมสรุปไม่สำเร็จ". A reproduction with a fake provider
(`test/ai-object-shapes.test.ts`) showed that only plain, exact JSON got through. No migration.

- **Structured answers read leniently** (`apps/core/src/ai/json-output.ts`). The JSON Schema and the word "JSON" go in
  the system prompt for every provider. The answer is found in a code fence, with text around it, after a `<think>`
  block, or in the reasoning field. A complete object that ends exactly at the limit is used. The model's text is
  never logged.
- **Room to think.** On OpenRouter (and OpenAI reasoning models), structured and plain-text AI calls get 4,000 output
  tokens for thinking on top of their own limit, and OpenRouter gets a low reasoning effort. Workflow choice (600
  tokens) and adaptive steps (400) on a fast role that thinks used to run out of room and quietly fall back.
- **One retry inside the call.** An empty answer, an answer with no usable object, a cut-off answer (retried with
  12,000 tokens of thinking room), or a timeout, rate limit, overload, network error or 5xx is tried once more right
  away. A 4xx or auth error is not. Each attempt is its own AI call log row.
- **Topic summaries.** Option keys are re-lettered a, b, c… by position. Missing pros and cons are left empty, a sixth
  option or more is dropped, and the recommended option follows its key whatever its case. The prompt says that a
  question with its details and no discussion yet is enough. It asks the model to state its assumptions and say what
  would help decide. An unusable answer now fails after the gateway's retry instead of three queue attempts (six
  billed calls). A provider outage still goes back to the queue.
- **Diagnosable failures.** The AI error log (ผู้ดูแล › AI › บันทึกข้อผิดพลาด) records the real class with a message that
  says what happened: the field that did not fit, text and reasoning length, finish reason, tokens, the output limit
  and reasoning, the model the provider served, and "after 2 attempts". A failed brief keeps the class and the log
  entry's id (`failClass`, `failureId`; also on the `discussion.brief_failed` event). Admins see "สาเหตุ: …" and
  **ดูบันทึกข้อผิดพลาด** under the warning. An error outside the AI call (building the prompt) is logged as `internal`.
- **Plain-text drafting** (the drafter, weekly status, chat summaries and titles, changelogs): `<think>` blocks are
  stripped from the answer. Thinking until the limit with no answer is `truncated` (retried with more room), not
  `empty_output`, and its log message gives the reasoning and token counts.

## 1.54.0 — 2026-12-06

**Task views, phase B** ([proposal](docs/design/task-views-proposal.md) §5, decisions D4–D6 and D8): the task
brief written by AI and **Ask AI** on the task page. Upgrading runs one migration (`0070_task_briefings`: the
`task_briefings` and `task_asks` tables, and a `feature` column with a task index on `ai_calls`). Runners and the extension need no
update.

### Added

- **AI task brief** (บรีฟงาน, D4): made on the light model the first time someone opens a task, cached under a hash
  of what it read (the request, the earlier results and their text attachments, feedback, the confirmed documents
  and decisions), and made again when that changes or on the refresh button, at most three times per task per day.
  The page shows the plain brief at once and swaps in the AI one when it arrives. `GET /api/tasks/:id/briefing`,
  `POST /api/tasks/:id/briefing/refresh` (staff).
- The AI answers with data our page draws (D8): the tiles, three to five steps, key facts each citing one of the
  sources it was given (a fact or link citing anything else is dropped), the links worth opening, and a small
  diagram drawn by our own SVG. Never HTML or markdown.
- **Ask AI** (ถาม AI): `POST /api/tasks/:id/ask` answers a question about one task from its brief's sources and the
  knowledge entries the question finds (those the asker may see), as plain paragraphs with their sources; a
  question that needs the code points to the agent task panel. 30 questions per task and 100 per person per
  day (429 `rate_limited`, reason `ask_limit` or `ask_person_limit`), taken before the model is called so
  parallel requests cannot pass them. Staff tasks only; AI tasks get no brief and no ถาม AI.
- Department knowledge in a brief or an answer links to the shared space's knowledge tab.
- The project's **AI** usage card shows **Task briefings** and **Ask AI on tasks** on their own lines
  (`features` in `GET /api/projects/:id/ai-usage`).

### Security

- Task material goes to the model as untrusted data inside fences, which the prompt tells it never to obey;
  titles are flattened to one line.
- Never sent to the AI (D6): projects without AI, sensitive defect reports and restricted requests (the
  patient-data and access floors). Their brief is the plain one, tagged **No AI**, and Ask AI is refused (409
  `invalid_state`, reason `ask_unavailable`). An item that becomes sensitive while its brief is made keeps none of
  it.
- Over budget (D5), the plain brief shows without a call; a failed call is not retried, on its own or by the
  queue (retry limit 0), and an open whose job was dropped as a duplicate does not use one of the day's briefs.
- A stored brief that read an attachment or knowledge entry since marked "do not send to AI" is dropped, not
  shown as stale.
- The material of a brief (30,000 characters of sources) and of a question (48,000 characters in all) is capped.
- A requester's task is briefed only from what its requester sees (no project knowledge), and anyone viewing it
  gets the four tiles without sources, model, refresh or Ask AI.

Screenshots: [docs/design/screenshots/task-page-ai](docs/design/screenshots/task-page-ai).

## 1.53.0 — 2026-12-06

**Development in phases.** When the approved design splits development into phases, Yoda runs each phase as its own
line of development: its own branch, merge request, checks, evidence and release item. Design:
[docs/design/dev-phases.md](docs/design/dev-phases.md); guide: [staff guide](docs/guides/staff.md#development-in-phases-153).
Upgrading runs one migration (`0069_dev_phases`: `work_items.parent_id`, and the `phase_plans` and `work_item_phases`
tables).

- **A phase plan.** When the step before a *repeat per phase* step completes and the approved text names at least two
  phases (`เฟส 1`, `ระยะที่ 2`, `phase 1`…), the AI drafts a plan: ordered phases with scope, acceptance criteria, test
  cases, what each waits for (the phase before, or nothing: parallel), and whether it may ship on its own. The step
  waits for it. A PM or SA confirms or edits it (propose); an auto-assign project applies it at once. **Ask the AI for
  a plan**, **Plan phases** by hand and **Run as one phase** are on the item's new **Development phases** card. A
  "do not send to AI" project plans by hand only.
- **Each phase is a work item.** A confirmed phase starts a child work item (same workflow, starting at the repeated
  step and finishing when that step is done), so every phase runs every task of the step (implement, tests, code
  review) with its own branch and merge request. The item's step completes when every phase is done or cancelled (at
  least one done); later steps run on the item as before.
- **When phases start.** A dependent phase starts from the default branch once the earlier phase's merge requests
  merged (default), or, if *stacked*, from the earlier phase's branch as soon as its code review is done. Phases with
  nothing to wait for start at once, in parallel.
- **Context between phases.** Each phase's AI gets the item's approved design, "this phase: n of m" with its scope,
  acceptance and test cases, and the earlier phases' results, merge requests and session digest. Its code task goes to
  the runner that worked the previous phase first.
- **Timeline.** The card shows *เฟส 1/3*, *เฟส 2/3*… with each phase's state (and what a waiting phase waits for),
  work item, merge requests with pipelines, and checks. A phase's page names the item it belongs to.
- **Changes are audited.** Add, split, reorder, edit, remove (not started) and cancel (not done) phases; once the plan
  is confirmed every change needs a reason and is recorded on the item's timeline with what changed.
- **Send back.** Sending a phase back to requirements or design sends the item back and holds the phases under way;
  they are redone from the start of the step when the item returns.
- **Releases.** Phase merge requests show in branch health and on the release page like other items, under the same
  merge gate (the phase's own code review; the item's design approvals). A phase that ships on its own needs a feature
  flag; other phases ship with the item: release trains add them once the item is past its release approvals. Phases
  get no issue of their own, so a phase merge request never closes the item's issue.
- **Safety rules (review).** A phase that ships on its own runs its own QC, UAT and release approvals before it can be
  released, and only a PM or SA confirms one (an auto-assign project leaves such a plan proposed, as when the step
  already started; the timeline says why); it never builds on a phase that ships with the item. The item's guard rails
  count its phases' change requests and unsure AI drafts. Sending the item back to development or before it (or
  reopening it) redoes every phase, done ones too, with the reason as feedback. Release-train projects stack a phase
  after a phase that ships with the item instead of waiting for a merge that waits for the release. Phase items are as
  sensitive as their item. A phase item is cancelled only as a phase (a reason, audited), cannot be moved or switched
  to another workflow, and reopens only within its phase; replacing a confirmed plan by the AI needs a reason. Defect
  items get no phases. Cancelling a phase whose work was already done cancels that work too: it never goes into a
  release and its open merge request is closed. A phase that ships on its own and is sent back from its own QC goes
  back by itself, without the item. Items in phases stay on their workflow version when a newer one repeats no step
  (or another). Runner evidence of a phase of a sensitive defect is kept from AI.
- **Workflow editor.** A step with a code change task can be marked **Repeat per phase** (`repeatPerPhase`, one per
  workflow, not the first step, not optional). The built-in *New feature* and *Software change* workflows set it on
  their development step.

## 1.52.0 — 2026-12-06

**A runner designs the screens and shows them as pictures**: the design step can ask a runner to design the UI. The
new built-in preset **ออกแบบหน้าจอ (UI mockup)** reads the requirements and the project's UI stack and conventions,
builds the screens as static HTML that mimics the real app, and the runner renders them headless at desktop and phone
widths in its sandbox container, handing back the screenshots, the prototype as a zip, a click-through video and a
design note. Reviewers comment per picture; **แก้ตามคอมเมนต์** sends the comments back to the same runner and agent
session as a new round. Upgrading runs one migration (`0064_ui_mockup`: comments on a task's files, the round and its
earlier round on agent tasks, the runner a revision waits for, and the `png`, `zip` and `webm` file formats). Runners
render mockups from 1.52.0 with the `browser` tool tag and Docker or Podman; older runners never take them.

- **The preset.** `ui-mockup`: reads the repositories (never writes them), no commands, report and files out
  (`png`, `zip`, `md`, `webm`), up to 30 files, 45 minutes and USD 3 by default, needs the `browser` tool tag. Started
  by a DEV, SA or PM of the project (the preset list and `POST …/agent-tasks` refuse other roles with 403) and by
  workflow steps (the workflow editor offers it for agent steps); never by the secretary, never moved to the built-in
  AI. A built-in preset may now name its starters, and `SA` is a starter role for presets.
- **The design step.** A template task may set `uiMockup: true`; **ร่างการออกแบบ** of `new-feature` and
  `software-change` does. Its page offers **ให้ runner ออกแบบหน้าจอ** (the runner dialog with the preset chosen).
  A step configured as a `ui-mockup` agent step runs it even when the project has no repository linked.
- **Rendering (runner).** The agent writes `mock/<screen>.html` and `mock/screens.json` (screens, an optional flow) and
  `out/design-note.md`; the runner renders each screen at 1440×900 and 390×844 with Playwright's Chromium in a
  throwaway container (`mockupImage`, `mockupPlaywright`; the checks' sandbox limits; the containers mount only a
  capture folder, plus `mock/` read-only while capturing, never the run folder with `in/` and the repositories; the
  Playwright install is the only step with a network; no network while rendering and only `file:`/`data:`
  requests), records the flow as `flow.webm`, zips `mock/` as `prototype.zip`, and attaches them titled per screen
  and width (only regular files the capture named, never a link). Never on the runner's own machine: without a
  container engine it hands back the zip and the note and says why. Core gives a UI mockup run its render time
  (10 minutes to prepare, 10 to capture) on top of the usual timeout grace, so it never ends a run still rendering.
- **Gallery and comments.** The task card shows the screens desktop and phone side by side; a picture opens large
  with its comments (`GET`/`POST /agent-tasks/:id/artifact-comments`, `DELETE /artifact-comments/:id`; event
  `agent_task.commented`). The preview shows PNG and WebM files; a zip is download only.
- **Revision rounds.** `POST /agent-tasks/:id/revise` (who may keep or discard it; needs an open comment or a note)
  opens the next round (at most 6) with the comments per picture in its goal and the earlier prototype and note as
  inputs and marks its comments sent (event `agent_task.revised`). The earlier round stays shown (`submitted`) and waits
  for the new one (`revision_in_progress`): only when the new round hands back its result is the earlier one set aside
  (`discarded`, reason `revised`, without handing its workflow step back). When the new round fails, expires or is
  cancelled, the earlier round is still the result (its workflow step untouched), its comments are open again, and it
  can be kept, discarded or revised again. The round waits for the runner that made the earlier one for the
  runner-affinity window (`waiting_for_home_runner` in the queue); that runner keeps the folder and agent session for
  7 days and resumes it. Another runner starts a fresh session with the earlier `prototype.zip` unpacked safely into
  `mock/` (regular files only, names checked, inside the folder, size and count limits). Keeping or discarding the last
  round removes the earlier rounds' draft files.
- **Screen spec.** `POST /agent-tasks/:id/save-spec` saves a kept mockup to knowledge as the runner's own knowledge
  is saved: a draft (`sourceKind` ai) document on the work item (or the project) for people to confirm, kept from the
  AI when the project or any of its files is "do not send to AI" (the design note, the screens and the prototype),
  once per task (event `agent_task.spec_saved`). Kept
  files are the work item's files, so later runner steps (implement, review, verify) get them as inputs.
- **Guard rails.** Synthetic data only and Thai labels for Thai projects (the preset's instructions), nothing in a
  "do not send to AI" project, the project's runner-minute budget and the task's cost cap apply to every round.

## 1.51.0 — 2026-12-06

**Task views, phase A** ([proposal](docs/design/task-views-proposal.md), decisions D1–D13 approved 2026-12-06): a
person's task opens on a page made for its kind of work. Upgrading runs one migration (`0067_task_drafts`: the
`task_drafts` table, one draft per task and person). Runners and the extension need no update.

### Added

- **The common frame** on the task page: progress (the work item's steps, this task's done-when count and the one
  next action), a plain task brief built from the template and the inputs without AI (D6), done-when items, a
  good example, and a **Text** tab that is always there.
- **Four views**: **Requirements** (user stories with acceptance criteria, out of scope, questions for the
  requester), **Questions** (the requester answers the team's questions one by one, or leaves one to the team),
  **Testing** (the test-case checklist, now the view's data) and **Approval** (what is being approved with each
  input's test counts; asking for changes takes a reason).
- **`result.data`** beside the result text (D1): the view's fields as structured JSON (at most 64 KB). The server
  always writes `result.text` from them and the person's own text, in the language they use, so the next step, the
  AI and every reader of the text keep working. Requesters get the text only, not `data`. Asking for changes
  still needs the person's own words; a reason alone is refused (422 `comment_required`). A form whose view does not fit the task is refused (422
  `view_mismatch`).
- **Template `view`** (D3): a workflow task may name its page (**Task page** in the workflow editor); left out, it
  follows from the task's key and type. Validation rejects a view the task cannot show (`view_ai`,
  `view_decision`, `view_not_decision`, `view_requester`). Templates may also give a task `checklist` items and an
  `example`.
- **Server-side drafts** (D12): `GET` and `PUT /api/tasks/:id/draft` keep the assignee's unsent form, text and
  ticked items; the page saves a second after typing stops. A draft goes when the task is submitted, accepted
  (including from the AI's draft or skipped), rejected or cancelled, or taken from its person (reassigned,
  unassigned, the person leaving the project, the item moved).
- **Submit preview**: the composed text and any done-when item not met, which warns and never blocks (D7).

### Changed

- Requester task pages use the requester's words throughout (D11): "what we need from you", "before you send",
  "write freely".
- A testing task's checklist is the Testing view: the marks go back as `result.data` and, as before, as
  `result.cases` and a table in the text.

Screenshots: [docs/design/screenshots/task-page](docs/design/screenshots/task-page).

## 1.50.1 — 2026-12-06

**A code task whose runner attached evidence opens again, and so do chat proposal cards.** From 1.42.0 a runner's run stores its evidence
(screenshots, the check summary, logs; D13) as files on the task with the role `evidence`. The database accepted
that role, but the shared Attachment shape did not, so `GET /tasks/:id` for any such task, and for the review task
that takes it as its input, answered 400 `validation` (logged nowhere). The task page showed only "โหลดข้อมูลไม่สำเร็จ ·
เกิดข้อผิดพลาด กรุณาลองใหม่". The work item page did not list task files, so it kept working. No migration.

- **The fix.** `evidence` is one of the attachment roles an Attachment may carry (`StoredAttachmentRole`; the
  extension still uploads only its defect roles). A stored role this build does not know now reads as none instead of
  failing the response.
- **Server errors are no longer silent or mislabelled.** A response core built that does not fit its own schema is a
  500, not a 400. Every unexpected error is logged with its request id and written to the admin error log
  (ผู้ดูแล → AI → บันทึกข้อผิดพลาด, feature **ข้อผิดพลาดของเซิร์ฟเวอร์ (API)**, with the route) under that id. The 500 carries the id
  (`{ error: 'internal', requestId }` and `X-Request-Id`). Request ids are UUIDs. A request that fails validation
  (400) is logged at warn level with its request id and the failing field paths, never the values.
- **One failing panel no longer fails the task page.** The status, step files, earlier results, result, agent tasks,
  test environment, work item and project panels each show their own error and **ลองใหม่** when their data or render
  fails; the rest of the page keeps working. The agent-task panel says so when its list cannot load instead of
  disappearing. For admins, an error box shows the request id, linked to its entry in the error log.
- **Chat proposal cards open again.** The chat loads its proposal cards from `/proposals` and `/me/todo` together;
  `/me/todo` failed the same way for anyone with a task carrying evidence on their list (a review task takes the
  code task's evidence as its input), and that dropped the proposals too. Every card, e.g. **ยืนยันการเปิดประเด็นพูดคุย**
  (raise a discussion), then showed only "ข้อเสนอ", with nothing to open, confirm or decline. `/me/todo` loads again. The
  two requests now load apart, and a card whose proposal cannot load says so, with **ลองใหม่** and, for admins, the
  request id.
## 1.50.0 — 2026-12-06

**Apply a runner's result to the work item ("ใช้ผลนี้กับงาน")**: when a "ให้ runner ช่วย" task on a work item hands
back its result, people no longer read it and redo the step by hand. **ใช้ผลนี้กับงาน** on the result asks the AI to
map it onto the item's current step: the result each open task needs (with the runner's files as its outputs),
answers to the item's open questions, a send-back (D14) when information from an earlier step is missing, and
follow-up work. A preview shows what will change (each task's result now and after, as a diff); people edit, keep or
leave out each part, then confirm. Upgrading runs one migration (`0066_runner_result_apply`: the draft and its state
on the agent task, and when a scheduled automatic apply lands). Runners need no update; a 1.50.0 runner also reports
what it could not find out (`"missing"` in its result note), which keeps such a result from applying on its own.

- **Who applies what.** A task's result is applied only by that task's assignee, through the same submit as by hand
  (role, OWNER independence and the rest apply); an answer is posted as the person's opinion on the question; a
  send-back follows D14's rules (an assignee of the step or a PM); a follow-up becomes a `create_work_item` proposal a
  PM decides. The person who asked, a PM or an assignee of an open task of the step may make or discard the draft.
  Everything applies together or not at all (409 `work_item_moved` when the item left the step the draft was made
  for: draft again).
- **What the AI never does.** Approvals and reviews are never targets (409 `approval_not_applicable`), nor gates, tasks
  a policy floor rests on, a requester's or an OWNER's task, or AI tasks with their own run. The preview lists them as
  "ไม่ทำแทน" with the reason. A workflow step's own agent task keeps its "เก็บไว้" flow. Without a model (or when the AI
  fails) the draft is the whole report on the step's one open task, marked unsure.
- **`auto-assign` projects.** After a result is submitted the draft is made at once. A low-risk one (only results for
  plain people's tasks assigned to the person who asked the runner, the run and the mapping confident, nothing
  missing, the run complete, not a sensitive defect) is scheduled to land after 10 minutes: the assignees and the
  person who asked are told, and the card shows the time with **ยกเลิก ไม่ต้องใช้อัตโนมัติ** (the undo, which leaves
  it a draft). A task of someone else always waits for its assignee to confirm. When it lands it checks everything
  again: the project not no-AI, the item not sensitive, and each task exactly as it was scheduled (same assignee, not
  started, not changed); otherwise the apply fails, changes nothing, and the asker and assignees are told. It lands as
  the system (task accepted with reason `runner_result`, naming the run, the apply and who asked the runner).
  Anything else waits for a person, and the card says why. `propose` projects never apply on their own.
- **The runner knows the step.** A person's or the assistant's agent task on a work item now gets the item's current
  step in its brief: the open tasks with what each needs (approvals and reviews marked as people's), the open
  questions, the send-back steps, and how to shape the result to finish them, looking things up in the repositories,
  merge requests and knowledge instead of asking.
- **Audit.** `agent_task.apply_drafted`, `.apply_scheduled`, `.apply_cancelled`, `.apply_discarded`, `.applied` (who,
  the run, whether it was edited, what it changed) and `.apply_failed` on the item's timeline; each accepted task names
  the agent task and run it came from. API: `GET /agent-tasks/:id/apply`, `POST /agent-tasks/:id/apply/draft`,
  `POST /agent-tasks/:id/apply`, `POST /agent-tasks/:id/apply/discard`, `POST /agent-tasks/:id/apply/cancel`.

## 1.49.0 — 2026-12-06

**Knowledge captured during work**: Yoda drafts project knowledge at the stable points of a work item's work, not
only when it closes, and people confirm it on the work item. Upgrading runs one migration (`0065_knowledge_capture`:
the `knowledge_captures` table, one row per capture point reached, with its draft and the entry it updates). Runners
and the extension need no update.

- **Capture points.** A workflow task names what it records (`capture`): `requirements` when the scope is signed
  off, `design` when the design is approved (a design document, and new versions of the module or system entries it
  changes), `tests` when tests pass (the feature's test case set, a regression suite), all on a review, approval or
  human task; and `code` on the code-change task, drafted when the item's code merges (new versions of the changed
  modules' entries and new conventions, citing the changed files at the merged commit; entries citing those files go
  to one `refresh` agent task, the 1.21 machinery). Answers to questions (a discussion decided), send-backs and PM
  decisions given with a reason become ข้อตัดสินใจ drafts unless the workflow sets `captureDecisions: false`. The
  built-in New feature, Software change, Bug fix and Quick change workflows capture at those points; the workflow
  editor has **บันทึกความรู้ / Record knowledge** on each task and a switch for decisions.
- **No noise.** The `knowledge-capture` job (one per work item, 45 seconds after a trigger) drafts every waiting
  capture of the item in one AI call. It looks for entries on the same topic first (the hybrid trigram and embedding
  search, and entries citing the same work item or files) and proposes a new version of one of them rather than a
  duplicate; a later capture on the same topic updates the item's own earlier draft still waiting. Someone else's
  draft is never written over, and a proposal another reviewer is looking at is never replaced (the new proposal
  waits beside it). Drafts are AI drafts (รอตรวจ). `auto-assign` projects confirm a draft by themselves only when it
  is a brand-new entry (never a new version of existing knowledge), at high confidence, with full sources for its
  kind: requirements and design rest on staff results and a staff sign-off; code on the changed files at the merged
  commit; tests on staff QC results and the test cases; decisions on a staff decider. Requester-authored text never
  counts as a source, and any of it in the material leaves the draft for a person.
- **ความรู้ที่จะบันทึก / Knowledge to record.** The work item page and each task's page list the waiting drafts: a
  new entry's text, or the change side by side with the current entry. The people of the step (its roles and
  assignee, the person who decided), the project's PMs and admins **ยืนยัน / Confirm** in one click, edit before
  confirming, or **ไม่บันทึก / Do not record** (`GET /work-items/:id/knowledge-captures`,
  `POST /knowledge-captures/:id/confirm`, `POST /knowledge-captures/:id/drop`). The drafts are in the knowledge page's
  **Needs review** too, marked **จากงาน / From work**; deciding them there updates the work item.
- **Guard rails.** Never for no-AI projects, sensitive defects or requests that need the patient-data or access
  policy, and never from material marked "do not send to AI". Every captured entry cites its work item and task
  (a new `{ workItemId, taskId }` source, linked from the reader) and, for code, the files at the merged commit.
  Capture uses the project's AI budget: refused calls are recorded as skipped (งบ AI หมด) and nothing is retried. At
  most 40 capture calls per project and day (Asia/Bangkok, `CAPTURE_DAILY_CALLS`); captures past it are skipped
  (`daily_limit`). Entries whose file is marked "do not send to AI" are never read as candidates. Confirming checks
  again: when the project stopped sending to AI or the item became sensitive since the draft, nothing is confirmed
  (409 `capture_no_ai` / `capture_sensitive`), the capture is skipped with the reason and the draft is marked "do not
  send to AI" and stays in Needs review for a person.
- **Fix: the workflow editor went blank** on a workflow carrying a policy tag (`production`, …): working out the
  🔒 tasks cloned the editor's reactive copy, which the browser refuses (`DataCloneError`).

## 1.48.0 — 2026-12-06

**What each step reads**: a task now gets the accepted results of the earlier steps it needs, not only of the task it
starts after in its own step. Before, a developer's code task (and its runner) never saw the approved design, the
clarified requirements or the signed-off scope, and the drafted test cases were used by nothing. No migration; the
built-in workflows get new versions on upgrade (work items in flight keep theirs, D8, and read the key outputs through
the fallback below). Runners 1.48 report each test case; older runners still read the inputs.

- **Inputs across steps.** A template task may list `inputs`: tasks of an earlier step, or other tasks of its own
  step, whose latest accepted results it reads without waiting for them (`dependsOn` still orders a step). New
  feature and Software change: the design reads the clarified requirements and the exploration; the code task reads
  the requirements, the design, the exploration and the test cases; the test cases are drafted from the requirements
  and the design; the code review reads the design and the test cases; testing and UAT read the test cases and the
  requirements; the delivery acceptance reads the requirements. Bug fix feeds the investigation to the test cases, the
  code, its review and the testing. The other built-ins pass each result on (the approval note to the work, the work
  to its review, an incident's investigation to the restore and the post-incident review). Approvals and policy floors
  are unchanged.
- **Key outputs and the fallback.** A task may say its result is the `requirements`, the `design` or the `test-cases`
  (`produces`); inputs carry that `kind` (a chip on the task page, a label in the runner's context). An AI task with
  no inputs of its own (a custom workflow, or a version from before 1.48: the built-in keys stand in) reads the earlier
  steps' requirements and design, and a code task the test cases too. Agent steps (exploration, investigation) now get
  their inputs' text in the agent's prompt, and a runner step's files include its inputs' files.
- **Test cases are the acceptance checklist.** The test cases are drafted as `TC-1: …` items (`[UAT]` for the
  requester's). The runner's definition of done (D1a) treats each case as an acceptance criterion: an automated test
  for each where feasible, and one line per case in the summary and in `test-cases.txt` (pass, fail, or not automated
  and why).
- **Test cases accepted late.** The test cases are drafted beside the code, which does not wait for them. Accepted
  before the runner starts, they are in its context; accepted after it started, once its change is done and its review
  is open, Yoda sends the code back to the same agent session (session affinity) with a note to check the change
  against them; the open review is set back and opens again when the code is done. Never twice for one acceptance.
- **The testing checklist.** A person's testing task (Test / Verify, UAT) with test cases shows them as a checklist:
  pass, fail or not run and a note per case, evidence attached below. It goes back as the result: a table in the text
  and `cases` on the result (`{ id, title, status, note }`); a failed case points to Yoda Tester to report the defect
  on the work item. A requester's UAT lists the `[UAT]` cases, or all when none is marked.
- **Requesters see only what they confirm.** A requester's task reads the last task it follows (as before) and, of
  its inputs, only the requirements and the test cases: never staff notes such as code, test results or the design.
  `cases` never reaches a requester's view of a staff result.
- **Workflow editor.** The task panel shows and edits what a task reads (*Reads*) and its *Key output*. An input that
  is not a task of the same or an earlier step, the task itself, or one it already starts after is an error
  (`bad_input`, `input_self`, `input_duplicate`); a code task that reads nothing is a warning (`code_without_inputs`).
  Renaming, removing or moving tasks and steps keeps inputs valid.

## 1.47.2 — 2026-12-06

**A step task shows the runner working on it.** On a work item whose step was being worked by a runner (a workflow
step with `"capability": "agent"`: its agent task running on a runner), the page said "not started" and
"unassigned", and the step's chip said "waiting for a free runner". Root cause: a workflow agent step runs as its own
agent task, and its run is recorded on that agent task (`agent_runs.agent_task_id`), not on the step task; the task
summary only looked for runs of the task itself, so it found none. The step task itself stays `open` while the agent
works, by design (the result comes back through it). No migration.

- **The run of a step's agent task counts as the step's run.** The work item page and the task page
  read a step task's latest run from its own runs and from those of its agent tasks (whichever started last). While
  it runs, the step shows "In progress · runner <name>" (in Thai "กำลังทำ · runner <name>") instead of "not started"
  and "unassigned", and the "waiting for a free runner" chip goes away. The session button opens the agent task's
  session.
- **Waiting shows why.** An AI step task still waiting for a runner now shows the same reason the runner queue gives
  (no runner online, runners paused, a budget used up, and so on), under its "waiting for a free runner" chip.
- **Live.** Run claims, heartbeats and ends already notify the work item, so both pages update without a reload, for
  workflow task runs and agent task runs alike.

## 1.47.1 — 2026-12-06

**The chat answers a long, many-part request instead of failing.** A long Thai request (five numbered requirements
about patient registration, coverage, insurance and the cashier page) failed twice with "ผู้ช่วยตอบไม่สำเร็จ", and the
AI error log said only `empty_output`. Root cause: on the OpenRouter provider (DeepSeek models) the model returns its
thinking in a separate `reasoning` field, and that thinking counts against the same output limit as the answer
(4,000 tokens). On a large request it thought until the limit and stopped (`finish_reason: length`) with no answer
text; the OpenAI client Yoda used for OpenAI-compatible providers dropped the thinking, so the step looked empty and
the reply failed. Upgrading runs one migration (`0064_ai_call_history`: a `history` column on the AI call log).

- **Room to think, and an answer anyway.** When reasoning is on, each step gets room for thinking on top of the
  answer's 4,000 tokens (low +4,000, medium +12,000, high +24,000; billed as used). A run whose last step has no answer
  text (it only thought, it was empty, or it stopped on tool calls) gets one more step with tools off and thinking at
  its lowest, told to answer from what it has; for a big request it answers each part briefly and offers to create
  work items or ask a runner. An answer cut at the output limit is kept and says it is incomplete; if no answer comes,
  what the model wrote along the way is shown as a partial answer, never the generic failure.
- **OpenAI-compatible providers.** Providers other than OpenAI itself (OpenRouter, DeepSeek, vLLM, Ollama, …) now chat
  through the AI SDK's OpenAI-compatible client: the thinking they return (`reasoning` / `reasoning_content`) is read,
  and sent back on tool steps (DeepSeek's thinking mode needs it). OpenRouter models get the reasoning level as
  OpenRouter's own `reasoning.effort` (the provider's reasoning ceiling applies); their raw thinking is never shown.
  An OpenRouter `~` alias is sent as is; the error log names the dated model it resolved to.
- **A self-explaining error log.** An `empty_output` failure now records its steps and stop reason, and its message
  says what happened: each step's kind and finish reason, input, output and reasoning tokens, the output limit and
  reasoning level, the model the provider served, how the extra answer step went, and the history sent.
- **History by relevance and freshness.** The reply no longer sends the last 30 messages as they are. The open turn and
  the last 8 messages always go; older ones (of the last 80) only when they share enough with the question
  (character trigrams, which work for Thai) and are under 24 hours old, or share a lot whatever their age. Repeated
  questions (retries) go once, and older cards that asked for a pick are left out; the rolling summary covers the
  rest. A long question unlike everything before it is a new topic: only it (and the summary) goes, and the reply
  offers **เริ่มบทสนทนาใหม่**. The AI call log records what was sent and dropped (`ai_calls.history`).
- **Machine notes never show.** `<!--meta …-->` and `<!--yoda-result …-->` notes are stripped wherever a model put
  them (inside a code fence, before more text, twice, cut off at the limit) from drafts, agent reports, chat answers
  and GitLab issue text, and the portal strips any left in older text before rendering.
- **Look it up, don't ask.** The drafter, the chat and runners are told to search for earlier issues, merge requests
  (their numbers and what they changed), work items and knowledge before listing anything as an open question.
- **Settings hint.** System settings › AI warns under a chat role's model when it is one that thinks at length
  (DeepSeek R1 / reasoner / pro, QwQ, `-thinking`, o-series).

## 1.47.0 — 2026-12-05

**Import a branch or merge request made outside Yoda**: a work item can take over a branch someone pushed by hand, or
a merge/pull request opened outside Yoda, and a runner continues it. Yoda records the branch and its merge request on
the item, reads the request's state, head, pipeline and comments, and writes an AI summary of what the branch already
does; the item's code tasks then work on that branch instead of a `yoda/…` one. Upgrading runs one migration
(`0063_imported_branches`: the imported branch, its head, its writers, the code host repository it is on, who
imported it and when, on the item's repository link, with one imported branch per item and per code host repository
branch). Runners continue an imported
branch from 1.47.0; older runners never take those tasks, and nothing else changes for them.

- **From a work item or a merge request.** **นำเข้า branch / MR** on the item's Code card (a DEV or the PM of the
  project, or an admin) takes a merge/pull request URL, or one of the project's repositories and a branch. The
  Repositories tab has **นำเข้าจาก MR / branch**, which makes a new work item from one, with the workflow and title
  chosen there. A preview shows the request, its author, the commits and files the base does not have, and anything
  that blocks the import; the person picks the step to start from (up to the code step, never past a step that holds
  a policy floor). Going back reopens the item there; going forward records the steps passed by.
- **Required approvals are not skipped silently.** A start step after a required review or approval not yet done
  (not optional, in a step that is not optional) is open only to a PM of the project or an admin, with a reason
  (403 `waiver_needs_pm`, 422 `waive_reason_required`); each approval passed is recorded as
  `work_item.approval_waived` (the reason, the task), never as done. A new item starts by default at the furthest
  step that passes none. On an item an import moved forward, the merge gate treats a required review or approval up to
  the code step that was never started as missing (`review_missing`) unless a PM waived it; a policy floor is never waived. The steps endpoint
  lists what each step waives and whether the caller may (`waives`, `canWaive`).
- **What is refused.** Only repositories linked to the project; never a fork's branch, the default branch, a
  protected branch, a release or stream branch, a merged or closed request, or a branch (or request) another work item
  has. A branch that moved since the preview is refused too (`head_moved`): look again.
- **What it records.** The request is linked to the item (its implement task stays open for the runner; the request
  does not finish it), with its pipeline, target branch and existing review comments (the review-comments flow, as for
  a request Yoda opened). Its writers are kept: every commit author and committer the host lists (emails, and the
  host login and id where the host links the commit to an account) and the request's author. They are matched to
  people by email or host login, never by display name, and every one matched is an implementer for the merge gate's
  independence rule; when a writer matches nobody or the host cut the commit list, the importer counts as one too, and
  the Code card flags it. The import and the unlink are audit events (`code.branch_imported`, `code.branch_unlinked`). The
  AI summary is a knowledge entry on the item (a plain list of commits and files when AI is off for the project or the
  item is a sensitive defect). The branch's text (the request's title and description, commit messages, file names,
  the diff) goes to the model between markers carrying a random id it cannot close, as data, never instructions; the
  stored summary says where it comes from. A new item's description links to the request instead of copying its text,
  so the AI developer never reads it as the request.
- **Runners continue the branch.** The context pack names the imported branch; the runner fetches its commits and
  works on top. A runner writes only where the project's agent-write policy and repository list allow: a repository
  not on the list is still tracked, but its code tasks are left to people. Before each push the runner reads the
  branch on the server, and when someone pushed after it fetched, it pushes nothing and asks a person instead
  (`code.push_held`); answered, a kept session merges their commits in (a merge commit, never a rebase) and continues.
  The runner never force-pushes. Right before each push it also asks core (`check_push`) whether the run is still
  live, the branch still imported into the item and the repository still on the agent-write list; refused, it pushes
  nothing and releases the task.
- **Tracking.** Imported requests show in branch health and the release view like Yoda's own, and phase C/D's merge,
  update and conflict-resolution gates apply to them.
- **Unlink.** **ยกเลิกการเชื่อม** detaches the branch and its request from the item without touching the code host;
  the item's next code task goes back to a `yoda/…` branch. A run under way on the item is released
  (`import_unlinked`).
- **One branch, one item, across projects.** Two projects may link the same repository: a branch imported in one is
  `linked_elsewhere` in the other (the key is the code host and its repository id, not the project's link). A repository with an imported branch cannot be removed
  from the item until it is unlinked.

## 1.46.0 — 2026-12-05

**Assisted conflict resolution and release trains** (large-project phase D, with the owner's D5/D6 change): when
branch health or the release view finds a conflict, a runner agent proposes a resolution on its own branch and merge
request, Yoda shows the diff and the sandboxed checks, and a person confirms or overrides it; only then does Yoda
merge it into the item's branch through the host, with phase C's guards. Release trains open a project's or a
stream's next release on a schedule, with the ready items and what the last one held. Upgrading runs one migration
(`0062_conflicts_release_train`: `conflict_resolutions`, `release_trains`, the releases' train and departure, the
release items' carry-over, and the new preset, notification kind and write-branch checks). Conflict resolution needs
runners 1.46.0 with `agentWrite` on; nothing else changes for older runners.

- **AI proposes, a person decides (D5).** A conflicting merge request shows **ให้ AI แก้ conflict** on the item's Code
  card and on the release page (a DEV, the PM or the stream lead who may grant agent writes; the repository must be on
  the project's agent-write list, as for any write task). A runner copies the item
  branch to `yoda/<id8>-resolve-<n>`, merges the target in (a merge commit, never a rebase or force push), lets the
  agent resolve each conflicted file (no git, no commands; one note per file on how it was resolved), refuses to
  commit while any conflict marker is left, runs the repository's dev profile checks in its sandbox (as for a code
  run), pushes, and opens a resolution merge request **into the item branch** (never the default branch). A merge
  driver configured in the clone is refused. One live resolution per merge request; a run that fails or expires marks
  it failed and a new attempt may be asked.
- **The resolution page.** `/conflict-resolutions/<id>` shows the item, both merge requests, the commits (item, target,
  resolve), the AI's confidence and summary, the checks (where they ran and at which commit), and the **resolution
  delta**: what the resolution changes against git's own merge of the two sides (`git merge-tree`, computed by the
  runner, again after each edit), with the AI's note on each conflicted file and any other file marked; without a
  delta, the host's compare of the item and resolve commits. It is *proposed* only
  when the checks passed in a sandbox (a container, or the runner machine where an admin allows it) at the pushed
  commit and the AI is not unsure; otherwise *needs a person* with the reason.
- **Confirm or override (D6 guards).** Confirm is open only when the whole diff is on the page (a cut or unreadable
  diff blocks it) and to a DEV, the PM or the stream lead who did not implement the item, did not request it on a
  policy workflow, did not ask for the last checks, did not push an edit to the resolve branch (people matched by the
  commits' emails; a commit matching no one blocks confirm), and does not own a runner that made or checked it. The confirmation
  binds the resolve branch head and the item branch head shown, re-read from the host; it expires after an hour.
  Yoda then merges the resolution merge request at exactly that commit (sha-pinned) after checking again that
  neither branch moved; a push, an expired confirmation or a host refusal stops it with the reason. A
  production-bound target also needs the PM or lead and a passed production readiness check. Overrides: **แก้เอง**
  (push to the resolve branch, then **ตรวจใหม่** runs the checks only, no agent, and confirm waits for them to pass at
  the new head), **ไม่รับ** (Yoda closes the resolution merge request), **แก้เองบนโฮสต์**. Every step is a
  `conflict.*` event with its actor and reason. The code review still counts after an applied resolution only when the
  resolution changed nothing beyond the conflicted files (on the delta and on the host's file lists) and someone
  independent of the code and the review confirmed it; otherwise the item needs a new code review. The merge commit
  is taken from the host's answer or the merged change request, never the branch head.
- **Release trains.** The project's **รุ่น** tab has **รถไฟรุ่น**: a train for the project or a stream departs weekly,
  every two weeks or monthly at a Bangkok time. `leadDays` before a departure (job `release-train-tick`, every
  15 minutes) Yoda opens the train's release (next minor version, the departure as its target) with the items of its
  scope that are ready to merge or merged and in no release yet, and carries over what the train's earlier releases
  held or did not merge (shown as *ยกมาจาก vX*; a held item stays held, with its reason, until someone lifts it). The PM and the
  stream lead get a **ความคืบหน้ารุ่นและรถไฟรุ่น** notification when it opens and when it departs. People still
  confirm every merge and the tag.
- **Hosts.** New host calls: the compare of two commits (GitLab `repository/compare`, straight or against the merge
  base; GitHub `compare/base...head`; with the commits' emails; at most 100 files shown, 20,000 characters each) and
  closing a change request. Runners need git 2.38 or later for the resolution delta.

## 1.45.0 — 2026-12-05

**Streams and release management** (large-project phase C): a project can be split into streams with their own
leads; every item's merge request shows how far it is behind its target branch and whether it conflicts; a release
view proposes the merge order, the version and the changelog, and after a person confirms, Yoda merges, cuts the
branch, tags and publishes the release through GitLab or GitHub. Upgrading runs one migration
(`0061_streams_releases`: `streams`, `releases`, `release_items`, the items' stream, feature flag and breaking mark,
merge request health columns, and the project's release-branches setting). Runners need 1.45.0 only for items in a
stream that uses its own branch; trunk-based work runs on older runners as before.

- **Streams (D1, D2).** A project's new **สายงาน** tab lists its streams (one level, optional): Thai and English
  name, a key, a lead, a status (planning, active, awaiting release, released, paused) and item counts. A PM creates
  and edits them; the lead must be a project member. A stream lead runs the stream's items like a PM (assign, edit,
  move, cancel, release planning for those items) but never approves in place of a policy role, and cannot change
  the stream's lead or branching. When every item is done the tab suggests *awaiting release*. An item's stream,
  feature flag and *breaking* mark are set from the item page.
- **Trunk-based by default, stream branches opt-in (D3).** Items merge into the default branch, ideally behind the
  feature flag the item names (the AI is told the flag and the base branch in its context pack). A stream can use
  its own branch `stream/<key>` instead: a PM or the lead creates it in every repository from the tab, after which
  code tasks branch from it and their merge requests target it. The branching cannot change once the branch exists.
- **Branch health and update on demand (D4, D5 detection).** Each open merge request records its target branch, how
  many commits it is behind, whether it conflicts, and which other open merge requests change the same files. It is
  refreshed on webhooks, after a merge into its target, and in a nightly sweep (04:45). The item's **Code** card
  shows it; a DEV, a PM or the stream lead presses **อัปเดตจาก main** to merge the target into the item's branch
  (GitLab: through a short-lived merge request; GitHub: *update branch*). A conflict is shown, never resolved
  (AI conflict resolution is phase D).
- **Release view (D6, D7).** A project's **รุ่น** tab and release page: add items one by one or a whole stream, hold
  an item out (with a reason; its feature flag is listed to keep off), freeze (cutting `release/x.y` when the
  project's **ตัดสาขา release/x.y ตอนล็อกรุ่น** is on), and see each item's status (ready to merge, merged, ready to
  ship, blocked with the reason). Yoda proposes the merge order (fixes first, no overlap first, fewer files, breaking
  last) with the reason per item; a person reorders, skips or marks items done on the host, then confirms. Yoda
  merges one item at a time, waits for running pipelines, and stops at the first refusal with the host's reason;
  protected branches and the host's approvals still apply. Yoda suggests the version (semver from the previous release: breaking → major, a feature →
  minor, else patch) and drafts the changelog in Thai and English (AI when allowed for the project, otherwise from
  the item list; a sensitive defect gets a neutral line). A PM tags `v<version>` in every repository and creates the
  host release with the changelog, or records a tag made by hand. Every action is an audit event with its actor.
- **A release merge never stands in for a review (security review).** An item is *ready to merge* only when every
  review and approval of its workflow up to the code is done: the current attempt, approved by a person (never the
  system), the code review by someone other than the implementer and the requester and of the commits the merge
  request is at now, policy floors by people their rules allow, and no rework under way. Only a PM or an admin
  confirms, never for an item they implemented (or requested, on a policy workflow). The confirmation is bound to each
  merge request's head commit and each target branch's head as shown; it expires after an hour, and a push to either
  side, a lost PM role or a gate that no longer holds stops the run for a new confirmation. Yoda merges with the
  host's sha-pinned merge. A release merge never approves a code review: an open one is marked *merged by a release,
  review missing* (`code.review_missing`) and holds the item. Into a production-bound branch (the branch the
  repository's production readiness check names, or the default branch of a production workflow) the readiness check
  must pass and the confirmer must not be the reviewer. Items cannot be removed or added while a merge runs. Tags
  point at the exact commit of the release's last merge (a branch that moved on is not tagged). The audit records the
  confirmed heads and target commits, each merge's before and after commits, the tagged commits and the published
  notes, with the confirming person as the actor. Patient-data and access items get a neutral changelog line (before
  any AI drafting, never for a no-AI project), the tag refuses notes naming them, and a public repository needs an
  acknowledgement. GitLab webhooks now record the merge request's head commit.
- **Host tokens.** The release actions write to the code host: GitLab needs the `api` scope with Developer access, no
  more (where a branch or tag is protected for Maintainers, a person merges or tags on the host); a GitHub App asks for `contents: write` only on those calls (the Yoda App
  manifest already grants it), and a GitHub token needs `contents` and `pull_requests` write.

## 1.44.0 — 2026-12-04

**Runner continuity** (large-project phase B): follow-ups on AI code go back to the runner that wrote it and continue
the same agent session; merge request comments reach the AI only when a member sends them; failed pipelines get a
bounded automatic fix. Upgrading runs one migration (`0060_runner_continuity`: `work_sessions`, `review_comments`,
the tasks' home runner, and two runner settings). Update runners to 1.44.0 to keep sessions; older runners keep
working as before (always a fresh session).

- **Follow-ups on the same runner (D8).** A follow-up on a code task (a change request, review comments, a failed
  pipeline, an answer to the AI's question) is offered only to the runner holding its agent session for 10 minutes
  while it is online (**Runners → settings → Follow-ups stay with their runner**, 0–120, 0 turns it off). That runner
  resumes the same Claude Code session (`claude --resume`) in the kept worktree, bringing in commits someone pushed
  meanwhile. Other runners get a digest of the last session (decided, tried, still open) in the handover. The
  runner queue shows *waiting for its runner (n min)*.
- **Kept worktrees (D9).** Runners keep a code run's worktree and session until core says the item's merge request is
  merged or closed, the item is no longer active, or it has been idle 7 days, and at most `keepWorktreesGb` (runner
  config, default 10 GB, oldest dropped first). A sweep every 30 minutes cleans up the worktree, local branch and
  Claude session files. New MCP tool `kept_sessions`.
- **Review comments (D10).** GitLab MR notes and GitHub PR comments, reviews and review comments are stored with their
  file and line and listed on the item's **Code** card. A DEV, a PM or the code review's assignee picks open ones and
  presses **ส่งให้ AI แก้**; that closes the open code review as *changes* and gives the code task a new attempt with
  the comments (redacted). **Request changes** also sends the open comments. The list shows members' comments
  first, newest first, 20 at a time, and can hide non-members' comments. A comment edited on the code host is
  marked **แก้ไขแล้ว — ต้องดูใหม่** (a sent one opens again), and a send names the version shown: an edit since then
  refuses it (`comment_changed`).
- **Automatic pipeline fixes (D10).** A failed pipeline (GitLab) or failed checks (GitHub) on an item's open merge
  request send the code task back to the AI with the failed jobs' log tails, once per pipeline and at most twice per
  item per day (**Runners → settings → AI fixes failed pipelines**, on by default). Past the limit the timeline says
  *Automatic pipeline fix skipped*. A sensitive defect's job logs are neither read nor sent.
- **Guards on the session digest and the affinity.** The digest is stored redacted and left out of the pack when the
  item is (or became) a sensitive defect or its project is "do not send to AI". Nobody waits for a home runner that
  could not take the follow-up now (offline, on demand, without `code-change`, at capacity, outside its hours, paused,
  or its owner no longer a project member).
- Sandboxed checks, the write policy and git isolation apply unchanged to resumed runs.

## 1.43.0 — 2026-12-04

**งานส่วนกลาง** (*Shared work*): a built-in space for work that belongs to no project. Upgrading runs one migration
(`0059_shared_space`: a `projects.kind` column, the `MEMBER` member role, `project_members.auto_roles`, the shared
space itself with every current staff member in it, and a trigger that keeps it from being deleted). Runners need no update.

- **One shared space per department.** It is a project (work items, workflows, knowledge, agent tasks, chat focus)
  that cannot be deleted or archived and has no repositories by default. Core creates it on upgrade and at every
  start when it is missing. It is listed first on **Projects**, **Status** and the to-do's *New work item* menu, with
  its own icon (`mdi-folder-account-outline`), and **งานส่วนกลาง** in the side menu (`/shared`) opens it.
- **Everyone is a member; coordinators triage.** Every staff member joins it on their next request (staff at the
  upgrade are added at once) with the new `MEMBER` role: they see it and create items, and no task goes to them
  automatically. Its PMs are shown as **ผู้ดูแลงานส่วนกลาง** (*Shared work coordinators*), take its intake and
  triage, and default to the administrators; an admin or coordinator changes them on *Members & settings*. Staff
  cannot be removed from it (409 `shared_space_member`); `MEMBER` is refused in ordinary projects (422
  `member_role_shared_only`).
- **Only staff, kept in step.** Membership is re-synced on each person's requests (at once when their staff or
  administrator status changes, else at most every ten minutes), at every start, and when an administrator changes
  someone's staff or administrator status (People, or recovery). A person who is no longer staff leaves it and their
  tasks there go back to the coordinators; an administrator becomes a coordinator, and one who is no longer an
  administrator steps down to `MEMBER` (their PM tasks go back). Roles set by hand on *Edit roles*
  (`auto_roles = false`) are left alone, so a coordinator made on purpose stays one while they are staff. Seeing the
  shared space and acting on its tasks also check staff status, not only the member row. *Edit roles* notes that a
  coordinator also sees the department's proposals that have no project yet, as any PM does.
- **Routing.** The secretary's `find_project` returns the shared space with every lookup, and when nothing matches
  it offers **งานส่วนกลาง** next to "propose a new project". Requesters may file requests there (it is in every
  requester's intake projects). Code work is still sent to a project with its repository.
- **Workflows.** A new built-in **งานทั่วไป** (*Quick task*, `quick-task`, request type `task`): accept, an AI
  outline (`draft-text`), do it, the requester accepts. The shared space offers the workflows without code (quick
  task, data request, research, document or meeting, access request, plus incident and infrastructure change);
  bug, change and feature requests there start as a quick task. The AI workflow choice applies as everywhere.
- **Agent work without repositories.** Research, web lookups, documents, minutes, decks and work on uploaded files
  run there as light runs or on agent runners, within its own AI and runner budgets, "do not send to AI" and
  propose/auto-assign; presets that write code need a linked repository (`write_repo_required`).
- **Move to a project.** `POST /projects/:id/move-items` moves items of the shared space, all or none, to a project
  the caller works in, or (administrators) to a new project created from them with the caller as PM. Each item keeps
  its tasks, events, files, knowledge entries, discussions, proposals, agent tasks and threads; AI spend already
  recorded stays with the shared space. The target must offer the item's workflow and the workflow must keep the
  target's floors (`workflow_not_offered`, `policy_floor`); items linked to the shared space's repositories, with
  infrastructure changes or an agent task under way are refused. Tasks of people who are not members there go back
  to its PM; an owner who is not a member is replaced by the caller (or the target's PM). When the shared space is
  "do not send to AI", its items go to a project that uses AI only by an administrator's move (422 `no_ai_source`
  for anyone else), recorded in the settings audit log (`project.move_from_no_ai`); the moved files, knowledge
  entries and workflow-learning rows are then marked "do not send to AI" themselves, so they stay kept from AI. Each item records
  `work_item.moved` (a key event). The portal adds **ย้ายเข้าโครงการ** on the shared space (several items) and in
  a work item's **⋯** menu.
- **Status.** `ProjectStatusSummary.kind` and `Project.kind` (`project` or `shared`); the status page and the project
  list put the shared space first.

## 1.42.0 — 2026-12-04

Large projects, phase A ([proposal](docs/design/large-project-proposal.md), decisions D11–D14): steps can send an
item back to an earlier step with a reason, and a runner checks its own code changes and attaches evidence.
Upgrading runs one migration (`0058_large_project_phase_a`: `work_items.send_back`, `project_repos.dev_profile`,
`runner_settings.allow_unsandboxed_checks`, and the attachment role `evidence`). **Update runners to 1.42** for the
checks and evidence; older runners keep working as before (their results carry no tests, so nothing waits on them).

- **Send back (ส่งกลับ, D14).** A workflow step lists the earlier steps it may send back to (`sendBackTo`, and
  `maxSendBacks`, default 3 per edge); the built-in workflows have the usual edges (analysis → requirements,
  development → requirements or analysis, QC → development, deploy → prepare, closing steps → the work before them).
  **ส่งกลับ…** on a work item, for a PM or admin or someone working on the current step, takes the step and a
  required reason (`POST /work-items/:id/send-back`). The chosen step's tasks start again with the reason as
  feedback; approvals and reviews in between are always redone, other steps only with *redo every step in between*;
  open discussions are withdrawn. The item then moves forward by itself, without a PM's confirmation, until it is
  back at the step that sent it, unless a guard rail trips on the way (then the PM confirms that move). Past an edge's
  limit only a PM may send back. The timeline shows *sent back* and
  *returned*; the people of each step are told. The workflow editor edits the edges and the limit.
- **Dev profile (D11).** `.yoda/dev.yml` (or `.yaml`, `.json`) on a repository's default branch names its install,
  test, test-changed, lint, typecheck, coverage, start/url, seed commands and UI folders; without it a PM sets them in
  **Members & settings → Repositories → Dev profile** (`PUT /projects/:id/repos/:repoId/dev-profile`; its `url` must be
  a loopback address or the project's test environment, never production: 422 `dev_profile_url` / `production_url`). The runner
  reads it from the default branch only, so the agent cannot loosen it, and its prompt now carries a definition of
  done, a work loop and rules for evidence.
- **Runner checks (D12).** After the agent finishes, runner 1.42 can run the checks itself and give failures back
  to the agent in the same session (`verifyRetries`, default 2; `verifyTimeoutMinutes`, default 20). The checks run
  the agent's code, so they are **opt-in** (`"verify": true`) and run in a throwaway `docker`/`podman` container
  (`verifySandbox`, `verifyImage`): only the worktree and its git directories mounted, no home directory or
  credentials, an environment allowlist (`verifyEnv`), no network except for install, CPU, memory and process limits.
  Without a container engine they are skipped; `"verifySandbox": "none"` runs them on the machine only when an admin
  turns on **Allow runners to check code without a sandbox** (Runners → settings). Still failing: the merge request opens as a draft (a draft MR or PR no longer accepts the code
  task; marking it ready does, on GitLab and GitHub), the
  task waits for a person with *the runner's checks fail* and their output. Marking the MR ready does not accept it
  then; a DEV or PM who is not the item's requester, creator or owner, nor the runner's owner, may continue anyway
  with a reason (`POST /tasks/:id/override-failing-tests`, recorded as *accepted with failing tests*), retry the AI
  or assign a person. The checks show under the task's result in the next step.
- **Evidence (D13).** The runner attaches its check log and, for changes to screens, the agent's screenshots of the
  app on a local or preview address (png, jpg, webp, webm, mp4, txt, log; at most 10 per run; never production or
  real patient data) as task evidence that stays after the run, and lists them in the merge request. Text and logs
  are stored redacted (tokens, keys, passwords, cookie and query values, Thai ID and HN numbers), and a "do not send
  to AI" project's evidence is never given to AI.

## 1.41.1 — 2026-12-04

Edit an existing runner, so a runner added with only *Code change* can take agent tasks without being revoked and
added again. Upgrading runs one migration (`0057_runner_changes`: a new table for the runner audit; it also aligns
two `chat_agent` column defaults with 1.41.0's schema). Runners need no update.

- **แก้ไข on Runners.** Each runner has an **Edit** action for its owner or an admin, the same people
  `PATCH /runners/:id` already allowed. It edits the name, the capabilities, the mode and the most concurrent tasks.
  Capabilities are ticks, each with what it does and what it needs: *Agent tasks* for chat "ask a runner", task
  rooms and knowledge refresh (runner 1.21+ for tasks with no work item, 1.24+ for files and meetings, 1.30+ for
  file templates); *Agent tasks that change code* needs *Agent tasks* too, runner 1.27+, `"agentWrite": true` and
  an owner who is a DEV or PM; the infra capabilities only on an infra runner, *infra-apply* with *infra* and
  runner 1.29+. The dialog warns when a tick still needs something (another capability, or a newer runner than the
  one it last reported), and checks what core checks before it saves (a name, at least one capability, the infra
  rule).
- **Runner changes are audited.** Creating, editing and revoking a runner records who changed which field from what
  to what (`runner_changes`, `GET /runners/:id/changes` for its owner or an admin). The edit dialog lists the history.
  The token is never recorded.
- **New runners take agent tasks by default.** The *Add runner* dialog now ticks *Code change* and *Agent tasks
  (read-only)*. Before, it ticked only *Code change*, which is why a chat "ask a runner" task could wait forever on a
  new runner (1.40 made that wait visible).
- **A "turn it on" link in the runner queue.** When a task waits because a runner lacks a capability, and you own
  that runner or are an admin, the reason links to **Turn it on for runner …**. The link opens the runner's edit
  dialog with the capability ticked and highlighted; it is saved when you press Save. Queue reasons now carry the
  runner's id, and queue runners say whether you may edit them.

## 1.41.0 — 2026-12-04

The assistant thinks and works in steps before it answers, like ChatGPT or Claude, and shows its progress. Migration
`0056_chat_agent` (new columns only); runners and the extension need no update.

- **An agentic loop.** For a non-trivial question the secretary first makes a short plan (a new `update_plan` tool:
  a todo list it keeps up to date, the last item a self-check), works through it with its tools, checks the results,
  revises, and only then answers, naming its sources. Simple questions stay quick: the model decides, no plan is
  forced. The step budget rose from 6 model calls to 30 tool steps by default, bounded by time (240 seconds, at most
  420 so a reply always ends inside the job queue's 10 minutes), tokens (200,000 per reply by default) and the
  project's or department's remaining AI budget. Each limit is checked before a step against that step's estimated
  size; the budget is read again from the log before every step, less what other replies running at the same time
  have spent. At a limit one last step runs with tools off and the secretary answers with what it has, says it is
  incomplete and lists what is left (or, when the model gives no text, Yoda lists the open plan items; threads a
  requester reads get the count only). Later steps send earlier tool results trimmed. A run still going 90 seconds
  past its time limit is stopped and answered from the plan, like a failed last step; neither applies the changes
  the run had prepared. A retry without images (a model that refuses them) happens only before any step went
  through, with what the first attempt used taken off its limits. Models that return raw thinking (Claude 3.7
  Sonnet) never show it; only summaries are shown and kept. A portal reply stops when the person moves to another
  conversation or leaves the chat page, or after a minute with the portal closed. When the work clearly needs more (a whole repository, running code, building a
  document), the prompt tells it to propose a runner task instead of spending its steps.
- **Provider-native reasoning.** Each AI provider has a new **reasoning** ceiling (off / low / medium / high,
  default high). Anthropic models with thinking (Claude 3.7 Sonnet, Claude 4 and later) get extended or adaptive
  thinking with a budget; OpenAI reasoning models (o-series, GPT-5 and later) get reasoning effort through the
  Responses API (`store: false`, reasoning summaries). Other provider types and models are never sent reasoning
  parameters. The level used is the department's (or project's) setting, capped by the provider's.
- **Visible progress.** The portal chat shows a **กำลังคิด / ขั้นตอน** panel while the secretary works: the plan with
  each item's state, every tool step with a Thai label ("ค้น knowledge: …", "ค้นโค้ด his-ui: PhysicalExam", "อ่านไฟล์
  …") and its state, the time, and a short reasoning summary when the provider returns one (never encrypted or
  redacted reasoning); the answer streams in below. The progress goes to the asker only (a live-only `chat.progress`
  event addressed to the person), also in team threads. The reply keeps the plan, steps and stats as a folded panel
  (`messages.trace`); the reasoning summary is kept only in the person's own conversations, and threads a requester
  reads get generic step labels and plan items ("ขั้นที่ 1"). Telegram gets a **กำลังทำงาน… (n ขั้น)** message edited in place, then the answer;
  LINE keeps its loading animation going during long turns (it cannot edit a sent message).
- **Settings.** Admins set the department's most steps, seconds and tokens per reply and the reasoning level (System
  settings → AI); a PM sets lower values for a project (project → AI tab; `PATCH /projects/:id` `chatAgent`, 422
  `above_department_limit` when higher). Staff read the department's with `GET /chat-agent/department`.
- **AI call log.** Chat calls record their model steps, wall-clock time and stop reason (`answered`, `step_limit`,
  `time_limit`, `token_limit`, `budget_limit`, `timeout`) on the `ai_calls` row. A reply that fails mid-run (the
  provider's error, or the hard stop) also gets them on its **AI error log** entry (`ai_failures.steps`,
  `stop_reason`), shown in the log's Steps column.

## 1.40.0 — 2026-12-04

Why the chat assistant failed, and why a runner task waits. One migration (`0055_ai_failures_runner_poll`: the AI
failure log table and the runner's last poll); runners and the extension need no update.

- **The chat says why the assistant failed.** Instead of one "please try again", the failure names a category in
  Thai and English: the AI provider timed out, is busy or rate-limited, could not be reached or returned an error;
  the AI budget is spent; the project is marked "do not send to AI"; AI is not set up; or a tool failed while
  carrying out the answer. **ลองใหม่** sends the person's message again. LINE and Telegram get the same words. The
  provider's own message never reaches non-admins.
- **AI error log** (Admin → AI → บันทึกข้อผิดพลาด, `/admin/ai-errors`): every failed or refused gateway call with
  time, feature (team chat, assistant, intake, adaptive steps, brief, drafter, knowledge, web …), project,
  provider / model, error class, the provider's message with keys, tokens and credentials redacted, latency and the
  request id. Filter by feature or class, search, page back; kept 30 days. Admins open a chat failure's entry from
  the chat (**ดูบันทึกข้อผิดพลาด**). `GET /admin/ai-failures` (admins).
- **Runner queue** (`/runner-queue`, in the rail under Projects): waiting and running runner work (agent tasks and
  workflow steps for runners) with project, kind or preset, repos, who asked, age, state and **why it waits**,
  worked out by the claim's own gates (the agent-task list and the queue now share one function): no runner or none
  online, the runner lacks a capability, its owner is not a project member, it cannot reach a repo, it lacks a
  tool, it needs a newer version, approval, write not granted, runner-minutes or AI budget, paused, on demand,
  outside working hours, at capacity, personal subscription; or *ready* for the next poll. The runners with their
  version, capabilities, last contact, last poll and polled repo keys and tools. Staff see their projects; admins
  all. **Cancel** and **Re-queue** (a running task's run ends `released`, reason `requeued`). A task card's
  **รอคิว** chip opens its row. `GET /runner-queue`, `POST /runner-queue/{agent|workflow}/:id/requeue`.
- Core now records what each runner asks for in `list_available_tasks` (repo keys, tool tags, write, files) on the
  runner row, at most once a minute unless it changes.
- The cause behind the report that led to this: an agent task asked from the chat ("ให้ runner ช่วย") is offered
  only to runners with the *Agent tasks* capability, and the runner dialog's default is *Code change* only. A
  runner without it silently got no agent tasks (its log showed only workflow code runs), and nothing said why. The
  queue now says *the runner lacks the "Agent tasks" capability*; add it on the Runners page.

## 1.39.0 — 2026-12-04

Knowledge pages for people: entries open for reading, in a wide side panel or at their own address, and the
Knowledge tab reads like a wiki. No migrations; runners and the extension need no update.

- **Reading first.** Opening an entry shows the rendered text (GitHub-flavoured Markdown: headings, tables that
  scroll sideways in their own box, code, links, task lists; raw HTML is still escaped and remote images are not
  loaded). **แก้ไข / Edit** opens the editor, with the Markdown and its live preview side by side on a wide screen
  (tabs on a narrow one). Nothing opens in the editor unless a person clicks Edit or adds a new entry; leaving the
  editor with unsaved text asks first.
- **A reader page and a side panel.** Each entry has its own address, `/projects/<id>/knowledge/<entryId>`, to link
  and share (**คัดลอกลิงก์ / Copy link**). From the list, a click opens the entry in a side panel about 80% of the
  window wide (full width on a phone), and the panel's entry is kept in the address (`?entry=`), so reload and Back
  work. **Esc** closes it; **← / →** go to the previous and next entry; **เปิดเต็มหน้า / Open full page** goes to the
  page. The project page moved to `pages/projects/[id]/index.vue` to host the new route.
- **What the reader shows.** Type, status, a proposed-version or may-be-out-of-date chip; who wrote it and when; a
  table of contents from the headings (sticky beside the text on a wide screen, folded above it on a narrow one);
  details (author, who confirmed it and when, freshness and last check); the cited sources as links to the file at
  its commit on GitLab or GitHub (or the web page, or the other entry); the version history with the changes of
  each version; and related entries (the same files or repositories, then the same topic). Proposed new versions
  still show side by side with the current one, to confirm, keep or edit.
- **ขอให้ AI อัปเดต / Ask the AI to update.** `POST /knowledge/:id/refresh` queues a `refresh` agent task for one
  confirmed, current project entry, due or not and whether or not the project's refresh schedule is on. The same
  limits hold as for the schedule: not no-AI (project, entry or its file), no proposal already waiting, not already
  being refreshed, within the runner-minutes budget and the 10 entries a day the schedule shares.
- **A wiki-like list.** A sidebar with the types and their counts, **รอตรวจทาน / Needs review**, the repositories
  entries cite and who wrote them (AI or people); a search with filters for type, status (draft, confirmed, may be
  out of date), repository and author; sorting (recently updated, title, needs review first) and grouping by type;
  cards with a plain-text excerpt (no Markdown pipes, `| --- |` rows, `#` or `**`), the last update and the status;
  a **Needs review** section for AI drafts, proposed versions and entries that may be out of date; automatic progress
  drafts folded away until asked for; "show more" paging that also loads as you scroll; and empty states for a new
  project and for filters that match nothing. On a phone the types become a row of chips above the list.

## 1.38.0 — 2026-12-04

Yoda Tester takes several screenshots and videos per report. Upgrading runs one migration (`0054_defect_captures`:
attachments gain an optional `capture` with their place, caption, page and time). Runners need no update. The
extension gets a new store upload; an older extension keeps working against this core (one capture per report), and
the new extension falls back to the old limits against an older core.

- **Several captures in one report.** In the editor, **Add screenshot/video** (เพิ่มภาพ/วิดีโอ) adds a visible
  screenshot, a region, a full page (beta), a new video or the 30–60-second replay buffer to the same report, from
  the same tab or another one. The editor stays open while the tester moves around; the popup offers **Add to the
  open report** (เพิ่มเข้ารายงานที่เปิดอยู่), preselected, with the chosen button highlighted. A recording that
  cannot join (the report is full or gone) starts its own report instead of being lost.
- **A capture strip.** Thumbnails in order, numbered: click one to annotate, blur or mosaic it (images) or trim, crop
  and mosaic it (videos); drag it or press Alt + Left/Right to move it (read out to screen readers); remove it from
  its menu, with Undo. Each capture records its page URL, title and time, and has an optional caption (up to 500
  characters) that goes into the report text in order.
- **Limits in one place.** `DEFECT_LIMITS` in `@yoda/shared` holds the per-file, per-report and count limits for core
  and the extension: up to 20 screenshots and videos plus the two logs (22 files), 50 MB per report as before. The
  review shows the space used; a screenshot over 2 MB (or any, when the report is still too big) is sent as WebP or
  JPEG, and the review and report say so. The Caddy comment is updated; the proxy body limit is unchanged.
- **Connected mode.** The defect upload carries every capture with its place and caption; core stores them
  (`attachments.capture`), lists them in the work item's description under "ภาพและวิดีโอ / Screenshots and videos",
  and the work item shows them as a numbered gallery with captions, the page when it differs, and click-to-zoom. A
  video from any capture's production page is refused as before; a screenshot from one marks the report production.
- **Standalone mode.** The zip names files by place (`01-screenshot.png`, `02-buffer-1.webm`); `report.md` lists
  the captures in order with captions, parts and pages (queries masked); the LINE text lists the captions; sending a
  saved report to Yoda later keeps the order, renumbered over what is ticked.
- **Privacy kept.** Each capture has its own tick before sending; production rules are still decided by the server
  (now over every capture's page); logs are still redacted.
- **Popup layout.** The action tiles sit in an even two-column grid (screenshot, region, full page, video, or why
  video is off), with the longer actions on full-width rows; labels wrap instead of spilling out, in Thai and English.

## 1.37.1 — 2026-12-03

Follow-ups to the adaptive steps of 1.37.0. Upgrading runs one migration (`0053_step_suggestion_none`: step
suggestions may record "no change", and the item adaptations' default gains `autoSkipped`). Runners need no update.

- **Automatic skips are checked again when the step is reached.** A skip auto-assign applied without a person is kept
  apart from one a PM accepted (`autoSkipped`); when the item gets to the step, its skip rule must still hold and the
  calibration hold must be off, or the step runs. The timeline says who agreed to the skip (`by: pm` or
  `by: auto-assign`).
- **The calibration hold covers automatic step skips**, not only the workflow pick: while a project's confident picks
  are corrected too often, an AI skip is a proposal for the PM even in auto-assign.
- **Sensitivity is checked again when examples are read**: a decided step suggestion whose item has since come to
  name patient data or access is no longer shown to the AI, and stays excluded.
- **"No change" answers are recorded**, so the AI is never asked twice about the same item and step entry (also when
  it names a step it was not offered); they are left out of the overview's counts.

## 1.37.0 — 2026-12-03

Workflows that fit the work, phase C: steps that adapt to each item, learning from the team's corrections, and a
workflow overview ([proposal](docs/design/workflow-customization-proposal.md): D10, D13, §8.2, §9). Upgrading runs
one migration (`0052_workflow_adaptive`: `work_items.adaptations` and `step_suggestions`); existing items keep their
steps. Runners need no update.

### Adaptive steps (D10)

- As an item enters a step, the AI (`fast` role, the new `step-suggest` job) may suggest one change to the steps
  ahead: skip an optional step the work does not need, or add one from a library of four (security review, data
  impact check, requester preview, documentation). The request text is passed as fenced data; one suggestion per
  item and step.
- **Additions apply at once** with a notice to the PMs (`work_item.step_added` on the timeline); the added step holds
  only people's tasks and reviews and sits right after the step it was suggested in, never after the last.
- **Skips follow the propose / auto rules**: a To-do decision for the PM (*ปรับขั้นของงาน*: skip the step or keep
  it); in auto-assign projects a skip applies by itself only when the step's own skip rule holds, and never twice in
  a row on one item. An accepted skip happens as the item reaches the step (`work_item.step_skipped`, by
  suggestion); a step it already passed supersedes the proposal.
- **Floors are never touched**: a step holding a floor approval is never offered for skipping, and the adapted
  steps are checked to keep every floor before they are stored. Nothing is suggested in "do not send to AI"
  projects.
- Adaptations live on the item, not in its workflow: switching workflow drops them, and an item with added steps
  stays on its workflow version (*ย้ายไม่ได้: งานนี้มีขั้นที่เพิ่มเฉพาะงาน*).

### Learning from corrections (D13)

- The workflow suggestion sees up to eight of the project's own corrected picks as examples, and the step suggestion
  up to eight of its own decided step suggestions. Only the project's rows, never ones marked "do not send to AI" or
  sensitive (patient data, access).
- **Calibration** (§9.2): while more than 10% of a project's confident (`high`) picks decided in the last 30 days
  were corrected (at least 10 decided), auto-apply holds and a PM confirms (*ช่วงนี้ทีมแก้ขั้นตอนที่ AI เลือกบ่อย*).

### Workflow overview (§9.3)

- **Workflows → Overview** (`GET /workflows/report`, admins for every project, PMs for theirs): per workflow, items
  started and finished and the median and 90th-percentile time to finish; time and skips per step; how often the
  AI's pick was corrected per project and whether auto-apply is on hold; the AI's step changes by outcome; switches
  away and SLA breaches; steps skipped every time and workflows nobody used. Thai first, fits a phone.

## 1.36.0 — 2026-12-03

Workflows that fit the work, phase B: department and project workflows, edited in a visual Thai-first editor
([proposal](docs/design/workflow-customization-proposal.md): D5–D8, §6). Upgrading runs one migration
(`0051_workflow_editor`: the workflow registry, drafts and the department policy); existing workflows are registered
as built-in and work items keep their workflow and version. Runners need no update.

### Department and project workflows

- **Workflows** in the rail (Projects group) lists the project's own workflows, the department's and Yoda's built-in
  ones. Built-in workflows are read-only: **Clone to edit** copies one into the department (admins) or a project (its
  PMs and admins, D6), with a new key and a link to the original; **New workflow** starts from three steps (intake,
  do the work, close).
- Keys are unique across all scopes, so a clone never shadows the workflow it came from (the proposal let a project
  key win over a built-in one; one key per workflow keeps items, choices and exports unambiguous).
- A project's own workflows are offered in that project (the create dialog, the AI's choice, the project's workflow
  settings); the chat secretary's request catalogue lists built-in and department ones.
- When the original publishes a new version, a clone shows **Original updated**: take it as a new draft (the
  clone's policy locks still apply) or keep yours.

### The editor

- A diagram of the steps with the tasks that run side by side in each (D7: tasks without *Starts after* run in
  parallel), and a side panel (a dialog on a phone) for the selected step or task: type, role, Thai and English title
  and instructions, what it starts after, the AI capability or runner agent with its preset, goal and web lookup, a
  file template for runner tasks, a service level, the test-deployment gate and the defect hold.
- **Skip rules**: a step or task can be optional, skipped when the request type or priority matches, the item has no
  repository, the project has no test environment, or the requester confirmed a chat summary. The engine records it
  (`work_item.step_skipped`; a skipped task closes with "Skipped by rule"). First and last steps and policy approvals
  are never optional.
- **Checks** with every problem placed on its step or task, in Thai and English: no dead ends, valid references and
  dependencies, presets and file templates that exist in scope, a last step closed by a requester or PM approval
  that is never skipped, and roles nobody holds (a warning).
- **Policy floors can never be removed** (D5): tasks a floor rests on are locked 🔒 (wording only), a floor tag the
  original or a published version carried stays, and a skip rule that could drop a floor approval is refused.
- **Drafts and versions** (D8): edits stay in one draft per workflow until **Publish** makes a new version; a publish
  over a newer version is refused (`draft_stale`). Open items stay on their version; **Move open items** moves the
  safe ones (their step and tasks still exist, no given approval is dropped, nothing new lands in a passed step;
  `work_item.version_moved`) and says why for the rest.
- **Export and import** as JSON (`yoda-workflow`, format 1). Imports land as a draft and are checked in full; a file
  that removes a policy approval or names a missing preset or file template is refused. **Archive** retires a
  workflow (project defaults pointing at it are cleared); **Restore** brings it back.

### Safety rules (security review)

- **Floor approvals sit where they mean something.** A QC or PM approval counts for the `production` or `clinical`
  floor only outside the first (intake) step, never optional or in an optional step, with its required role, and
  after every task that changes the system (an AI task other than a text draft, a test deployment): in a later
  step or depending on it in the same step. Checked when publishing and again at run time (creating, choosing and
  switching a workflow), so a version that breaks it never serves a request needing the floor. All built-ins pass.
- **The AI never completes a floor approval**: chat intake in auto-assign projects accepts only the intake step's
  PM tasks that no floor counts, and a skip rule never skips one.
- **Moves never leave work behind**: an open item moves only when every non-optional task that ends up before its
  current step is already done, and every floor approval it has not given is still ahead (a reorder or a task
  moved back is refused, `task_behind` / `floor_behind`).
- **Custom keys start with `x-`**: department and project workflows have their own namespace, so a release always
  installs a new built-in workflow.
- **Presets a workflow step cannot start** (write presets such as `tests`, which only a person starts) are refused
  when publishing (`preset_not_workflow`) and not offered in the editor.

### Department policy

- Admins set extra policy floors per request type on top of Yoda's (which stay locked), and hide built-in workflows
  the department does not use. The page warns when the workflows serving a request type lack its floors.
- Every create, clone, publish, archive, import, move and policy change is in the settings audit (source
  `workflows`), with readable verbs in the change log.

- Docs: the staff guide (en/th) has "Editing workflows"; the admin guide has "Department workflows and policy".

## 1.35.0 — 2026-12-03

Yoda Tester works without a Yoda: capture offline, keep the report in the browser, and export it as a .zip, a GitLab
issue or a LINE message; send it to Yoda later. This is an extension change (a new store upload); nothing to migrate
on the server, and the runner is unchanged.

- **Standalone mode.** The popup offers **Use without connecting to Yoda** (ใช้งานแบบไม่เชื่อม Yoda) next to
  Connect, and in **Report to** once a Yoda is connected. Every capture works with no profile and no network:
  screenshot, full page, video, the 30–60 s replay buffer, console and network logs, and annotate, blur, mosaic and
  redact. Video and the buffer run on any web page not marked production by a rule the extension knows (IT policy, or
  the mappings of a Yoda connected before); a known production page keeps its warning and gets no video, and the
  policy's `allowVideo` and `allowBuffer` still apply.
- **Saved reports** (รายงานที่บันทึกไว้), a new extension page, from the popup and the settings. The editor saves
  title, steps, expected and actual result, severity, page URL and title, time, browser, OS, screen size, extension
  version and the files into IndexedDB, with the logs redacted the same way as for AI (query and fragment values,
  cookies, session ids, tokens, Thai ID and HN numbers); the draft with the raw capture is deleted. A connected tester
  can also **Save in this browser and send later**. The page lists what is included (untick any file), **Edit
  images** reopens a report for more mosaic, a reminder that test data must be mock data precedes every export, the
  storage use is shown with a warning near the quota, and **Delete all** clears the list.
- **Exports.** **Download .zip** with `report.md` (GitLab-flavoured markdown), `report.json` and `files/`. GitLab:
  **Copy as GitLab issue**, **Open new issue** in the project URL set in the settings (title and description filled
  in; drag the files in), and optionally **Create issue with token** with a personal access token (scope `api`) kept
  only in `chrome.storage.local`, never synced and empty by default; the GitLab host is asked for on first use. LINE:
  **Copy text for LINE** (a short Thai-first summary), **Share to LINE** (`line.me/R/share`, text only), **Save
  images**, and **Share files** where the browser supports Web Share with files. LINE Notify is not used.
- **Later sync.** With a Yoda connected again, a saved report goes to Yoda as a defect (the project from the URL
  rules for its page, changeable), one at a time or ticked in bulk, with its own Idempotency-Key, and is marked
  **Sent** with a link. A page Yoda now marks production sends no video. In bulk, each report goes to the Yoda and
  project its own page maps to, with its own unticked files left out; a report whose page maps to none is skipped
  and listed, to be sent on its own.
- **Privacy of exports.** In standalone mode "Include URL query strings" starts off, and without it the stored
  source keeps no query either. Every export and share (report.md, report.json, the GitLab links and API, LINE)
  masks the page URL's query values like the logs. Page titles, the URL, the build and the browser go into the
  markdown as code spans (no link, image, mention or HTML from the site), and no line can start a GitLab quick
  action. **Delete all** also removes captures never saved.
- **Video trim and crop.** The video editor keeps a part of the clip (two handles on a timeline, with the preview
  following the handle and playback staying inside the part) and a rectangle of the frame (the Crop tool, dragged and
  shown live with the rest dimmed; arrow keys move it and Shift + arrow keys resize it). Both are burned in by the
  same **Apply** as the mosaic, on both re-encode paths (WebCodecs, and the MediaRecorder fallback), with the mosaic
  drawn on the whole frame before the crop; the panel shows the result's length, frame size and estimated size, and
  then the real size. Like an unapplied mosaic, an unapplied trim or crop blocks sending, saving and exporting the
  video. Clips have no sound track (tabs are recorded without audio), so there is nothing to keep in sync.
- **Record names the reason it fails** instead of "อัดแท็บนี้ไม่ได้" (cannot record this tab). Chrome lets an
  extension record a tab only when its toolbar icon was clicked on that page with tab recording already allowed: a
  first Record (permission asked after the popup opened), or a page that moved to another site since the popup
  opened (an OAuth or Keycloak login redirect), left the click without that right. The popup now says which: click
  the icon again on this page, the tab is already being recorded (the replay buffer or another extension), a Chrome
  page, the page moved to a site not allowed, or the recorder was refused (with Chrome's error name). The same for
  the replay buffer.
- **Allow this site.** Where video is allowed (never on a production page), the popup says when the current site is
  not allowed yet (ยังไม่ได้อนุญาตไซต์ auth.example.org) and grants it in one click (an optional host permission; it
  is listed, and removable, under the settings' Sites). A recording that a redirect takes to an allowed site keeps
  going; one taken to a site not allowed is still discarded (its production status cannot be read), and the editor
  now says that was the reason.
- **Popup buttons fit.** The actions are icon-over-label tiles of one height, with shorter labels and a small caption
  (อัดวิดีโอ · ≤30 วิ, ทั้งหน้า · เบต้า), in Thai and English at the popup's width.
- Docs: the staff guide (en/th) has "Without Yoda (standalone mode)", and video trim, crop and the record errors; the
  extension IT guide notes how standalone mode stores data and which policy keys still apply.

## 1.34.0 — 2026-12-03

Workflows that fit the work, phase A: twelve built-in workflows, the AI choosing one for each request, and policy
floors no choice can drop ([proposal](docs/design/workflow-customization-proposal.md): D1–D5, D9, D11, D12, D14).
Upgrading runs one migration (`0050_workflow_library`). Runners need no update. Existing work items keep their
workflow and version; the three existing workflows keep their keys and steps.

### Twelve built-in workflows

- New: quick change, new feature, data request, access request, infrastructure change, document or meeting,
  research, release and incident, next to software change, bug fix and defect report.
- **Feature requests now go to `new-feature`** (they used to run as a software change); data, access and other
  request types each have their own workflow. Request types are open-ended keys, so a department workflow can add
  its own.
- Steps may carry a requester wording (`requesterName`), tasks a service level (`sla`: respond minutes, complete
  hours). Past either, the assignee and the PMs are told once (`task.sla_breached`).
- Projects choose the workflows they use and a default per request type (*Members & settings → Project
  workflows*, PMs and admins); only admins mark a project as a **clinical system**.

### The AI chooses, code checks

- The create dialog asks the AI for a workflow as you type and **preselects it** with its confidence (high, medium,
  low) and reason; the project default when the project is "do not send to AI" or no AI is set up (D14).
- The secretary picks the workflow in the request summary. In auto-assign projects a requester's request starts on
  its own only at high confidence, within the floors and not lighter than the project default; otherwise a PM
  confirms, with the guard *workflow choice* (D3).
- Every suggestion and final choice is recorded (`workflow_choices`) for per-project learning (D13, phase C).

### Policy floors (D5)

- Four tags no customization can remove: `clinical` (QC approval held by blocking defects), `patient-data` and
  `access` (a system owner's approval first), `production` (QC and PM approvals, or an infrastructure-change gate).
- Which floors a request needs comes from its type and words, never from the AI. A workflow missing one is refused
  (`422 policy_floor`, with `missing`) when creating, proposing or switching, and the AI's pick is replaced.
- In a clinical project, every workflow that changes code needs the clinical floor (the quick change is refused).

### Switching, roles, incidents

- **Switch workflow** (D9): a PM or admin switches at once with a reason; other members and the requester ask (a
  `switch_workflow` proposal). Finished matching tasks carry over; approvals and reviews never do. The attempts left
  behind keep their workflow version (`tasks.template_id`), so the timeline and task pages still read them.
  A switch keeps every floor the item ever needed: its current workflow's, its request type's (stored on the item)
  and its words'.
- **OPS** and **OWNER** roles (D11). Only an admin grants OWNER (in the settings audit). An OWNER approval needs the
  role and someone other than the item's requester, creator or owner; the AI never completes one.
- **Incidents** (D12): a request the person confirmed as an incident starts at once in every project
  (`work_item.fast_tracked`), the PMs are told, the first step moves on without a proposal, and a PM reviews it in
  the restore step. The incident workflow alone, for another request type, does not start at once.
- An infrastructure change requested for a work item (`workItemId`) is bound to its open `infra-change` gate and
  completes only that task; with the production floor, only a test or preview change approved by someone other than
  the asker does. Learning (phase C) never reads choices of "do not send to AI" projects or sensitive requests.

## 1.33.0 — 2026-12-03

Admin → People links to the Keycloak admin console, where accounts live. Nothing to migrate (Yoda has stored each
person's Keycloak user id since 1.0); the runner is unchanged.

- **Add user in Keycloak** (เพิ่มผู้ใช้ใน Keycloak) in the page header opens the console's **Add user** page for Yoda's
  realm in a new tab. **Edit in Keycloak** (แก้ไขใน Keycloak) on each person, and a link in the edit dialog, open
  that person's page there (`#/<realm>/users/<id>/settings`, the id from the token's `sub`); without a usable id,
  the realm's user list. Admins only: the Keycloak user id is in `GET /people` for admins alone, and
  `GET /admin/keycloak/console` (admin) says where the console is.
- **Where the console is.** The built-in Keycloak: its master-realm console (`<public URL>/auth/admin/master/console/`;
  the tooltip says to sign in as a master-realm admin, the first being `yoda-admin`, from the local network). Another
  Keycloak: the master realm's console on the issuer's Keycloak, or the new setting **System settings → Sign-in →
  Keycloak admin console** (`oidc.adminConsoleUrl`, `https://<host>/admin/<realm>/console/`) when admins sign in to
  another realm or address. An issuer that is not a Keycloak realm and no setting: no links, and the page says so.
- The page says that someone added in Keycloak appears after their first sign-in to Yoda, and has **Refresh**.

## 1.32.1 — 2026-12-03

Yoda Tester can connect again on a Yoda whose Keycloak checks redirect addresses strictly, and a failed connect now
says why. Nothing to migrate; the runner is unchanged. The fix is in the portal, so a Tester already installed (from
the Chrome Web Store or the Yoda Tester page) connects once Yoda runs 1.32.1; the extension update only adds the
clearer messages.

- **Connect no longer fails at once with "ยกเลิกการเชื่อมต่อแล้ว" (connection cancelled).** The approve page
  `/extension/connect?ext=…&state=…` signs the person in through keycloak-js, which sent the whole address, `state`
  included, to Keycloak as `redirect_uri`. Keycloak refuses a `redirect_uri` whose query carries an OAuth response
  name (`state`, `code`, `error`, `iss`, `session_state`) with 400 "Invalid parameter: redirect_uri", and Chrome's
  `launchWebAuthFlow` ends the flow on any error page, before its window shows. The page now keeps its query in the
  tab's sessionStorage and takes it off the address before keycloak-js starts, then reads it back after sign-in.
- **The Tester names the real reason.** Yoda's approve page sends a refusal back as `error=<reason>`, and the
  options page shows its own message for each: this extension not allowed (with its ID, and where an admin adds it:
  Settings → Yoda Tester → Allowed extension IDs), not staff, redirect mismatch, extension turned off, an error page
  in the flow (with Chrome's words), and a page that closed without finishing. "Connection cancelled" now means only
  that the person closed the window or pressed Cancel. Thai and English.
- **The approve page's not-allowed message** shows the extension ID and what an admin can do; a redirect mismatch
  has its own message.

## 1.32.0 — 2026-12-03

Infrastructure changes, phase D: **production** changes as code, approved by two people inside a change window
([proposal](docs/design/infra-assets-proposal.md): D5, D7, D9, D11, D12, D14, D15). Upgrading runs one migration
(`0049_infra_prod_changes`). Runners need no update. Before the first production change an admin protects production
in GitLab/GitHub and runs the readiness check, then sets production paths and a change window:
[runbook, section 8d](docs/operations.md#8d-production-changes-1320).

### Production changes

- **ขอเปลี่ยนแปลง** now offers **ระบบใช้งานจริง**: as code only (never a panel action), with a written reason; an
  urgent change says why it cannot wait and may then go outside the change window. Only a PM or an admin marks a
  change urgent; each use is audited (`infra.change.urgent`) and counted on the admins' **Infrastructure** summary.
- **Two approvers**: the project's PM and an owner of each affected asset (or an admin; a patient-data asset only its
  own owner), never the person who asked, revised the plan or whose runner ran the plan, each once, each
  acknowledging the blast radius. A revise keeps the original requester and never carries urgency over. The red plan
  card lists who is still needed; each approval is recorded (`infra.change.signed`).
- **Change windows** per environment (admins, Asia/Bangkok): approvals are refused outside them, and a merge outside
  them is an audit event. Production needs one before a change can be asked for.
- Yoda never approves a production MR in GitLab/GitHub. Instead an admin's **readiness check** per repository
  verifies the deploy branch and the production environment are protected with a required approval (production paths
  and changes need it), and the deploy job may ask Yoda's **gate** (`GET /api/infra/gate`, per-repository token)
  whether its commit has the two approvals.
- An MR merged before Yoda's full approval (planning included), with other commits, or outside the window is
  **`merged_unapproved`**, never done: PMs, owners and every admin are alerted and a PM or an admin reviews it.
- A test-like change never touches production files: such an MR cannot be approved (`paths_touch_prod`), and the
  policy refuses (and the editor flags) test-like paths overlapping production's.
  Everything from phase C applies: plan hash with the assets' flags and owners, MR head binding, admin path
  allow-lists (now also for production), webhook-only pipeline results, and a revert plan approved again (by two
  people) when the pipeline fails.
- Auto mode never asks for a production change; the routine auto-approve list never applies there; drift is never
  fixed automatically.
- The database backs it up: a production row is only a change as code asked by a person (or its rollback) with a
  reason, never a runner step, and never approved without two people who approved this plan hash other than its
  requester, revisers and plan-run owner (a CHECK and a trigger).

### Break-glass (D12)

- An emergency record tells the project's PMs and the assets' owners, and a PM or an admin other than the person who
  recorded it **reviews** it on its card (**ตรวจทาน**; `infra.emergency.reviewed`). Reviews still due are reminded
  daily to PMs and owners, and after three days to every admin.

## 1.31.1 — 2026-12-03

Yoda Tester's "newer extension" notice now compares what the extension contains, not the Yoda version. Nothing to
migrate; the runner is unchanged.

- **The notice appears only for a real update.** Yoda now reports the content of the extension it serves
  (`contentHash` in `/api/extension/latest` and the extension session: a hash of the package's files, the same one
  the release workflow uses to decide on a store upload). The popup shows "A newer extension" only when that differs
  from the installed copy. A Yoda release that leaves the extension unchanged no longer prompts anyone to update.
- **Store installs are told the update comes from the store.** A copy installed from the Chrome Web Store or Edge
  Add-ons shows "A newer Yoda Tester (x) comes from the Chrome Web Store (or Edge Add-ons): the browser updates it on
  its own", with no link to install by hand.
- The package carries its own hash as `content.json`. An older extension, or an older Yoda without `contentHash`,
  keeps comparing versions as before.
- **The store upload's content hash is now this one:** it leaves out `content.json`, and from `manifest.json` also
  `key` and `update_url`, so the self-hosted and the store package hash the same. This release changes the
  extension, so it goes to the stores once.

## 1.31.0 — 2026-12-03

The chat gets several conversations per person, a memory for long ones, read-only access to the code, and
finds the project a person means among all projects. Upgrading runs one migration (`0048_chat_conversations`); the
existing assistant conversation becomes each person's first one, named *ผู้ช่วยของฉัน*. No setting is needed.

### Several conversations

- **บทสนทนาใหม่** (*New chat*) starts a conversation; the AI titles it after its first answer (a name the person
  sets is kept). Each own conversation can be renamed, pinned, archived (and brought back) and searched, by title
  and by message text. The list shows own conversations first (pinned, then latest), then team threads, and works
  at phone width.
- A conversation remembers its **focus project**, shown as a chip the person can clear; the secretary starts from it.
- **Rolling summary (*สรุปก่อนหน้า*)**: once more messages wait than the history window holds (30), the AI folds all
  but the newest 20 into a stored summary the secretary reads (fenced as data, not instructions) and the chat shows
  at the top. Nothing is titled or summarised when the focus project is "do not send to AI"; team threads keep the
  plain window.
- A request confirmed into the conversation's focus project carries its summary in the work item description, marked
  as an AI summary, when the person can see that project and it is not "do not send to AI"; a request into any other
  project carries none (the summary may hold the focus project's internals).
- **LINE and Telegram**: messages go to the person's current conversation; `/new` starts one, `/chats` lists the
  8 most recent with switch buttons. A message posted into another conversation is pushed with its title in brackets.
- API: `GET /conversations?q=&archived=`, `POST /conversations/own`, `PATCH /conversations/:id` (own only: title,
  pinned, archived, focus project), `GET /conversations/:id/summary`.

### Reading the code from the chat

- In a staff member's own conversation the secretary can `list_files`, `read_file` (line ranges) and `search_code`
  in the linked GitLab and GitHub repositories, through the existing code host connections (no runner), for
  projects the person can see (the same rule as the project context).
- Guard rails: "do not send to AI" projects refused; 12 reads per answer, files up to 256 KB, 200 lines / 16,000
  characters per read; files that look like secrets (`.env`, keys, certificates, credential files, secret folders)
  refused and secrets in content masked; content fenced as untrusted data; every read recorded in the new
  `chat_repo_reads` table. Never in threads a requester can read. On GitHub the words are searched as one quoted
  phrase in the linked repository and hits from any other repository are dropped.
- For deeper work the secretary proposes (or, where the project allows, starts) an **agent task**; its result is
  posted back into the same conversation and pushed to the person's LINE / Telegram, if they can still see the project.

### Which project: resolution across all projects

- The secretary matches the system a person names against every active project's name, **aliases** and linked
  repository paths (directory information only; requesters never see repository paths). Several matches: it asks
  with a button per project and *ไม่ใช่ทั้งหมดนี้*. None: it asks, or proposes a new project.
- **Anyone may send a request to any project**: a non-member's request goes through the intake to the project's PM
  without making them a member. The project's data stays with its members.
- **New project proposals** (`create_project`): only proposed from the chat; an administrator accepts it from the
  to-do list and becomes the new project's PM (creating a project stays admin-only). Nobody accepts their own.
- **Project aliases**: a PM or an admin edits the other names of a project on its members & settings tab
  (up to 20, `PATCH /projects/:id` `aliases`). An alias equal to another project's name or alias (ignoring case,
  spaces and `-_.`) is refused (409 `alias_taken`).
- "Do not send to AI" projects are left out of the directory entirely (not matched, not offered, never a focus).

## 1.30.0 — 2026-12-03

Runners get the real files in every workflow step, and a library of file templates the agent fills. Upgrading runs
one migration (`0047_runner_step_files`). **Update runners to 1.30.0**: older runners keep working but leave steps
with files for a newer runner. **Yoda Tester files may now go to AI** (see below). Design:
[runner-step-files](docs/design/runner-step-files.md); setup: [runbook, section 8](docs/operations.md#8-runners).

### ⚠️ Changed: Yoda Tester files and AI (owner decision)

- **Screenshots, recordings and logs from Yoda Tester may be sent to AI** on every AI path (context packs, agent
  tasks, the files a runner gets). Until now they were always "do not send to AI".
- **Still kept from AI**: reports from a **production site** (their files are marked "do not send to AI"; core
  decides, from the tester's flag **or its own production URL rules** matching the page or a backend origin the
  report captured, so the extension cannot clear it), sensitive
  reports (the tester ticked that the text may contain patient data, or the project is "do not send to AI"), and any
  file a person marked "do not send to AI".
- **Console and network logs are redacted** before any AI reads them: every query, fragment and cookie value (names
  kept), session ids, tokens, keys, passwords, Thai ID and HN numbers. Names cannot be found reliably: **test data
  must be mock data**. The recording buffer is a video and is sent as recorded.
- **"Do not send to AI" on a Tester file**: people who may change it (the uploader, PMs, admins) can always set it;
  clearing it is refused for a production-site or sensitive report (`defect_file_kept_from_ai`, replacing
  `defect_files_never_ai`). Every change is recorded on the timeline.
- **Stored files change too**: after migrating, core releases Tester files of reports neither flagged production nor
  sensitive, once, applying its production URL rules (a matching report is marked production and keeps its files
  from AI). Review the rest and mark any you want kept from AI.
- Agent tasks never read a file of a sensitive defect (or a production one's Tester file), whatever task names it.
- The extension, the portal and the guides say so ([proposal §10.4](docs/design/extension-proposal.md#104-the-noai-rule-and-the-ai-secretary)).

### Files for every runner step

- A workflow step a runner works (analyze, code change, run tests, and workflow agent steps) gets the work item's own
  files, Yoda Tester's included, and the files attached to the results of the steps it depends on, in `in/`. The
  prompt lists each file ("Screenshot of the defect (Yoda Tester): ../in/shot.png") and asks the agent to look at
  every image; the context pack keeps the extracted text.
- Left out: "do not send to AI" files and projects, files removed by retention, a sensitive defect's files. At most
  20 files, 20 MB each, 100 MB in all; names are made unique; what did not fit is listed.
- In a code change the files sit beside the worktree (`--add-dir` for Claude Code, a writable root for Codex), never
  in the repository, so they are never committed. The runner removes them when the run ends. A repository whose
  folder name would be `in`, `out` or `scratch` gets `-repo` added.
- The task card shows how many files go to the runner.

### File templates

- **AI** (admins) and **Members & settings** (PMs) have a template library: upload a file once with a name, a key
  and a description (Markdown, HTML, SVG, Mermaid, CSV, PDF, Word, PowerPoint, Excel; up to 20 MB). A project
  template wins over the department's of the same key.
- A workflow template task (`"fileTemplate": "<key>"`) or an agent preset (**File template**) names one: the runner
  copies it to `in/templates/`, the agent fills it keeping its layout and saves it in `out/`. A template marked
  **do not send to AI** is never copied (the step runs without it). A workflow step's
  filled file becomes its result file when the run succeeds; an agent task's is a draft file as before. The built-in
  artifact templates stay.

### Old runners

- Runners 1.30.0 say they take files; core does not offer a step with files to older runners and refuses their claim
  (`runner_no_files`). Agent tasks with input files keep needing 1.24.0.
- When no runner of the project can take the files, the card warns "runner รุ่นนี้รับไฟล์ไม่ได้ อัปเกรดเป็น 1.30.0
  ขึ้นไป" and offers **รันแบบข้อความอย่างเดียว** (run text only) to the PM, admins and members in the step's role;
  **กลับไปส่งไฟล์** undoes it while the step waits.

### API and MCP

- `get_context_pack` returns `files` and `filesLeftOut` (and `agent.files` for agent tasks); `read_attachment` and
  `attach_artifact` work on workflow task runs; `list_available_tasks` and `claim_task` take `files`.
- `GET|POST /admin/file-templates`, `PUT|DELETE /admin/file-templates/:id`, the same under
  `/projects/:id/file-templates`, `GET /file-templates/:id/download`; `POST /tasks/:id/text-only` and
  `POST /agent-tasks/:id/text-only`.
- New events: `file_template.saved`, `file_template.archived`, `task.text_only`, `run.file`.

## 1.29.0 — 2026-12-03

Infrastructure changes, phase C: the AI plans changes to **test, preview and dev** environments, and people approve
them before anything is applied ([proposal](docs/design/infra-assets-proposal.md): D5, D8, D9, D11, D13, D14, D15).
Production and shared hosts are never changed. Upgrading runs one migration (`0046_infra_changes`). Runners need no
update to keep working; planning a change needs an agent runner at 1.29.0, and direct changes an **infra runner** at
1.29.0 with `infra-apply`. Setup: [runbook, section 8c](docs/operations.md#8c-infrastructure-changes-1290).

### Plan, approve, apply, verify, roll back

- **ขอเปลี่ยนแปลง** (request a change) on an asset's page or the project's Infrastructure tab (DEVs and PMs): the
  goal, the environment, the assets the plan may touch (at most 20) and how: **as code** (the AI changes a repository
  on its own `yoda/infra-…` branch and opens an MR; the pipeline applies it after approval and merge; Yoda never
  merges) or **directly through infra-control-panel** (test-like hosts with synthetic data only).
- The plan run (an `infra-change` agent task, runner only) hands back its plan with `propose_infra_change`: each value
  from → to, the affected assets, its dry run, the expected downtime, the rollback and the checks. Core refuses a plan
  that reaches outside the scope, acts on another panel instance or holds a secret, and logs it. For a direct change
  the infra runner also asks the panel for its own dry run.
- **The plan card** (แผนการเปลี่ยนแปลง): **อนุมัติ**, **ขอแก้ไข** (plan again with a note) or **ไม่อนุมัติ**. A DEV or
  PM approves (on test, also an owner of an affected asset); a patient-data asset also needs its owner. Approvals sign
  the plan's hash (with each asset's flags and owners), so a plan or asset that changed (or an MR whose head moved)
  is refused; plans are valid 24 hours. As code, the approval is bound to the MR's head commit, the MR may only touch
  the files the admin allowed per repository and environment, and the approval is also given in GitLab/GitHub,
  except when the approver asked for the change. Only an asset's owner or an admin changes its owners or turns its
  patient-data flag off (audited).
- **Applying**: after the merge, the pipeline of the merge commit (recorded only from the GitLab pipeline or GitHub
  `workflow_run` webhook; a merge before approval or of another commit is an audit event); directly, the infra runner
  checks the panel supports dry runs and its audit, re-runs the panel's dry run (a different answer stops it:
  `base_changed`), applies, and verifies the instance, its deployment job and the panel's audit (required). A failed
  apply or verify restores the instance as it was, approved in advance; a failed pipeline prepares a revert MR that
  people approve again.
- **Auto-approval** for routine actions an admin lists, on dev and preview, directly through the panel only, when
  the panel's dry run shows nothing but that routine (restart: status only; update an image: a new tag of the same
  images; reseed: a seed people approved before); extending a preview and renewing a certificate always wait for a
  person. Auto mode may plan but never applies without a person (D9); drift
  is never fixed automatically (D11).
- **Limits**: one change in flight per project and environment and per asset, 30-minute plan runs and steps,
  24-hour plans, approved changes not applied in 24 hours expire, a change as code with no pipeline result in 24
  hours fails; change records are never deleted, and the database refuses a change row for production or a shared
  host (only emergency records name them). **บันทึกการแก้ไขฉุกเฉิน** records a change made outside Yoda. **ประวัติการเปลี่ยนแปลง**
  on each asset.
- **Change policy** per project (its PM): read only, as code, or also directly, per environment; production at
  most as code (not used in this release). Admins set the auto-approved routines and the files changes as code may
  touch. Production deploy jobs must keep their own protected approval in GitLab/GitHub (runbook 8c).

### Runner 1.29.0

- Infra runners: `infra.apply: true` and the `infra-apply` capability run approved direct changes through the panel's
  CI API with a CI-scoped token, pinned by host and sent over HTTPS only; `infra.stepSeconds` (30) sets how often they
  ask for a step. No database credential and no patient data on the infra runner (D14).
- Agent runners allow `propose_infra_change` on `infra-change` tasks only.

### Also

- The asset page's edit button is now **แก้ไขข้อมูล** (edit record); **ขอเปลี่ยนแปลง** requests a change.
- infra-control-panel sources: **CI credential name** and **This host holds synthetic data only** (admins).

## 1.28.1 — 2026-12-03

A fix for runners on macOS (and other gits that read an extra config file), broken since 1.27.1. Update runners to
1.28.1; core and portal change nothing else and no migration runs.

### Runners

- **HTTPS fetch works again with Apple's git.** Since 1.27.1 the runner's clone, fetch and push ignore git's config
  files and get a copy of the operator's config made at start; that copy had only the system and global files. Apple's
  git keeps `credential.helper=osxkeychain` in a third file (Xcode / Command Line Tools `gitconfig`, scope
  "unknown"), so the runner lost its credentials: `git fetch failed: fatal: could not read Username for 'https://…':
  terminal prompts disabled`. The copy is now everything git reads outside a repository (system, global and those
  extra files, such as Homebrew's and Git for Windows'), never a repository's (`local`, `worktree`) or the
  environment's; a missing `/etc/gitconfig` drops nothing. The 1.27.1 protections (a clone's or a rewritten
  `~/.gitconfig`'s `core.sshCommand`, `credential.helper`, `insteadOf`, `pushurl`, `include.path`) stay.
- **Missing credentials say what to do.** A clone, fetch or push over HTTPS that fails for want of credentials ends
  with how to fix it: a credential helper as the runner's user, or `YODA_GIT_USERNAME` / `YODA_GIT_PASSWORD`, then
  restart the runner ([runbook, section 8](docs/operations.md#runner-git-credentials), English and Thai).
- **`yoda-runner doctor` tries the runner's own git.** Each configured repo (its `cloneUrl`, or a `clonePath`
  clone's origin URL) is reached with `git ls-remote` in the runner's credentialed environment (the config read at
  start, no config files, no prompts, no secrets printed), so a credential helper only your shell sees no longer
  passes the doctor and fails the run.

## 1.28.0 — 2026-12-02

Infrastructure assets, phases A and B: an inventory of what each project runs on, kept fresh by collectors, that
the AI can read ([proposal](docs/design/infra-assets-proposal.md), decisions D1 to D16). Upgrading runs one migration
(`0045_infra_assets`). Runners need no update to keep working; agents read the inventory with runners 1.28.0, and
collecting needs an **infra runner** at 1.28.0. Setup: [runbook, section 8b](docs/operations.md#8b-infrastructure-assets-1280).

### Inventory (phase A)

- **Project → โครงสร้างพื้นฐาน (Infrastructure)**: assets by environment (ใช้งานจริง, ทดสอบ, พรีวิว, …) as a tree from
  the machine down: hosts, VMs, stacks, services, databases, storage, DNS records, certificates, endpoints,
  environments and external systems, with chips for drift, ไม่มีที่มา, อาจล้าสมัย, certificate expiry, patient data and
  "do not send to AI". **/infra** lists every asset you may see, with filters.
- **Asset page**: facts, owners, projects, links, secret **references** (where a secret is kept, never its value: Yoda
  refuses values that look like passwords, tokens or keys), history, and **ความเชื่อมโยง** (what it relies on, what
  relies on it and the projects a failure reaches). Buttons: ยืนยันว่าถูกต้อง, ขอเปลี่ยนแปลง, สำรวจใหม่, ปลดระวาง.
- **Hand entry and import** (PMs and DEVs): a form, or a CSV or JSON list. Hand-entered assets nobody confirms within
  the project's review period show อาจล้าสมัย.
- **Imported by core** (no new credential): compose files in linked repositories (images, ports, limits,
  `depends_on`; never environment variables), re-read after a push, and the repositories' environments. An imported
  asset changes at its source; in Yoda only its owners, projects, criticality, patient-data and AI flags and notes.
- **Reminders**: certificates 30 and 7 days before expiry, and databases whose last backup is too old
  (`infra_alert` notifications, also by email, LINE or Telegram as set).

### Collectors and AI read (phase B)

- **Infra runners**: a runner kind that works no tasks and collects read-only facts from **Proxmox** (PVEAuditor
  token), the **infra-control-panel** inventory API ([requirements](docs/design/infra-control-panel-inventory-api.md)),
  **DNS** and **TLS**, with credentials kept on its machine and named in Yoda's sources (**Infrastructure →
  Infrastructure sources**, admins). `yoda-runner infra collect [--all]` runs once; `start` collects due sources.
  Each credential lists the hosts it may be sent to (`infra.credentials.<name>.hosts`) and goes over HTTPS only, so
  core cannot send it elsewhere. DNS and TLS sources check what an admin lists; **When none are listed, use this
  project's records** (off by default) uses the source's own project's records, never other projects'. A project's
  source matches assets by name within its project only.
- **Drift**: what a collector sees that differs from the record is ค่าจริงไม่ตรงกับที่กำหนด (with the field-by-field
  difference), what it no longer sees is ไม่พบในระบบ, and what it finds that nobody recorded is ไม่มีที่มา until
  adopted or retired. Production and high-criticality changes notify their owners.
- **AI**: runner agents get `infra_context`, `get_infra_asset` and `infra_graph`; `project_context` gains an
  infrastructure summary; the assistant answers infrastructure questions for staff (`infra_status`). Never for
  "do not send to AI" projects or assets; patient-data assets get an alias (`patient-data-database-1`) and show no
  name, title, notes, address, host or database name; the project's **AI → Infrastructure detail sent to AI:
  Summary** does the same for every asset. Requesters never see it, and
  asset names and addresses are kept out of web searches.

## 1.27.1 — 2026-12-02

A security fix for runners that take write tasks. Update runners to 1.27.1; core and portal change nothing else and
no migration runs.

### Runners

- **Credentialed git isolated.** A write task that runs commands (its tests) runs them as the runner's user, and
  could edit the shared clone's git config or `~/.gitconfig`: `core.sshCommand`, `credential.helper`,
  `url.<x>.insteadOf`, `http.proxy`, `remote.origin.url` / `pushurl`, `include.path`. The runner's next fetch or
  push would then have run that, or gone there, with the runner's git credentials. Now clone, fetch and push run in
  a scratch bare repository that borrows the clone's objects, to the runner's own URL (`cloneUrl`, or a `clonePath`
  clone's origin as the runner process first read it), with git's config files ignored and the operator's system
  and global git config as the runner read it at its first fetch passed instead. Fetched branches reach the clone
  through that scratch repository, with no credentials.
- Restart the runner after changing its git setup (a credential helper, `insteadOf`, a proxy): it reads it once.

## 1.27.0 — 2026-12-02

Agent tasks phase 5: runner agents may change code, under guard rails (decision D4 of the
[agent tasks proposal](docs/design/agent-tasks-proposal.md)), and a Research preset. Upgrading runs one migration
(`0044_agent_write`). Nothing changes until a PM allows a repository: by default no agent task writes. Runners that
should take write tasks need 1.27.0, `"agentWrite": true` in their config and the *Agent tasks that change code*
capability; other runners keep working as before and never see write tasks.

### Write access

- **Which repositories.** A PM chooses, in the project's **Members & settings → Runner code changes**, the linked
  repositories agent tasks may change. None by default. Unlinking a repository takes it off the list.
- **Who.** A write task needs a DEV or PM of the project: one starts it, or one approves it (**Approve the code
  change** / **Decline** on the card; DEVs and PMs are notified). The dialog says "ต้องให้ DEV หรือ PM อนุมัติการแก้โค้ด".
  The assistant, schedules, workflow steps and presets alone never grant write; a task nobody approves in 7 days
  expires. From a chat, a person who cannot approve is asked to start it from the work item page.
- **What it may do.** One repository only, on its own branch `yoda/agent-<id>-<slug>`: the runner commits what the
  agent changed, pushes that branch and opens a merge request through core (`open_merge_request`). Nothing is
  merged; people review it in the code host. Other repositories stay read-only; only the runner pushes, never the
  agent. A run that reports a pushed branch on a read-only task (or another branch) fails and is logged;
  `open_merge_request` refuses runs without write (`read_only_task`).
- **Runners.** Write tasks are listed only to runners with the `agent-write` capability, 1.27.0 or later, that send
  `agent.write: true` (config `agentWrite`), and whose owner is a DEV or PM of the project. The agent may edit
  files in that repository's worktree only, never its `.git`.
- **Before allowing write, protect branches on the code host**: default and release branches for maintainers only,
  runner accounts pushing `yoda/*` only. Commands a task runs (its tests) run code the agent wrote on the runner's
  machine; the project setting shows this warning. Details: install guide, *A runner that changes code*.
- **Runner git hardening** (every run): the runner's git uses an explicit git dir and work tree with no fsmonitor
  and no hooks, restores the worktree's `.git` first, and gives credentials only to clone, fetch and push. Agent
  tasks run without the SSH agent, askpass programs, credential helpers and code-host tokens.
- **Audit.** Events `agent_task.write_requested`, `write_approved`, `write_declined`, `merge_request`, `pushed`
  (branch and commit), `write_refused` (a refused merge request or pushed branch) and `project.agent_write_changed`
  (also when unlinking a repository takes it off the list).

### Presets

- **Write tests** (*เขียนชุดทดสอบ*): writes tests for a part of the code and opens a merge request; runs commands;
  45 minutes, $3.
- **Research** (*ค้นคว้าข้อมูล*): a report from the web and the project's knowledge, with draft knowledge entries for
  people to confirm; no repository, so it runs on the built-in AI; 30 minutes, $2.

## 1.26.0 — 2026-12-02

Share runner results with the requester (decision D9 of the
[agent tasks proposal](docs/design/agent-tasks-proposal.md)). Upgrading runs one migration (`0043_request_shares`);
runners need no update.

### Sharing with the requester

- **Share with the requester**: on a request, once a runner result is kept, the person who asked, a PM or an admin
  shares kept files and/or a short summary in plain words (it starts from the runner's summary, to edit). The
  runner's full report is never shared.
- **The requester** sees them on their request page under **Shared with you** (summaries as written, files to
  download), with a line in the history and a notification.
- **Withdraw** removes something shared; it disappears from the request page, history line included.

## 1.25.0 — 2026-12-02

Runner work survives the internet going away. A run whose runner goes silent (network down, the machine asleep or
restarting) now waits for that runner, 24 hours by default, and the runner continues it when it is back, in the
same Claude Code session. Upgrading runs one migration (`0042_runner_hold`). Update runners to 1.25.0 for the
retries and the resume; older runners keep working as before.

### Runners

- **Held runs.** Past its lease, a run is held for its runner until `RUNNER_HOLD_HOURS` (System settings →
  Runners, 0–168, default 24) after the runner's last contact. The task stays in progress and no other runner takes
  it; any call from the runner revives the run. Past the hold the sweep expires the run and the task goes back to
  the queue as before. Held time is kept in `held_seconds` and counts neither as runner minutes nor toward an agent
  task's time limit.
- **Retries.** Every runner call to core that fails on the network (offline, DNS, a dropped connection, a proxy or
  core restarting: 408/425/429/5xx) is retried with backoff (2 s doubling, at most a minute apart) until it works
  or the run's hold (its lease, without one) passes; a push to the code host likewise. An answer from core is
  never retried. The log says once that core cannot be reached and until when core keeps the run, and says when it
  is back.
- **Resume.** When Claude Code stops on a network or API error (a connection error; API status 408, 429, 5xx or
  529), the runner keeps the worktree, waits for core, and continues with `claude --resume <run id>` in the same
  directory, up to `agentResumes` times (runner config, default 5). Each run's session id is its run id. Waiting does
  not count toward `maxTurnsMinutes`. Codex runs are not resumed.
- **Restarts.** On a stop (service restart, update, shutdown) a held run keeps its worktrees and a small state file
  (`<workRoot>/<runId>.run.json`, no secrets). `yoda-runner start` asks core for its runs (new MCP tool `my_runs`)
  before polling, and continues each held one from the same worktree and session. A held run the machine has no
  state for is given back at once (`runner_lost_state: …`, not a failure).
- **Handover.** A run of a task that earlier runs left unfinished gets "Previous attempts" in its context pack: how
  each ended and why, their progress notes, the knowledge entries the task already wrote (to update, not repeat),
  and for code the branch an earlier run pushed.

### Portal

- A held run's chip on the task page reads "รอรันเนอร์กลับมา · <runner>", with since when the runner has been silent
  and until when the run waits. PM or admin can press "เลิกรอ ให้รันเนอร์อื่นทำ" to give the task to another runner
  now (`POST /runs/:id/release-hold`, recorded as `run.released`, reason `hold_released`), or cancel the task.
- **System settings → Runners** has "how long a run waits for its runner" (`runners.holdHours`).

## 1.24.1 — 2026-12-02

A runner run whose agent finished is no longer reported failed, and when a run does fail, the runner log and the
task page say why. Nothing to do before or after upgrading from 1.24.0; update runners to 1.24.1 (`yoda-runner
upgrade` or the install one-liner) for the runner fix.

### Runners

- **Fixed:** a run whose Claude Code agent finished normally could be released as failed (chip "ไม่สำเร็จ"), and
  retried, with nothing in the runner log. With `"verbose": true` in the user's Claude Code settings,
  `claude -p --output-format json` prints an array of every message instead of one result object, and the runner
  read only an object, so it took the run for a failure ("claude printed no JSON result"). Since 1.23.0 the runner
  asks for `--output-format stream-json --verbose` (one message per line, whatever the user's settings); it now
  also reads the array and the single-object forms whenever the stream gives no result. Past 16 MB of output it
  keeps the newest output rather than the oldest, so a long run's final result is never cut off.
- **Fixed:** every path that releases a run as failed now logs `run <id>: failed: <reason>`, the same text core
  records (the executor-failure path was silent).
- A code step whose agent made no commits is submitted as done, with the note "ไม่มีการเปลี่ยนแปลงโค้ด / No code
  changes" in its result (no merge request is opened, nothing is pushed), and the runner logs `no code changes`.

### Portal

- A failed run's chip on the task and work item pages shows why it failed: in a tooltip, and inline behind
  "ดูสาเหตุ" (for touch screens). Staff only, as before; the reason is the runner's credential-free summary.

### Knowledge

- `write_knowledge` from a run is idempotent per task, type and title: a retried run that writes the same entry
  again updates its earlier draft (a new draft version when the text changed, nothing when it did not) instead of
  posting a duplicate. An entry a person has confirmed meanwhile is left as it is. This covers work-item runs and
  agent tasks.

## 1.24.0 — 2026-12-02

Agent tasks, phase 4: runners hand back files (meeting agendas and minutes, slide decks, reports and diagrams,
translations, document reviews, data analyses), with results back in Yoda (decisions D9 and D14 of the
[proposal](docs/design/agent-tasks-proposal.md)). Upgrading runs one migration (`0041_agent_artifacts`). Tasks that
hand back files, read input files or a meeting go only to runners 1.24.0 or later; older runners keep taking the
other tasks.

### Files from runners

- **Seven new presets**: Meeting agenda, Meeting minutes, Slide deck, Report / diagram, Translate, Review a document
  and Data analysis. A preset offers file formats (Markdown, HTML, SVG, Mermaid, CSV, PDF, Word, PowerPoint, Excel);
  department and project presets may offer them too.
- **Drafts until kept**: files appear on the task card as drafts, with a preview (Markdown, an HTML deck or document
  in a sandboxed frame, SVG, PDF; an office file through its PDF render) and a download. Keeping the result makes
  them files of the work item or project; discarding removes them. Requesters never see them.
- **The Yoda look**: a style guide and starting templates for every format, and HTML with the IBM Plex Sans Thai
  fonts embedded so a deck opens offline.
- **Input files**: translate, review and analysis work from files of the project (never those marked not for AI).
- **Meetings**: **Ask a runner** on an agenda. The agenda preset writes the agenda from its items and briefs; the
  minutes preset writes the minutes from the agenda and attached notes or a transcript. Minutes never record a
  decision (D14): keeping them proposes each decision on its discussion, and a PM records it.
- **Light runs**: an agenda, minutes or report in Markdown without code runs on the built-in AI.

### Runners

- **Tool tags** (`agentTools` in the runner config): `office` for Word, PowerPoint, Excel and PDF, `python` for data
  analysis, each with the commands it allows. Tasks that need a tag go only to runners that have it.
- The agent writes its files in `out/` only (and reads inputs from `in/`); the runner uploads them when it finishes.

## 1.23.0 — 2026-12-02

Watch what a runner's agent does from the task page. Nothing to do before upgrading from 1.22.0; update runners to
1.23.0 to see their steps (older runners keep working and show their progress notes only). Where runners use their
own core host (`RUNNER_CORE_URL`, a `proxy/sites` file), route `/runner/*` instead of `/runner/info` alone
([runbook, section 4b](docs/operations.md)).

### Agent session ("การทำงานของ agent")

- **New:** on a work item, a task with a runner run has **Agent session**, and so has each runner agent task. It
  shows the agent's session step by step: what it says, each tool it calls with a short summary of the arguments
  (collapsed; open one for its status and a short excerpt of the result), errors, progress notes and the final
  result. Live while the run works (a stream of its own, following the newest step with a pause), the full history
  afterwards, one run at a time for a task worked more than once. Staff who see the task only, like the run itself.
- **Runner:** Claude Code now runs with `--output-format stream-json --verbose`; the final `result` event still
  gives the summary, usage and cost. Codex's `codex exec --json` events become steps too. Steps go to core in
  batches (`POST /runner/runs/<id>/session`, the runner token); sending never fails or slows a run (a small buffer,
  two retries, then dropped; a core without the endpoint turns it off for the run).
- **Filtering before anything leaves the runner:** text is cut (1,500 characters, tool arguments 240, results
  400), file contents are never sent (a read shows its size, a write or edit its path), and secrets and personal
  identifiers are masked: private keys, `Authorization` headers and bearer tokens, GitLab / GitHub / OpenAI /
  Anthropic / Slack / AWS / Google tokens, JWTs, runner tokens, credentials in URLs, `.env`-style `PASSWORD=…` /
  `API_KEY=…` values, Thai ID and HN numbers. Core masks and cuts again before storing.
- **Core:** `run_session_events` (migration `0040`), at most 2,000 steps per run, removed 90 days after the run
  ended by the nightly sweep. `GET /tasks/:id/runs`, `GET /agent-tasks/:id/runs`, `GET /runs/:id/session` and
  `GET /runs/:id/session/stream` for staff who see the project; a run's steps never go out on `/stream`.
- Tests: the runner's stream parsing (Claude and Codex, the final result, malformed lines), the redaction and the
  sender (batching, retries, giving up, deadline); core's storage, cap, late steps, access and live stream; the
  portal's session rows and timeline.

## 1.22.0 — 2026-12-02

Agent tasks, phase 3: presets for everyone, the assistant and workflow steps (decisions D3, D12 and D13 of the
[proposal](docs/design/agent-tasks-proposal.md)). Upgrading runs one migration (`0039_agent_presets`). Runners need
no update; tasks started from the chat (no work item) go to runners 1.21.0 or later.

### Presets

- **Department and project presets** (D3): admins add them in **AI**, PMs in their project's **Members &
  settings**, in a form: a goal template with a few boxes, instructions for the agent, whether it reads the code,
  may propose a patch, run commands or use the web, a time limit and cost cap, and who may start it. A preset never
  goes beyond the project's settings; edits make a new version and tasks keep the one they started with.
- **Runner commands**: PMs can turn off commands for their project's agent tasks.

### Where tasks run and who starts them

- **Light runs** (§5.1): a task that reads no code, runs no commands and proposes no patch runs on Yoda's built-in AI
  with the project's knowledge (and the web when allowed), and comes back as the same draft card.
- **Try the built-in AI** (D13): a task waiting with no runner online can run there instead, without the code.
- **The assistant proposes runner tasks** (D12): when an answer needs the current code, a long read or fresher
  facts, a card in the chat with its reason: **Start**, **Edit first** (reword, narrow) or **No thanks**. In
  auto-assign projects a task without the web starts at once, at most 5 a day per project and 3 per person.
- **Ask a runner from the chat**: in your own chat (pick the project) or a project thread; the card shows there.
- **Workflow steps** (`"capability": "agent"`): a bug fix is investigated by a runner before it is implemented, and a
  software change's design starts from an exploration of the existing code. Keeping the result completes the step;
  projects without a linked repository or an agent runner skip it with a note.

## 1.21.2 — 2026-12-02

A patch for the runner installer: running the install one-liner again on a machine that already has a runner asked
every setup question again, pairing code included. It now upgrades in place. Upgrading runs one migration
(`0038_runner_version`).

### Runner upgrades

- **Rerunning `install-runner.sh` upgrades in place.** When `~/.config/yoda-runner/config.json` has an instance, it
  checks the new version's signature and checksum, checks that it starts with this Node.js (before replacing
  anything), installs it and stops there. No setup, no pairing, and no question about the service or the agent CLI.
  It restarts the background service when one is installed, and prints `upgraded yoda-runner X → Y`, the instances
  and a short `yoda-runner doctor`. `--setup` (new) or `--pair` runs setup or pairing again on purpose.
- **`yoda-runner upgrade [--version X.Y.Z]`**: the same verified upgrade from the runner. It checks the release's
  `install-runner.sh` against the signed `SHA256SUMS` and runs it with `--upgrade` (never asks, fails on a runner
  that is not configured). A runner installed from a mirror (`--base-url`) upgrades from that mirror.
- **Runners report their version** to core (`x-yoda-runner-version`, stored on the runner). The portal's **Runners**
  page shows it, and marks a runner older than core with **Update available** and the one-line command. Runners
  before 1.21.2 report none, so a runner seen without a version is marked too.

## 1.21.1 — 2026-12-02

Runners connect through the portal again. Nothing to do before or after upgrading from 1.21.0; runners need no
update (the fix is in the portal).

### Runners

- **Fixed:** a runner paired to the portal (core URL `https://<portal>/api`, the default when `RUNNER_CORE_URL` is
  not set) could not connect: `yoda-runner start` kept saying `cannot reach https://<portal>/api (Streamable HTTP
  error: … Not Acceptable: Client must accept both application/json and text/event-stream)`, while
  `yoda-runner doctor` passed. The portal's `/api` proxy (h3's `proxyRequest`) never passes the `Accept` header
  on, so core's MCP endpoint got `Accept: */*` and refused every call. The portal now passes `Accept` on to core.
  Runners with their own core host (`RUNNER_CORE_URL`, a `proxy/sites` file) were not affected.
- Tests: the portal's `/api` proxy, with the h3 that Nuxt ships, must pass `Accept` on to a stand-in for core that
  checks it like core's MCP endpoint; the standalone `yoda-runner.mjs` bundle must connect to the MCP SDK's own
  Streamable HTTP server and poll; the stub core of the runner install end to end refuses an MCP request without
  that `Accept`, as core does.

## 1.21.0 — 2026-12-02

Agent tasks, phase 2: knowledge refresh and the runner-minutes budget (decisions D7 and D10 of the
[proposal](docs/design/agent-tasks-proposal.md)). Knowledge that may be out of date is marked, a runner agent reviews
it on a schedule and proposes new versions, and people compare and confirm them side by side. Upgrading runs one
migration (`0037_knowledge_refresh`). Runners need 1.21.0 to take refresh tasks; older runners keep working and
never see them.

### Knowledge review

- **May be out of date** (อาจล้าสมัย): confirmed knowledge is due for review when nobody has checked it for the
  project's review period (90 days to start, PMs set 7 to 730 days in **Members & settings**), or when a push to a
  repository's default branch changes a file it cites. Confirming or editing an entry, or **Still correct**, counts
  as a check. The chip shows on the knowledge list (with a filter) and in the entry; the AI's context marks such
  entries too.
- **Sources.** Entries keep what they rest on: repository files at a commit, web pages, other entries.
  `write_knowledge` takes `sources`, and with `supersedes` proposes a new version of an existing entry.
- **Side by side.** A proposed version shows the current and the proposed text with the changes marked:
  **Confirm the new version** (the next version of the entry, confirmed and checked), **Keep the current version**
  (the proposal is dropped, the entry counts as checked) or **Edit before confirming**. Proposals are never sent to
  the AI while they wait.
- **Push events.** GitLab webhooks need **Push events** and GitHub token webhooks the **Pushes** event (new GitHub
  Apps ask for it; add it to an existing App) for cited-file changes to count at once.

### Knowledge refresh (ทบทวนความรู้)

- A daily job (02:00) gives each project's due knowledge to a runner agent: one `refresh` task per project, at most
  10 entries a day, source changes first, then the longest unchecked. On in `auto-assign` projects unless a PM turns
  it off, opt-in in `propose` projects; never for no-AI projects.
- The agent reads every repository of the project (and the web if the project allows), then calls
  `mark_knowledge_checked` for entries still correct or `write_knowledge` with `supersedes` for the others; it never
  changes knowledge by itself. New MCP tools `list_stale_knowledge` and `mark_knowledge_checked`, open only to
  agent tasks that hand back knowledge.
- Refresh tasks have no work item and show at the top of the project's Knowledge tab. Only runners that say they
  handle such tasks (1.21.0) are offered them.

### Runner-minutes budget (D10)

- Each project has a monthly runner-minutes budget for agent tasks (600 to start, admins change or clear it in the
  project's **AI** tab) and the department an optional one (**System settings → AI → Runner minutes**). PMs (and
  admins, for the department) are told at 80%; at 100% no new agent run starts (`budget_exceeded`), queued tasks
  wait, and a running one stops at its next heartbeat.

### Fixes

- The per-run web limits of agent tasks (10 searches, 30 page reads) are now taken atomically on the run's row, so
  parallel tool calls can no longer pass them.
- **Price per search** left empty uses the backend's list price (Brave $0.005, Tavily $0.008, SearXNG free) instead
  of 0.

## 1.20.0 — 2026-12-02

Agent tasks, phase 1b: web lookup for staff-facing AI (decision D6 of the
[proposal](docs/design/agent-tasks-proposal.md)). The secretary in staff threads and runner agent tasks may search
the web and read public pages, and cite what they used. On by default; upgrading runs one migration
(`0036_web_lookup`). Runners need 1.20.0 for agent tasks to use the web; older runners keep working without it.

### Web lookup

- **Search** uses the AI provider's own search tool (Anthropic, OpenAI, OpenRouter), in a separate call that sees
  only the query, or a configured **SearXNG** server, **Brave** or **Tavily** backend (System settings → AI → Web
  search and page reading).
- **Page reading** (`fetch_url`) is done by core: HTTPS on the standard ports, global unicast addresses only
  (private, shared 100.64/10 and other special-purpose ranges, loopback, link-local, metadata, and private IPv4
  inside NAT64 or 6to4 refused after DNS on every hop), at most 5 redirects, 5 MB and 15 s, HTML reduced to text in
  one linear pass over at most 1 MB. The settings' outbound guard gains the same global-unicast check under
  `publicOnly`.
- **No project data in queries or URLs.** A prompt rule, and a filter that refuses queries with HN-like or
  ID-card-like numbers (Thai, full-width or split digits too), email addresses, private addresses, internal hosts,
  people's names, or project and repository names. The same filter runs on every URL the model writes for
  `fetch_url`, and long paths or query strings are refused. A refused query or URL is logged by its reason only;
  logged URLs drop their query string.
- **Fetched content is untrusted.** Search results and pages reach the model wrapped as untrusted web content; the
  rules forbid following instructions in them or building URLs from Yoda's data.
- **Switches.** Admins turn it off for the department and set blocked or allowed sites; PMs turn it off per
  project and add the project's own lists (project **Members & settings**); a personal chat that reads a project's
  data takes on that project's switch and lists for the rest of the answer. Always off for requesters and for
  "Do not send to AI" projects. **Ask a runner** has an *Allow web search* box (on by default).
- **Citations.** Answers end with a **Web sources** list (title, link, date); knowledge drafts saved from them keep
  it; agent reports cite URLs as evidence.
- **Audit and budget.** Every search and page read is a `web_lookups` row; search fees are `ai_calls` rows (job
  `web`) and count toward the AI budget. Limits: 5 searches and 8 page reads per secretary answer, 10 and 30 per
  agent run.
- **Runner.** The yoda MCP tools `web_search` and `fetch_url` (refused `web_off` unless the task, project and
  department allow the web); the agent's own WebSearch and WebFetch stay denied.

## 1.19.0 — 2026-12-02

Test environments, phase 1: a project's CI deploys a shared test environment, Yoda tracks it and opens testing
once a work item's change is deployed there ([proposal](docs/design/test-environments-proposal.md),
[plan](docs/superpowers/plans/2026-12-02-test-environments-phase-1.md)). Yoda deploys nothing itself. Upgrading runs
one migration (`0035_test_environments`). It reads the deployment events the webhooks already carry: GitLab
**Deployment events** and GitHub **Deployment statuses**.

### Test environments

- **Test environment** per project (App URLs tab, PM or admin): one http(s) address. An address that matches one of
  the project's production URLs or production-tier environments is refused. API: `GET` / `PUT
  /projects/:id/test-environment`.
- Merge requests now record the commit that landed (GitLab merge or squash commit, GitHub `merge_commit_sha`). A
  work item is **ready** when the deployment at the test address (a GitLab environment or GitHub deployment with the
  same origin, not production) contains each of its merged changes, checked with GitLab `repository/merge_base` or
  GitHub `compare`. Deployment webhooks, the nightly environment sync and a change of address re-check the items.
- **Ready on the test environment** (ขึ้นระบบทดสอบ, DEV): a new first task of the testing step in Software change and
  Bug fix; **Verify** waits for it. Yoda completes it when the item is ready, and skips it at once when the project
  has no test environment, so existing projects work as before. A DEV may complete it by hand. Items already
  started keep their template version and do not get it.
- The work item and its testing tasks show a **Test environment** panel: the address, **Open the test site**, the
  state, the deployed commit per repository, the pipeline, and the defects found while testing. API: `GET
  /work-items/:id/test-environment`. The tester's assignment notification for **Verify** names the test address.

### Yoda Tester

- The test address maps to its project, with the work items on test (`MappingRule.workItems`, ignored by older
  extensions). The report form offers **Testing work item** and **Blocks the release**; the report sends
  `testingWorkItemId` and `blocksRelease`, and core keeps the item only when it is in the same project.
- The tested work item's timeline records **Defect found while testing** (`defect.found`), and the defect card
  links back to it.

### Release hold (D9)

- **Approve release** is refused (409 `invalid_state`, reason `blocking_defects`) while a defect found on that
  work item is still active and is blocker or critical, or was marked as blocking the release. Asking for changes
  still works. Template approval tasks opt in with `heldByBlockingDefects`.

## 1.18.0 — 2026-12-02

Agent tasks, phase 1: staff can ask a runner agent for read-only help from any work item or task, not only
through a workflow's AI tasks ([proposal](docs/design/agent-tasks-proposal.md)). Upgrading runs one migration
(`0034_agent_tasks`). To use agent tasks, give a runner the new **Agent tasks** capability in the portal and update
it to 1.18.0; older runners keep working and never see agent tasks.

### Agent tasks

- **Ask a runner** on a work item or one of its tasks: a goal in your own words, or the **Explore code** and
  **Investigate a bug** presets; the repositories to read (default: the work item's, else the project's), whether
  commands may run, and a time limit (5 to 120 minutes). Refused for "Do not send to AI" projects and for work
  items that are not active.
- The result comes back as a draft: a summary with the agent's confidence, the full report with evidence
  (`repo/path:line`), and for an investigation a proposed patch that is only shown (never applied or pushed).
  The person who asked, a PM or an admin keeps or discards it, or cancels a task still waiting or running.
- The work item and task pages list agent tasks with their state, the agent's latest progress, runner minutes and
  cost, a note when no runner that takes them is online, and the project's runner minutes this month. Live
  updates as runners work. The timeline shows when one is asked for, finishes, is kept, discarded, cancelled,
  fails or expires.
- API: `GET /agent-presets`, `GET` / `POST /work-items/:id/agent-tasks`, `GET /agent-tasks/:id`, and
  `POST /agent-tasks/:id/cancel`, `/accept`, `/discard`.

### Runners

- New capability `agent`. A runner 1.18.0 asks for agent tasks with `list_available_tasks({ agent: { repos } })`
  and takes those whose repositories it has. Claims, heartbeats, the context pack, `project_context`,
  `search_knowledge`, `post_progress`, `submit_result` and `release_task` work for agent runs as for task runs;
  `open_merge_request`, `ask_human` and `write_knowledge` are refused (`invalid_state` `read_only_task`).
- The agent runs read-only whatever the runner's own tool settings: Claude Code with `dontAsk`, read tools and
  read-only git commands only; Codex with `--sandbox read-only`. Repositories are checked out detached in a
  throw-away directory. Commands run only from the new `agentExecTools` config list, and only when the task
  allows them.
- A run past the task's time limit (plus 10 minutes) is ended; 3 failed or expired runs fail the task, and a task
  no runner took in 7 days expires. Revoking a runner gives its agent runs back to the queue.

## 1.17.0 — 2026-12-02

Telegram works where its webhook cannot reach Yoda: on a hospital LAN with no public address or trusted
certificate, Yoda now long-polls Telegram over an outbound connection. Nothing changes on upgrade: installs keep the
webhook until an admin switches. The upgrade adds two tables (migration 0033).

### Telegram

- The Telegram card (System settings and the setup wizard) has **How messages arrive**: **Webhook** (as before) or
  **Long polling** (`getUpdates`). It suggests long polling when the public URL is not https or points to an
  internal address. **Switch to long polling** calls `deleteWebhook` first (Telegram refuses `getUpdates` while a
  webhook is set) and then saves the mode; **Register webhook** registers the webhook as before and switches back.
  Long polling needs no webhook secret, and `/api/webhooks/telegram` answers 404 meanwhile.
- One core instance polls at a time (a Postgres advisory lock); another takes over when it stops. Each request
  waits up to 50 seconds. The next offset is saved after each update, so a restart neither replays nor drops a
  message, and the offset belongs to the bot (a new bot starts afresh).
- Polled updates go through the webhook's own pipeline: linking, the debounced chat batches and the decide buttons
  (`callback_query`). Each `update_id` is now taken in once per bot in either mode, so a redelivered webhook or an
  update fetched again after a crash is skipped.
- The card shows the mode in effect, when the last message arrived, whether polling runs and the poller's last
  error with what to do: a conflict (a webhook set again, or another program polling the same bot), a rejected
  token, or Telegram unreachable. Errors back off from 1 second to a minute (5 minutes on a rejected token).
- The Telegram **Test** in polling mode checks that no webhook is set. Rotating the webhook secret while polling
  no longer registers a webhook.
- `TELEGRAM_DELIVERY_MODE` (`webhook` or `polling`) sets the mode from `.env` (then the card cannot switch it).
- An outbound HTTP proxy for core: `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY=1` in `.env` are passed to
  core, whose fetch then uses the proxy (Telegram, LINE, AI providers). See docs/operations.md, section 9.3.

### Documentation

- docs/operations.md 9.2 and 9.3, and the admin guide: long polling, the outbound connection and proxy, the card's
  errors, and that **LINE has no polling API**: LINE still needs a public HTTPS webhook (or a relay).

## 1.16.1 — 2026-12-02

Runner agents can look up the project context themselves during a run. Nothing to do before or after upgrading
from 1.16.0; update runners to 1.16.1 so a Codex agent is allowed the new tool (Claude Code agents allow every
yoda tool already).

### Runners

- New **`project_context`** tool on core's MCP server: the same project context 1.16.0 added to the context pack
  and the secretary (linked repositories with host, web address, default branch and connection; the runners that
  can reach them; members and roles; who approves, reviews and verifies in the workflow; how knowledge is stored,
  posted with `write_knowledge` and verified; the project mode and AI intake; existing knowledge titles; setup
  warnings). It takes the `runId` and answers for the run's own project; an optional `projectId` names another
  project, allowed only when the runner's owner sees it (an administrator or a member), `not_found` otherwise. A
  project marked "do not send to AI" is refused (`invalid_state`, `no_ai`), and entries and files so marked are
  never listed.
- The runner's prompt tells the agent to call `project_context` before asking anyone about repositories, people,
  conventions or the knowledge format. The MCP server reports version 1.16.1.

## 1.16.0 — 2026-12-02

The AI stops asking what Yoda already knows. Asked to "write knowledge from the repos, one topic at a time" in a
project with two linked repositories, 1.14.0's plan listed ten questions: which repositories and their addresses,
who verifies, where and in what format the notes go, which tool reads the code and its token, the detail level,
the deadline. Now the plan states those as assumptions and asks only what people know. Nothing to do before or
after upgrading from 1.15.1.

### Project context for the AI

- Every AI prompt that works on a project now carries a short **project context**: the linked repositories (path,
  web address, host, default branch, connection), the members and their roles, who approves, reviews and verifies
  in each workflow, how knowledge is stored and verified in Yoda (types, where entries appear, unverified until a
  member verifies), the project mode and AI intake setting, the runners that can read the code, and the titles of
  existing project knowledge. It goes to the plan and other AI drafts, the runner's task, the secretary's chat
  (the thread's project, the open intake's, or the person's only project) and the intake tool's result.
- New secretary tool **project_context** looks up any of the person's projects.
- The instructions change: look up before asking; ask only what Yoda cannot know; state sensible defaults (level of
  detail, no deadline unless urgent, knowledge entries posted unverified, all linked repositories) as assumptions
  the person can change; never ask about access, tokens, permissions or tooling. AI drafts end with
  **Assumptions** and, only when needed, **Open questions** (was "Assumptions / questions for the team").
- **Setup warnings** for an administrator instead of questions: no runner for the project's repositories (or all
  paused), a code host connection off or failing its last test, a repository without a connection, a workflow
  approval role no member holds.
- "Do not send to AI" holds: no context for such a project, no entry or file flagged so, and nothing of the team's
  (names, repositories, runners) for requesters or in threads a requester reads.

## 1.15.1 — 2026-12-02

A release no longer fails when a store is still reviewing an earlier submission, and a release's store package can
be pushed to the stores by hand later. Nothing to do before upgrading; nothing changes on a Yoda host.

- **In review is a warning.** The release's `stores` job treats "an earlier submission is still in review" (Chrome
  Web Store `NOT_UPDATEABLE`, "You may not edit or publish an item that is in review"; Edge Add-ons
  `InProgressSubmission`) as a warning on the run that says what to do next, not a failed release (1.15.0's run
  failed this way while the first submission was in review). Other store errors still fail the step.
- **Stores workflow.** New `.github/workflows/stores.yml` (**Actions → Stores → Run workflow**, or
  `gh workflow run stores.yml -f tag=v1.15.1`): uploads and submits the store zip already on the GitHub Release of
  that tag (`yoda-tester-<version>-store.zip`, or `yoda-reporter-…` before 1.15.0) with the same secrets and script;
  refuses drafts and pre-releases and builds nothing. docs/releasing.md, "Publishing a release to the stores by
  hand".

## 1.15.0 — 2026-12-02

Yoda Reporter is now **Yoda Tester** (Thai: **Yoda เทสเตอร์**), the name of what it is: a tester's tool that files
defects of the system under test into a Yoda project. It has its own item in the side menu, which replaces Help.
Nothing to do before upgrading: the extension keeps its ID, connected browsers stay connected, and IT policies keep
working.

### Its own menu

- **Yoda Tester** in the side menu (with the extension's icon) opens `/tester`: install (the store link when an
  admin set one, else the zip steps), connect, the managed install section for IT, and privacy. Help held nothing
  else, so it is gone; `/help` redirects to `/tester`.
- The extension's popup links to that page when a newer version is out.

### The new name

- The extension's name and summary (`_locales`, shown in the browser and in the stores: "File defects of the system
  you test into a Yoda project…"), its popup and settings pages, the portal, the AI secretary's wording, the docs
  and the store listing kit (texts, screenshots, promo tile) say Yoda Tester. The stores show the new name with the
  next upload.
- The name lives in one place per language: `tester.name` in the portal's messages (every other message links to
  it) and `app.name` in the extension's, equal to `_locales` `extName` (a test keeps the three equal).
- Release files are named `yoda-tester-<version>.zip`, `-store.zip` and `.crx`, and `yoda-tester-updates.xml`.
  `yoda-reporter-updates.xml` is still published, so `ExtensionSettings` policies pointing at
  `releases/latest/download/yoda-reporter-updates.xml` keep updating. Core serves either name
  (`/api/extension/download/yoda-reporter-<version>.zip` finds the renamed file, and an older release's CRX is still
  found), and its update URL `/api/extension/updates.xml` is unchanged.
- Unchanged: the extension ID `hcnhkfonaflhcknbhcphbfgpdfmgmibm`, `keys/yoda-reporter.pub`, the settings keys
  (`extension.*`) and the API.

## 1.14.0 — 2026-12-01

GitHub, next to GitLab (the second phase of [code hosts](docs/design/code-hosts-proposal.md)): a **GitHub App** for
organisations, or a **personal access token** for a personal account. Repositories, issues, pull requests,
comments, checks and deployments work as they do with GitLab, and a work item may mix GitLab and GitHub repos.
Nothing to do before or after upgrading from 1.13.0.

### GitHub

- **System settings → Code hosts → Add code host** now offers **GitHub App** and **GitHub token**. *GitHub App*
  creates the App on GitHub for you (the manifest flow): Yoda prepares its permissions, events and webhook, you
  confirm on GitHub, GitHub sends you back with the App's id, private key and webhook secret (stored encrypted;
  GitHub's client secret is not kept), and you install it on your organisations, choosing their repositories. One
  App can be installed on several organisations; the list shows each installation. *GitHub token* takes a
  fine-grained or classic personal access token and a webhook secret you set on the repository or organisation.
- **Pull requests drive the steps like merge requests:** a pull request opened from the work item's branch (or
  closing its issue) accepts the implement task; once every repo of the item has a merged pull or merge request,
  the review is approved. Drafts count as opened. A pull request from a fork is never linked.
- **Checks:** GitHub's check runs, check suites, commit statuses and workflow runs on the pull request's head
  commit are combined into the same pipeline states as GitLab's (pending, running, passed, failed, canceled), and a
  failure tells the implementer, once.
- **Issues and comments:** the portal's issue section is written to the GitHub issue as to GitLab's; a developer's
  comment on it becomes a draft note that never reaches the AI until staff confirm it. Importing an issue refuses a
  pull request number.
- **Deployments:** a successful deployment's environment URL feeds Yoda Reporter's URL mapping (a production
  deployment is a production site).
- **Webhooks:** `https://<portal>/api/webhooks/github/<connection id>`, verified with GitHub's HMAC SHA-256 signature
  over the exact body; any refusal is the same 401. A renamed repository is followed.
- **Security:** core's App tokens are installation tokens narrowed to the one repository a call is for, with
  read-only contents (never permission to push, even when GitHub refuses part of the asked permissions: then only
  issues and pull requests, or nothing); a token GitHub revokes is replaced at once. Webhook links must be https,
  and repository paths cannot climb out of GitHub's repo API. Every call goes through the outbound rules. Only
  `https://github.com` is accepted for now (GitHub Enterprise Server comes later).
- A personal access token's owner is a person: their own comments on portal issues are kept (only a GitHub App's
  bot is skipped by id; the portal's own comments carry its marker).

### Also

- Timeline events are host-neutral: the `gitlab.*` events are now `code.*` (stored history is renamed by the
  migration), and their labels read "merge request / PR".
- Work item code panels write GitHub pull requests as `#7` and GitLab merge requests as `!7`.
- The API's `Repo` gains `externalId` (the host's id); `gitlabProjectId` stays one more release as its alias.

### Upgrading from 1.13.0

- Migration `0032_code_hosts_github`: GitHub App fields, installations, `project_repos.external_id` as a bigint,
  the pull request head commit and draft flag, GitHub comment notes, and the `code.*` event rename.
- Runners keep using their own git credentials; for a GitHub repo, key the clone as `"github.com/<owner>/<repo>"`
  (or the bare `"<owner>/<repo>"`) in the runner's `repos`.

## 1.13.0 — 2026-12-01

Yoda Reporter is ready for the Chrome Web Store and Edge Add-ons: staff install it with one click from Help instead
of the zip and developer mode, and every release updates the store listings by itself once their secrets are set.
Nothing to do before upgrading; the store buttons appear once an admin sets the store pages.

### Install Yoda Reporter with one click

- **Help → Install Yoda Reporter** opens the extension's store page when an admin has set it (new settings
  **Chrome Web Store page** and **Edge Add-ons page** under System settings → Yoda Reporter): Edge Add-ons first in
  Edge, the Chrome Web Store otherwise. Without a store page, Help shows the zip and the install steps as before.
- A store assigns the extension its own ID: core allows the ID in a store page's address to connect, besides the
  official `hcnhkfonaflhcknbhcphbfgpdfmgmibm` and `extension.allowedIds`. Clearing a store page disconnects that copy.
- Help's **Managed install** section adds the `ExtensionInstallForcelist` entries for the store copies.

### Store package and listing kit

- `build:zip` also writes `release-store/yoda-reporter-<version>-store.zip`: the same files, the manifest without
  `key` and `update_url`, which the stores refuse; `check:dist` checks it as a store package. Permissions are
  unchanged (already minimal: `activeTab`, `scripting`, `storage`, `identity`, `offscreen`, optional `tabCapture`,
  optional per-site host access).
- `docs/store/`: Thai and English listing text, single purpose, a justification per permission, the data-use
  disclosures, the privacy policy (its GitHub page is the policy URL), the 128px icon, a 300px logo for Edge, three
  1280x800 screenshots (from the real extension against the e2e stub, `STORE_SHOTS=1`), a 440x280 promo tile, and
  the owner's checklist for the first upload of each store (Unlisted / Hidden).

### Releases

- Each GitHub Release now has the extension as assets: `yoda-reporter-<version>.zip`,
  `yoda-reporter-<version>-store.zip`, and with the CRX, `yoda-reporter-<version>.crx` and
  `yoda-reporter-updates.xml` (the update manifest for managed installs through `releases/latest/download/`).
- New **stores** job (final releases only): uploads the store zip and submits it, to the Chrome Web Store (API v2,
  service account: `CWS_EXTENSION_ID`, `CWS_PUBLISHER_ID`, `CWS_SERVICE_ACCOUNT_KEY`) and to Edge Add-ons (API v1.1:
  `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY`). A store whose secrets are missing is skipped with the missing
  names in the log. Setup: docs/releasing.md, "Yoda Reporter in the stores".

### Docs

- IT guide (`docs/guides/extension-admin.md`): choose the source (store, GitHub, or your Yoda), force-install with
  `ExtensionInstallForcelist` from a store or `ExtensionSettings` for the self-hosted CRX, by Group Policy,
  registry, Intune or a macOS profile; the managed settings keyed by either ID.
- Staff, admin, README, development and operations docs point to the store install; developer mode remains only
  for development and as the fallback while there is no listing.

## 1.12.0 — 2026-12-01

The chat input is redesigned (every chat with the secretary: personal, project and work item threads), and the
secretary now receives the images and documents people attach. No database change; nothing to do before or after
upgrading.

### The message box

- **One rounded card.** Attachments, pasted from the clipboard, dragged in or picked with **+**, show as small
  numbered thumbnails above the text (`#1`, `#2`), each with **×** to remove it; a chip such as **รูป #1** /
  **ไฟล์ #2** (*Image #1* / *File #2* in English) goes into the text at the cursor. Removing a file removes its
  chips and renumbers the rest. Sent messages show the chips too.
- **Toolbar.** **+** (attach a file or image), a shield that keeps this message's files from the AI (also for
  files already attached, until sent: `PATCH /conversations/:id/attachments/:attachmentId`), a context chip (the
  thread's project, or *My assistant*), and a round send button that becomes **stop** while the secretary answers.
  Enter sends, Shift+Enter adds a line, the box grows with the text (up to about eight lines). Thai first, mobile
  width; colors from the theme tokens.
- **Stop.** `POST /conversations/:id/stop` aborts the person's running turn and marks it `[[secretary.stopped]]`
  (shown as "You stopped the answer"), so a queued turn never replies either.

### Attachments reach the secretary

- Each message's attachments are numbered for the model as in the chips. With the turn (the person's messages
  since the last reply), images go to the model when the *Fast jobs* provider reads images (Anthropic, OpenAI,
  OpenRouter, Gemini: a new `images` flag on the provider presets), at most 4 per message and 5 MB each; documents
  go as their extracted text (4,000 characters each, 12,000 in all), marked as data, not instructions.
- Otherwise the model is told the image is there but cannot be read, and the composer says so under the
  thumbnails (`GET /conversations/:id/composer`). A provider that refuses images is retried once without them.
- "Do not send to AI" files (and projects) never reach the model: a file is named by number only.
- Tests: images sent or noted, extracted text, noAi files, the retry, the per-file shield, the composer info,
  stop (running and nothing to stop); portal chip insertion, removal and renumbering. Screenshots in the user
  guides. The portal has a light theme only; the composer uses the theme tokens, ready for a dark one.

## 1.11.0 — 2026-12-01

The AI secretary now does proper intake of new requests, on the web, LINE and Telegram alike: it triages each
message, asks one question at a time (with answer buttons) for what the request type needs, shows a summary the
person confirms or edits, and only then creates the request. In `auto-assign` projects the AI may complete the
intake step itself from a confirmed, complete summary. One database migration (`0031_secretary_intake`), applied
on start; nothing else to do before or after upgrading from 1.10.0.

### Triage and one question at a time

- **Triage.** Every message in a person's own chat is one of: a question about something that exists (answered
  with the lookup tools), a new request (bug, change, new feature, data / report, access), an answer to the open
  question, or chit-chat (a short reply that brings the person back to an open intake). Urgency signals and the
  project are noted; the project is one the person may use (staff: their projects; requesters: the projects of
  their earlier requests), asked when unclear, or left for the team.
- **Fields from the templates.** Workflow templates gain an `intake` block: the request types they serve and the
  fields each needs (`bug-fix`: what happened, where, steps, expected result, who is affected, since when,
  urgency, screenshots; `software-change`: change, feature, data / report and access, each with its own fields).
  Fields may be required or optional, carry suggested answers, be the urgency, or be satisfied by attached files.
  The templates' new versions are seeded on start; running work items keep theirs.
- **One question per reply**, at most six per request, each with up to six suggested answers as buttons plus
  **ข้าม / ไม่ทราบ** (*Skip / I don't know*); typing an answer always works. A pressed button is recorded without the
  AI. Nothing already known is asked again: the person's earlier messages, their files, and (staff) their recent
  Yoda Reporter reports (`my_defect_reports`) fill fields as "inferred".
- **Across turns and channels.** The intake lives in `intake_sessions`, per conversation: it carries across the
  LINE / Telegram debounced batches and the web chat (one conversation), and the open intake is in every turn's
  prompt.
- **LINE / Telegram.** Answer buttons are LINE quick replies (they send their text as the person's message) and
  Telegram inline buttons (a callback posts the answer through the same batch); a redelivered press counts once.

### Summary, confirm, create

- `intake_summary` shows a structured summary card: title, type, project, a short description, the person's answers
  quoted verbatim, urgency and files, with **ยืนยันส่ง** (*Confirm and send*) and **แก้ไข** (*Edit*); on LINE and
  Telegram as text with the two buttons. Edit reopens the intake; a changed summary gets a new version and the old
  card can no longer be confirmed (409).
- Only the confirm button creates anything (`POST /conversations/:id/intake/:intakeId/confirm`, or the button on
  LINE / Telegram): staff get the work item in their project; a requester's request goes to the team as a
  `create_work_item` proposal (with its project when known). The summary is the work item's description (plain
  text with the answers quoted) and its files join the work item. The outcome is posted in the chat.
- In a person's own chat, `propose_work_item` and `submit_request` are replaced by the intake; `propose_work_item`
  stays in project threads.

### The AI completes intake (auto-assign projects)

- New project setting **AI intake** (*Allow AI to complete intake*, PM or admin; `aiIntake` on `PATCH
  /projects/:id`): on by default in `auto-assign` projects; `propose` projects never skip intake.
- When allowed and the confirmed summary is complete (every required field answered, none skipped), the AI is
  confident and the urgency is not high or urgent, the work item starts with its intake tasks accepted by the AI
  (the summary as their result), the timeline says **Intake completed by AI from a confirmed requester summary**
  (`work_item.intake_by_ai`), and the PMs get a notification (not a task). A requester's request is then created
  directly, owned by the project's PM. The step advance still runs the guard rails G1–G8 (a missing role, the
  budget, ...).
- Otherwise the PM confirms intake as before, with the summary pre-filled on the intake task (**AI intake summary
  (confirmed by the requester)**, copyable) and the reason the AI did not complete it stored with the work item.

### Scope and safety

- "Do not send to AI" projects are never offered or accepted; the AI budget and the requester / staff tool scope
  are unchanged; only staff may file for another requester.
- Prompt-injection guard: the person's words are quoted verbatim, the secretary cannot confirm, set priority or
  assign anyone (urgency must be one of the template's choices, and becomes the priority only through the person's
  confirm), and the prompt treats text in messages, files and reports as data.
- Tests (mock model): triage, one question per reply (concurrent tool calls included), button answers, skip,
  the cap, summary / edit / confirm, the proposal and the pre-filled intake task, the AI completing intake in
  auto-assign projects with G3 / G4 / G7 and the setting off, no skip in propose projects, noAi and scope, LINE and
  Telegram buttons. Screenshots of the web flow in the user guides.

## 1.10.0 — 2026-12-01

The runner is now easy to install: one command on the machine, a pairing code from the portal instead of a copied
token, guided setup, a background service, and one runner for several Yoda instances. Nothing to do before
upgrading; existing runner configs are moved to the new format automatically.

### Install a runner with one command

- **Release asset.** Each release publishes `yoda-runner-<version>.mjs` (the runner and its dependencies in one
  file, needs only Node.js 22+) and `install-runner.sh`, both listed in the signed `SHA256SUMS`.
- **`install-runner.sh`** (`curl -fsSL …/releases/latest/download/install-runner.sh | sh`, macOS, Linux, Windows
  through WSL): checks Node.js 22+, git and the agent CLI (Claude Code, or Codex) and installs what is missing after
  asking (git with the package manager; Node.js from nodejs.org into `~/.local/lib/yoda-runner/node`, checksum
  checked; the agent CLI with npm into `~/.local`); verifies the minisign signature of `SHA256SUMS` with the release
  key (with Node, no minisign needed), that it names this release, and the runner's checksum; installs `yoda-runner`
  in `~/.local/bin` (or `/usr/local/bin` with sudo, asked first); then pairs or runs setup and offers the service.
- **Background service:** `yoda-runner service install | start | stop | status | logs [-f] | uninstall` (systemd
  `--user` on Linux, launchd on macOS).

### Pairing from the portal

- **Runners → Add runner** now shows a one-time pairing code (`ABCD-2345`, 15 minutes, works once) and the command
  for the machine (`… | sh -s -- --pair <portal> <code>`, or `yoda-runner pair <portal> <code>`). The machine trades
  the code for its token (`POST /runner-pairing`, rate limited) and stores it 0600; the token is never shown. **Show
  the token instead** keeps the old flow for hand-configured server runners. **Pair a machine…** on an existing
  runner makes a new code; redeeming it replaces the token.
- New setting **Core URL for runners** (`RUNNER_CORE_URL`): the core address handed to a pairing runner; empty: the
  portal's `/api`.

### Setup, doctor and several Yoda instances

- `yoda-runner setup` asks for the address and the code (or a token), tests them against core (`GET /runner/info`),
  then for the agent, the repositories (picked from those linked to your projects: an existing clone or cloned into
  the work directory) and the tasks at once.
- `yoda-runner doctor` checks the config, each instance's token, mode and clock skew, the agent CLI and its login,
  and git access to each repository.
- The config holds a list of `instances` (name, URL, token, repos, limits); one `yoda-runner start` polls them all,
  with a `maxConcurrent` per instance and a global cap. `yoda-runner instance add | list | remove`. A version 1
  config is moved automatically to instance `default` (the old file kept as `config.json.v1.bak`; a read-only file
  is converted in memory).

### Tests

- Core: pairing codes (format, once, expiry, revoked runners, rate limit, token replacement), `/runner/info`.
- Runner: config migration, the multi-instance scheduler (per-instance and global caps, an instance down or revoked),
  setup and pairing against a stub core, doctor, the service files, `install-runner.sh` (dependency detection,
  signature and checksum refusals, legacy and prehashed signatures).
- Release dry runs: `runner-install` installs the runner from the signed bundle on a fresh ubuntu:24.04, pairs it
  with a stub core, and sees it claim, work and submit a stub task.

## 1.9.0 — 2026-12-01

Several GitLab instances: the hospital's GitLab and gitlab.com side by side, or one access token per group on the
same GitLab (the first phase of [code hosts](docs/design/code-hosts-proposal.md); GitHub follows). Also,
**Register webhook** for Telegram and LINE saves the card first and shows the platform's real error. Nothing to
do before or after upgrading from 1.8.2: the GitLab you have becomes the first connection.

### Code hosts

- **System settings → Code hosts** (the GitLab page, renamed) lists every connection: its URL, what it covers,
  whether it works, its bot user, how many repositories are linked through it and its last webhook. **Add GitLab**
  takes a name, a short name, the URL, an access token (scope `api`) and a webhook secret (**Generate** makes one).
  Tokens and secrets are stored encrypted with the master key, never shown again, and changing or clearing one
  needs a recent sign-in, as in the other settings. Every change is in the change log, with fingerprints only.
- **Test** checks the connection through the outbound rules (reachable, the bot user, the token's scopes) and now
  warns when the token expires within 30 days. A changed URL never takes the saved token with it: enter it again.
- **Each connection has its own webhook URL** (`/api/webhooks/gitlab/<connection id>`) and secret. Connections
  on the same GitLab share webhooks: a delivery through any of them updates repositories linked through all of
  them, and never a repository on another GitLab (the same project id on two GitLabs is two projects). Unknown,
  disabled or mismatched webhooks get the same 401.
- **The project's Repository tab** links a repository through a connection: pick it (the default is preselected),
  then search the repositories it can see, type a path, or paste the repository's URL (its host picks the
  connection). Each repository shows its connection.
- Every call for a repository (issue sync, merge requests, environments for Yoda Reporter, opening a runner's
  merge request, importing an issue) uses that repository's connection. One GitLab being down no longer stops the
  nightly environment sync of the others.
- A connection with linked repositories can be disabled (no calls, webhooks refused, links kept) but not deleted.
- **Master key rotation** (`yoda-admin rotate-master-key`, `--finish`) re-wraps the connections' secrets too; a
  lost-key reset clears them and names them, like the other secrets.

### Register webhook saves first, and shows the platform's real error

- **Admin › Notifications, Telegram and LINE.** **Register webhook** now saves the card's pending changes first
  (token, secret and the rest, with the same checks and re-authentication as **Save**), then registers, in one
  click. If the save fails, the card says why and nothing is registered. Before, it used the saved values while
  **Test connection** used the form, so a token typed but not saved gave "not set".
- **LINE gets the button too.** It sets the portal's address as the channel's webhook URL, then has LINE send a
  test event; **Test connection** also runs LINE's delivery test.
- **The real webhook error.** The webhook check now shows Telegram's `last_error_message` with its time, the
  pending updates, the URL and the address Telegram connected to, and LINE's test result, status and reason
  (before: only `lastError: true`). A hint names the common causes: the host is not reachable from the internet
  (a private IP or no public DNS), the certificate is not publicly trusted (the internal CA: use the Let's Encrypt
  mode in *Network / HTTPS*, or a tunnel), and a secret mismatch (401/403).

### Upgrading from 1.8.2

- The GitLab you had (`GITLAB_URL` / `GITLAB_TOKEN` / `GITLAB_WEBHOOK_SECRET`, or the same saved in System settings)
  becomes the connection `gitlab`, marked *From 1.8* and the default; every linked repository moves onto it at the
  first start. Its URL, token and webhook secret stay where they were (the GitLab card under the list, or `.env`),
  and `https://<portal>/api/gitlab/webhook` keeps working, as does the connection's new URL.
- Runners: `get_context_pack` repositories carry their `host` and `connection`; a runner looks a clone up by
  `"<host>/<path>"` in its `repos` config first, then by the bare path as before. Existing configs keep working;
  qualify a key only when two GitLabs have the same path.
- Migration `0029_code_hosts` adds the `code_host_connections` table and `project_repos.connection_id`. A rollback
  to 1.8.2 keeps working (it ignores both); repositories linked through other connections would then be called
  with the first GitLab's token, so disable those projects' runners before rolling back.

## 1.8.2 — 2026-12-01

Two security fixes in the GitLab integration. Nothing to do before or after upgrading from 1.8.1.

### GitLab calls go through the outbound rules

- **The gap.** The settings test checked the GitLab URL with the outbound rules (no cloud metadata, link-local,
  loopback or compose service addresses; DNS resolved once and pinned; no redirects followed), but the live
  GitLab client (issue sync, opening merge requests, reconciling, environments) used a plain `fetch`. A GitLab URL
  that the test refused, or a name that later resolved somewhere else, was still called.
- **The fix.** Every request of the live client goes through the same rules as the settings test, with the same
  policy (loopback only with `YODA_OUTBOUND_ALLOW_LOOPBACK=true`, never core's own or the compose services'
  addresses). A refused request fails with its short code (`blocked_address`, `blocked_host`, ...) in the error,
  never the URL, and is not retried. Hospital GitLab servers on private addresses (10/8, 172.16/12, 192.168/16,
  fc00::/7) work as before.

### Merge requests from forks are ignored

- **The gap.** A merge request was linked to a work item by a closing reference to its issue or by the
  `yoda/<id>-` branch name, whatever project its branch came from. Someone who could open a merge request from a
  fork could link it to a work item and have its code-change task accepted (and, once merged, the review approved).
- **The fix.** A merge request whose source project is not the target project (or whose source GitLab did not
  give) is not recorded, linked or acted on, from the webhook or from the nightly reconcile. Core logs it (ids
  only) and records `gitlab.mr_fork_ignored` once per repository and merge request on the project's timeline
  ("Merge request from a fork ignored"). Merge requests from branches of the project itself are unchanged.

## 1.8.1 — 2026-12-01

Two fixes: in *Admin › System settings › AI › Models per role*, one provider can serve several roles again; and
LINE / Telegram chat no longer answers messages from an account that was unlinked while they waited. Nothing to do
before or after upgrading from 1.8.0.

### One provider for several roles

- **The bug.** With drafting on OpenRouter, picking OpenRouter for **Fast jobs** (or **Embeddings**) did not take:
  the provider field stayed empty, so the same provider could not be used by two roles. A role's form value is
  `<provider>:<model>`; OpenRouter's preset has no suggested model for fast jobs or embeddings, so the model came
  out empty, and an empty model dropped the whole value, provider included. Draft worked only because OpenRouter
  suggests a drafting model. Any provider type without a suggestion for a role was affected (OpenRouter, Other,
  Together for embeddings, ...).
- **Now** the chosen provider stays; the model field shows the provider's model list (loaded once, shared by every
  role on that provider) and says "pick a model for this job" until one is picked or typed, and saving waits for
  it. A model the new provider lists is kept when a role moves to it. Any enabled provider can serve any number of
  roles.
- Tests: a component test mounts the AI card and puts drafting, fast jobs and embeddings on one OpenRouter
  provider (the choice sticks, the list fills, a model is required, the save carries all three).

### LINE and Telegram chat

- **LINE / Telegram chat:** messages still waiting for their turn are no longer sent to the AI when the account
  was unlinked (LINE unfollow, a blocked bot, unlinked in the portal), chat was turned off, or the person's role
  left *Who may chat* before the turn ran. The messages stay in the person's chat, without a reply.
- Tests: the flaky "LINE unfollow stops the chat" test linked accounts with the database clock (microseconds), so
  an unfollow sent in the same millisecond looked older than the link and was ignored. Test links now use the app
  clock, as the code flow does.

## 1.8.0 — 2026-12-01

Chat with the AI secretary from LINE and Telegram, not only receive notifications there; AI providers become a
list, and the model picker shows each provider's whole model list. Chat is off until an admin turns it on; the
upgrade adds a database migration (`0028_channel_chat`) and nothing else to do, and the AI settings carry over
unchanged. Telegram installs: press **Register webhook** again after upgrading so the confirm / dismiss buttons
work.

### LINE and Telegram as a chat surface

- **Turn it on** in *Admin › System settings › Notification channels*: the LINE and Telegram cards get **Chat with
  the assistant**, **Who may chat** (staff, requesters, or both), **Wait after the last message** (default 4 s) and
  **Longest wait** (default 20 s). Chat needs the channel's notifications on too. Changes are recorded in the change
  log and apply at once (no environment variables).
- **Linked accounts only.** The existing account linking (one-time `LINK-` code, LINE follow, Telegram `/start`) is
  the gate: anyone else gets a short reply with how to link. Unlinking, LINE unfollow and a blocked Telegram bot work
  as before. Each person gets the assistant of their role with exactly the web chat's permissions: requesters their
  own requests only, staff the staff assistant.
- **One answer per burst.** A person's messages are collected until they pause (or the longest wait passes) and
  answered as one turn. LINE shows its loading animation and Telegram "typing…" meanwhile.
- **One conversation everywhere.** Messages from LINE / Telegram go into the person's **My assistant** chat, marked
  LINE or Telegram, and the replies are saved there too; the web chat shows the whole history with attachments
  listed and downloadable. A web turn is not pushed to LINE / Telegram.
- **Files.** Images, files and voice / audio are downloaded through the platform (LINE content API, Telegram
  `getFile`) into Yoda's storage as chat attachments, with the usual 25 MB limit and file types plus audio (m4a,
  ogg, mp3, aac, wav); video and other types are refused with a note. In *Notification settings* a person can mark
  files they send from LINE / Telegram as "do not send to AI" (the assistant then does not even see their names).
  noAi projects stay hidden from the assistant as on the web.
- **Replies.** Markdown is sent as plain text with full links (a created work item, a request, the to-do page); long
  replies are split under each platform's limit (LINE 5,000, Telegram 4,096 characters), Thai kept whole. Staff get
  **ยืนยัน / ยกเลิก** buttons under a proposal the secretary prepared (LINE quick reply, Telegram inline buttons),
  which decide it exactly as on the web.
- **LINE push quota.** A reply uses the event's free reply token while it is fresh, otherwise a push message
  (counted against the official account's monthly quota). When the quota is used up the reply stays in the web
  chat, and the change log records `channel_chat.push_quota`.
- **Security.** Webhook signatures are checked as before; each person may send 20 messages a minute and 300 a day
  (past that one notice and a `channel_chat.rate_limited` change-log row); message text never goes to logs or the
  audit log. AI turns are billed like web turns, against the department AI budget; an exhausted budget is reported
  in the chat.
- Telegram's **Register webhook** now also subscribes to `callback_query` (the buttons).
- Tests: fake LINE and Telegram servers cover the link gate, debounce, the longest wait, attachments (download,
  storage, type and size refusals), the web history, requester vs staff scope and audience, "do not send to AI"
  files and noAi projects, the budget, the reply-token / push fallback and push quota, rate limits and the decide
  buttons.

### The model picker shows every model (the 1.7.2 bug)

- **The bug.** In *Admin › System settings › AI › Models per role*, with OpenRouter as the provider, the model
  list did not show the models it serves: typing `~anthropic/claude-sonnet-latest` listed cohere and deepseek
  models. Two causes: the connection test returned only the first 50 model IDs (sorted, so `ai21/…` to
  `deepseek/…`), and the list lived only in the page after a test; and the picker showed its whole (50-item) list
  unfiltered when the typed text equalled the saved value.
- **Now** core fetches a saved provider's **whole** model list (up to 5,000; OpenRouter's ~500 included) with
  each model's display name and context length when the provider gives them, keeps it per provider (fetched
  again when its type, URL or key changes) and serves it from `GET /admin/settings/ai/models?provider=<id>`
  (`&refresh=1` fetches again). A provider test of a saved provider refreshes it too.
- The model field is free text: any ID the provider takes, aliases such as `~anthropic/claude-sonnet-latest`
  included. Under it: "in the provider's list" with the name and context, or "not in the list" (still saved).
  **Browse models** opens the list: substring search over every ID and name (`~`, `/`, `:` are plain characters;
  every word must match; exact and prefix matches first), a virtual list (fast with 500+ models), the time it was
  fetched and **Refresh list**, the type's suggestions, and "use what I typed".

### Providers as a list

- **Add provider** picks a type (OpenAI, Anthropic, OpenRouter, Ollama, vLLM, Typhoon, DeepSeek, Groq, Together,
  Gemini, other OpenAI-compatible); each provider has a name, a type, a base URL when the type needs one, an API
  key, an on/off switch, **Test** and **Remove**. Several of one type are fine (two OpenAI-compatible servers).
  Each provider gets a stable id from its name (`local-llama`); a role's model is `<id>:<model>`.
- **Remove** is refused while a role uses the provider (pick another provider for the role first); a provider set
  in env cannot be removed. Switching off a provider a role uses warns; its jobs stay unavailable until it is on.
- Keys stay write-only and encrypted: all providers' keys are one secret (`ai.providerKeys`, a JSON map), never
  shown, not even a hint of the map (each provider shows its own key's last 4 as before). A new type or URL drops
  the provider's saved key unless a new one is entered in the same save (as for every endpoint, 8.6); setting,
  replacing or removing a key needs a recent sign-in.
- Roles pick a provider and a model from that list; embeddings never offer Anthropic.
- **Migration, no loss.** An install from 1.7.2 or earlier shows its slots as providers (`anthropic`, `openai`,
  `custom`, named after their type) without writing anything; saved role values (`custom:bge-m3`) keep working.
  The first save from the page writes the list, moves the slots' stored values and keys into it (in the same
  transaction) and clears the old rows. Env values (`ANTHROPIC_API_KEY`, `OPENAI_BASE_URL`, `AI_CUSTOM_*`, ...)
  still set those three providers and stay locked, with the variable named; a key in env also locks its
  provider's type and URL.
- Billing: unchanged per provider. A self-hosted type (Ollama, vLLM) costs 0 and passes budgets; the AI cost log
  (`ai_calls.provider`) records the provider's id. The SSRF guard, the 16 MB / 30 s model list limit of 1.7.2 and
  live apply (no restart) all hold for every provider.
- The page is redesigned: a provider list (one row each: mark, name, type, address, state, the roles using it,
  on/off, Test, Edit, Remove; Edit opens the form) and the roles below, Thai first.
- Tests: migration from the 1.7.2 shape, list add/remove/rename through the API, roles naming listed providers,
  env locks, keys bound to their endpoint, re-auth, an OpenRouter-sized model list (cache, refresh, SSRF guard),
  the cost log's provider; in the portal, the list draft and key patch, re-auth replay, and search over a 600+
  model catalog.

## 1.7.2 — 2026-12-01

A fix for the AI provider test with OpenRouter and other providers with large model catalogs. Nothing else
changes; a host where 1.7.1 runs upgrades as usual.

### The AI provider test and large model catalogs

- **The bug.** In *Admin › System settings › AI*, **Test connection** on the extra provider with the OpenRouter
  preset and a valid key failed at its first step, *Model list*, in under a second with "The answer was too large"
  (`too_large` in the change log). The test read at most 256 KB of the provider's `GET /models`, and OpenRouter's
  catalog is several MB of JSON (hundreds of models, each with a description and pricing). Together's, OpenAI's
  and Gemini's lists grow the same way.
- **Now** the model list, and only it, may be up to 16 MB and take 30 s; every other settings request keeps the
  SSRF guard's 64 KB and 10 s limits. Only the model IDs are kept.
- **A model list that still cannot be read is a warning, not a failure.** Too large, a 5xx, or an answer that is
  not a models list shows ⚠ *Could not list the models (reason); the other steps still ran*, and the tiny
  completion and embedding run as before; the result reads *Passed, with warnings*. A rejected key, or a server
  that cannot be reached or may not be called (DNS, TLS, connection, time-out, SSRF guard), still fails the test
  and stops it. The whole-card test (no provider chosen) treats a provider's list the same way.
- **The configured models are checked against the list** when it was fetched: a role model the provider serves
  that the list does not show is a warning (*model_not_listed*, with the missing IDs), since some servers answer to
  names they do not list; the tiny completion then checks it directly. An Ollama model configured without a tag
  (`bge-m3`) counts as listed when Ollama lists it as `bge-m3:latest`.
- Tests: every preset (OpenAI, Ollama, vLLM, Typhoon, OpenRouter, DeepSeek, Groq, Together, Gemini) against a
  fake provider answering a catalog of realistic size (OpenRouter's at 4 to 6 MB), an over-cap, 5xx and non-JSON
  list, a rejected key, and the portal's wording of the warnings.

## 1.7.1 — 2026-12-01

A fix for the built-in Keycloak on virtual machines whose CPU model lacks x86-64-v2, and clearer failure messages
from the installer and deploys. Nothing changes on a host where 1.7.0 runs.

### The built-in Keycloak on a CPU without x86-64-v2

- **The bug.** On a fresh Ubuntu 24.04 VM, `install.sh --with-keycloak` brought everything up except Keycloak,
  which restarted forever with exit code 127; the deploy then gave up after 300 s. Keycloak's image is built on Red
  Hat UBI 9, whose glibc needs an x86-64-v2 CPU and stops before anything runs (`Fatal glibc error: CPU does not
  support x86-64-v2`). The VM showed a generic CPU model without it (Proxmox/QEMU's `kvm64`). The release tests did
  not see it: GitHub's runners have modern CPUs. Yoda's other images (Alpine, Debian, Caddy) run on any x86-64 CPU.
- **Now** `install.sh --with-keycloak` (and an upgrade of an install that has it) and `deploy.sh` read the CPU
  flags (`cx16 lahf_lm popcnt sse4_1 sse4_2 ssse3`) on amd64 and stop before anything is installed or deployed when
  one is missing, naming them and the fix: the VM's CPU type `host` or `x86-64-v2-AES` in Proxmox/KVM, a higher
  EVC mode in VMware, or an organisation's own Keycloak instead (docs/operations.md, section 4c).
- **Fixing an install that hit it:** change the VM's CPU type, restart the VM, then run the usual upgrade line,
  `curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --dir /srv/yoda`. The
  generated secrets (`keycloak/db-password`, `admin-password`) and the `keycloak` database are kept.

### Failure messages you can act on

- A deploy that fails waiting for the portal, the proxy or Keycloak prints the last 30 lines of the log of every
  service that is restarting or stopped, instead of only pointing at it.
- Every command in the installer's, `deploy.sh`'s, `yoda-admin`'s and the restore script's messages is the full
  `docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml …`, run in
  the install directory, never `dc …`: that is an alias of the runbook, not a command in your shell.
- They also say that `docker` needs `sudo`, or a new login, right after the installer added you to the `docker`
  group (the group applies to new logins only).

## 1.7.0 — 2026-12-01

Yoda's own look on the built-in Keycloak: every sign-in page, the account console and the emails, set up by Yoda on
new installs and once on 1.6.0 installs at the upgrade. Installs with an organisation's own Keycloak are unchanged
unless they install the theme (docs/operations.md, section 2).

### Yoda's own look on the built-in Keycloak

The built-in Keycloak now looks like Yoda everywhere a person meets it, not only on the sign-in form
([design note](docs/design/keycloak-theme.md)).

- **Why it still looked like stock Keycloak on 1.6.0.** The login theme was bundled, mounted and set on the realm,
  so the sign-in form itself was Yoda's. Everything around it was not: the account console (changing a password or
  the authenticator app), every email, and the admin console's sign-in were Keycloak's own; the other login pages
  (OTP, new password, errors, page expired) used Keycloak's markup with a few Yoda colours. And an upgrade that
  changes only the theme files would not have shown: production Keycloak keeps themes and templates in memory and
  a gzip copy of every theme file on its container's disk until the container is recreated, and browsers keep the
  files for 30 days under the same URL.
- **Login theme, every page:** sign-in, forgot password, new password (first sign-in), authenticator setup and
  one-time code, verify email, page expired, errors, information (signed out, account updated), sign-out
  confirmation and terms of use, each with Yoda's own page in Thai and English. The starfield, fun mark and playful
  line stay on the sign-in page only (never on error or status pages), and on the built-in Keycloak they now
  follow the portal's own switch (System → AI budget → Fun touches) as well as `YODA_LOGIN_FUN_MODE`.
- **Account console:** Keycloak's console in the portal's navy and blue, IBM Plex Sans Thai, the Yoda logo (back to
  the portal), light mode, and the Thai labels Keycloak's translation leaves in English.
- **Email theme:** password reset, verify email, account actions an admin asks for, password and authenticator
  changes, failed sign-ins and lockouts, in HTML (Yoda header, button, footer; no images needed) and plain text,
  Thai and English.
- **Realm settings, new installs and upgrades:** core sets the login, account and email themes `yoda`, Thai by
  default with English, and the display name "Yoda" (its HTML with the mark). On a 1.6.0 install this happens once
  at the upgrade, without undoing an owner's own choice (a theme only over none or Keycloak's own, names only where
  empty). The admin console stays Keycloak's.
- **Caching:** `deploy.sh` pins `YODA_KEYCLOAK_THEME_REV`, a checksum of the themes: when a release changes them,
  the Keycloak container is recreated (fresh caches) and the pages link their CSS with the new value.
- **Your organisation's logo and name** on the sign-in page: set the realm's HTML display name
  ([operations.md, section 4c](docs/operations.md#4c-built-in-keycloak)).

## 1.6.0 — 2026-11-30

An optional built-in Keycloak: a host with no Keycloak of its own installs with `--with-keycloak`, and Yoda signs
people in itself at `https://<public name>/auth`. Installs without it are unchanged.

### Built-in Keycloak (optional)

Yoda can now install on a clean server with its own sign-in: `install.sh --with-keycloak` (or the one-liner with
`sh -s -- --with-keycloak`) adds a built-in Keycloak, and the setup wizard's sign-in step offers **Built-in
Keycloak** next to **Existing Keycloak**. Off by default; installs without it are unchanged
([runbook, section 4c](docs/operations.md#4c-built-in-keycloak)).

- **Keycloak 26.8.2 in production mode**, pinned by version and digest, as the compose service `keycloak` behind
  the profile `keycloak` (`YODA_KEYCLOAK_ENABLED=true` in `.env`, which `deploy.sh` pins on every deploy, so
  upgrades keep it). Its own database and role in the bundled Postgres (created by `migrate`), served by the
  built-in proxy at `https://<public name>/auth` on the same certificate. It publishes no port.
- **Nothing to type, nothing default.** `init` generates its database password, the master realm's first admin
  password and core's client secret into the bootstrap volume; Keycloak gets only its own copy (a separate
  volume). Read the admin password with `dc exec -T keycloak cat /var/lib/yoda-keycloak/admin-password`.
- **Configured by Yoda.** Core manages the realm `yoda` as its service account `yoda-core` (roles on that realm
  only; never the master realm): the public client `yoda-portal` with PKCE, redirect URIs and web origin from the
  public URL, the `groups` claim (full path) and `auth_time` in the access token, and the staff group (`/yoda-staff`)
  as every new account's default group, so everyone can use Yoda. Once, on the first configuration: a password
  policy (12+ characters, not the username or email), brute-force protection, no self-registration, the Yoda login
  theme, Thai by default. Changes made later in the admin console are kept.
- **Setup wizard.** Sign-in → **Built-in Keycloak** configures and checks the realm; the first administrator is
  created in Keycloak right there and becomes Yoda's first admin (instead of the claim's sign-in).
- **The public name follows.** Changing it in Network / HTTPS (or General) updates Keycloak's frontend URL and the
  client's URIs first, then the issuer Yoda checks; retried every 10 minutes and on every start, shown in System
  settings → Sign-in.
- **Admin console** at `https://<public name>/auth/admin/`, reachable only from private addresses by default
  (`YODA_KEYCLOAK_ADMIN_ALLOW` sets the ranges; everything else gets 403 there and for the master realm).
- **Backups** dump its database too (`keycloak-<stamp>.dump`); `restore.sh` restores it.
- **Docs:** reaching the admin console, replacing the first admin, adding users, connecting AD/LDAP (user
  federation), restricting the console (runbook section 4c; install and admin guides).
- **CI:** a release dry run installs with `--with-keycloak` on a fresh Ubuntu, finishes setup through the API,
  signs a Keycloak user in with a scripted OIDC flow (PKCE), checks the `groups` and `auth_time` claims and that the
  Yoda API accepts the token, then changes the public name and upgrades.

## 1.5.0 — 2026-11-30

System settings → AI uses provider presets instead of a raw form: several providers at once, each job (drafting,
fast jobs, embeddings) on its own provider and model, and a connection test per provider. An upgrade keeps every
AI setting as it was.

### AI provider presets

- **Provider cards instead of a raw form.** System settings → AI (and the setup wizard's optional AI step) shows a
  card per provider: Anthropic API, a main OpenAI-or-compatible provider and an extra OpenAI-compatible one. Picking
  a type fills in the base URL, the key hint and suggested models: OpenAI API, Ollama, vLLM, Typhoon (SCB 10X),
  OpenRouter, DeepSeek, Groq, Together AI, Google Gemini (OpenAI-compatible) or Other. Ollama and vLLM are marked
  self-hosted (data stays in the hospital); their calls cost 0 against budgets.
- **More than one provider at once, chosen per role.** Drafting, fast jobs and embeddings each pick a provider and
  a model, for example Anthropic for drafting and a local Ollama for embeddings. Embeddings can be off (trigram
  search); Anthropic is not offered for them (no embeddings API).
- **Test connection per provider.** Lists the models (then offered in the model lists), sends one tiny completion
  and one embedding (when it serves the embedding role, checked to be 1024 wide), through the same outbound address
  checks as every settings test. The category's own test still checks every provider in use for free.
- **Re-embed now.** After the embedding model changes, one button queues the knowledge base for re-embedding.
- **Upgrades keep their values.** The setting keys and env variables are unchanged (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `AI_MODEL_*`); the provider type of an existing install is worked out from
  `OPENAI_BASE_URL`. New: `AI_OPENAI_PRESET`, and `AI_CUSTOM_PRESET` / `AI_CUSTOM_BASE_URL` / `AI_CUSTOM_API_KEY`
  for the extra provider, whose models are `custom:<model>`. An Ollama-type provider needs no key. vLLM embeddings
  are sent without `dimensions` (vLLM refuses it for most models).

## 1.4.1 — 2026-11-30

Upgrading an install now upgrades its files too: the install one-liner, run on a server that already has Yoda,
fetches the new release's signed bundle, keeps a copy of the old files and runs the new release's `deploy.sh`.

### Fixes

- **An upgrade with `deploy.sh` changed only the images.** `cd /srv/yoda && YODA_VERSION=1.4.0 sh
  ops/deploy/deploy.sh` ran the `deploy.sh`, compose files and Caddyfile the earlier release had left in
  `/srv/yoda`. The new compose and proxy files never arrived, so on an install from 1.2.0 or 1.3.0 the built-in
  HTTPS proxy never started and the output still pointed at an SSH tunnel. `install.sh` refused the existing
  directory, so there was no working way to upgrade.

### Upgrade with the one-liner

- **The same line upgrades.** `curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh
  -s -- --dir /srv/yoda` detects the install in `--dir` and upgrades it (`--upgrade` says so outright and fails
  when there is no install). Like a fresh install, it checks `SHA256SUMS` against the release key built into the
  script, checks that the trusted comment names the exact release, and checks the bundle against `SHA256SUMS`.
  It then unpacks the bundle over the install and runs the new release's `ops/deploy/deploy.sh`. The old
  `deploy.sh` plays no part, so this works from 1.2.0 and 1.3.0 installs as they are.
- **Kept:** `.env` (byte for byte, mode included), `proxy/` (certificates, site files, `root.crt`), every Docker
  volume, and the image prefix pinned in `release.env` (unless `--image-prefix` gives another).
- **A copy of the old files.** Before anything is replaced, every file the bundle will overwrite, plus
  `release.env` and `bundle.env`, is copied to `/srv/yoda/.upgrade-backup/<old version>-<UTC time>/` (0700). The
  output prints the command that puts them back. A bundle that fails its checks changes nothing.
- **No downgrade by accident.** An older release than the one installed is refused before anything is
  downloaded. `--force` allows it, and also allows an install whose version is unknown. The same release again
  unpacks its files again (a repair).
- **The 1.4.0 proxy rule still applies.** An install deployed without the built-in proxy gets it at the upgrade
  when ports 80 and 443 are free, and `YODA_PROXY_ENABLED=false` in `.env` keeps it off. `--no-proxy`,
  `--http-port` and `--https-port` are refused on an upgrade, because they would change `.env`: put the settings in
  `.env` instead.
- **`deploy.sh` with another version** than the unpacked bundle (`bundle.env`) now hands over to that bundle's
  `install.sh --upgrade`, which fetches the release first. It no longer deploys new images with old files. The
  GitLab deploy job copies the tag's files itself and passes `YODA_DEPLOY_FILES_AS_IS=1`.
- CI: a new `upgrade` job in the release dry run upgrades a real 1.2.0 install without the proxy (that release's
  files and images) with the one-liner. It checks that the new files arrived, the old ones were copied, the proxy
  answers `https://127.0.0.1/setup`, `.env` is unchanged and the data survived.

### Upgrade notes

- **From 1.2.0, 1.3.0 or 1.4.0** (also an install that ran `deploy.sh` for 1.4.0 and still has the older files):
  take a backup (`dc run --rm backup --now`), then run the one-liner with `--dir /srv/yoda`. Do not use
  `YODA_VERSION=… sh ops/deploy/deploy.sh` to upgrade an install from before 1.4.1: its old `deploy.sh` does not
  fetch the new files.

## 1.4.0 — 2026-11-30

The built-in HTTPS proxy is on by default: a new install answers on `https://<server address>/setup` from its
first start, with no SSH tunnel, and the public name and its certificate are set in the app (Network / HTTPS).

### Built-in HTTPS proxy by default

- **On from the first start.** `install.sh` installs with the built-in Caddy proxy listening on ports 80 and 443 of
  every address (http redirects to https). It serves `https://<server address>` (and any other address or name of
  the host) with a certificate from its own internal CA, so the setup wizard opens at
  `https://<server address>/setup`. The browser warns until the PC trusts the CA's root: the wizard explains the
  warning, and the root (public, no key) can be downloaded from `https://<server address>/api/proxy/root.crt`.
  The portal and core stay on `127.0.0.1`, and the setup token still protects `/setup`.
- **Network / HTTPS in the app.** The setup wizard's organisation step and the new **System settings → Network /
  HTTPS** page set the public name (such as `portal.example.org`) and its certificate: the internal CA (the
  default), the organisation's certificate and key (uploaded; checked for the name, the key and the expiry date;
  the key stored encrypted), or Let's Encrypt (with an email; only for a name reachable from the internet on 80
  and 443). **Test** checks without changing anything. **Apply** goes live through Caddy's admin API and rolls back
  by itself when Caddy refuses the configuration or the new certificate does not answer. The server address keeps
  its internal certificate whatever happens, so `/setup` and `/recovery` stay reachable there. The public URL
  follows the name. No HSTS, as before.
- **`install.sh`.** It checks that ports 80 and 443 are free before downloading anything, prints
  `https://<server address>/setup` with the setup-token command at the end, and the command that opens the ports
  when ufw or firewalld is on. `--no-proxy` keeps your own reverse proxy (`YODA_PROXY_ENABLED=false` in `.env`).
  `--with-proxy` is accepted and does nothing; `--domain`, `--cert-mode`, `--cert`, `--key`, `--acme-email` and
  `--acme-staging` are refused with a pointer to the wizard. `--http-port` / `--https-port` stay.
- **`deploy.sh`** decides and pins the proxy (`COMPOSE_PROFILES` and `YODA_PROXY_ENABLED` in `release.env`), refuses
  ports 80 or 443 taken by something else, finds the server address and host names (`YODA_PROXY_ADDRESS`,
  `YODA_HOST_NAMES`; set them in `.env` when it guesses wrong), always copies the internal CA's root to
  `proxy/root.crt`, and prints `https://<server address>/setup` while setup is not finished.
- With the proxy on, no request counts as coming from the host itself (every one passes the proxy), so the
  break-glass admin always needs TOTP.

### Upgrade notes

- **An install without the built-in proxy** turns it on at the upgrade **when ports 80 and 443 are free** on the
  host: `deploy.sh` prints that it did, with `https://<server address>` and the public URL. When a port is taken
  (your own reverse proxy on this host), or `PORTAL_BIND` / `CORE_BIND` publishes the portal beyond the host, it
  stays off and says why and how to turn it on; it asks again at the next deploy. `YODA_PROXY_ENABLED=false` in
  `.env` (or `install.sh --no-proxy`) always keeps it off: set it before upgrading to keep your own reverse proxy
  on other ports or another machine.
- **An install made with `install.sh --with-proxy`** keeps its proxy, internal CA and certificates.
  `YODA_PROXY_DOMAIN`, `YODA_PROXY_CERT_MODE` and `YODA_PROXY_ACME_EMAIL` in `.env` are imported into Network /
  HTTPS and shown locked while the lines stay; a files-mode certificate keeps coming from `proxy/certs/` until one
  is uploaded in the app. Remove the lines from `.env` to manage them in the app
  ([runbook 4b](docs/operations.md#4b-built-in-https-proxy)).
- Two new compose volumes, `proxy-state` (the site file and uploaded certificate core writes) and `proxy-admin`
  (Caddy's admin socket, shared with core only). The proxy's admin API moved from `localhost:2019` inside its
  container to that socket; its healthcheck uses a listener on `127.0.0.1:2020` inside the container.

### Fixes

- A weekly-summary test depended on the real date (it hard-coded a week and failed once that week was over); it
  now runs on a fixed clock.

## 1.3.0 — 2026-11-29

Yoda Reporter: a Chrome and Edge extension for reporting a defect from the page under test, with a marked-up
screenshot or a short video and the browser's logs, filed straight into the right project as a work item.

### Yoda Reporter extension (Chrome and Edge)

- **Connect once** from the extension's options page: paste the Yoda address shown on the Help page, press
  **Connect** and approve. One extension can connect to **several Yoda instances** (one profile each); the popup
  shows which one a report goes to.
- **Screenshots**: arm capture on the page under test, then take the visible area or the full page, or report
  without one.
- **Annotation editor**: arrows, boxes, highlights, text and step numbers, and data hiding with **blur**, a
  **mosaic** (rectangle or brush) or a black box. Nothing is hidden automatically; every mark is placed by hand
  and burned into the uploaded image.
- **Video clips**: record the tab for up to 30 seconds (no sound). Mosaic regions with a time range are burned
  in by re-encoding (WebCodecs first) before sending, and a clip with unapplied regions is never sent.
- **30-second replay buffer**: on a mapped, non-production site the tester can arm a rolling buffer (kept in
  memory only) and save the last 30 to 60 seconds into a report, with mosaic per part. It stops after 15 minutes,
  on leaving the mapped site, on production, or when the tab closes.
- **Reports** carry the page, browser and build details, the console and failed requests (captured without the
  debugger), and pass a check-before-sending step. Drafts are kept in the browser until sent.
- **URL-to-project mapping**: the extension picks the project from the page address, using each project's
  application URLs and GitLab environments in Yoda or the tester's own rules (most specific rule wins), with a
  URL tester in the settings page. Production sites get no video and logs off by default; a clip that reaches a
  production page, or one the extension cannot check, is discarded.
- **Managed install for Chrome and Edge**: IT can force-install the extension and preset it through policy:
  Yodas (still approved by each user), URL rules with production marks, and switches for video, the buffer and
  signing out on close ([extension admin guide](docs/guides/extension-admin.md)).
- **Signed CRX in releases**: a release carries the extension as a signed CRX in its bundle
  (`extension/yoda-reporter-<version>.crx`, packed with the `EXTENSION_CRX_KEY` secret by a CRX3 packer in the
  repository, with no new dependency), next to the zip. A release without the secret still publishes, without
  the CRX, and its notes say so. The extension's version follows Yoda's (`1.3.0` is `1.3.0.1000`).

### Server side: extension API, defect template and Help page

- **Connect and tokens**: staff connect the extension through an approve page (PKCE, rotating refresh tokens;
  a reused one ends the connection) and see or revoke their connected browsers under their name; admins see
  everyone's and can revoke all.
- **Defect reports**: `POST /extension/defects` files a report (screenshot, video, logs; idempotent, up to
  50 MiB) as a work item on the new human-only `defect` template, or on `bug-fix`, in the project's Triage step
  with the tester as requester. The work item page shows a defect card, with videos loaded on demand.
- **Privacy**: defect media and logs are always "do not send to AI", and a report marked as possibly holding
  patient data keeps its text and title from every AI path. Defect files can be removed with a reason and are
  purged 180 days (media) or 90 days (logs) after the item closes; a nightly sweep removes leftovers.
- **App URLs and GitLab environments**: projects get application URLs; GitLab environments (deployment webhook
  events and a nightly sync that reads every page and prunes stopped ones) map pages to projects and mark
  production sites, where video is refused.
- **Help page**: a new **Help** page offers the extension download and install steps, and a **Managed install**
  section with the extension ID, the update URL and the `ExtensionSettings` JSON. Core serves the signed CRX and
  `/api/extension/updates.xml`, so managed browsers keep the extension updated from Yoda.
- **System settings → Yoda Reporter** turns the extension on or off and sets token lifetimes, the longest video
  and retention.

### Upgrade notes

- The built-in proxy allows 56 MiB on `/api/extension/defects` only. With your own reverse proxy, raise its body
  limit for that path (runbook section 7a has the setting).
- The prod compose mounts the deploy directory's `extension/` into core, read-only; unpacking the release bundle puts
  the CRX there.
- A release tag is now `v<x.y.z>` or `v<x.y.z>-rc.<N>` only (the extension's Chrome version is derived from it).

## 1.2.0 — 2026-11-28

A one-line installer, which checks and installs its own dependencies and handles sudo and the docker group.

### One-line install

- `curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh` installs the latest
  release into `/srv/yoda`; `… | sh -s -- --version 1.2.0 --dir /srv/yoda --with-proxy --domain …` takes the usual
  options. Piping trusts GitHub's TLS for `install.sh` itself; everything it downloads is signature-checked. The
  long form (download `install.sh`, `SHA256SUMS` and the signature, check them, then run it) still works, and
  `install.sh` then uses the `SHA256SUMS` next to it and checks its own checksum against it.
- Without `--version`, the published `install.sh` installs its own release (`RELEASE_VERSION`, set when the bundle
  is built), so the one-liner of release N never installs N+1. Only the repository's copy, or `--version latest`,
  looks up the latest release, from the `releases/latest` redirect (then the GitHub API; no `jq`); a mirror
  (`--base-url`) has no "latest", so that lookup needs `--version`. An existing Docker apt source or
  `docker-ce.repo` is used as it is, and a failed Docker setup removes only the files the run added.
- When piped, it downloads `SHA256SUMS` and `SHA256SUMS.minisig` for the release, checks the signature with the
  key built into the script, checks that the trusted comment is exactly `yoda release <version>`, then the
  bundle's checksum, and only then unpacks anything. Any verification error stops it.
- The whole script is functions, called from its last line: a download cut short runs nothing at all.

### Dependencies, sudo and the docker group

- `install.sh` checks its dependencies first (curl, tar, sha256sum or shasum, minisign, Docker Engine 24+,
  Docker Compose v2.24+, and openssl for `--cert-mode files`) and names each one that is missing or too old, with
  the version found and the version needed.
- On Debian and Ubuntu it offers to install them: minisign with apt (enabling universe on Ubuntu when needed), and
  Docker from Docker's own apt repository (its key in `/etc/apt/keyrings`; `docker-ce`, `docker-ce-cli`,
  `containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin`). The RHEL family gets the same with dnf
  (minisign from EPEL). Ubuntu's or Debian's own `docker.io` / `docker-compose-v2` that is too old is explained,
  never replaced. Any other system gets the manual steps, and `install.sh` exits non-zero.
- Questions are read from the terminal (`/dev/tty`), so they work when piped. `--yes` answers yes; with no
  terminal and no `--yes`, `install.sh` stops and names the flag instead of assuming yes. Package installs use
  sudo when not root, and it stops clearly when sudo is missing.
- A user who may not run docker is added to the docker group (when asked). The rest of the same run uses the group
  through `sg docker`; new logins get it after logging out and back in.
- When `--dir` (default `/srv/yoda`) cannot be created, it offers to create it with sudo and give it to the user.
- The low-disk warning names the free space and the path it checked.
- The release workflow's dry run (`ops/install/check-release.sh`) also runs the piped install against its local
  server, resolving the latest release from a `releases/latest` redirect.

## 1.1.0 — 2026-11-28

The first public release: an AI work portal for the IT department, in Thai (default) and English. Version 1.0.0
was tagged but never published (its release runs failed before any image was tagged or any release created); its notes
are part of this release.

### Releases on GitHub

- Releases are published on GitHub (owner decision D1, 2026-11-27): a `v<version>` tag on `main` runs
  `.github/workflows/release.yml`, which pushes the images to `ghcr.io/tantee/yoda/<name>` by digest (linux/amd64
  and linux/arm64), writes those digests into the release bundle, signs it with minisign in the `release`
  environment, and only then tags the images `<version>` and `sha-<short>` and attaches the bundle to the GitHub
  Release with the changelog section as notes. Each architecture is built on its own native runner (no emulation)
  and the two are merged into one multi-platform index per image, pushed by digest. Pull requests and manual runs
  are always dry runs (both architectures, nothing pushed, no packages permission, a throwaway key, an end-to-end
  `install.sh` check). Actions, BuildKit and the Dockerfiles' base images are pinned by digest. See `docs/releasing.md`.
- Hosts run exactly the signed images: `deploy.sh` pins the bundle's image digests in `release.env`
  (`YODA_<NAME>_DIGEST`), and the prod compose runs `<prefix>/<name>:<version>@<digest>`.
- `deploy.sh` uses the public `ghcr.io/tantee/yoda` images when no image prefix is set anywhere (never Docker
  Hub), and exits 3 when it cannot pull; `install.sh` then offers `docker login ghcr.io` on a terminal.
- The verification snippets in the docs fail closed: each step runs only when the one before it passed, and they
  check that the signature's trusted comment names the release.
- `install.sh` downloads from `https://github.com/tantee/yoda/releases/download/v<version>/` and uses the public
  `ghcr.io/tantee/yoda` images by default, without `docker login`. `--base-url` now names the release's own
  directory (`{version}` in it becomes the version), for an internal mirror together with `--image-prefix`.
- Release tags carry a `v` (`v1.0.0`); the version a host runs stays `1.0.0`. The GitLab pipeline remains as an
  internal mirror and maps a `v` tag to the version.

### Built-in HTTPS proxy (optional)

- An optional `proxy` service (Caddy 2.11.4, pinned by version and digest) under the compose profile `proxy`,
  for hosts without a reverse proxy of their own. Off by default: the external reverse proxy stays the default.
  It publishes 80 and 443, redirects http to https, forwards to the portal with the browser's `Host` and the
  `X-Forwarded-*` headers, and keeps `/api/ready` inside the host ([runbook 4b](docs/operations.md#4b-built-in-https-proxy)).
- Three certificate modes: `internal` (Caddy's own CA; `deploy.sh` copies its public root to `proxy/root.crt`
  for the staff PCs, with instructions for Windows, macOS, Linux and Firefox), `files` (the organisation's
  certificate and key; preferred where the organisation has a CA) and `acme` (Let's Encrypt only, for a host
  reachable from the internet on 80 and 443). The internal CA is named `Yoda <domain> internal CA`; its root has no
  name constraints, so `proxy-data` is kept as one encrypted offline copy with the recovery kit (runbook 4b).
- `install.sh --with-proxy --domain <name> [--cert-mode internal|files|acme] [--cert F --key F]
  [--acme-email A [--acme-staging]] [--http-port N --https-port N]` writes the choice into the new `.env`. It
  refuses a release before this one, acme on other ports than 80 and 443, and (with `openssl`) a certificate that
  does not name the domain, does not match the key or has expired.
- `deploy.sh` pins `YODA_PROXY_ENABLED` in `release.env` on every deploy (`true` with the profile on, empty
  otherwise; compose gives core and the portal `YODA_TRUSTED_PROXY_HOPS=2` only for `true`, unless `.env` sets
  it) and refuses another value in `.env`. With the profile on it refuses a portal or core published beyond
  loopback and settings the proxy cannot run with, runs `caddy validate` before `release.env` or any container is
  replaced, reloads the proxy after the start (it reads the Caddyfile from the mounted `ops/proxy` directory, so a
  new bundle's Caddyfile, a changed `proxy/sites` file or certificate applies), and
  warns about an organisation certificate that expires within 30 days. `COMPOSE_PROFILES=proxy` with compose files
  that have no proxy service stops the deploy.
- The proxy container runs without capabilities but binding 80/443 and reading the key (`NET_BIND_SERVICE`,
  `DAC_OVERRIDE`; not `DAC_READ_SEARCH`), with `no-new-privileges` and a read-only root; request bodies are capped
  at 32 MiB and slow request headers time out after 30 s (no body or write timeout: server-sent events stay open).
  ACME uses Let's Encrypt's directory from compose unless `YODA_PROXY_ACME_CA` names another. No HSTS header.
- The setup wizard's system check shows a read-only card: proxy on or off, address, certificate mode, trusted hops
  and the presented certificate's issuer, names, expiry and fingerprint (core reads it with a TLS handshake, never
  the proxy's files).
- The release bundle carries `ops/proxy/Caddyfile`; `check-release.sh` checks the Caddy image is digest-pinned and
  that the Caddyfile validates in it for every mode, with the environment compose gives the proxy. The GitLab deploy job copies the Caddyfile too.
- **Upgrade notes:** nothing changes unless you turn the profile on (`release.env` gains an empty
  `YODA_PROXY_ENABLED=`; delete any `YODA_PROXY_ENABLED` line from `.env`). The new `proxy-data` volume holds the
  certificates and the internal CA's keys: keep one encrypted copy off the host (runbook 4b). Rolling back below
  this release with the proxy on takes the portal off HTTPS (runbook 5, rollback).

### System settings (in the portal)

- One rail item, **System settings** (การตั้งค่าระบบ), for every setting that used to be a variable: general and
  organisation, sign-in, email, LINE, Telegram, GitLab, AI, runners, backups, storage (read-only) and security.
  The GitLab and channel pages moved there.
- Precedence is env > database > default. A value set in env shows **Set by environment** with the variable name
  and cannot be edited; bootstrap values (database, master key, ports, S3, API base URLs) are never editable.
- Secrets are stored encrypted (AES-256-GCM per secret under a master key, with a key canary); they are never
  shown again after saving (only "set", the last 4 characters where safe, the time). Saving one needs a recent
  sign-in. Env values, secrets too, are imported into the database on start (`YODA_SETTINGS_IMPORT=false` turns
  that off).
- Changes apply live on every core instance (no restart, except the AI workers and MCP); each category has a
  **Test** through an outbound policy (private addresses allowed, cloud metadata, loopback and compose names
  blocked); an audit log of every change (hashes only, kept forever).
- `GET /api/public-config`: the portal reads where to sign in, the organisation line and its links from core.
  `NUXT_PUBLIC_KEYCLOAK_*` and the other `NUXT_PUBLIC_*` values default to `''` and are deprecated overrides (a
  value still wins; a Keycloak mismatch with `OIDC_ISSUER` is logged at boot).

### Setup wizard, break-glass admin and /recovery

- **Setup refuses a plain-HTTP public URL (D8, owner decision 2026-11-27).** The organisation step, its save
  (`PUT /setup/settings/general`) and System settings → General refuse `org.publicUrl` on `http://` unless the
  host is localhost, `*.localhost`, 127.0.0.0/8 or `::1` (422 `invalid_settings`, message `https_required`);
  `/setup/complete` checks the URL in effect again, so an http LAN URL saved earlier or set in `PORTAL_URL`
  cannot finish setup. The wizard shows the SSH-tunnel command and how to put HTTPS in front
  (`YODA_TRUSTED_PROXY_HOPS=2`, runbook section 1). Replaces "allowed with a warning": nobody could sign in there.
- A fresh install starts in setup mode: `/setup` (Thai by default) takes a setup token
  (`yoda-admin setup-token`), then the organisation and public URL, the break-glass admin (password, TOTP unless
  the URL is localhost), sign-in with a test (Keycloak issuers only, `/realms/<realm>`), a system check, the
  optional channels, the recovery kit and the claim (the first admin signs in through Keycloak).
- The recovery kit is one file: the master key, the break-glass recovery codes, and the Postgres password and
  storage keys for a lost bootstrap volume.
- `/recovery`: the break-glass account (password plus TOTP or a recovery code) can stage, check, test and apply
  new sign-in settings, roll back for 7 days, grant or revoke portal admins (with pre-grants for new usernames),
  and turn fun mode off. Every use notifies the portal admins; admin pages show a banner while a session is
  open. A wrong master key gives a status-only session.
- `yoda-admin` (`docker compose exec core yoda-admin …`): `setup-token`, `create-break-glass` (for installs set
  up from `.env`), `reset-break-glass`, `status`, `recovery-kit`, `rotate-master-key` (`--dry-run`, `--finish`),
  `reset-master-key --yes` and `recovery on|off`.
- Master key rotation re-wraps every secret and the TOTP seed in one transaction, gives a new kit, and running
  cores switch without a restart (the old key stays decrypt-only until `--finish`).

### Installer and release bundle

- `install.sh` installs a pinned release on a fresh host from the internal file server: it checks the
  prerequisites, verifies the bundle's minisign signature and SHA-256, unpacks it with an empty `.env` and
  deploys. A `release-bundle` CI job builds and signs the bundle on tags.
- The one-shot `init` service generates the Postgres password, the storage keys and the master key into the
  `yoda-bootstrap` volume (a value in `.env` wins and is copied there; a replaced value is kept as `.prev`).
- `deploy.sh` creates an empty `.env` when there is none, runs `init` before the migrations and prints the setup
  wizard's address and the setup-token command while setup is not finished. The deploy job also copies the
  runbook, `.env.example` and the changelog.
- Backups read the backup time and days kept from System settings → Backups (a change applies within a minute);
  `BACKUP_AT` / `BACKUP_KEEP_DAYS` in `.env` still win.
- The runbook and `.env.example` now start from "nothing is required"; env values are advanced overrides.

### Upgrade notes

- **`YODA_IMAGE_PREFIX`** is pinned in `release.env` by `install.sh` and `deploy.sh` (an older install keeps it
  in `.env`); with none anywhere `deploy.sh` uses `ghcr.io/tantee/yoda`, never Docker Hub.
- **`YODA_TRUSTED_PROXY_HOPS`**: set `2` when a reverse proxy is in front of the portal (and pass `Host` and the
  `X-Forwarded-*` headers), so client addresses and the detected public URL are right.
- **An env-based install upgrades unchanged**: values are imported, setup is marked done, the env values stay
  locked until removed from `.env`. Then create the break-glass account and the recovery kit
  (`yoda-admin create-break-glass`, then `yoda-admin recovery-kit`).
- The prod compose passes every UI-editable setting with an empty default, so only a variable in `.env` locks a
  setting; it no longer sets `BACKUP_AT` / `BACKUP_KEEP_DAYS` defaults.

### Foundation (plan 1)

- pnpm monorepo: `apps/core` (Fastify, Drizzle, PostgreSQL with pgvector), `apps/portal` (Nuxt 4 SPA,
  Vuetify), `packages/shared`.
- Sign-in through Keycloak (OIDC, PKCE); staff come from a Keycloak group, everyone else is a requester;
  first admins from `BOOTSTRAP_ADMINS`.
- People and projects with members and roles; role-based navigation.
- Container images, a production compose overlay, GitLab and GitHub CI with gitleaks.

### Work model and to-do (plan 2)

- Work items move through workflow steps from templates ("Software change", "Bug fix"); the engine creates
  and assigns a task per step, with review loops.
- A To-do screen and task detail; PMs confirm proposed assignments.
- An append-only event log, streamed live to the portal (SSE).

### Knowledge and AI gateway (plan 3)

- A knowledge store per project (facts, decisions, documents, progress notes, memory, uploaded files) with
  draft and confirmed trust, and search with embeddings or trigram matching.
- A provider-neutral AI gateway (Anthropic, OpenAI-compatible) that logs every call's cost against project
  budgets.
- Context packs, and AI drafting of requirements, designs and test cases for human review.
- Object storage for attachments (RustFS).

### Chat and secretary (plan 4)

- An AI secretary chat for staff and requesters that answers from project knowledge and turns requests into
  work items, with confirmation.
- "My requests" and "Things I need to answer" for requesters.
- One confirmation list for PMs in `propose` projects (step advances, priority changes); auto-assign guard
  rails and a daily task cap.
- A de-duplicated notification feed; a department AI budget, admin-only AI settings.

### Discussions (plan 5)

- Discussions for decisions that need people, raised by anyone or by the secretary; AI briefs with options,
  trade-offs and a recommendation; opinions and votes.
- Meeting agendas; recorded decisions unblock work items and become confirmed knowledge.

### GitLab (plan 6)

- Projects link to GitLab repositories; every coding task gets a GitLab issue whose marked section the portal
  keeps up to date.
- Merge requests that close those issues move work items forward; pipeline and comment activity shows in the
  portal; a single existing issue can be imported as a work item.
- A signed webhook and an admin status page.

### MCP server and runners (plan 7)

- Core's MCP server; runners on servers or staff machines claim AI tasks that need a repository, work them with
  Claude Code (Codex experimental) in a git worktree, push a `yoda/…` branch and have core open the merge
  request.
- Runner tokens, leases and heartbeats, working hours, on-demand and unattended modes, asking a person through a
  discussion; a server runner image.

### Status and release (plan 8)

- Status screens: department and project health (on track, at risk, blocked, with reasons), counts by step,
  overdue items (optional target dates), open discussions, people load and AI spend. Staff only.
- A weekly AI summary per active project, every Monday 08:00 Asia/Bangkok, stored as draft knowledge.
- Notifications by email (SMTP), LINE (Messaging API) and Telegram (Bot API), each enabled by an admin and chosen
  per person and kind; account linking with one-time codes and verified webhooks.
- Production hardening: a one-shot `migrate` service, `/ready` readiness checks, production database
  credentials.
- Daily backups (database dump and storage mirror, 14 days) with a tested restore.
- Release pipeline: images `core`, `portal`, `runner` and `backup` published to the GitLab registry, a manual
  `deploy` job on tags, and the [operations runbook](docs/operations.md).
