# Ask about any server: the AI looks, explains and proposes

Status: **section 1 to 4 (looking) is built in 1.127.0, off by default. Section 5 (proposing) is planned for 1.128.0 and waits
for two answers of the owner (section 9).** The security review of 2026-12-25 is taken in; its points are named in
brackets (M1, S2, N3), and section 10 lists where each went. The code was reviewed too: section 11 has its points and what is left. Replaces [2026-12-25-server-disk-use.md](2026-12-25-server-disk-use.md)
(fixed disk facts and five fixed cleanup steps).

Owner (2026-12-25): "ไม่ได้อยากให้ทำเป็น pre-defined rule, แต่ใช้ AI คิดและเสนอตาม request ในตอนนี้". A person asks in plain
words about a server. The AI investigates step by step, explains the cause with evidence, and later proposes a plan written
for that server and that request. The person approves exactly what they see. Disks are the first example, not the limit.

**This changes an approved decision.** [Server operations](2026-12-19-infra-ssh-operations.md) said the AI writes no script
except a high-risk free command that people read first. Here the AI's *looking* commands run without a person reading each one.
What makes that acceptable is the sandbox in section 2, not trust in the AI.

**The owner's answers (2026-12-25):** the person who asks confirms once per session and server. The AI may read `/etc` and system
logs with the secret files hidden, and only names and sizes elsewhere. A plan may delete one exactly named folder (1.128.0).

## 1. The flow

1. On the server's page (**Server access → Ask the AI**), or from a card the assistant attaches in chat, a person writes a question.
   The card carries the person's own words, never the AI's version of them (S4).
2. If nobody has said yet whether the server holds patient data, that is asked first (section 3.4).
3. The card says what will be read and that **it goes to the AI provider, by name**. The person may add the logs of containers, apps and other services, and names
   outside the system's own folders; both are off. They press **Start**.
4. The AI chooses a reader or writes a command, reads the result, and chooses the next. Every step shows live with the reason for it.
   **Stop** ends it, on the server too.
5. The AI explains the cause. Each point names the step that showed it, and core refuses a step that showed nothing. It says what
   it could not see.

**Who may start (S4):** who may operate the server; on production and shared servers only its OPS members, infra operators and admins. The click comes from
the signed-in page: not an API token, a chat channel, a runner or the AI. It is bound to the person, server, question and the terms shown, works once, and the
terms expire after 10 minutes. The right to operate, "no AI", the patient answer, the project's AI mode, the login, the address and the host key are checked again
**before every step**, and every 1.5 seconds while one runs.

**Who may see a look:** on a production or shared server only those who could start one there, and the person who asked, while they may still operate the server. On other servers, who may operate it. The server's history says
that a look was started and by whom, not what was asked.

**The look is its own AI run (M9)**, not part of the chat. Its only tools are "read", "run a command" and "finish". It has no web, notes, work items, other
servers or chat history. Its answer stays on its own page: **nothing goes back into the chat**, which is stricter than the review asked. Everything the server
or the AI wrote is shown as plain text, without links or images.

## 2. How read-only is enforced

Two doors. Neither relies on a list of allowed or forbidden words. Every reader and every command is a systemd unit of its own on the
server, named `yoda-look-<session>-<n>`, so Stop, a time limit and a lost connection reach the server itself: the runner kills the unit over the
connection, confirms it is gone, and says so when it cannot (S2). `RuntimeMaxSec` ends it in any case.

**The rule (M3): what must not reach the AI must not be readable in the sandbox. Masking is only a second layer.**

### 2.1 AI-written commands: a sandbox on the server

**Two switches (S9):** the admin's setting in core, and `infra.look.mode` in the runner's own config file. Both are off by default and the lower
one counts. `infra.look.servers` can limit it to named servers.

**What is inside.** The root is an empty folder made for the session under `/run` (memory). In it:

| Path | What |
|---|---|
| `/usr` | `bin`, `sbin`, `lib*`, `libexec`, `share`, read only. Not `/usr/local` (home-made scripts) and not `/usr/src`. Known web and script folders below them (`/usr/share/nginx`, `/usr/lib/cgi-bin`, `/usr/lib/nagios` …) are closed |
| `/etc` | A **cleaned copy**: small text files that every user of the server may read |
| `/var/log` | The package manager's logs only, cleaned the same way |
| `/var/lib/dpkg` | The package list, read only |
| `/scratch` | 16 MB in memory. `/tmp` and `/var/tmp` are closed: with `DynamicUser` they are on the server's disk. `/dev/shm` is an empty one that cannot be written |

A file is left out of the copy as a whole when its **name** (`pass`, `cred`, `key`, `auth`, `token`, `.cnf`, backups …), its **folder** (`ssh`, `ssl`, `cron.*`,
`default`, `systemd/system`, `docker` …) or any **line** in it looks like a secret; a long run of letters and digits counts too. The copy is searched after it was made, so a file that changes
meanwhile cannot slip through. **Making the copy writes to no file of the server:** links in `/etc` are copied as links, so the few files Yoda writes itself (`passwd`, `group`, `ld.so.cache`) first lose any link of that name, and owners and rights are changed on the copy only, never through a link. The journal is not inside, because its extra fields hold command lines. Mounts below `/usr` do not come along (`norbind`).

**The unit's properties (M1)**, one constant in the runner (`apps/runner/src/infra/ssh/look-sandbox.ts`):

- **Identity:** `DynamicUser=yes`, `CapabilityBoundingSet=`, `AmbientCapabilities=`, `NoNewPrivileges=yes`, `PrivateUsers=yes`, `RestrictSUIDSGID=yes`, `LockPersonality=yes`, `KeyringMode=private`. No supplementary group.
- **Files:** `RootDirectory=`, `MountAPIVFS=yes`, `BindReadOnlyPaths=… :norbind`, `InaccessiblePaths=+/tmp +/var/tmp` and the web and script folders (the `+` means the sandbox's own root; without it systemd closes the path on the server and leaves the one inside open), `TemporaryFileSystem=/scratch:size=16M,…,noexec`, `TemporaryFileSystem=/dev/shm:ro`, `ProtectSystem=strict`, `PrivateDevices=yes`, `ProtectProc=invisible`, `ProtectKernelTunables=yes`, `ProtectKernelModules=yes`, `ProtectKernelLogs=yes`, `ProtectControlGroups=yes`, `ProtectClock=yes`, `ProtectHostname=yes`.
- **System calls:** `PrivateNetwork=yes`, `PrivateIPC=yes`, `RestrictNamespaces=yes`, `RestrictRealtime=yes`, `SystemCallArchitectures=native`, `SystemCallFilter=@system-service` without `@network-io @aio @mount @keyring @debug @privileged @resources @raw-io @reboot @swap @module @obsolete userfaultfd open_by_handle_at seccomp`, answered with `EPERM`.
- **Limits:** `RuntimeMaxSec=60`, `TimeoutStopSec=2`, `KillMode=control-group`, `MemoryMax=256M`, `MemorySwapMax=0`, `TasksMax=64`, `CPUQuota=50%`, `LimitFSIZE=16M`, `LimitCORE=0`, lowest CPU and disk priority.

`RestrictAddressFamilies=` is not used: `systemd-run` 252 refuses `none`, and an empty value means different things in different versions. The system call filter closes sockets, and the check opens some to prove it.
An unknown property stops `systemd-run` with an error, and the runner **never tries again with fewer**.

**The check runs inside the same unit, before every command (M2).** The AI's text comes on standard input. The unit starts Yoda's check, and only the check, when everything held, starts a shell that reads that text. It compares what is with what must be: user, groups, capabilities,
the exact entries of `/`, every mount and whether it is read-only (systemd takes `/dev/hugepages` and `binfmt_misc` along writable for root; the check proves this user cannot write there), writing in fourteen places, that `/dev/shm` is empty and the web and script folders are closed, other processes, the environment, network devices, sockets of every
kind, `io_uring`, the closed system calls, namespaces, set-user-id files, and the limits read back from the control group. It prints a random word made for this one command. **Without that word nothing of the output is used, and the session ends.** At the start of a session the same probes also run
*outside* the sandbox, where they must succeed; otherwise their failure inside would prove nothing.

**Needs:** systemd 247 or newer, `/bin` as a link to `/usr/bin`, an x86-64 or arm64 processor, Perl (for the socket probes), and a login that is root or has **sudo without a password** (M4: the sudo password travels on standard input too, and must never share it with the AI's text). Tried on Debian 12 and 13 and Ubuntu 22.04 and 24.04.
Ubuntu 20.04, RHEL 8 and anything where the check does not hold get the readers only, and the page says so.

### 2.2 Readers: what the sandbox cannot see

Fixed code. The AI chooses the reader and its arguments; the runner checks them again.

| Reader | The AI chooses | Gives | Leaves out |
|---|---|---|---|
| `disks` | | size, used, free, files left | |
| `folders`, `files` | folder, depth to 4 | sizes and names | contents; links; `/proc`, `/sys`, `/dev`; other file systems |
| `docker` | containers, images, sizes | lists | environment, labels, command lines |
| `container` | an ID that Yoda finds in its own list | fixed fields | the health check's log, environment, command line |
| `container_log` | lines | last lines, if the person allowed app logs | |
| `services`, `service` | a unit | named properties and last journal lines | `Environment=`, command lines; the log of every unit outside a short list of the system's own, unless allowed |
| `processes` | sort order | program, user, CPU, memory | arguments and environment |

Each runs in its own unit as root **without root's powers (S1)**: only `CAP_DAC_READ_SEARCH`, a read-only file system, no network, no devices, 75 seconds. A mistake in an argument is a read, not a root command.

**Logs without the tick:** only of a short list of system units (`SYSTEM_UNITS`: ssh, cron, the main `systemd-*` services, apt, networking, time …), by the unit's real name and only when its file is the distribution's. Of ssh and cron only their own lines, since what people run through them is logged under the same unit. Docker, `user@…` and packaged apps such as PostgreSQL or nginx need the tick.

**Names without the tick:** the first level (`/opt`, `/srv`, `/var/www`, `/var/lib/mysql`), and below that only in folders known to be the system's: `/usr` without `/usr/local` and the web folders, `/etc`, `/boot`, `/var/log`, `/var/cache`, and `apt`, `dpkg`, `systemd`, `snapd` and Docker's own folders by their ids under `/var/lib`. Everything else shows as one total, wherever a data disk is mounted.

**Docker** has its own reader because its socket is root: a read-only mount still allows every call, and even read calls return passwords. The AI never gets the socket.

### 2.3 Limits

One server, 30 steps, 20 minutes, one session per server and per person, three at a time per runner, 600,000 tokens. Folder reading has 240 seconds per session in total, and Docker counts its sizes once (S3). A step does not start while the load is
above four per processor or less than 100 MB of memory is free. 64 KB of each output is kept and at most 24,000 characters go to the AI. Sessions run beside the runner's other work, so a revoke or an urgent job never waits for one.

## 3. What the AI never sees

1. **Not in the sandbox:** everything section 2.1 does not name.
2. **Masked in the output,** on the runner before anything leaves it: today's secret rules, whole key blocks, the line after a bare secret name, the login's own secrets, command lines that `sudo` and `cron` log. Characters that hide text are removed first. When an output is cut, its partial last line is dropped. The AI's command and its reasons are masked too, before they are kept or shown.
   For a steered AI, masking is no protection: it can print a secret in another form. That is why rule M3 comes first.
3. **Personal data (M8):** when an output holds a Thai ID number with a valid check digit (13 digits in a row, or written 1-2345-67890-12-3 with dashes or spaces), or a patient number in the form an admin set, nothing of that step is sent or kept, and the session ends.
   The admin gives the form when turning this on, or says outright that there is none (kept in the log); then only Thai ID numbers end a session. A question with such a number is refused, a step whose command or path has one does not run, and in the AI's reasons it is hidden: these texts stay after 30 days.
   **A form with digits only** (`#######`) looks like any number of that length. It is not held against the number columns of Yoda's own readers (disks, folders, files, Docker sizes, processes) nor Docker's 64-character IDs in their paths. It is against names, paths, logs and everything a command prints, so a look can still stop by mistake; the settings page says so. In the AI's own words only the number is hidden then, not the whole text. The Thai ID check is on everywhere.
4. **Servers with patient data: no session.** The mark was "no" by default, so nobody's answer looked like a checked one. Now there are three states: yes, no, **not answered**. A person who may manage the server says "no" once, with name and date, on the start card.
   When the stored facts later show something that looks like a patient system (image names, DICOM or HL7 ports), the answer is asked for again. Marking the server ends a running session.
   A server counts as "yes" also when something that runs on it, or another record of its address, is marked: the same rule as for approving a plan alone (1.126.0). When such a mark or link goes, an earlier "no" never counts again, also after the 7 days that hold back a plan: the data left behind does not go with the mark.
   The signs come from stored facts. When the services or the containers of a server were never read, the page says that signs may be missing.
5. **"No AI" servers, and projects that hide server names from the AI:** no session. Free text cannot be masked reliably for names.

**When a result arrives,** core checks all of section 1's conditions once more before it stores it. If one no longer holds, the output is dropped and the session ends.

**The log (S10).** Core keeps every step: the exact text, its hash, reason, exit code, times, what was hidden, the sandbox version, the model and how many characters were sent. Outputs and the AI's answer are deleted after 30 days, or at once with **Delete what was read** (from the signed-in page only); the list of steps stays. The runner writes its own log
(readable by its user only, 30 days). **When a step cannot be logged it does not run and the session ends.**

**Before an admin turns this on:** ask the data protection officer whether server logs may go to the AI provider, and write the answer down. Logs hold staff names, logins and addresses.

## 4. What stays risky

- **A secret in an unexpected place:** a short password in a sentence of a log, or in a file in `/etc` with no telling name or line. Also in a home-made script someone put in `/usr/bin` or another program folder: such servers stay on the readers (operations.md).
- **Personal data in the logs** of a server someone answered "no" for by mistake.
- **Text on the server that talks to the AI.** Anyone who can write a log line can try to steer it. It can change nothing and reach nothing else, but its explanation can be wrong on purpose. The page says so.
- **A server that is already taken over** can fake every output, the check's too (N4). Do not use this for a suspected break-in; the page says so.
- **A kernel or systemd flaw** could break the sandbox (N5). Servers that wait for updates are the ones most often looked at.
- **It leaves traces (N2):** a folder in memory under `/run` during the session, and journal lines naming the units.

**When a secret did reach the provider:** 1. change the secret first; deleting does not take it back. 2. Press **Delete what was read** on the session's page. 3. Tell the admin and the owner of the system it opens; for personal data also the data protection officer. 4. Remove the runner's log file of that session if policy asks for it.
The runbook has the same steps (operations.md, section 8l).

## 5. Proposing: a plan written for this case

The plan uses today's plan, dry run, hash, approval, windows and log. AI-written commands stay the existing free-command step, always high
risk. New is what each such step must carry; without it the plan is refused:

- in plain words: what it does, what goes or changes, the expected gain, and the evidence it rests on;
- the exact command;
- **how it is checked before:** a dry-run command (`apt-get -s`, `nginx -t`), a looking command, or the words "cannot be checked first";
- **how to go back:** the exact command, or "there is no way back" in red.

**Deleting is not free text.** The AI lists items: files, Docker images by ID, packages by name and version. The runner writes the delete command from
that list. The dry run records each item's identity, size and date, and for images that no container uses it. At the run,
if any item differs, the step stops before deleting anything. Patterns, `prune`, `find -delete` and `autoremove` are refused in a plan.
This is stricter than today, where `docker image prune -a -f` passes the filter. Where a tool has no list to name (trimming the journal), the step says
so, shows the amount from the dry run, and stops if that changed by more than the plan states.

**What the AI must weigh and tell** instead of fixed rules: how much log history remains and whether someone may need it; whether an image is needed to
go back to the previous version of a stack; that the running and newest kernels stay; whether a container log is large because something is
wrong. The person reads the reasoning and can ask for a change.

**One-admin installs (1.126.0).** There, one admin may approve an AI-written plan alone, except on patient-data servers. The same person may ask,
start the look and approve, so nobody else reads the command. Recommended extra care, for plans with AI-written commands only:

- the admin ticks each step that has no way back, one by one, on the full plan page;
- a second AI call that sees only the plan and its evidence, not the chat, says where words and command do not match. It is advice
  shown next to the step, never an approval;
- the plan names the admin as both requester and approver in the log.

**Taken in from the review for 1.128.0, not built yet:**

- **M5: the AI never supplies a dry-run command that runs outside the sandbox.** Today a free command in check mode runs nothing, and that stays. A step is checked by a looking command in the sandbox, by a fixed check with a name that the runner writes (`config.test`, a package simulation), or it says "cannot be checked first". Way-back commands are shown and covered by the hash, never run by themselves. This replaces "a dry-run command" above.
- **M6: a free command from the AI is a program and its arguments, without a shell**: no pipes, `;`, `$`, wildcards or redirects, so what was approved is what runs. Deleting exists only as items. Programs that remove things or start other programs are refused, with a hint which item to use; so are hidden and right-to-left characters.
- **M7: "the same thing" is defined per kind.** Files: device, inode, type, size, times, owner and links, below folders only root can write, deleted by name from inside the parent. Folders: a hash of the full list, only below `/opt`, `/srv`, `/var/cache` and `/var/tmp` and two levels deep, never a mount, a named volume, something in use or anything that looks like data; **moved aside first and deleted after a wait**. Images: full ID, never forced, no parents, no container using it. Packages: the whole simulated set again. Journal: the allowed difference is fixed in code. A plan from a look targets only the server that was looked at.
- **S6: the second AI's check** sees typed steps and claimed effects only, never server text, and shows warnings only, never a green tick.
- **S7: the approver sees first what Yoda knows** (program, arguments, items, risk), then the AI's words, marked as such. All items are shown; a cut list cannot be approved. Item lists and their contents go into the hashes.
- **N7:** a plan that deletes things from a look is valid for 4 hours, not 24.

## 6. Refusals that stand in the way

Today's refusals stay. Checked against `commandProblem`: trimming the journal, `apt-get clean`, removing named packages and images, named
files and restarts already pass. These sensible requests do not:

| Refused today | A sensible request it blocks | Proposal |
|---|---|---|
| `rm -r` | An old release folder, a cache | The named-folder item (1.128.0) |
| `truncate` | One huge log that a program keeps open | Allow later as an item kind: one named file under `/var/log`. Not now |
| `systemctl stop`, `disable` | A service nobody uses | A typed step later, with start as the way back. Not now |
| Volumes, databases, firewall, SSH, accounts, disk formats | | Keep refused. The AI explains and a person does it |

## 7. Older runners

A runner older than 1.127.0 never gets a session. The page and the assistant say to update it.

## 8. Order of work

1. **1.127.0, looking:** sections 1 to 4. The size reader, limits, patient-data masking and old-runner message of draft PR #293 stay, and so does its disk page, as fixed facts that need no AI.
   **Left out** to keep it small: servers without systemd, logins whose sudo asks for a password, readers for open ports, folder contents and the whole journal, and systems the sandbox does not hold on.
2. **1.128.0, proposing:** section 5.

**Tests.** On four real distributions in CI (`infra-look-systemd.test.ts`), each a throwaway container with its own systemd: every property left out one at a time must make the check refuse, or be listed as a second layer; planted secrets under harmless names in `/etc`, `/usr/local`, a unit file, a home folder and the journal's extra fields, asked for as text, base64, hex and reversed; Stop during a command that ignores signals; a sandbox changed during a session; a password login against a server that would not ask; each switch; a marker in `/dev/shm` and in web folders; links in `/etc` that lead to the server's own files, which must be the same afterwards; logs and names without the ticks.
On CI's own Ubuntu machine too (`infra-look-machine.test.ts`): a container has fewer mounts than a server, and only there did the check meet `/dev/hugepages`, `binfmt_misc` and the cover on `/usr/lib/modules`.
In core (`infra-look.test.ts`): who may start, terms that changed, a server marked during a session, log text that asks for a web search, a note, another server or a deletion. Tests for 1.128.0: a folder with the same count and size but other contents; a link swapped in between check and delete.

## 9. Open questions for the owner (1.128.0; nothing is assumed)

1. **S5. May one admin alone approve a free command the AI wrote**, on an install where the one-admin setting is on? The review recommends no: the command was written by an AI that has just read text an outsider can write. Items (named files, images, packages) could still be approved alone. If yes, it asks for a waiting time, typing the server's name and one tick per step with no way back.
2. **S8. A fixed 90-day floor for system logs?** The replaced design had one because of the Computer Crime Act. The owner has preferred no fixed rules. The review recommends keeping the floor until there is legal advice.

## 10. Where the review's points went

| Point | Where | Point | Where |
|---|---|---|---|
| M1, M2 | 2.1 | S2 | 2 |
| M3 | 2, 2.1, 3.2 | S3 | 2.3. `IOReadBandwidthMax=` is not set: it needs the disk's device, which differs per server; the time budget stands in |
| M4 | 2.1 (`nopasswd` or root only) | S4 | 1 |
| M5, M6, M7 | 5 (1.128.0) | S5, S8 | 9, open |
| M8 | 3.3, 3.4. `/var/log` is not in the sandbox, apart from package logs | S6, S7, N7 | 5 (1.128.0) |
| M9 | 1 | S9 | 2.1 |
| S1 | 2.2 | S10 | 3 |
| N1 | 2.1: other layouts fail the check and get readers | N2, N4, N5 | 4 |
| N3 | Looking again is a new session with its own click | N6 | 1.127.0 |

## 11. The review of the code

A second review read the code and tried it (2026-12-25). It found nothing to fix while both switches are off, and a re-check closed every point and added two (F1, F2: ordinary numbers taken for a Thai ID or a patient number; see 3.3). These points were fixed in the same pull request, so that turning a switch on later does not depend on a remembered list:

| Point | Fixed in | Point | Fixed in |
|---|---|---|---|
| C1: the server's `/dev/shm` was in the sandbox | 2.1 | R3: an old "no patient data" counted again after 7 days | 3.4 |
| C2: making the copy could write through a link in `/etc` | 2.1 | R4: a result was stored without checking again | 3 |
| R1: container and app logs without the tick | 2.2 | S1: web and script folders under `/usr` | 2.1, 4 |
| R2: names in app folders without the tick | 2.2 | S2: turned on without a patient number's form | 3.3 |

**Known, and left as they are:**

- The terms on the start card last up to 20 minutes, not 10: the current window of 10 minutes and the one before it. A change of the AI model alone does not void them; a change of the provider, commands, limits or the patient answer does.
- **Stop** just before a unit starts can report it as gone while it still starts. It ends by its own time limit.
- A site with old sessions cannot be deleted while those rows exist.
- The runner's own log keeps the masked outputs for 30 days, also after **Delete what was read**. The page and the guide say so.
- Signs of patient data come from stored facts only.
- After a result is stored, a mark set before the AI's run picks it up (at most about 0.7 seconds) does not hold it back. The session ends at the runner's next question.
- Names in `/var/log`, `/var/cache` and `/etc` show without the tick. An app that puts patients' names in the names of its log files would show them.
- A plain 13-digit number that happens to pass the check digit, such as a size of over a terabyte in bytes, is taken for a Thai ID. Yoda's readers print megabytes.
- Stopping a look needs the person's rights but not the signed-in page: ending one does no harm.
