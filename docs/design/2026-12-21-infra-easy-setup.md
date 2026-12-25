# Server operations over SSH: setup in a few clicks (proposal)

Status: **approved 2026-12-21, all decisions E1–E10 as recommended.** Phase 1 (E10: pairing carries the sealing key,
the automatic site, one code for a task and an infra runner, the interactive installer with the `yoda-infra` user)
shipped in 1.114.0; runbook: [operations.md §8l](../operations.md#8l-server-operations-over-ssh-11010). The Add server
wizard (E6–E9) shipped in 1.115.0; the peer invite (E5, §4.3 a) in 1.116.0, with an introduction step so that
every runner of a site trusts the new one, not only the inviter. Based on main at 1.113.2.

As built in 1.114.0 (after its security review): the code's ceiling is one flag, `runner_pairings.infra_apply` (an
admin's switch; the companion infra runner gets `infra-apply` only when the code allows it and the installer asks),
not a general `ceiling` column; the companion runner is owned by the admin who made the code; only admins change the
infra abilities of a runner. The source address core saw (§4.2's hint) is deferred: `from=` comes only from the
address the runner reports, and no new site is made without one. The installer downloads the infra runner's Node.js
and runner again as root instead of copying the installing user's.

Owner feedback (2026-12-21), after following runbook §8l by hand: the setup is too complicated.

- The runner installer should be interactive like GitLab Runner's: ask for the Yoda address and the pairing code, let
  the person choose what the runner does (tasks, infra facts, infra SSH, infra apply…), and write the JSON config
  itself.
- Why must an admin make a site and confirm the runner key by hand? Could the runner register itself at install?
- The login key should be made automatically, with the choices the person made.
- Adding a server should be done entirely in the portal. The first time, the person could type the username and
  password of an account that already exists on the server (or another simple way), and Yoda does the rest: creates
  `yoda-ops`, installs the key, pins the host key, reads the facts.

Inputs read: [the SSH operations design](2026-12-19-infra-ssh-operations.md) (§4 credentials, §5 sites, O1, O3,
O12), runbook [§8l](../operations.md#8l-server-operations-over-ssh-11010), runner pairing
(`apps/core/src/runners/pairing.ts`, runbook §8 "Staff machines"), `yoda-runner setup` (`apps/runner/src/setup.ts`),
`ops/install/install-runner.sh`, the SSH key setup on the runner (`apps/runner/src/scheduler.ts` `defaultSsh`,
`apps/runner/src/infra/ssh/keys.ts`), `infra_sites` and `infra_runner_keys` in the schema, and the runner kinds and
capabilities (`packages/shared/src/runners.ts`).

## 1. Summary

Today one SSH runner and one server take **about 14 manual steps** over three places (the portal, the runner machine,
the server's shell), two of them typing or copying a `SHA256:…` fingerprint. The proposal brings the common path to:

1. **Portal → Runners → Add runner**: one click, a code.
2. **On the machine**: `curl … | sh`, answer four questions (address, code, what it does, confirm). The installer
   makes the separate OS user, the config, the sealing key and the service, and the runner joins a site by itself.
3. **Portal → Servers → Add server**: address, project, environment, and either the username and password of an
   existing account (used once, never stored) or "I'll paste the line myself". The person looks at the server's
   fingerprint and clicks **Trust**. Yoda creates `yoda-ops`, installs the key, pins the host key and reads the facts.

The properties that matter stay: core still cannot open a credential, host keys are pinned before anything is sent,
the SSH runner still runs as its own OS user, and core still cannot add a recipient to a runner's seals. What changes
is **who vouches** for a runner key and a host key: the person who made the pairing code, and the person who clicked
**Trust** in the wizard, instead of a person typing a fingerprint. §5 lists each trade-off.

## 2. Today's path, and what each manual step protects

| # | Step today | Where | What it protects | Proposed |
|---|---|---|---|---|
| 1 | Admin creates a runner record (kind `infra`, capabilities) | portal | Only admins make infra runners | Kept, folded into "Add runner" (the code carries the ceiling, §4.1) |
| 2 | Make a separate OS user by hand | machine | The sealing key file is readable by the same user's other programs | **Installer does it** (Linux) |
| 3 | Install, pair, `yoda-runner setup` | machine | — | Kept, asks more (§4.1) |
| 4 | Edit config: `infra.ssh: true` | machine | — | Installer writes it |
| 5 | Edit capabilities: add `infra-ssh` | portal | — | Chosen at install, within the code's ceiling |
| 6 | Restart, read the fingerprint from the log | machine | — | Gone |
| 7 | Create a site, type its `from=` addresses | portal | Generated keys are useless from elsewhere | **Auto** from what the runner reports, editable (§4.2) |
| 8 | Type the runner key's fingerprint to confirm it | portal | A stolen runner token cannot add a key of its own | **Bound to the pairing code** (§4.2) |
| 9 | Second runner: edit `sshPeers` on every runner, restart | machines | Core cannot add a recipient | **Peer invite**, one command and one paste (§4.3) |
| 10 | Generate the site key | portal | — | Done by the wizard on first use |
| 11 | On each server: create `yoda-ops`, paste the line, sudoers | server | — | **Wizard does it** with a one-time password, or prints a snippet |
| 12 | Host: set site, address, port, credential | portal | — | Wizard |
| 13 | Scan the host key, compare on the console, confirm | portal + console | A man-in-the-middle at first contact | Shown in the wizard; one click **Trust** (comparing is offered, not forced) |
| 14 | Run facts | portal | — | Wizard does it at the end |

Steps 8, 9 and 13 are the ones with a security reason. Steps 2, 7 and 11 have a reason too, but the machine can do
them. The rest is plumbing.

## 3. Principles kept

- **Core cannot open a credential.** Sealing stays in the browser and on the runner; the one-time password of the
  wizard is sealed the same way and destroyed after use.
- **Core cannot add a recipient.** A runner seals only to itself and to peers it learned through a channel core
  cannot forge (§4.3). Core *may remove* a peer: that can only shrink who opens a credential.
- **Host keys are pinned before a credential is sent.** A password is never sent to a host whose key a person has not
  trusted in that same flow; every later connection uses only the pin.
- **The SSH runner is alone in its OS user.** The installer creates the user, so this stops being a step people skip.
- **Admins decide who gets an infra runner**, as today. Nothing in the easy path lets a staff member's code create
  one.

## 4. The new flows

### 4.1 Installing a runner (GitLab Runner style)

**Portal.** Runners → **Add runner** shows a code and the one-liner. An admin's code may create any kind of runner;
a staff member's code only their own dev-machine runner (as today). The code is good for 15 minutes and for **one
install**, which may register **a task runner and an infra runner together** (two records, same owner; E3).

**Machine.** `curl -fsSL …/install-runner.sh | sh`:

```
Yoda address: https://yoda.example.org
Pairing code: ABCD-EFGH
What should this machine do? (space to choose)
  [x] Work on tasks (code, tests, agent)        → this user, as today
  [x] Server operations over SSH (infra, infra-ssh) → a separate user "yoda-infra"
  [ ] Infra changes as code (infra-apply)        → same infra runner
Name for this machine [build-02]:
The infra runner needs its own OS user. Create "yoda-infra" (sudo useradd --system)? [Y/n]
…
Infra runner sealing key: SHA256:Xk3…9fQ  (shown on the portal too; compare if you like)
Site: joined "10.20.0.0/24" (new). Rename it in the portal.
Done. Services: yoda-runner (you), yoda-runner-infra (yoda-infra).
```

What it does:

- **Pairs** with the code and receives the runner records the code allows (the capabilities chosen, never above the
  code's ceiling; core enforces it, so an edited installer gains nothing).
- **Infra part on Linux:** creates a system user (`yoda-infra`, home `/var/lib/yoda-infra`, no login shell, no sudo),
  installs the runner for it, writes its config with `"ssh": true`, makes the sealing key as that user, and installs a
  **system** systemd unit with `User=yoda-infra` (no user session needed) and hardening (`NoNewPrivileges`,
  `ProtectSystem=strict`, `ProtectHome=read-only` except its own home, `PrivateTmp`). The task runner stays under the
  current user as today. The two never share a config folder, so the "other runner config files" check passes.
- **macOS / WSL:** the infra part is refused with a message: run it on a Linux machine or VM in the servers' network,
  or in the runner container image (the one the server runner uses) with its own volume. Making macOS service
  users by hand (`dscl`, a launchd daemon) is more risk than it is worth for a machine that is rarely near the servers
  (E4).
- **Non-interactive** for automation and Ansible: `--pair URL CODE --name N --abilities tasks,infra-ssh,infra-apply
  --infra-user yoda-infra --site NAME --yes`. Every question has a flag; with no terminal and a missing answer it fails
  instead of guessing (as `--yes` works today).
- **Upgrade** stays as today: a rerun upgrades both instances, asks nothing. (1.124.0: the infra runner updates itself
  through a timer of root's; a rerun on an older install adds it and asks once. Runbook, section 8l, *Upgrades*.)

### 4.2 The runner key and the site, bound to the pairing

At pairing the infra runner sends, **in the same request as the one-time code**: its sealing public key, its host
name and its non-loopback addresses (with the one on the default route marked). Core:

- records the key as **confirmed** in the pairing transaction (`confirmedBy` = the person who made the code,
  `confirmedVia: 'pairing'`, audited as `infra.runner_key.paired`). No typing.
- puts the runner in a site: the one the admin picked when making the code, or else a **new** site named after the
  runner's network (`10.20.0.0/24`), with `from=` addresses set to the runner's default-route address. Core also
  shows the address it saw the request come from, as a hint only (it is often a NAT or the portal's proxy). Joining an
  existing site happens only when the code says so, never by matching the network (E2).
- shows the fingerprint on the runner page next to the one the installer printed, for anyone who wants to compare.

**A key that changes later** (the runner lost its file, or someone with the runner's token registers a new one) is
**not** accepted through the token: it stays pending until the runner is paired again with a new code (**Pair again**
on the runner page, then `yoda-runner pair`). Today an admin confirms such a key by typing its fingerprint; the new
rule is a little stricter, because a stolen token alone can never put a key in place.

**Better `from=` addresses.** The wizard (§4.4) reads `$SSH_CONNECTION` on each server it sets up, which is the
runner's address *as the server sees it*. When it is not in the site's list the wizard adds it (shown to the person,
audited). A wrong `from=` fails closed (the key does not work), so learning it from the server is safe.

### 4.3 Two runners in a site: the peer invite

`sshPeers` is the one setting that protects generated keys from a core that has been taken over: a runner seals
only to itself and to fingerprints it holds locally. Three ways to fill it more simply:

- **(a) Peer invite (recommended, E5).** On a runner already in the site: `yoda-runner ssh invite` prints a one-time
  invite, e.g. `YODA-PEER-3K7Q…` (its own fingerprint plus a random 128-bit secret, made on that machine, valid 30
  minutes). The installer of the new runner asks "Joining a site that already has runners? Paste an invite (or
  Enter to skip)". The new runner sends core its key with a MAC made from the secret; core passes it to the inviting
  runner, which checks the MAC, adds the new fingerprint to its peers, and both restart their SSH part. The new runner
  adds the inviter's fingerprint from the invite. Core relays but never sees the secret, so it cannot forge a peer.
  The installer can also take the invite as `--peer-invite`. With three runners, the new one gets the inviter's list
  in the same signed reply. Peers move out of the config into a file the runner owns
  (`infra-ssh-<instance>.peers.json`), so nobody edits JSON.
- **(b) Peers from core at pairing time.** The new runner and the existing ones accept the site's keys that core
  lists, once, at pairing. Simplest (no second machine to touch), but it is trust-on-first-use of core: a core taken
  over at the moment a runner joins can add its own key, and from then on generated keys and re-seals go to it. The
  `from=` restriction still limits where a stolen key works. This brings back the very hole `sshPeers` closed (B2 of
  the #205 review).
- **(c) Keep the hand-edited list**, with `yoda-runner ssh peers add|remove|list` so nobody edits JSON.

**Removing a peer** needs no local step in any option: when a runner key is removed from its site, core tells the
other runners and they drop it from their list (logged). A core that removes peers can only stop sealing, never widen
it.

A site with **one runner** (most sites) needs none of this.

### 4.4 Adding a server from the portal

**Servers → Add server** (admins and infra operators; E8):

1. **Where:** address, port (22), site (pre-filled when there is one), project, environment, criticality, patient
   data yes/no, "no AI" yes/no. If the address matches an existing asset it is used, else one is created.
2. **Host key:** a runner of the site runs `ssh-keyscan`, the page shows the ed25519 fingerprint with "compare it
   with the server's console: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` (optional)" and a **Trust this
   server** button. This pins the key (`confirmedVia: 'wizard'`, audited). Nothing is sent to the server before this.
3. **How Yoda gets in** (one of):
   - **Use an account that already exists** (recommended for most): username, password, and "sudo needs a different
     password" if it does. The browser seals the password (and sudo password) **to the site's runner keys, bound to
     this one host** (address, port, user and the fingerprint just trusted), with a random single-use id and a
     15-minute expiry. Core stores only the sealed copy, for this job only.
   - **I'll add it myself:** the page shows a short shell snippet (create `yoda-ops`, write the `authorized_keys` line,
     the sudoers file for the chosen mode, `visudo -cf`) to paste on the server as root, then **Check**.
4. **What `yoda-ops` may do:** sudo **none** (facts as a plain user only), or **full** (`NOPASSWD: ALL`, needed for
   upgrades and the root-only fact sets). The page asks "May Yoda change this server (upgrades, plans)?": yes means **full**, no means none (E7).
5. **Go.** The runner, with the pinned key only (`StrictHostKeyChecking=yes`, no other config):
   1. logs in with the password once, checks sudo works (`sudo -S -v`), refuses if the account is not allowed sudo
      and the chosen mode needs it;
   2. runs a **fixed script** shown on the page beforehand (not a free command, not editable): create `yoda-ops`
      (`useradd -m -s /bin/sh`, password locked), write `~yoda-ops/.ssh/authorized_keys` with the site's generated key
      (`restrict,from="<site addresses + $SSH_CONNECTION's client>"`), owner and modes, write
      `/etc/sudoers.d/yoda-ops` for the mode and check it with `visudo -cf`, check `sshd -T` lets `yoda-ops` in
      (`AllowUsers`, `AllowGroups`, `DenyUsers`, `PubkeyAuthentication`); if sshd would refuse, stop and say which
      line;
   3. opens a **new** connection as `yoda-ops` with the key, pinned to the same host key, runs `sudo -n true` for the
      full mode; on any failure it undoes what it made (the user, the file, the sudoers file) and reports;
   4. wipes the password from memory, and core deletes the sealed copy (also on failure, and after 15 minutes if the
      job never ran; audited `infra.bootstrap.password_discarded`);
   5. sets the host's access (site, address, port, credential = the site key, sudo mode) and runs the facts.

   The site key is generated by the first wizard run in a site (today's **สร้างกุญแจใหม่**), so the person never
   sees a "generate" step. A site keeps one key for all its servers, as today.
6. **Done:** the server page with its facts.

**Many servers with the same admin account** (a shared local admin, an AD account): later, a list of addresses in
step 1, a host key list in step 2 to trust in one go, and one password sealed for that list. Not in the first build
(E10).

**Why the password is sealed to the host's key and not just to the address.** The runner refuses to send it unless
ssh negotiated the exact trusted key; a core that later repoints the address gets nothing. This is the rule imported
passwords already follow (O1, N1), applied to a single use.

## 5. Security trade-offs compared with today

| Simplification | Today | Proposed | Weaker? | Why it is acceptable, or what limits it |
|---|---|---|---|---|
| Runner key confirmed by pairing (§4.2) | An admin types the fingerprint read on the machine | The admin who made the 15-minute, single-use code vouches; fingerprint shown for optional comparison | **Slightly**, against someone who reads the code over the admin's shoulder and pairs first | Same risk as the runner token today (the code already hands out the token). The real installer would fail ("code used"), which is visible. Against a compromised core nothing changes: core's "confirmed" flag never protected against core; `sshPeers` and the browser's fingerprint memory do, and both stay. A changed key now needs a new code, which is **stronger** than today. |
| Site made automatically (§4.2) | Admin creates it and types `from=` | New site per runner network, `from=` from the runner and later from `$SSH_CONNECTION` | No | `from=` is defence in depth and a wrong value fails closed. No silent join of an existing site (E2), so a runner never ends up next to credentials by accident. |
| Peer invite (§4.3 a) | Hand-edited `sshPeers` | A secret made on an existing runner, pasted on the new one | No | Core relays a MAC it cannot forge. Option (b) **is** weaker (TOFU of core), see E5. |
| Peers removed by core | Hand edit on every runner | Core tells runners to drop a removed key | No | Removing can only narrow sealing; the worst a hostile core does is stop sealing (denial of service, visible). |
| Separate OS user made by the installer | Documented, often skipped | Created, required for the SSH ability on Linux | **Stronger** | The runner's check only saw config files; a real separate user also protects against shell or Codex work. |
| Host key trusted in the wizard (§4.4) | "Compare with the console" then confirm; the runbook pushes comparing | Fingerprint shown, comparing optional, one click | **Yes**: trust on first use of the network between runner and server at that moment | The scan runs from inside the site, usually the same LAN or VLAN. O12 already allows "confirm a fresh scan with a warning"; this makes that the default path. Every later change of key still stops the host and alerts. E6 lets the owner require the comparison on production or patient-data hosts. |
| One-time password of an existing account (§4.4) | Never handled; the person installs the key by hand | Sealed in the browser, opened once on the runner, bound to the host key, deleted | **Yes**: a personal admin password passes through the portal page and the runner's memory | Same exposure as an imported password (accepted risk of O1): a database dump or backup gets nothing; a core whose **code or portal bundle** is taken over can read a typed value before sealing. Such a password often opens many servers, so the page says so, suggests a temporary account or changing it after, and offers the paste option instead. Never stored, single use, bound to one host and its key. |
| Bootstrap script run as root | The person runs the commands | A fixed script in the runner, shown before it runs | No | Fixed in the runner's code (like the catalogue steps), not built by core or the AI; it touches only `yoda-ops`, its `authorized_keys` and `/etc/sudoers.d/yoda-ops`, and undoes them on failure. |
| Capabilities chosen at install | Admin ticks them on the runner page | The installer asks, within the code's ceiling | No | Core enforces the ceiling of the code's creator; the page shows them and the admin can edit after. |

What does **not** get easier on purpose:

- **Password logins kept as the credential** (not just to bootstrap) still go through **อนุญาตเครื่อง** with the
  comparisons of today. The wizard only ever leaves a key login behind.
- **Re-sealing** to a new runner still needs an existing runner and its peer list.
- **The sealing key backup.** One runner per site still means its credentials die with it; with generated keys that
  is only "run the wizard's re-key on the servers", but the runbook keeps saying "two runners or accept it".

## 6. What gets built (if accepted)

1. **Pairing that carries abilities and the sealing key** (core + runner): code ceiling, two records per code, key
   and addresses in the pairing request, auto site, `confirmedVia`. Migration: `infra_runner_keys.confirmed_via`,
   `runner_pairings.ceiling`, `infra_host_keys.confirmed_via`.
2. **install-runner.sh**: the ability questions, the infra OS user and system unit on Linux, the flags, the
   printed fingerprint.
3. **Peer invite** (runner + a relay route in core), peers in their own file, `yoda-runner ssh peers`, removal pushed
   by core. Existing `infra.sshPeers` lists are read once and moved to the file.
4. **Add server wizard** (portal + a `bootstrap` SSH job on the runner): host key step, one-time sealed password,
   the fixed script, the paste snippet, facts at the end.
5. **Runbook §8l rewritten** around the wizard, with the manual path kept as "by hand" for people who want it.

Runners already set up keep working: their confirmed keys, sites, `sshPeers` and hosts stay as they are.

## 7. Decisions for the owner

- **E1. How a runner key is confirmed.** (a) By the pairing code: the key arrives with the code and is confirmed in
  the same step; the fingerprint is shown at install and on the page for whoever wants to compare; a later key change
  needs a new code. (b) Keep typing the fingerprint. **Recommended: (a).**
- **E2. Sites.** (a) A new site per runner network made at pairing (named after it, `from=` filled in, both editable);
  joining an existing site only when the person making the code picks it. (b) Also join automatically when the
  network matches an existing site. (c) Admin makes sites by hand, as today. **Recommended: (a)**: (b) can drop a
  runner into a site with credentials without anyone choosing it.
- **E3. One code, two runners.** (a) One install may register a task runner and an infra runner from the same code
  (the infra one only from an admin's code). (b) One code per runner. **Recommended: (a)**: one paste, and the
  installer already knows both are wanted.
- **E4. Separate OS user.** (a) Linux: the installer creates `yoda-infra` and a system service, and refuses the SSH
  ability without it; macOS and WSL: no infra SSH from the installer (use a Linux VM or the runner container).
  (b) Also automate macOS (`dscl` and a launchd daemon). **Recommended: (a).**
- **E5. Peers in a site with two or more runners.** (a) Peer invite: one command on an existing runner, one paste on
  the new one; core relays but cannot forge. (b) Runners accept the peers core lists at pairing (simplest, but a core
  taken over at that moment gets its key in). (c) Hand-kept list with a `yoda-runner ssh peers` command. In every
  option core may remove peers. **Recommended: (a).**
- **E6. Trusting a new server's host key in the wizard.** (a) Fingerprint shown, comparing optional, one click
  **Trust**; for production and patient-data hosts the page asks the person to tick "I compared it with the console"
  (they still can tick it without looking, but it is recorded). (b) Optional everywhere. (c) Comparison required
  everywhere, as the runbook says now. **Recommended: (a).**
- **E7. Sudo modes offered by the wizard.** (a) **none** and **full** (`NOPASSWD: ALL`) now; a real **read-only**
  mode later. Read-only cannot be a plain sudoers rule, because the fact scripts run as `sudo /bin/sh -c …` and
  allowing `/bin/sh` is root; it needs a root-owned fact helper installed by the wizard and a way to update it with
  the runner. (b) Build read-only now as well. **Recommended: (a).**
- **E8. Who may add a server with the wizard.** (a) Admins and infra operators (they manage the vault today). (b) Also
  OPS members of the server's project, for servers in their project. **Recommended: (a)** for the first build: the
  wizard creates a root-capable login; (b) can follow once it has been used for a while.
- **E9. The one-time password option.** (a) Offered next to "I'll add it myself", with the warning that a personal
  admin password passes through the page (sealed) and the runner's memory once, a suggestion to use a temporary
  account, and a refusal when the server has no host key trusted in the same flow. (b) Offer only the paste snippet.
  **Recommended: (a)**: it is what makes "all from the portal" real, and its exposure is the one already accepted for
  imported passwords (O1).
- **E10. Order of work.** (a) Pairing with key and abilities + installer (items 1–2) as one release, the wizard
  (item 4) next, the peer invite (item 3) last, since most sites have one runner. (b) All in one release.
  **Recommended: (a).**

## Later: the short command of the key-only way (1.123.0)

Owner's request: instead of a long script to copy, one short-lived public address to `curl` on the server. Its content
runs as root, so the choices are:

- **Under `/api` (`/api/s/<token>`),** not a new top-level path: every proxy already passes `/api` on, so nothing is
  opened and an upgrade needs no step.
- **Reusable while the key wait runs (15 minutes), not single use.** A failed run is repeated with the same line, and a
  link preview or a scanner cannot use it up. Single use would protect nothing: the script holds no secret, and fetching it
  gives no access. It ends with the wait, the login, a newer command, or a change to the server.
- **No run id and no site name in the script.** The run id is the shell's own process id, as in the long command, so two
  runs at once do not share a state folder.
- **No `-L` in the command.** The address never redirects, so following one could only fetch something else.

| Threat | Answer |
| --- | --- |
| Guessing an address | 192 random bits, rate limits, one answer for unknown, expired and ended |
| Reading the database | only the token's hash is there |
| A link that leaks (chat, shell history, a proxy's log) | short life; it shows a public key and the runner addresses, and changes nothing in Yoda except the fetch count and one early login check, within the usual limit |
| Another script in its place | `https` only, from the configured public URL and never the request's host; the page warns against `-k`; the same script can be read on the page |
| A download cut off | the script is one function, called on the last line: a part of it is a syntax error |
| An error page piped into `sh` | HTTP errors (`curl -f` prints nothing), and each body is a line that prints a message and exits 1; no error answer of core or the portal quotes the address |
| `wget` that checks no certificate (BusyBox) or follows redirects (GNU) | `--max-redirect=0`: BusyBox refuses the option and stops, GNU follows none |
| Wrong tokens sent to shut out a right one | the token is looked up first; only failures count against an address |
| Core itself taken over | not covered, as for the long command: core shows both. Reading the script first is the check |
