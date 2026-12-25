# Install and upgrade

[All guides](../README.md)

How to install Yoda on a server, finish the setup wizard, keep a way back in, and upgrade. This guide walks the
common path; every detail and edge case is in the [operations runbook](../operations.md). Hostnames here are
placeholders (`portal.example.org`, `sso.example.org`); use your own. Releases are published on
[GitHub Releases](https://github.com/tantee/yoda/releases), with the images on `ghcr.io/tantee/yoda`.

- [Before you start](#before-you-start)
- [1. Install the release](#1-install-the-release)
- [2. The setup wizard](#2-the-setup-wizard)
- [3. After setup](#3-after-setup)
- [Recovery](#recovery)
- [yoda-admin commands](#yoda-admin-commands)
- [Upgrading](#upgrading)
- [For maintainers](#for-maintainers)

## Before you start

- A Linux host with about 10 GB free, and a deploy user (with sudo, if the tools below still need installing).
  The **requirements** below are checked by `install.sh`, which offers to install what is missing.
- A Keycloak realm with a client for the portal and a staff group
  ([runbook, section 2](../operations.md#2-keycloak)), **or** no Keycloak at all: install with `--with-keycloak`
  and Yoda runs its own (below, and [runbook, section 4c](../operations.md#4c-built-in-keycloak)). Plan about 1 GB
  more memory for it, and on amd64 an **x86-64-v2 CPU**: on a virtual machine, set its CPU type to `host` or
  `x86-64-v2-AES` (Proxmox/KVM) or a recent EVC mode (VMware); `install.sh` checks it.
- Ports **80 and 443** free on the host and open to the staff PCs (with ufw: `sudo ufw allow 80,443/tcp`). From
  release 1.4.0 Yoda runs its own **built-in HTTPS proxy** (Caddy) on them by default, and serves HTTPS on the
  server's address from the first start ([runbook, section 4b](../operations.md#4b-built-in-https-proxy)). If your
  organisation already has a reverse proxy for Yoda, install with `--no-proxy` instead and set
  `YODA_TRUSTED_PROXY_HOPS=2` in `.env`.
  The public URL must use `https://`. Plain `http://` is accepted only when the host is this machine: `localhost`
  or a `*.localhost` name, an address in `127.0.0.0/8`, or `::1`. Any other `http://` address is refused, because
  browsers allow the portal's Keycloak sign-in only over HTTPS or on localhost. The built-in proxy covers that from
  the start.
- Optional: SMTP, a LINE Official Account, a Telegram bot, a GitLab bot account, AI provider keys. Each can be
  added later in System settings.

Every command below runs in the install directory. The runbook uses `dc` for the compose command with the right
files; define it once:

```bash
alias dc='docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'
```

## 1. Install the release

On the host, as the deploy user:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh
```

That installs the latest release into `/srv/yoda` (the published `install.sh` names its own release, so the
one-liner never installs a newer one than the script it downloaded). Options go after `sh -s --`: a pinned release, another
directory, `--no-proxy` (below), `--yes` to answer every question with yes:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh |
  sh -s -- --version 1.124.1 --dir /srv/yoda
```

**Requirements.** `install.sh` checks them before it downloads anything, names each one that is missing or too
old with the version it found and the version it needs, and offers to install them:

- Docker Engine 24+ and the Docker Compose plugin v2.24+, and a user who may run `docker`;
- `curl`, `tar`, `sha256sum` (or `shasum`) and `minisign` (it checks the release signature);
- ports 80 and 443 (or `--http-port` / `--https-port`) free on this host, unless `--no-proxy`. It checks before
  downloading anything and names the port that is taken;
- about 10 GB free at the install directory (the warning names the free space and the path it checked).

On Debian and Ubuntu it offers to install what is missing: the tools with `apt` (minisign from `universe` on
Ubuntu, enabled when needed) and Docker from Docker's own apt repository (`docker-ce`, `docker-ce-cli`,
`containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin`; the key goes in `/etc/apt/keyrings`). The RHEL
family gets the same with `dnf` (minisign from EPEL). It uses sudo when you are not root, and stops clearly when
sudo is missing. Ubuntu's or Debian's own `docker.io` and `docker-compose-v2` can be older than Compose v2.24:
`install.sh` explains that and how to switch to Docker's packages, but never replaces them itself. On any other
system it prints the manual steps and exits.

It asks **once** for all of that, after printing every command the yes stands for: the package installs,
`software-properties-common` and `add-apt-repository universe` (Ubuntu, only if apt does not know minisign),
`epel-release` and `dnf-plugins-core` (RHEL family), downloading and installing Docker's GPG key (its
fingerprint checked when `gpg` is there) and repository file, `systemctl enable --now docker`, and
`usermod -aG docker` (the `docker` group is root-equivalent: whoever is in it controls the host). Before writing
anything Docker-related it checks that Docker's repository has a release for your system; an existing Docker
source (apt or `docker-ce.repo`, as on an upgrade) is used as it is, never doubled or changed, and if the Docker
setup fails it removes only the files that run added (packages may still be partly installed). The
question is asked on the terminal (also when piped: it reads and writes `/dev/tty`). `--yes` answers yes (the
plan is still printed). With no terminal and no `--yes` it stops and names the flag; it never assumes yes. sudo
that needs a password with no terminal to type it stops it too. The same goes for two more questions:

- **The docker group.** If you may not run `docker`, it offers to add you to the `docker` group (root-equivalent,
  as above). The rest of the same run uses the group through `sg docker`; log out and back in before you run
  `docker` or `dc` yourself (or run `install.sh` with sudo instead).
- **The install directory.** If `/srv/yoda` (or your `--dir`) cannot be created, it offers to create it with sudo
  and give it to you.

**What you trust.** Piping trusts GitHub's TLS for `install.sh` itself. Everything it downloads after that is
signature-checked: `SHA256SUMS` and `SHA256SUMS.minisig` for the release, the signature against the release key
built into the script, the signed trusted comment against the exact release, then the bundle against
`SHA256SUMS`. Any verification error stops it, before anything is unpacked. A download of `install.sh` cut short
runs nothing: the script only starts on its last line.

<details>
<summary>Prefer to verify install.sh itself?</summary>

Download `install.sh` and the checksums of a pinned release from GitHub Releases, check the signature, then run
it. Use the latest release from [the releases page](https://github.com/tantee/yoda/releases); `1.124.1` below is
an example.

```bash
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.124.1/install.sh
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.124.1/SHA256SUMS
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.124.1/SHA256SUMS.minisig
out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
  printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.124.1' &&
  sha256sum --check --ignore-missing SHA256SUMS &&
  sh install.sh --version 1.124.1 --dir /srv/yoda
```

Each command runs only when the one before it passed: `minisign` checks the signature (`out=$(…) &&` keeps its
exit status), `grep` that the signed
trusted comment names this release (`Trusted comment: yoda release 1.124.1`; a different version means you
downloaded the wrong files), and `sha256sum` the checksum of `install.sh`. Nothing runs if any of them fails.
For another release, change the version in the URLs, the `grep` and `--version`. Run this way, `install.sh` uses
the `SHA256SUMS` next to it (checking the signature again, and its own checksum).

</details>

The key after `-P` is the Yoda release key, minisign key id `C73EF0AF404BAE84`. It is also in
[`keys/yoda-release.pub`](../../keys/yoda-release.pub) and built into `install.sh`
([verifying releases](../releasing.md#verifying-releases)).

After its checks, `install.sh` downloads the **signed release bundle** and verifies it as above. An existing
install in `--dir` is upgraded instead ([upgrading](#upgrading)). It then unpacks the bundle (compose files, `deploy.sh`, `.env.example`, the runbook), creates an empty
`.env` (mode `600`) and runs the first deploy. The images come from `ghcr.io/tantee/yoda`, which is public: no
`docker login` is needed (if a pull fails because the packages are not public yet, `install.sh` offers
`docker login ghcr.io`). The deploy runs exactly the images the release was built with: their digests are in the
signed bundle (`bundle.env`), and `deploy.sh` pins them in `release.env`. The deploy fills the
**bootstrap volume** (generated database password, storage keys, master key and setup token), runs the database
migrations, starts everything and prints the setup address.

**Built-in HTTPS proxy.** On by default from release 1.4.0: Caddy listens on ports 80 and 443 of every address
(http redirects to https) and forwards to the portal, which, like core, stays on `127.0.0.1`. From the first start it
answers `https://<server address>` with a certificate from its own **internal CA**, so the setup wizard needs no
SSH tunnel. The browser warns about that certificate until the PC trusts the CA's root certificate: the deploy
copies it (public, no key) to `/srv/yoda/proxy/root.crt`, and anyone can download it from
`https://<server address>/api/proxy/root.crt`. The **public name** staff will open and its certificate are set in
the setup wizard (step 1), not at install time:

- the **internal CA** (the default): staff PCs trust its root once (a Windows Group Policy, a macOS profile,
  `update-ca-certificates` on Linux; Firefox on Linux does not read the system store and needs its own import, or
  the `Certificates` enterprise policy; the steps per system are in [runbook 4b](../operations.md#certificate-modes)).
  Its root is trusted for every site, not only the portal: where the organisation has its own CA, prefer the next one;
- **your organisation's certificate**: upload the certificate (with its chain) and its unencrypted private key.
  Yoda checks that it names the public name, that the key is the certificate's, and that it is valid; the key is
  stored encrypted;
- **Let's Encrypt**: only when the name is reachable from the internet on ports 80 and 443; it needs an email
  address.

Each has a **Test** button, and **Apply** puts it live at once (no restart). When the proxy refuses the new
settings, or the new certificate does not answer, Yoda goes back to the previous ones by itself; the server
address keeps its internal certificate whatever happens, so the wizard and `/recovery` stay reachable there.
The trusted proxy hops (2) are set by the deploy. Keep one encrypted, offline copy of the proxy's certificate
volume with the recovery kit, as the runbook says.

**Your own reverse proxy instead.** `--no-proxy` writes `YODA_PROXY_ENABLED=false` into `.env`: nothing listens on
80 or 443, and the portal stays on `127.0.0.1:3000` for your reverse proxy (set `YODA_TRUSTED_PROXY_HOPS=2`). The
wizard then runs through it, or through an SSH tunnel (`ssh -L 3000:127.0.0.1:3000 <host>`, then open
`http://127.0.0.1:3000/setup`). `install.sh` no longer takes `--domain`, `--cert-mode`, `--cert`, `--key` or
`--acme-email` (it says to use the wizard), and `--with-proxy` is accepted but changes nothing. Give your proxy a read
timeout of at least 60 seconds (nginx's default `proxy_read_timeout 60s` is enough): ถาม AI on a task answers within
the request, in up to about 50 seconds (since 1.64.0).

Options: `--version`, `--dir`, `--yes`, `--base-url` (another file server), `--image-prefix` (another registry
path), `--no-login`. **Internal mirror:** a host that cannot reach GitHub installs from a copy inside the network with
`--base-url 'https://files.example.org/yoda/releases/{version}/' --image-prefix registry.example.org/group/yoda`
(the mirror's `install.sh` installs its own release; with the repository's copy, which names none, add
`--version 1.124.1`: a mirror has no "latest")
(a registry mirror of the images; `install.sh` asks for a `docker login` to it), see
[releasing, internal mirror](../releasing.md#internal-mirror). Nothing is required in `.env` for a standard install. To use an external Postgres or S3, or to fix settings from outside the
UI, see the runbook ([section 4, "Advanced"](../operations.md#4-first-install)).

## 2. The setup wizard

Open the address `install.sh` printed, `https://<server address>/setup` (for example `https://192.0.2.10/setup`),
from a PC on the network. The browser warns that the certificate is not trusted: that is the server's own internal
CA, expected on a new install. Continue past the warning, or first download and trust the root certificate
(`https://<server address>/api/proxy/root.crt`). The wizard is in Thai by default; switch to English at the top
right.

**Setup token.** Paste the token printed on the host:

```bash
dc exec core yoda-admin setup-token
```

It is valid for 24 hours, single use, and also appears in `dc logs core`. The page allows five wrong tries per 15
minutes.

![Enter the setup token](../images/setup-token.webp)

**Step 1 · Organisation.** The organisation name (Thai, optional English), a line under the menu, the default
language, and **Network / HTTPS**: the server address (with the root certificate to download and how to trust it),
the **public name** staff will open (optional; empty means the server address), and its certificate (internal CA,
your organisation's certificate, or Let's Encrypt), with a **Test** button. **Next** applies a changed name or
certificate first. The **public URL** follows the name (`https://portal.example.org`, or the server address while
there is none): it is used in links, emails and the Keycloak redirect.

![Organisation and Network/HTTPS](../images/setup-organisation-https.webp)

**Step 2 · Break-glass admin.** A local account for `/recovery`, used only when Keycloak sign-in fails. Choose a
username and a strong password (14+ characters), scan the QR code with an authenticator app and enter its code
(the authenticator is optional only when both the public URL and the address in your browser are `localhost`).

![Create the break-glass admin (QR code and key hidden in this screenshot)](../images/setup-admin.webp)

**Step 3 · System check.** Checks the database, the pgvector extension, the file storage bucket and the job queue.
The storage and database values are set on the host and shown read-only.

![System check](../images/setup-check.webp)

Below the results, the **Built-in HTTPS proxy** card says whether Yoda's own proxy is on, and if so its address,
certificate mode and the certificate it presents (issuer, names, valid until). Off means `YODA_PROXY_ENABLED=false`:
your own reverse proxy provides HTTPS. The name and certificate are changed on step 1, and after setup in
**System settings → Network / HTTPS**.

![The built-in proxy card](../images/setup-proxy.webp)

**Step 4 · Sign-in (Keycloak).** Two choices, side by side:

- **Existing Keycloak** (your organisation's): the issuer URL, client ID, optional internal JWKS URL and the staff
  group. Copy the redirect URIs and web origin shown into the Keycloak client, then **Test connection**: the wizard
  checks discovery, the keys and the client before it lets you on.

  **Required if this Keycloak sends an `employee_id` claim** (the staff directory links records by it): in the
  realm's **User profile**, the `employee_id` attribute must be **view only for users and never editable by them**
  (edit: admin only). **Unmanaged attributes** must also be *Disabled* or administrators only, never *Enabled*.
  Otherwise someone could type another person's employee ID and be linked to their staff record. Yoda cannot
  check or enforce this on a Keycloak it does not run ([runbook, section 2](../operations.md#2-keycloak)).

  ![Connect Keycloak](../images/setup-signin.webp)

- **Built-in Keycloak** (only on an install made with `--with-keycloak`; greyed out otherwise): keep the staff
  group (`/yoda-staff`; every new account joins it, so everyone can use Yoda) and press **Use the built-in
  Keycloak**. Yoda configures its realm from the public URL and checks it. Then create the **first administrator**
  right there: username, optional name and email, and a password (12 characters or more, not the username or
  email). That account is created in Keycloak and becomes Yoda's first administrator, so step 10 only asks you to
  finish.

  ![Built-in or existing Keycloak](../design/screenshots/keycloak-setup-choice-desktop.png)

  ![The first administrator in the built-in Keycloak](../design/screenshots/keycloak-setup-admin-desktop.png)

**Steps 5–8 (optional).** Email (SMTP), LINE, Telegram, then GitLab, AI and backups. Each has a test button and can
be skipped and set later in **System settings**.

**Step 9 · Recovery kit.** Download the kit: one text file, `yoda-recovery-kit-<install id>.txt`, with the master
key, the break-glass username and its ten recovery codes, the bootstrap values (database password, storage keys) and
how to use them. **It is shown once.** Print it or put it in the organisation's password vault, off this server and
apart from the backups: anyone with the kit and a database backup can read every secret. Setup continues only once
you confirm you stored it.

![Download the recovery kit](../images/setup-kit.webp)

**Step 10 · Claim admin.** Sign in through Keycloak with your own account; you become the first administrator.
The wizard checks the whole sign-in round trip and that you are in the staff group. With the built-in Keycloak the
first administrator already exists (step 4). **Finish setup** closes the wizard for good.

![Sign in to become the first administrator](../images/setup-claim.webp)

With `--no-proxy`, through an SSH tunnel the wizard sees `http://127.0.0.1:3000` as the public URL: enter the real one in step 1, and
do the claim on the public URL (`dc exec core yoda-admin setup-token --new` gives a new token there; finished steps
are kept). See the [runbook, section 4](../operations.md#4-first-install).

## 3. After setup

- [ ] Set the AI budgets (**System settings → AI**, and each project's **AI budget** tab).
- [ ] Connect GitLab and its webhooks, and set up runners: **Runners → Add runner** gives the one command to run on
      each machine ([install a runner](#install-a-runner), [admin guide](admin.md#runners)).
- [ ] Turn on the notification channels you configured.
- [ ] Copy the `backups` volume off the host on a schedule, and try a restore
      ([runbook, section 6](../operations.md#6-backups-and-restore)).
- [ ] Alert on the `core`, `portal` and `backup` containers turning unhealthy.
- [ ] Built-in proxy: put the internal CA's root certificate on the staff PCs (or switch the public name to your
      organisation's certificate in **System settings → Network / HTTPS**).

## Install a runner

A runner works AI coding tasks on a staff machine or a server (macOS or Linux; on Windows inside WSL). In the
portal, **Runners → Add runner** (or **Pair a machine…** on an existing runner) shows a one-time code and the command;
run it on the machine as the user the runner should work as (not root):

```sh
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh -s -- --pair https://yoda.example.org ABCD-2345
```

`install-runner.sh`:

1. checks for Node.js 22 or later, git and the coding agent's CLI (`--executor claude`, the default, `codex` or `opencode`), and
   asks before installing what is missing: git with the package manager (sudo), Node.js from nodejs.org into
   `~/.local/lib/yoda-runner/node` (no sudo, checksum checked), the agent CLI with npm into `~/.local` (no sudo);
2. downloads `SHA256SUMS`, its signature and `yoda-runner-<version>.mjs` from the release, checks the signature with
   the release key (the same key as `install.sh`; Node does the check, minisign is not needed), that it was signed
   for this release, and the file's checksum: anything wrong installs nothing;
3. installs `yoda-runner` in `~/.local/bin` (or, asked first, links it into `/usr/local/bin` with sudo);
4. pairs (`yoda-runner pair <url> <code>`): the machine gets its runner token from core, stores it in
   `~/.config/yoda-runner/config.json` (0600) and never prints it. Setup then asks for the agent, the repositories
   (picked from those linked to your projects: an existing clone, or cloned into the work directory) and the tasks at
   once;
5. tests the tool tags in the sandbox container and turns on what runs there (1.99.0, [Tool tags](#tool-tags-199);
   the first time it may download about 1 GB per image), printing what it found;
6. offers the background service: `yoda-runner service install` (systemd `--user` on Linux, launchd on macOS;
   `service status`, `logs -f`, `stop`, `start`, `uninstall`).

Then sign the agent in once (`claude`; Codex in the runner's own Codex home:
`CODEX_HOME=~/.config/yoda-runner/codex-home codex login`; OpenCode: `opencode auth login` or a provider key such as
`ANTHROPIC_API_KEY` in the service's environment) and run `yoda-runner doctor`: it checks the config, each
instance's token and clock, the agent CLI and its login, and git access to each repository.

OpenCode sign-in is detected with `opencode auth list --format json` on v2.x (any provider with a non-empty
`connections` list; doctor keeps only a boolean, never a credential value or account label), or from the text
`opencode auth list` (1.2.x `N credentials`, or v2.x rows ending in `stored`). The runner and installer pin
**opencode 2.6.7** (`@opencode/cli`), the version the gate was checked against; OpenCode 1.x (`opencode-ai`, checked with
1.2.26) still works. Doctor names the tested version when another 1.x or 2.x is installed, which needs no action while
runs work; any other major is a failed check and the runner does not start it. To move from 1.x to the pinned version:

```sh
npm uninstall -g --prefix ~/.local opencode-ai      # both own the `opencode` command; npm refuses 2.x beside it
npm install -g --prefix ~/.local @opencode/cli@2.6.7
```

OpenCode 2.x imports the 1.x sign-in on its first start. Use it with runner 1.117.19 or later only: an earlier runner can
join your own OpenCode background service, whose commands Yoda's gate does not see
([details](../design/coding-agents-parity.md#5-opencode-2x-and-1x-111719)).

To switch the coding agent later, `yoda-runner agent` shows the current agent and each agent's CLI and sign-in
status, then asks which to use; `yoda-runner agent codex|opencode|claude` switches directly. It prints the pinned
install command when the CLI is missing (offering the npm install only on a terminal), prints the exact sign-in
step, restarts an installed background service and runs `doctor`. `yoda-runner tui` opens the same status and
actions as a terminal menu (bare `yoda-runner` on a terminal too). Rerunning setup or `pair` on a configured runner
also offers to change the agent; the installer's upgrade-only path still asks nothing. Without a code,
`… | sh` runs `yoda-runner setup`, which asks for the Yoda address and a code (or a token). Options: `--yes` (ask
nothing), `--setup` (run setup again on a configured runner), `--no-setup`, `--no-service`, `--no-tool TAG` (never
turn on that tool tag; repeatable), `--check` (report what is missing only), `--version`, `--base-url` (an internal
mirror's release directory). One runner can work for several
Yoda instances: `yoda-runner instance add` (pairs another), `instance list`, `instance remove <name>`.

### Server operations over SSH (1.114.0)

An infra runner reaches servers over SSH for Yoda's server operations ([runbook, section
8l](../operations.md#8l-server-operations-over-ssh-11010)). It runs on a Linux machine or VM in the servers' network,
as **its own OS user**: its sealing key opens the site's server credentials. The installer sets that up:

- An admin makes the code (**Runners → Add runner**): an **Infra** runner with **Server operations over SSH**, or a
  task runner with **Also server operations over SSH on this machine**, and optionally the site.
- **Use an admin account that runs no AI agent** for this part, and for later upgrades of the infra runner. Its sealing key
  opens your servers, and the installer uses `sudo`. Since 1.124.0 root reads no file that your account could change, but
  an agent that works as you could still put a false `sudo` in your `PATH` or `~/.profile` and wait for your password. An
  infra runner is best on a machine of its own, or set up from another account than the task runner's.
  `sudo yoda-runner-infra update` uses only root's files.
- Run the one-liner as that user. With a code that allows it, the installer asks whether to set up server operations
  here (and, when the code allows it, whether the runner also applies infra changes; and whether it works tasks as
  you); `--abilities` answers instead (`tasks`, `infra-ssh`, `infra-apply`). With a task runner's code `--yes` alone
  never adds it; with an infra runner's code it does.
- As root it downloads Node.js and the runner again and checks them (nodejs.org's checksum, the release's signature
  and checksum), installs them in `/opt/yoda-runner`, then creates the user `yoda-infra` (`--infra-user` for another
  name: never root or you, and an existing one must be a system account with no login shell), pairs as that user and installs the system service `yoda-runner-infra` (sudo). The runner's
  sealing key is made first and confirmed by the code: no fingerprint to type. It joins the code's site, or a new
  site named after its network (rename it under **Infrastructure → คลังกุญแจเซิร์ฟเวอร์**). The installer prints the
  fingerprint; comparing it with the vault page is optional.
- `sudo systemctl status yoda-runner-infra` and `sudo journalctl -u yoda-runner-infra` show it; `sudo yoda-runner-infra` on a terminal is its menu.
  It updates itself (since 1.124.0, [Upgrade a runner](#upgrade-a-runner)). On macOS or WSL the installer refuses the infra part before it creates
  the user or the service, and `yoda-runner pair` refuses an infra runner's code there.

### Tool tags (1.99)

Some agent tasks need a tool on the runner machine, named by a *tool tag* in the runner config (`agentTools`): a UI
mockup needs `browser`, a Word, PowerPoint, Excel or PDF file needs `office`, data analysis needs `python`. A task
waits in the queue until an online runner has every tag it needs, and its card says which tag is missing and what to
run. Since 1.99.0 the runner finds the tags itself, but it turns on by itself **only tags whose commands run in the
sandbox container**: Docker or Podman, no network, only the task's folder (read-only, except `out/`), the checks'
CPU, memory and time limits, the runner's user, and the task's `.env` files masked. The agent runs them as
`yoda-check run python3 …`; nothing of them runs on this machine.

| Tag | Turned on by itself when | In the sandbox |
| --- | --- | --- |
| `browser` | Docker or Podman runs the mockup image (`mockupImage`, pinned by digest) the way the renderer does: Chromium headless writing a page into the mounted folder as the runner's user. Rootless Docker and rootless Podman work; on Linux, amd64 and arm64. | the renderer |
| `python` | Docker or Podman runs `python3 --version` in the tag's image (`toolImages.python`, default the pinned `python:3.12-bookworm`: the standard library only, no pandas) | `yoda-check run python3 …` |
| `node` | the same with `node` (`toolImages.node`, default the pinned `node:22-bookworm`) | `yoda-check run node …` |
| `office` | Docker or Podman runs the release's office image (since 1.99.3: LibreOffice headless, pandoc and Thai fonts, pinned by digest, about 300 MB; or your own, `toolImages.office`) and, in it, pandoc turns a Thai markdown file into a docx and LibreOffice turns that into a PDF with a Thai font | `yoda-check run soffice …`, `pandoc …` |
| `db-readonly` | never by itself: a read-only database client and its credentials are set by hand | |

**A python3, node, soffice or pandoc on this machine is never turned on by itself.** Detection says it found one and
how to turn it on by hand:

```sh
yoda-runner tools enable python --host   # python3 on THIS machine, as you, unsandboxed
```

That writes `"python": ["Bash(python3:*)"]` (or `"node": ["Bash(node:*)"]`). **It lets an agent task that needs the
tag run any Python or Node on this machine as you: your files, your network, your credentials.** The runner applies
such host commands only to tasks that may run commands (the project's *agent commands*, `agentExec`), so a project
without it never gets them. Prefer Docker or Podman.

**`office` has no `--host`** (since 1.99.1): `soffice --convert-to` with any extension and `--outdir` anywhere writes
any file this user may write (a shell profile, an autostart entry), which is code execution on the machine, and pandoc
runs Lua filters. Office runs only in the sandbox container.

**The office image** (since 1.99.3) is built by each Yoda release from `ops/office` for amd64 and arm64:
Debian, LibreOffice without its GUI, pandoc, and Thai fonts (the tlwg fonts and Noto Sans/Serif Thai). Documents that
name TH Sarabun New or TH SarabunPSK get Laksaman, which has the same metrics; Angsana New, Cordia New and Browallia
New get Kinnari, Loma and Garuda; Calibri, Cambria, Arial and Times New Roman get their metric-compatible free fonts.
The runner names the image by digest, and each release builds it again with Debian's current security updates, so
runners download a new one (about 300 MB) with each runner upgrade; `docker image prune` removes the old ones.
LibreOffice in it never runs a document's macros and never updates links to other files, and the image is not root
by default and has no setuid programs. An owner's own image named by tag (not `@sha256:`) gets a warning, since a
later pull could change it. **Run the runner as a normal user.** A runner that runs as root on a rootful Docker or
Podman runs its sandbox containers as the host's root (all capabilities dropped, no new privileges), so an escape from
a container would land as root; `yoda-runner tools` warns about it. Rootless Docker or Podman avoids it too.
`yoda-runner tools detect` downloads it and converts for real; `yoda-runner tools` and the upgrade only look. An
image of your own (`"toolImages": { "office": "<image>" }`) must have `soffice`, `pandoc` and a Thai font:
detection runs the same conversion in it.

Sandboxed tags are reported to Yoda only by a runner whose agent runs with the runner's settings (`agentSettings`
`"isolated"`, the default, for Claude Code; always for Codex and OpenCode): the runner adds its own hook that refuses a command line that names `yoda-check`
unless it is one plain `yoda-check run <command> <args…>` (no `;`, `&&`, `|`, redirects, `$(…)` or backquotes), on top
of the `Bash(yoda-check run:*)` rule (Claude Code applies it; for Codex and OpenCode the runner's gate does). A runner
with `agentSettings` `"user"` lists the tags under `yoda-runner tools` but does not take tasks that need them. What a sandboxed command writes to `out/` is
capped at `toolOutputMaxMb` (default 1024 MB) per task: past it the command is stopped and `out/` emptied.

A tag set by hand in `config.json` is never removed or changed. A tag the runner turned on itself is turned off again
when the machine no longer can (Docker uninstalled), unless its rules were changed in any way (narrowed too), which
makes it hand-set. **Deleting a tag the runner turned on is an opt-out**: it goes to `agentToolsOff` and stays off
(also `yoda-runner tools disable <tag>` and `--no-tool <tag>`).

```sh
yoda-runner tools                    # each tag: enabled (sandbox, host, auto, by hand, off) and detected; only looks
yoda-runner tools detect             # test them in the sandbox and turn on what works (downloads about 1 GB per image the first time)
yoda-runner tools disable browser    # turn it off and keep detection away from it (also --no-tool browser)
yoda-runner tools enable browser     # test it now and turn it on if it works
yoda-runner service restart          # the runner reads its tags when it starts
```

`yoda-runner tools` and the upgrade only look (`tools detect --quick`): the engine answers and the image is already on
this machine. They download nothing and run no container; what they cannot tell is left as it is. Setup and
`yoda-runner tools detect` run the real probes. When a background service is installed, detection looks with the PATH
the service runs with (`yoda-runner service install` records it).

A Linux server with rootless Podman or rootless Docker needs the `cpu`, `memory` and `pids` cgroup controllers
delegated to the runner's user (cgroup v2; systemd delegates them to user sessions on current distributions), or the
probe fails with a cgroup error and says so. When the config names no engine (`verifySandbox`) and only Podman works,
detection sets `"verifySandbox": "podman"` (the checks use it too). With rootless Docker the containers run as the
container's root, which is the runner's user on the host (no `--user`: rootless Docker maps it that way), still
without capabilities or new privileges.

### A runner that changes code (1.27.0)

A runner takes agent tasks that change code (the *Write tests* preset) only with `"agentWrite": true` in its config
and the *Agent tasks that change code* capability in the portal, and only from projects where its owner is a DEV or
PM. **Before you turn it on, protect the branches on the code host.** In GitLab (protected branches, and a push rule
or the runner account's role) or GitHub (branch protection or rulesets): the default branch and release branches
accept pushes and merges from maintainers only, and the account the runner pushes with may push `yoda/*` branches
only. Yoda's own checks cover what the runner pushes: only the task's `yoda/agent-…` branch, with an explicit git dir
and no hooks, so nothing the agent writes in the worktree runs in the runner's git. But a task that runs commands
(tests) runs code the agent wrote, on this machine and as this user; the runner removes the SSH agent, askpass
programs, credential helpers and code-host tokens from the agent's environment, yet such code could still reach git
credentials the machine keeps elsewhere. The code host's protection is what stops a push to any other branch. Use
a runner account with the least access it needs, ideally a machine of its own. Since 1.27.1 the runner's own clone,
fetch and push ignore the repository's git config and use the git config it read when it started, so restart the
runner (`yoda-runner service stop` and `start`) after changing its git setup, such as a credential helper or a proxy.

### Upgrade a runner

Upgrades happen in place, and the config is kept. On the machine, as the runner's user, run `yoda-runner upgrade`
(the latest release; `--version X.Y.Z` for another one), or the install one-liner again without `--pair`:

```sh
yoda-runner upgrade
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh
```

When `~/.config/yoda-runner/config.json` already has an instance, the installer treats the run as an upgrade. It
checks the new version's signature and checksum, and checks that it starts with the machine's Node.js. Only then
does it replace the old version, so a failed check leaves the old one in place. It does not run setup or pairing,
and asks nothing: not about the service, not about the agent CLI. From 1.99.0 it looks at the tool tags again
(`yoda-runner tools detect --quick`, honouring `--no-tool`: it downloads nothing and runs no container) before it
restarts the background service, if one is installed. At the end it prints `upgraded yoda-runner X → Y`, the instances it serves and a short `yoda-runner
doctor`. To run setup or pairing again on purpose, pass `--setup` or `--pair <url> <code>`. `yoda-runner upgrade`
runs the same path: it checks the release's `install-runner.sh` against the signed `SHA256SUMS`, then runs it with
`--upgrade`. A runner installed from an internal mirror (`--base-url`) upgrades from that mirror. It needs `--version`,
unless the mirror has a `LATEST` file (below).

**Automatic updates (since 1.117.16, on by default).** The background service does this by itself. It looks for a new
release a few minutes after it starts and then about every 6 hours. When there is one, it waits until no task runs, takes
no new task, runs the same checked upgrade and restarts (about half a minute). A running task is never interrupted, and
when an update fails the runner keeps working with the version it has and tries again at the next check. A runner older
than 1.117.16 needs one last `yoda-runner upgrade` by hand.

```sh
yoda-runner auto-update            # on or off, and the last check (also in yoda-runner doctor)
yoda-runner auto-update off        # upgrade by hand only; on turns it back on (no restart needed)
yoda-runner service logs           # lines with "auto-update:" say what it did, or why not
```

In the config these are `"autoUpdate": false` and `"autoUpdateHours": 12` (1 to 168); `YODA_RUNNER_AUTO_UPDATE=0` in the
service's environment turns it off too, whatever the config says. It works only in the background service of a runner that
`install-runner.sh` installed. The runner image is updated with its deploy, a checkout by its owner, and `yoda-runner
start` in a terminal or under another supervisor by hand. The separate SSH infra runner (`yoda-runner-infra`) has
its own updater, below.

**The infra runner (since 1.124.0).** Its version is its own, so `yoda-runner upgrade` compares both runners of the machine
with the latest release and upgrades each one that is behind, also when the task runner is already the latest. On a terminal
sudo asks for its password, so on a machine with an infra runner run it from an admin account that runs no AI agent. Where the
task runner's own account runs agents, upgrade the infra runner from the admin account instead: `sudo yoda-runner-infra update`.
It ends with one line per runner (old and new version, or *NOT upgraded* and the command to run)
and exits with an error when one was left behind.

It also updates itself. New installs from 1.124.0 on have this on. **An infra runner installed before 1.124.0 needs the
installer once, by hand,** on that machine, from an admin account that runs no AI agent (it asks for sudo), when no server operation runs, because the
service restarts (it waits up to an hour for a running SSH operation):

```sh
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh
```

That run upgrades it, adds the update timer and asks whether to turn it on (`--infra-auto-update on` or `off` answers;
without a terminal it stays off). For this one run do not use
`yoda-runner upgrade`: the one of a runner before 1.124.0 still writes the installer to a temporary folder, where another program
of your account can change it before it runs, and passes on the release address saved in your own files. A download that fails
changes nothing.

The infra runner keeps its own release address, in root's files. A `--base-url` you type changes it (you are asked first);
the one saved for your task runner is not used for it, because any program of yours can change that file. The infra part
also refuses `YODA_VERSION`, `YODA_LATEST_URL` and `YODA_TTY` from the environment, and an older release unless you type `--version`. Afterwards:

```sh
sudo yoda-runner-infra auto-update        # on or off, and the last check (also in its menu and doctor)
sudo yoda-runner-infra auto-update off    # update by hand only; on turns it back on
sudo yoda-runner-infra update             # check and install now
```

It waits for a running server operation, never interrupts one, and puts the old version back when the new one does not reach
Yoda ([runbook, section 8l](../operations.md#8l-server-operations-over-ssh-11010)). To remove an infra runner with its
services, timer and program: `install-runner.sh --remove-infra` (its user and home with the sealing key stay; it prints how
to remove them), then revoke it on the Runners page.

**Linked repositories (since 1.117.20, on by default).** A repository linked to one of the runner's projects needs no
setup on the machine: the background service finds it within about 5 minutes, adds it to `repos` in the config and
starts taking its tasks. It clones the repository into its work directory at the first task, so git on the machine must
be able to read (and, for code tasks, push to) that host; `yoda-runner doctor` checks every repository. The list is the
one `yoda-runner setup` offers: the active, AI-enabled projects the runner's owner sees, which for an admin is all of
them. Setup is still the way to use a clone you already have (or set `clonePath` in the config by hand and restart the
service); entries you wrote are never changed.

To keep a repository out, list it and restart the service. Deleting it from `repos` alone, or leaving it out in setup,
is not enough: it is added again while it is linked.

```json
"autoReposOff": ["gitlab.example.org/group/huge"]
```

`"autoRepos": false`, or `YODA_RUNNER_AUTO_REPOS=0` in the service's environment, turns this off: the runner then works only
the repositories you add with `yoda-runner setup`. Turning it off removes nothing that was added before.

A runner installed from a mirror looks only at that mirror, for a text file `LATEST` that holds the version, beside the
version folders: for `--base-url https://mirror.example.org/yoda/{version}/` it is
`https://mirror.example.org/yoda/LATEST`. Without that file each check fails with a line in the log and nothing changes.

The portal's **Runners** page marks a runner older than Yoda with **Update available** and shows the command.
Runners before 1.23.0 report no version, so a runner seen without one is marked too.

## Recovery

**Locked out of Keycloak** (wrong issuer or client, Keycloak down, no admin left): open
`https://portal.example.org/recovery` (with the built-in proxy, `https://<server address>/recovery` always answers
too, whatever the public name's certificate does) and sign in with the break-glass account (password plus an authenticator code,
or **Use a recovery code instead**, from the kit). Every sign-in notifies all admins.

![Break-glass sign-in](../images/recovery-signin.webp)

The recovery page shows the install state and lets you:

- **Sign-in (Keycloak)**: stage a new issuer, client or JWKS URL, test a real sign-in with it, then apply it. The
  previous values can be restored for 7 days.
- **Portal admins**: grant admin to a username (a username that has never signed in gets it at the first sign-in),
  or revoke it.
- **Break-glass account**: change the password, enrol a new authenticator, make new recovery codes.

![The recovery page: install state, sign-in, admins and the break-glass account](../images/recovery-status.webp)

Lost the break-glass password or authenticator: `dc exec core yoda-admin reset-break-glass` prints a temporary
password; the next sign-in sets a new password and authenticator. If the master key is wrong or missing, core starts
in recovery mode and `/recovery` offers a status-only view until the key is back
([runbook, section 11](../operations.md#11-troubleshooting)).

## yoda-admin commands

Run them on the host as `dc exec core yoda-admin <command>`. Redirect commands that print a recovery kit to a
private file: `(umask 077; dc exec -T core yoda-admin recovery-kit > yoda-recovery-kit.txt)`.

| Command | What it does |
| --- | --- |
| `setup-token [--new]` | Prints the setup token (a new one with `--new`) while setup is not finished |
| `status` | Setup state, master key, break-glass account and sign-in state |
| `create-break-glass [--username <u>]` | Creates the break-glass account on an install set up without the wizard; prints a temporary password once |
| `reset-break-glass [--username <u>]` | New temporary break-glass password; the authenticator is enrolled again after sign-in |
| `recovery-kit` | A new recovery kit on standard output; makes new recovery codes (the old ones stop working) |
| `rotate-master-key [--dry-run]` | New master key; the new recovery kit goes to standard output. Then `rotate-master-key --finish` once every core runs on it |
| `reset-master-key --yes` | The master key is lost for good: drops the secrets it cannot open, so they can be entered again |
| `recovery on` / `recovery off` | Forces maintenance mode: the portal shows only `/recovery` |

Rotation and lost keys in detail: [runbook, section 10](../operations.md#10-rotating-secrets).

## Upgrading

1. Read `CHANGELOG.md` for the release. The upgrade never changes `.env`. Add any new variable yourself (most new
   options are System settings now).
2. Take a backup: `dc run --rm backup --now`.
3. On the host, as the deploy user, run the install one-liner with the install's directory. It finds the install
   there and upgrades it to the latest release (add `--version 1.124.1` to pin one):

   ```bash
   curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh |
     sh -s -- --dir /srv/yoda
   ```

   It works like an install. It downloads `SHA256SUMS` and checks it against the release key built into the
   script, checks that the trusted comment names that exact release, and checks the bundle against `SHA256SUMS`.
   Nothing changes if any check fails. It then:

   - refuses an older release than the one installed (a downgrade) unless you pass `--force`. The same release
     again unpacks its files again, which repairs an install whose files were changed;
   - copies every file the new bundle replaces, plus `release.env` and `bundle.env`, to
     `/srv/yoda/.upgrade-backup/<old version>-<UTC time>/` (readable only by you);
   - unpacks the new compose files, `ops/deploy/deploy.sh`, `ops/install/install.sh`, the Caddyfile and the
     runbook files over the install. `.env`, `proxy/` (certificates and `root.crt`) and the Docker volumes are
     kept as they are;
   - runs the **new** release's `deploy.sh`. It pulls the images and pins them by the digests in the signed
     bundle, updates the bootstrap volume, and runs the migrations (a failed migration stops before anything is
     replaced). Then it starts the new containers and waits until the portal answers.

   An install that ran without the built-in HTTPS proxy gets it when ports 80 and 443 are free, and the output
   says so with `https://<server address>`. To keep your own reverse proxy, put `YODA_PROXY_ENABLED=false` in
   `.env` **before** upgrading. `--no-proxy` and the port options are for a new install only.
4. Check the portal, and the output's `deploy: <version> ready`.

This is the way to upgrade from every release, including 1.2.0 and 1.3.0. Before 1.4.1, the upgrade command
`cd /srv/yoda && YODA_VERSION=<version> sh ops/deploy/deploy.sh` ran the **old** `deploy.sh` and compose files
and replaced only the images, so the new release's files never arrived. From 1.4.1 on, that command hands over to
the upgrade above by itself when the version differs from the installed files. An internal mirror passes
`--base-url` (or `YODA_RELEASE_BASE_URL`) as at install.

**Rolling back.** The output names the backup and the command that puts it back, for example:

```bash
cd /srv/yoda && cp -Rp .upgrade-backup/1.3.0-20261130T101500Z/. . && YODA_VERSION=1.3.0 sh ops/deploy/deploy.sh
```

Migrations only move forward. If the older release does not start on the migrated database, restore the backup
from step 2 ([runbook, section 6](../operations.md#6-backups-and-restore)).

**From an env-based install** (one with a full `.env`, from before the setup wizard): upgrade the same way.
The `init` step copies the database password, storage keys and master key from `.env` into the bootstrap volume; core
imports the other values into System settings and marks setup done. Those values show **Set by environment** until
you delete their lines from `.env`. Then create the break-glass account, which such an install does not have yet:

```bash
dc exec core yoda-admin create-break-glass       # prints a temporary password once
# sign in at /recovery, set a new password, enrol the authenticator
(umask 077; dc exec -T core yoda-admin recovery-kit > yoda-recovery-kit.txt)   # store it off the host
```

Full upgrade and rollback notes: [runbook, section 5](../operations.md#5-upgrade-and-rollback).

## For maintainers

Releases are cut by pushing a `v<version>` tag; `.github/workflows/release.yml` builds the images, signs the
bundle and publishes the GitHub Release. The signing key, the repository secrets, the package visibility and the
release checklist are in [Releasing Yoda](../releasing.md).
