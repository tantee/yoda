<div align="center">

<img src="docs/images/logo.svg" width="88" height="88" alt="Yoda logo">

# Yoda

**The AI work portal for an IT department: AI drafts every step, people review, decide and approve.**

[![CI](https://img.shields.io/github/actions/workflow/status/tantee/yoda/ci.yml?branch=main&label=CI)](https://github.com/tantee/yoda/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.117.37-1F5FBF)](CHANGELOG.md)
[![UI: ไทย | English](https://img.shields.io/badge/UI-%E0%B9%84%E0%B8%97%E0%B8%A2%20%7C%20English-1F5FBF)](docs/README.md)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-1F5FBF)](LICENSE)

<img src="docs/images/staff-todo-en.webp" width="860" alt="The Yoda to-do page: decisions waiting for you and tasks to confirm, by priority">

</div>

## What Yoda does

Requests arrive through a chat with an AI secretary and move through steps: intake, analysis, design,
development, testing and close. At every step AI writes the first draft, and a person corrects and approves it.

| | |
| --- | --- |
| <img src="docs/images/staff-chat.webp" width="400" alt="Chat with the AI secretary"> | **Chat with an AI secretary.** Staff and requesters ask for work in plain language. The secretary opens requests, records project facts and answers "where is my request?". |
| <img src="docs/images/staff-task-ai-draft.webp" width="400" alt="An AI-drafted requirements task"> | **AI drafts, people approve.** Requirements, designs, test cases and code (as GitLab merge requests, through runners) start as AI drafts, with their gaps flagged. |
| <img src="docs/images/staff-discussion.webp" width="400" alt="A discussion with an AI brief and votes"> | **Decisions stay with people.** Anything the AI should not decide becomes a discussion with an AI brief, options and votes, ready for a meeting agenda. |
| <img src="docs/images/staff-status.webp" width="400" alt="Overall status of every project"> | **One view of everything.** To-do, project status, AI spend against budget, and notifications in the portal, by email, LINE or Telegram. |

Each project also keeps an **infrastructure inventory**: the machines, databases, services and certificates it runs
on, imported from compose files and code hosts or collected read-only from Proxmox and the infra-control-panel by an
infra runner, with drift and expiry warnings, and read by the AI without secrets or patient-data locations
([runbook, section 8b](docs/operations.md#8b-infrastructure-assets-1280)).

Requesters outside IT get a simpler portal: their own requests, questions to answer and deliveries to accept.

## Quick start

**Production.** On a Linux host, as the user that will run Yoda:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh
```

It installs the latest release into `/srv/yoda` and starts it behind the built-in HTTPS proxy (Caddy), which
listens on ports 80 and 443. At the end it prints the setup wizard's address, `https://<server IP>/setup`, and the
command that shows the setup token. Open it from any PC on the network: no SSH tunnel. The browser warns about the
certificate at first, because it comes from the server's own certificate authority; the wizard explains the
warning and how to download and trust the root certificate. In the wizard you then set the public name staff will
use (such as `portal.example.org`) and its certificate: the internal CA, your organisation's certificate, or
Let's Encrypt. You can change them later in Admin > System settings > Network/HTTPS.

Options go after `sh -s --`, for example a pinned release, or `--no-proxy` when your own reverse proxy gives Yoda
its HTTPS:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh |
  sh -s -- --version 1.117.37 --dir /srv/yoda
```

No Keycloak yet? `--with-keycloak` adds a built-in one, so Yoda signs people in on its own at
`https://<public name>/auth`; the wizard then creates the first administrator in it
([runbook, section 4c](docs/operations.md#4c-built-in-keycloak)):

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --with-keycloak
```

Ports 80 and 443 must be free on the host (the installer checks), and reachable from the staff PCs: with ufw,
`sudo ufw allow 80,443/tcp`.

**Requirements.** The installer checks them first, names whatever is missing or too old, and on Debian, Ubuntu
and the RHEL family offers to install it (with sudo; it prints every command first, then asks once on the
terminal, or `--yes` answers yes):

- Docker Engine 24+ with the Compose plugin v2.24+ (from Docker's own repository), and a user who may run
  `docker` (the installer offers to add you to the `docker` group);
- `curl`, `tar`, `sha256sum` (or `shasum`) and `minisign`;
- about 10 GB free for the database, files and backups.

**What you trust.** Piping trusts GitHub's TLS for `install.sh` itself. Everything it downloads after that is
signature-checked: `SHA256SUMS` against the Yoda release key built into the script (minisign key id
`C73EF0AF404BAE84`), its trusted comment against the exact release, and the bundle against `SHA256SUMS`. Any
mismatch stops it before anything is unpacked.

<details>
<summary>Prefer to verify install.sh itself?</summary>

Download `install.sh` with the release's checksums, check the signature, then run it:

```bash
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.37/install.sh
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.37/SHA256SUMS
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.37/SHA256SUMS.minisig
out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
  printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.117.37' &&
  sha256sum --check --ignore-missing SHA256SUMS &&
  sh install.sh --version 1.117.37 --dir /srv/yoda
```

Each command runs only when the one before it passed: `minisign` checks the signature (`out=$(…) &&` keeps its
exit status), `grep` that the signed trusted comment names this release (`Trusted comment: yoda release 1.117.37`;
a different version means you downloaded the wrong files), and `sha256sum` the checksum of `install.sh`. Nothing
runs if any of them fails. Use the latest release from [GitHub Releases](https://github.com/tantee/yoda/releases);
for another release, change the version in the URLs, the `grep` and `--version`.

</details>

**Verifying releases.** The `-P` key above is the Yoda release key, minisign key id `C73EF0AF404BAE84`, also in
[`keys/yoda-release.pub`](keys/yoda-release.pub) and built into `install.sh`, which checks every download with it
([details](docs/releasing.md#verifying-releases)). The images come from `ghcr.io/tantee/yoda` (public, no login), pinned by the digests
in the signed bundle.
To install from an internal mirror, pass `--base-url` and `--image-prefix` with a pinned `--version`
([releasing, internal mirror](docs/releasing.md#internal-mirror)).

Then open the address the installer printed (`https://<server IP>/setup`) and follow the setup wizard. Details:
[install guide](docs/guides/install.md).

**Upgrading.** Take a backup (`dc run --rm backup --now`), then run the same one-liner with the install's
directory. It finds the install there and upgrades it:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh |
  sh -s -- --dir /srv/yoda
```

It checks the new release's signed bundle the same way as an install. It copies the files it will replace to
`/srv/yoda/.upgrade-backup/<old version>-<time>/`, unpacks the new compose files, Caddyfile and `deploy.sh`, and
runs the new `deploy.sh`. It never changes `.env` or the data volumes. It refuses to go to an older release unless
you pass `--force`. Add `--version 1.117.37` to pin the release. This works from any install, 1.2.0 and 1.3.0
included. Before 1.4.1, `YODA_VERSION=<version> sh ops/deploy/deploy.sh` replaced only the images, so do not use
it to upgrade an older install ([install guide, upgrading](docs/guides/install.md#upgrading)).

**Development** (Node 22, pnpm 10, Docker):

```bash
pnpm install
cp .env.example .env
docker compose up -d        # Postgres + pgvector, RustFS, Keycloak, Mailpit
pnpm --filter @yoda/core db:migrate
pnpm dev                    # core and portal
```

Details: [development guide](docs/development.md).

## Documentation

| Guide | For |
| --- | --- |
| [Staff guide](docs/guides/staff.md) · [ภาษาไทย](docs/guides/staff.th.md) | IT staff: to-do, work items, chat, discussions, status |
| [Requester guide](docs/guides/requester.md) · [ภาษาไทย](docs/guides/requester.th.md) | People who ask IT for work |
| [Admin guide](docs/guides/admin.md) | System settings, AI budget, channels, GitLab, runners, people |
| [Extension admin guide](docs/guides/extension-admin.md) | IT: managed install and policy for Yoda Tester in Chrome and Edge |
| [Store listing kit](docs/store/README.md) · [privacy policy](docs/store/privacy-policy.md) | Yoda Tester in the Chrome Web Store and Edge Add-ons |
| [Install and upgrade](docs/guides/install.md) | Installer, setup wizard, recovery kit, `yoda-admin` |
| [Architecture](docs/architecture.md) | How the parts fit together |
| [Operations runbook](docs/operations.md) | Every setting, backups, rotation, troubleshooting |
| [Development](docs/development.md) | Running from source, tests, CI, runner reference |
| [Releasing](docs/releasing.md) | Maintainers: signing key, cutting a release, dry runs, internal mirror |

## Yoda Tester

Yoda Tester is a browser extension for Chrome and Edge that files a defect from the page under test: a
screenshot or a short video (with a 30-second replay buffer), marked up and with data hidden by mosaic or blur,
plus the page's console and failed requests. It picks the project from the page address and sends the report to
Yoda as a work item. Staff get it from its own page in the portal, **Yoda Tester** in the side menu: one click from the Chrome Web Store or
Edge Add-ons once it is listed ([listing kit](docs/store/README.md)), or the zip until then; IT can force-install
it by policy.

- Using it: [staff guide, Reporting a defect](docs/guides/staff.md#reporting-a-defect-with-yoda-tester)
- Turning it on and its settings: [admin guide, Yoda Tester](docs/guides/admin.md#yoda-tester-browser-extension)
- Managed install and policy for Chrome and Edge: [extension admin guide](docs/guides/extension-admin.md)
- Server side, proxy limits and retention: [operations runbook, section 7a](docs/operations.md#7a-yoda-tester-browser-extension)

## Runners

Runners work AI coding tasks with Claude Code, Codex or OpenCode on a staff machine or a server (macOS, Linux, or Windows
through WSL). In the portal, **Runners → Add runner** shows a one-time pairing code and the command to run on the
machine:

```sh
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh -s -- --pair https://yoda.example.org ABCD-2345
```

It installs what is missing (Node.js 22+, git, the agent CLI; asked first), checks the release signature, puts a
`yoda-runner` command on the PATH, pairs (the token never leaves the machine), asks for the repositories, and offers a
background service. `yoda-runner doctor` checks everything; one runner can work for several Yoda instances
(`yoda-runner instance add`). `yoda-runner agent [claude|codex|opencode]` switches the coding agent and shows each
CLI and sign-in; `yoda-runner tui` opens the status and actions as a terminal menu (bare `yoda-runner` on a
terminal too). `yoda-runner baseline allow on` lets a Yoda admin list the machine's Claude Code setup for the agent
baseline (off by default). Details: [development guide, Runners](docs/development.md#runners).

## Tech stack

Nuxt 4 + Vuetify portal · Node 22, Fastify, Drizzle and pg-boss core · PostgreSQL 17 with pgvector ·
RustFS (S3) · Keycloak (OpenID Connect) · provider-neutral AI gateway (Anthropic, OpenAI-compatible) ·
MCP server for runners · GitLab issues, merge requests and webhooks · Docker Compose.

## License

Yoda is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
