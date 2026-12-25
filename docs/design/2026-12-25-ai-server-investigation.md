# Ask about any server: the AI looks, explains and proposes

Status: **section 1 to 4 (looking) is built in 1.127.0, off by default. Section 5 (proposing) is 1.128.0, with its own switch, off by
default. The owner answered both open questions (section 9).** The security review of 2026-12-25 is taken in; its points are named in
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

## 5. Proposing: a plan written for this case (1.128.0)

There is no catalogue of cleanup rules. The AI works out what could go on this server for this question. What is fixed is **how** something
is removed, checked and shown, not **what**.

### 5.1 The flow

1. A look has ended with an answer. On its page a person presses **Ask the AI for a plan** and may add a wish in their own words ("keep the last three
   releases"). The press comes from the signed-in page, by someone who could start a look there now, at most 4 hours after the look.
2. **A second AI run (M9)** gets the question, the wish, the answer the lists of Yoda's own readers (disks, folders, files, Docker) and the installed kernels from the `disk` facts. It gets no log lines and no
   command output. Its only tools are "propose" and "there is nothing safe to propose". It cannot look further or reach anything else.
3. Yoda checks the proposal against the rules below. A refused one goes back to the AI with the reason, a few times at most.
4. The plan is an ordinary server plan: **dry run, approval, window, run, log**, all as released. The person who pressed is its requester.
5. The dry run finds each item on the server and records what it is and how much space it takes. **Only then can anyone approve**, seeing exactly what goes and how much space comes back.
6. The run checks each item again right before removing it. What is no longer the same is **skipped, and the log says why**.
7. After the run the page shows the space promised, the space of what was really removed, and how much the free space of that disk grew. The run's log names every item that stayed.

The chat does not write such plans. It offers a look, and the look's page offers the plan.

### 5.2 Its own switch

**Proposing has its own switch, off by default.** An admin who turned looking on agreed that server output goes to the AI provider. They did not agree
that an AI which has read that output writes plans that remove things as root. Turning it on by an update would change what their switch means. So:

- Looking `off`, `readers`, `commands` and the runner's `infra.look.mode` mean what they meant in 1.127.0.
- "The AI may propose plans" is a third setting beside them. Turning it on needs a recent sign-in, is logged, and tells every admin. It does nothing while looking is off.
- Turning it off, or turning looking off, stops new proposals, and **a plan that came from a look can no longer start**, also when it was approved.
- **No switch on the runner.** A runner already carries out approved plans with free commands as root, so a second switch there would keep nothing out.

### 5.3 What a proposal may hold

A plan from a look has exactly **one target: the server that was looked at** (M7). It may use the released typed steps, whose own rules stay, and these new ones:

| Step | The AI gives | Yoda does |
|---|---|---|
| `remove.files` | up to 50 full paths | checks and deletes each by name |
| `remove.folder` | one full path, and "now" or not | moves it aside, deletes it only with "now" |
| `remove.images` | up to 30 full image IDs | `docker image rm --no-prune`, never forced |
| `remove.packages` | up to 50 names | `apt-get remove`, never `purge`, no automatic removal |
| `journal.trim` | how many days stay | lists the archived journal files that are older, and deletes exactly those |
| `program` | a program and its arguments | runs it without a shell |

They exist only in a plan from a look. The free `command` step of older plans (a shell line) is refused there.

**M6: no shell.** `program` is one program from the system's folders and a list of arguments. Pipes, `;`, `&`, `$`, quotes, redirects, wildcards and anything outside plain
printable characters are refused, so what was approved is what runs. It starts with an empty environment and nothing on standard input. Refused with a hint which step to use: programs that remove
things or data (`zfs destroy`, `dropdb`, `postsuper`), that can cut the network, that start other programs (shells, interpreters, `env`, `xargs`, `find`, `ssh`, `systemd-run`, `docker exec` and `run` …), package managers, `logrotate`, and everything
`commandProblem` refuses today. Programs that change files (`cp`, `mv`, `gzip` …) take full paths and a short list of whole options only, so no path hides behind a letter (`-t/etc/cron.d`).
**This list is a hint to the AI. The missing shell and the people who read the step are the protection.** So the page says that Yoda cannot know what the program does and that it could remove logs or data, and more strongly on production. Hidden and
right-to-left characters are refused in every command, path and argument, and taken out of the AI's sentences.

**M5: nothing the AI wrote runs before approval.** A `program` step says "cannot be checked first" and its dry run does nothing. All other steps are checked by
code of Yoda. Left out: letting the AI name a looking command as the check of a `program` step. Its way back is shown and covered by the hash, and never runs by itself.

**What cannot be undone is said by Yoda, not by the AI:**

| Step | Way back |
|---|---|
| `remove.files`, `journal.trim`, `remove.folder` with "now" | **None.** |
| `remove.folder` | Put back, with its own plan, until somebody deletes it |
| `remove.images` | Pull the same tag again, if the registry still has that version. An image built on the server is gone |
| `remove.packages` | Install again, if the package source still has that version. Its settings and data stay; its service stops |
| `program` | The command the AI names, or "the AI knows no way back" in red |

### 5.4 M7: "the same thing", for each kind

Everything is compared again at the run, on the server, by fixed code. **Different, in use, a link, or gone: that item is skipped** and the others go on.

**Files.** Device, inode, type, size, both times, owner and number of links. Only regular files with one link (a second name would keep the space, and could be another name for a protected log).
Every folder on the way belongs to root, is not writable by others, and no part of the path is a link. One exception: `/var/log` itself, which Ubuntu lets the group `syslog` write in. That is safe
because the script enters the folder, checks that it is the same one, and deletes by plain name from there, so a swapped name can only cost something in that same folder. A file that any process has open is skipped: deleting it would free nothing.
Never: the system's folders, `/etc`, `/var/lib` (except core dumps), container and database files, disk images, Yoda's own records, the journal (it has its own step).

**Folders.** Only below `/opt`, `/srv` and `/var/cache`, at least two levels deep, at most 50,000 entries. The identity is a hash of the **full list**: path, type, inode, size, times, owner. Refused when it

- is or holds a mount, is bind-mounted anywhere, or is a btrfs subvolume;
- is used by any container (stopped ones too), or a compose file, systemd unit, `fstab`, export, web server or cron file names it, something in it, or a folder above it;
- has a link beside it or one level up that leads into it (a `current` link);
- is open in, or the working folder of, any process, also inside containers;
- looks like data: database files, DICOM files, disk images, dumps, a Git checkout;
- holds sign-in or audit logs, on production.

**Logs in a folder.** The runner looks at every name in it. The dry run gives how many sign-in and audit logs and how many logs younger than 90 days there are, with up to 8 names each; the page warns with them, and they are in the dry-run hash. On production a folder with a sign-in or audit log in it is refused: in the dry run, again at the run, and again when one that was moved aside is to be deleted. Putting it back is always possible.

**The size** counts a file only when all its names are in the folder: one with a name elsewhere gives nothing back.

**It is moved first.** It goes to a folder only root can enter, beside where it was, so on the same disk, and its list is compared again there. That closes the gap between check and delete. Without "now" it stays there. **Moving frees no space, and the plan says so.**
Nothing is deleted later by itself. The server's page lists what was moved, with **Put back** and **Delete**. Each makes a plan of one step, written by code, with its own dry run and approval. After 7 days Yoda reminds the requester.
This is stricter than the review asked (delete after 7 days): no unattended deletion.

**A removal that breaks off** (the connection goes, the time is up, the runner dies) is recorded as what it is. Items the server reported count as gone, the rest as "not known", and the step fails with "stopped part way: some may be gone".
A folder that was being moved or deleted goes on the server's list as **not certain**. Its old list no longer fits when half of it is gone, so **Delete what is left** lists it anew in its dry run and deletes just that, after the usual approval. **Put back** works only when all of it is there. A dry run that finds nothing there takes it off the list.

**Images.** The full ID with all its tags. Not when any container uses it, stopped ones too, or a compose file names it. Not on Swarm or Kubernetes nodes. Layers are shared, so the size shown is what only this image has when Docker can say, and "at most" otherwise.

**Packages.** The simulated set to remove must be **exactly the named ones**, in the dry run and again at the run, with the same versions. Refused: essential and protected ones, the running and the newest kernel, and what keeps the server reachable (SSH, sudo, network, firewall, systemd). Debian and Ubuntu only.

**Journal.** The review asked for a fixed tolerance. It is **zero**: the dry run lists the archived journal files whose last entry is old enough, and only those are deleted, at most 200 at a time and the oldest first. The file being written now always stays.

**N7, how long a plan is valid.** The review suggested 4 hours. The check at the run is the real protection, and 4 hours would press people to start a night window's plan as "urgent". So:

| The plan from a look | Valid |
|---|---|
| Items only, and a maintenance window applies | The released rule: until the end of the next window, within 7 days |
| Items only, no window applies | 4 hours after the dry run |
| **Has a `program` step** | **4 hours, always.** Its dry run does nothing, so nothing can be compared again before the start. The page says so |

In every case each listed item is measured and compared again right before it goes, and nothing is ever added to the approved list.

### 5.5 Production, and who must approve (owner, 2026-12-26)

**What counts as production:** environment `prod`; `shared`; or something with environment `prod` that runs on the server, is part of it, or has the same address. The inventory has no "not set": every server has an environment, and Yoda writes `shared` when a collector finds one and nobody
said what it is. So **`shared` counts as production until someone sets another environment**, and the page says that. A server that was `prod` still counts for 7 days after a change, so nobody can change it and approve alone at once; two people can still approve in those days. Going from `shared` to something else counts at once. A server with environment `dev` or `test` that no project owns is **not** production; its high risk and its window stay as released. Maintenance windows follow the environment as before. A plan with several servers follows the strictest one.

| | Production | Other servers |
|---|---|---|
| **A command the AI wrote** (`program`, the older `command` step, settings that load code) | Always two approvers other than the requester, also with the one-admin setting on | The normal rules. With the one-admin setting on, an admin may approve alone, with the reason, recent sign-in and one tick per step of 1.126.0 |
| **Items listed by name** | The normal rules | The normal rules |
| **Journal entries older than 90 days** | Always two approvers other than the requester | The normal rules, with a warning |
| **Younger journal entries** | **Refused in code** | A clear warning; the person decides |
| **Sign-in and audit logs** | **Refused in code**, by core and again by the runner | A clear warning; the person decides |
| **Other logs younger than 90 days** | A clear warning, never a refusal | The same |

- **"Written by the AI" covers every free command**, also in plans from the chat: their text comes from the AI too.
- **Sign-in and audit logs:** `auth.log`, `audit.log`, `sshd.log`, `secure`, `wtmp`, `btmp`, `lastlog`, `faillog`, `sudo` logs, `/var/log/audit`, with their rotated copies; also those of other servers and apps, in a folder for logs anywhere (`log`, `logs`, `web-logs`, `syslog`, `rsyslog`). On production refused at any age. For a program only by the names in its arguments, `/var/log` and `/var` too: what it does by itself nobody can check.
- **The runner hears with every job which of its servers count as production now**, also for plans from the chat, and checks the same rules again.
- **Named items on production** may be approved by one admin when that setting is on. The page then says that the AI chose them and that nobody else has checked the choice.
- **The journal holds sign-in records too**, on Debian 12 only there. On production (owner, 2026-12-26) entries **older than 90 days** may go, always with two approvers other than the requester. Whatever could remove younger ones is refused in code: a
  shorter time, trimming by size or number of files, deleting journal files by name, `journalctl --vacuum…` and `--rotate`, and changes to `journald.conf`. The journal is removed in whole files, so a file counts by its **last** entry, read from the file itself.
  The plan shows how much comes back and from which date entries remain. Elsewhere: any number of days, with a clear warning.
- The new steps are always high risk: two approvers, or the one-admin setting. An admin alone ticks each step that removes something.
- **All of this is checked again** when the run starts and when the runner takes it. A server that became production meanwhile stops the plan.
- **Unchanged:** servers with patient data, marked, linked, at the same address or in the 7 days after, get no look and so no proposal, and always need two people. A mark set after the proposal stops the plan.

### 5.6 S7: what the approver sees

1. **What Yoda knows, first:** the program and each argument, or every item with size and date; the total; warnings; the way back; which servers count as production and why.
2. **Below, marked "written by the AI after reading this server":** title, effect, reason, and the numbers of the look's steps it rests on, as links to the stored output.
3. **All items, never a cut list.** A list that does not fit fails the dry run. The approve button says how many things go and how much space that is.
4. Item lists are in the dry-run hash. The rows the page lists are the rows its digest covers, and the digest now covers the **contents** of each log row, not only its number, so an approval proves what the page showed.

**S6: a second AI looks at the plan.** It gets the typed steps and what the first one says they do: claim and title, in English and in Thai, because people read only one of the two. It gets no server text and no reasons. It answers "matches", "does not match" or "cannot tell" for each step. **Only the last two show, as warnings, and also when it did not run.** There is never a green tick, and it decides nothing. Approving opens when it has finished, or after 5 minutes without an answer, so its doubts are on the page before anybody decides.

**What the AI must weigh and tell** instead of fixed rules: how much log history remains and who may need it; whether an image is needed to go back; whether a log is large because something is wrong, so that cleaning only hides it.

### 5.7 What stays risky in proposing

- **A steered AI can propose something harmful that is well formed:** a named file that matters, a program with a bad argument. Checks stop what is in use, protected or looks like data. The rest is up to the people who read the list.
- **"In use" is a moment.** A nightly job that needs a file is not seen at noon.
- **Patient numbers:** one in the AI's sentences is hidden, and a plan with one in a path or an argument is refused. What the server says about a failed dry run is cleaned too before the AI reads it.
- **A name does not say what a file is.** A sign-in log copied to another name, or packed in an archive, is not recognised.
- **Free space can differ from the promise,** because other programs write meanwhile. That is why both numbers show.

## 6. Refusals that stand in the way

Today's refusals stay. Checked against `commandProblem`: trimming the journal, `apt-get clean`, removing named packages and images, named
files and restarts already pass. These sensible requests do not:

| Refused today | A sensible request it blocks | Proposal |
|---|---|---|
| `rm -r` | An old release folder, a cache | The `remove.folder` step (1.128.0) |
| `apt-get clean`, `docker image prune` in a plan from a look | A package cache, old images | Refused there: what goes is decided at run time. The AI lists the files or images by name |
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
In core (`infra-look.test.ts`): who may start, terms that changed, a server marked during a session, log text that asks for a web search, a note, another server or a deletion. For proposing: a folder with the same count and size but other contents; a file that changed, grew, became a link or is open; a mark, a switch or an environment changed between approval and run.

## 9. The owner's answers (2026-12-26)

1. **S5, may one admin alone approve a free command the AI wrote?** Not on production, where two others always approve. On other servers the normal rules hold.
2. **S8, a fixed floor for logs?** Sign-in and audit logs can never be deleted on production; journal entries older than 90 days may, with two approvers. Elsewhere the AI warns and the person decides. Other logs younger than 90 days: a warning everywhere.
3. **What is production:** see 5.5.

## 10. Where the review's points went

| Point | Where | Point | Where |
|---|---|---|---|
| M1, M2 | 2.1 | S2 | 2 |
| M3 | 2, 2.1, 3.2 | S3 | 2.3. `IOReadBandwidthMax=` is not set: it needs the disk's device, which differs per server; the time budget stands in |
| M4 | 2.1 (`nopasswd` or root only) | S4 | 1 |
| M5, M6 | 5.3 | S5, S8 | 5.5, 9 |
| M7 | 5.4 | N7 | 5.4 |
| M8 | 3.3, 3.4. `/var/log` is not in the sandbox, apart from package logs | S6, S7 | 5.6 |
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

## 12. The review of the proposing part

A review of the code of 1.128.0 (2026-12-26) found the approval chain, the hashes and the item checks sound. Fixed in the same pull request:

| Point | Fixed in | Point | Fixed in |
|---|---|---|---|
| M1: a folder with sign-in logs could be deleted on production | 5.4, 5.5 | S5: patient numbers in other fields of the plan | 5.7 |
| S1: `cp -t/etc/cron.d` | 5.3 | S6: a removal that broke off left an untrue record | 5.4 |
| S2: a program that names `/var/log` itself | 5.5 | Notes 1, 5 | 5.5 |
| S3: the page did not say what the program rules cannot do | 5.3 | Notes 2, 8 | 5.4 |
| S4: the second AI read only the English claim, and approval did not wait for it | 5.6 | Note 6 | 5.3 |

**Known, and left as they are:**

- **Validity.** Where a maintenance window applies, a plan with items only holds at least 24 hours, also when the window closes sooner or none opens within 7 days. It starts outside a window only as urgent. Plans that put back or delete a folder that was moved aside hold 24 hours, not 4.
- **No full dry run right before the start.** Each item is compared right before it goes. So step 3 can fail after steps 1 and 2 have run.
- **Is a folder still needed?** Compose files are looked for only below `/opt` and `/srv`, and a path built from a variable (`${DATA}/x`) is not seen. Moving aside first covers this; deleting at once does not.
- **The age of a journal file** comes from its last entry and its file time. After a time with a wrong clock a file could hold newer entries before an older last one.
- **Short moments remain** between the simulated and the real removal of packages, between looking at an image's tag and removing it, and in `/var/log` on Ubuntu, where the group `syslog` could swap a name for another file of that folder.
- **A disk that is not mounted** makes a folder on it look gone. One dry run in that time takes a folder that is "not certain" off the server's list for good. Nothing is deleted, but nobody is reminded of it.
- **After the upgrade:** a server that stopped being production in the 7 days before it is not known as such.
- **`server_set_aside.plan_id` keeps its plan from being deleted.** Nothing deletes plans today; a later clean-up of old plans must know this.
