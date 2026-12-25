# What fills a server's disk, and cleaning it up

**Superseded on 2026-12-25** by [ask about any server](2026-12-25-ai-server-investigation.md): the owner wants no fixed cleanup rules.

Status: phase 1 (the read-only facts) ships in 1.126.0. Phase 2 (the cleanup steps) is **proposed** for 1.127.0 and
waits for the owner's answers in §6. It builds on [server operations over SSH](2026-12-19-infra-ssh-operations.md).

The owner asked on a server's page: "ตรวจสอบข้อมูลว่าทำไมเครื่องใช้พื้นที่เยอะ เพื่อวางแผนในการ cleanup" (find out why
the server uses so much space, to plan a cleanup).

## 1. What Yoda could say before

Checked in the code at 1.124.0:

- The `storage` facts are `df`, `lsblk` and `fstab` (`apps/runner/src/infra/ssh/facts.ts`): which file system is full,
  not what fills it. `packages` adds the free space of `/var` and `/boot`.
- No step in the catalogue (`OpsStepKind`) frees space. A free `command` that deletes recursively, prunes volumes or
  runs `find -delete` is refused, and a server with patient data takes no free command at all.

## 2. Phase 1: the `disk` facts

A seventh fact set, `disk`, run like the others: no approval, the person must be allowed to operate the server, and it
is in the audit log. It is asked for by name (the page's button, or the assistant). **สำรวจใหม่** (Read again) does not
include it, because it can take minutes.

### 2.1 Commands

One fixed script (`apps/runner/src/infra/ssh/disk.ts`), as root where the login may become root. It reads sizes and
names, never a file's contents.

| Part | Command | Limit |
|---|---|---|
| File systems | `df -PTlk`, local types only; network mounts are counted, not read | 10 s |
| Folders | `du -x -k --max-depth=4` per file system over 200 MB used, the fullest first; folders of 50 MB or more, the 150 largest | 120 s |
| Docker | `docker system df` (images, containers, volumes, build cache), then `-v` with a template: image id, name, own size and containers; volume name, size and containers | 45 s + 30 s |
| Journal | `du` of `/var/log/journal` | 15 s |
| Large logs | `find /var/log -size +10M`; the `*-json.log` files of containers | 20 s + 15 s |
| apt cache | `du` of `/var/cache/apt` | 15 s |
| Kernels | `uname -r`, `dpkg-query` for `linux-image/modules/headers-*`, the size of each `initrd.img` | — |

- **One budget of 170 seconds** for the whole script; each command gets its own limit or what is left. At most 10
  servers in one run. When folders are not finished in time, the folders already added up are shown, and the page says
  the list is not complete.
- **Low priority:** the script lowers itself first (`renice 19`, `ionice` idle class), and everything it starts inherits
  that. Two limits to know: `ionice` has no effect with some disk schedulers, and `docker system df` is work the Docker
  service does itself, at its own priority. Only the time limit holds that part back.
- **Names cannot forge output:** names are read NUL-ended, and a line break inside one becomes `?`.
- **Debian and Ubuntu** are supported. Elsewhere folders, logs and Docker still work where the GNU tools exist; the apt
  cache and kernels say "not supported on this system".

### 2.2 What the page shows

**ดิสก์** (Disks) under Server access: per file system, what takes the space, largest first, with nothing counted twice
(`diskItems`). A folder is opened while something large is inside it, and the remainder stays as "the rest of" it. Space
that no folder explains has its own line: usually deleted files a program still holds open, or folders not read in time.

### 2.3 Names

| Reader | Normal server | Holds patient data |
|---|---|---|
| People on the server page | folder, volume and log names | the fixed system folders only (`DISK_SYSTEM_FOLDERS`); volumes and logs as totals |
| The assistant, full detail | the same | — |
| The assistant, masked (patient data, or a project in summary mode) | system folders only; other disks as `disk-1`, images as `image-1` | the same |
| The assistant, "do not send to AI" | nothing | nothing |

The names of a patient-data server are filtered **on the server**, by the script itself. The runner uses the full list
only for servers core names in the job (`diskNames`), so a missing field means fewer names, not more. Core filters again
when it stores and when it shows the facts, which also covers a server marked later. A data disk of such a server is not
walked at all; only its size is shown. Values that look like secrets are hidden as in every fact set.

### 2.4 Older runners

An older runner cannot read a job that names a set it does not know. When every runner of the site is older than
1.126.0, the request is refused with "update the infra runner"; when only some are, the job waits for a newer one.

### 2.5 Plans keep their rule

A plan needs facts under an hour old. The `disk` set does not count for that: it says nothing about packages or stacks.

## 3. Phase 2: five cleanup steps

One step per kind, no general "delete" step. Each works in the same way:

1. **The dry run lists every item with its size and the total that comes back.** The list is the step's `expect`, which
   the dry-run hash covers, so the approvals are for that list.
2. **The run reads the list again.** If an approved item is gone, has changed or is now in use, the step deletes nothing
   and stops with "base changed". Something new on the server is never added to the list.
3. **It measures before and after**, and says how much came back. After the run core asks for fresh `storage` and `disk`
   facts, so the page shows the new state.

| Step | Removes | Refuses | Risk |
|---|---|---|---|
| `cleanup.apt-cache {}` | downloaded packages in `/var/cache/apt/archives` | not Debian/Ubuntu; apt is running | low |
| `cleanup.build-cache {}` | Docker build cache entries on the list, unused since the dry run | entries in use | low |
| `cleanup.journal {keepMb}` | the oldest **archived** journal files, until the journal is at `keepMb` | the active files; anything younger than the floor (§6, Q1) | medium |
| `cleanup.docker-images {images?}` | images by full id, without force | see §4 | medium |
| `cleanup.old-kernels {packages}` | the named kernel packages, with `apt-get purge` | see §4 | high |

These are base risks. The rules above them do not change: production, shared, patient-data and first-run servers make
every step high (two approvers, a window), and a patient-data server still needs its owner. Nothing deleted here can be
put back by Yoda, and the plan page says so on each step. The steps need a 1.127.0 runner (`opsRunnerVersionFor`).

## 4. What is refused, and why

- **Volumes, databases and data folders: never.** There is no step for them. The page shows their size only.
- **Images** that any container uses, stopped ones too; that a compose file of a stack on the server names; or that a
  rollback would need (§6, Q2). A stack whose compose file cannot be read stops the step, because Yoda cannot know what
  it needs. A Swarm or Kubernetes node is refused: other machines decide which images it needs.
- **Kernels:** the running one, the newest one, and any package the simulation shows apt would remove beside the named
  ones. At least two kernels stay. A server that waits for a restart into a newer kernel is refused until it restarted.
- **Prune commands** (`docker system prune`, `volume prune`, `image prune -a`): they choose at run time, so what runs
  could differ from what was approved.

## 5. Tests

Fixtures for the parsers, and throwaway containers only: Debian with its own Docker inside for images and build cache,
a systemd container for the journal, installed kernel packages for the kernels. No cleanup command ever runs against the
Docker of the machine that runs the tests.

## 6. Questions for the owner (before phase 2)

- **Q1. How long must system logs be kept?** Reducing the journal deletes old system logs for good. In Thailand the
  Computer Crime Act asks service providers to keep computer traffic data for at least 90 days, and these logs may be
  part of it. *Recommended:* a fixed floor of 90 days on every server; the step says when that keeps it from reaching the
  wanted size.
- **Q2. How many old image versions stay for a rollback?** *Recommended:* for every image a stack uses, the version
  before the current one, and in any case everything pulled or built in the last 14 days.
- **Q3. Old kernels as high risk everywhere?** *Recommended:* yes. It is a change to how the server starts, so two people
  approve it, on a development server too.
- **Q4. Container logs and other large log files** are often the largest item, and the five steps do not touch them.
  *Recommended:* only show them in phase 2; a log limit in the compose file is the lasting fix, and could be its own step
  later.
