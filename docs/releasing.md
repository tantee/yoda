# Releasing Yoda

For maintainers. Releases are published on GitHub: the images on `ghcr.io/tantee/yoda/<name>` (`core`, `portal`,
`runner`, `backup`) and the signed release bundle as the assets of a GitHub Release. `install.sh` downloads from
there by default. An internal mirror is optional ([below](#internal-mirror)).

- [What a release is](#what-a-release-is)
- [One-time setup](#one-time-setup)
- [Cut a release](#cut-a-release)
- [When a release run fails](#when-a-release-run-fails)
- [Dry runs](#dry-runs)
- [Verifying releases](#verifying-releases)
- [Pinned build inputs](#pinned-build-inputs)
- [Internal mirror](#internal-mirror)
- [Rotating the signing key](#rotating-the-signing-key)
- [Rotating the extension key](#rotating-the-extension-key)
- [A release without the CRX](#a-release-without-the-crx)
- [Yoda Tester in the stores](#yoda-tester-in-the-stores)

## What a release is

A git tag `v<version>` on a commit of `main` (`v1.1.0`, `v1.2.0-rc.1`). The version is a final `x.y.z` or a
release candidate `x.y.z-rc.N` (N from 1 to 999, each of x, y and z at most 65535); nothing else is released,
because the Reporter extension's Chrome version is derived from it (`1.2.0-rc.3` is `1.2.0.3`, and the final
`1.2.0` is `1.2.0.1000`, newer than every candidate). The version without the `v` is the release:
`YODA_VERSION=1.1.0` on a host, the image tag, the `version` in `package.json`, `apps/core/package.json` and
`apps/extension/package.json`, and the `## 1.1.0 — <date>` section in `CHANGELOG.md`.

**The Reporter extension ships inside the core image.** The image's `extension` stage builds the release zip
(`pnpm --filter @yoda/extension build:zip`), checks it (`check:dist`: the manifest permissions, no e2e-only code,
no `eval` or remote code, no private key, the version) and copies it to `/app/extension/`, where the Yoda Tester page's
download serves it. Its manifest `key` is the public key [`keys/yoda-reporter.pub`](../keys/yoda-reporter.pub),
which fixes the extension ID `hcnhkfonaflhcknbhcphbfgpdfmgmibm` (`OFFICIAL_EXTENSION_ID` in `packages/shared`; a
test keeps the two equal). The owner holds the matching private key, which no build reads. Only the release
workflow uses it, from the `EXTENSION_CRX_KEY` secret, to sign the `.crx` that managed Chrome and Edge installs
download (one-time setup, step 6). The signed CRX travels in the release bundle as
`extension/yoda-tester-<version>.crx`. Core serves it, with `updates.xml`, from the deploy directory's
`extension/`, which the prod compose mounts read-only at `/srv/yoda-extension`.

Only a pushed `v*` tag publishes anything. A pull request or a manual run (**Actions → Release → Run workflow**,
which has no options) is always a [dry run](#dry-runs).

The tag starts [`.github/workflows/release.yml`](../.github/workflows/release.yml):

1. **meta** checks the tag (`v<x.y.z>` or `v<x.y.z>-rc.<N>`), that the tagged commit is on `origin/main`, that
   `CHANGELOG.md` has a section for the version whose heading carries a date (not `unreleased`), and that
   `package.json`, `apps/core/package.json` and `apps/extension/package.json` all say that version. It fails before anything is built if any
   of these is wrong.
2. **images** builds each of the four images once per architecture, each on its own native runner
   (`ubuntu-24.04` for `linux/amd64`, `ubuntu-24.04-arm` for `linux/arm64`; no QEMU, whose emulated arm64
   builds hung the first v1.0.0 runs), without any build cache, and pushes them to ghcr.io **by digest only**: no
   tag yet. **manifest** then merges the two digests of each image into its multi-platform index
   (`.github/scripts/merge-image.sh`: `docker buildx imagetools create`), pushes that index by its digest only,
   reads it back and checks it lists exactly `linux/amd64` and `linux/arm64`. Each index digest is kept for the
   next job.
3. **bundle** runs `ops/install/bundle.sh`, which builds `yoda-<version>.tar.gz` (compose files, `deploy.sh`,
   `install.sh`, the built-in proxy's `ops/proxy/Caddyfile`, `.env.example`, `CHANGELOG.md`, the runbook and `bundle.env` with
   `YODA_IMAGE_PREFIX=ghcr.io/tantee/yoda`, `YODA_VERSION` and the four image digests), `install.sh` and
   `SHA256SUMS`. Both copies of `install.sh` get `RELEASE_VERSION='<version>'` (empty in the repository): the
   published one-liner installs the release it came with, never a newer one it would have to look up. It signs `SHA256SUMS` with minisign, using the `MINISIGN_SECRET_KEY` and `MINISIGN_PASSWORD`
   secrets and the trusted comment `yoda release <version>`. The job fails if either secret is missing or empty,
   if `install.sh` still has the placeholder key, or if the key in `install.sh` does not match the secret. It then
   serves the files from a local HTTP server and runs that `install.sh` against them with the key it embeds, as a
   host would, and checks that `release.env` and the compose files pin the pushed digests, that the optional
   built-in proxy runs a Caddy image pinned by version and digest, and that the bundle's Caddyfile passes
   `caddy validate` in it for each certificate mode (`ops/install/check-release.sh`).

   Before `bundle.sh`, the job builds the clean extension zip (`build:zip`, `check:dist`) and signs it as a CRX3
   with `EXTENSION_CRX_KEY` (`apps/extension/scripts/crx3.ts`: `node:crypto`, no dependency). The key is written
   to the runner's temp directory under `umask 077` and removed when the step ends. The job checks that the key's
   public half equals `keys/yoda-reporter.pub` and verifies the CRX against `OFFICIAL_EXTENSION_ID`. Then
   `bundle.sh` adds the CRX to the tarball, so the minisign signature covers it, and `check-release.sh` checks that
   `install.sh` unpacked it. If the secret is missing or empty, the release still publishes without a CRX
   ([below](#a-release-without-the-crx)). If the key does not match `keys/yoda-reporter.pub`, the job fails.
4. **tag** checks the signed bundle's signature again, reads the digests from its `bundle.env` and only then
   tags those digests `<version>` and `sha-<short commit>` (`docker buildx imagetools create`), checking that
   each tag resolves to the signed digest. No `latest` tag: hosts always pin a version.
5. **release** creates the GitHub Release for the tag. Its notes are the `CHANGELOG.md` section
   (`ops/install/release-notes.sh`; with `--no-crx` on a release without the CRX). The assets are `install.sh`, `yoda-<version>.tar.gz`, `SHA256SUMS` and
   `SHA256SUMS.minisig`, and for Yoda Tester `yoda-tester-<version>.zip` (self-hosting),
   `yoda-tester-<version>-store.zip` (the store package: no `key`, no `update_url`) and, with the CRX,
   `yoda-tester-<version>.crx` and `yoda-tester-updates.xml` (the update manifest naming that CRX, for managed
   installs through `releases/latest/download/`, [IT guide](guides/extension-admin.md)). The extension files are
   not in `SHA256SUMS`: the CRX carries its own signature, and the stores check their own uploads. A version with a
   suffix (`-rc.1`, `-beta.2`) is marked as a pre-release.
6. **stores** uploads the store zip to the Chrome Web Store and Edge Add-ons and submits it for review
   ([below](#yoda-tester-in-the-stores)), each store only when the extension changed since the version last sent
   to it ([only when the extension changed](#only-when-the-extension-changed)) and only when its secrets exist;
   never for a pre-release.

A tag that cannot be signed therefore publishes no image tag and no release; the untagged digests it pushed are
never referenced.

**Never delete untagged versions of the ghcr.io packages** (no "delete untagged" cleanup, by hand, by a retention
policy or by an action). Hosts pull by digest: a version whose tag later moved, or a re-run's earlier digest, can
still be pinned in some host's `release.env`, and deleting it breaks that host's next pull, restart or restore. The jobs that sign or publish (**images**,
**manifest**, **bundle** on a release, **tag**, **release**, **stores**) run in the `release` environment.

A host runs exactly the signed images: `deploy.sh` pins the bundle's digests in `release.env`
(`YODA_<NAME>_DIGEST`), and compose runs `<prefix>/<name>:<version>@<digest>`. Moving a tag later changes nothing
for an installed host.

## One-time setup

Steps 1 to 2 are **done**: the release key pair exists (key id `C73EF0AF404BAE84`) and its public half is
committed and embedded. The repository-level secrets are set too, but **step 3 is required before the first tag**:
move them into the `release` environment. Steps 4, 5 and 6 remain as well (6, the extension key, is optional: without it releases ship no signed CRX).

1. **Make the signing key pair** (done) on a trusted machine, with a password (the workflow refuses an empty
   `MINISIGN_PASSWORD`, so the key must have one):

   ```bash
   minisign -G -p yoda.pub -s yoda.key
   ```

   `yoda.key` is the secret half. Keep it offline (an encrypted USB key or the organisation's password vault) and
   keep a backup copy. Nothing in the repository or the workflow stores it except the `release` environment's
   secret below.
2. **Publish the public key** (done). `yoda.pub` is committed as [`keys/yoda-release.pub`](../keys/yoda-release.pub),
   and its second line (it starts with `RW`) is in `ops/install/install.sh` (`RELEASE_PUBKEY_EMBEDDED='RW...'`)
   and in the verification snippets of the docs. The full list is under
   [rotating the signing key](#rotating-the-signing-key). Tests keep all of them equal to the key in
   `keys/yoda-release.pub`. `install.sh` refuses to run with a placeholder key (any value containing
   `REPLACE-WITH`), and the release job refuses to publish with one.
3. **Create the `release` environment and move the secrets into it** (required, owner). Settings →
   Environments → **New environment** `release`:
   - **Deployment branches and tags → Selected branches and tags → Add rule**, type **Tag**, pattern `v*`. Only a
     `v*` tag's run can then use the environment and its secrets; a pull request or a branch cannot.
   - Optionally add yourself as a **required reviewer**, so every release waits for one click.

   Then set the two secrets on the environment and delete the repository-level ones (the workflow reads the same
   names; an environment secret wins over a repository secret, so it works before and after the move):

   ```bash
   gh secret set --env release MINISIGN_SECRET_KEY < yoda.key
   gh secret set --env release MINISIGN_PASSWORD          # prompts; type the key's password
   gh secret delete MINISIGN_SECRET_KEY
   gh secret delete MINISIGN_PASSWORD
   gh secret list --env release                           # both names listed
   gh secret list                                         # neither listed
   ```

4. **Protect the tags** (required, owner): Settings → Rules → Rulesets → **New ruleset → New tag ruleset**,
   name `release tags`, enforcement **Active**, target **Include by pattern** `v*`, and the rules
   **Restrict creations**, **Restrict updates** and **Restrict deletions**, with the repository admins (or a
   maintainers team) in the **bypass list**. Only they can then create or move a `v*` tag, which is what the `release`
   environment trusts.
5. **After the first release, make the packages public.** GHCR creates `yoda/core`, `yoda/portal`, `yoda/runner`,
   `yoda/backup` and (from 1.99.3) `yoda/office` as private packages on the first push. `yoda/office` is the runner's
   office sandbox image: until it is public, `yoda-runner tools detect` cannot pull it and office stays off. For each, open
   `https://github.com/users/tantee/packages/container/package/yoda%2F<name>` → Package settings:
   - **Danger zone → Change visibility → Public**, so hosts pull without `docker login`;
   - **Manage Actions access**: check that the `tantee/yoda` repository is listed with the **Write** role. The
     images carry `org.opencontainers.image.source`, which links each package to the repository. If a package
     is not linked, use **Connect repository**.

   Check it from a machine that is not logged in: `docker logout ghcr.io && docker pull ghcr.io/tantee/yoda/core:<version>`.
   Until then `install.sh` offers `docker login ghcr.io` when its pull fails.
6. **The extension signing key** (owner only; **not set yet**). Until it is set, every release publishes without
   a signed CRX ([below](#a-release-without-the-crx)). The public half is already committed as
   [`keys/yoda-reporter.pub`](../keys/yoda-reporter.pub), so use the private key that belongs to that file. Do not
   generate a new one: a new key gives the extension another ID ([rotating the extension key](#rotating-the-extension-key)).
   The key pair was made once, on a trusted machine, with:

   ```bash
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out yoda-reporter.pem
   ```

   `yoda-reporter.pem` is unencrypted (the packer refuses a password-protected key), so keep it offline, like
   `yoda.key`, with a backup copy. First check that its public half is the committed one. The command prints
   `match` only then:

   ```bash
   [ "$(openssl pkey -in yoda-reporter.pem -pubout -outform DER | openssl base64 -A)" = "$(tr -d '[:space:]' < keys/yoda-reporter.pub)" ] && echo match
   ```

   Then store it as a secret next to the minisign secrets. The workflow reads `EXTENSION_CRX_KEY` the same way as
   `MINISIGN_SECRET_KEY`: from the `release` environment when it is set there, else from the repository. Today the
   minisign secrets are repository secrets, so set it at the repository level too:

   ```bash
   gh secret set EXTENSION_CRX_KEY < yoda-reporter.pem
   gh secret list                                         # EXTENSION_CRX_KEY listed
   ```

   When step 3 moves the secrets into the `release` environment, move this one with them:
   `gh secret set --env release EXTENSION_CRX_KEY < yoda-reporter.pem`, then `gh secret delete EXTENSION_CRX_KEY`.
   The next release's **bundle** log then shows `crx3: … verified, ID hcnhkfonaflhcknbhcphbfgpdfmgmibm`, and its
   notes have no "no signed extension package" line.

## Cut a release

1. **Prepare the release commit** through a pull request to `main`:
   - `CHANGELOG.md`: the section is `## <version> — <date>`. Work in progress sits under `## Unreleased` (no
     version yet) or `## <version> — unreleased`; in this commit rename it to `## <version> — <date>` (the
     workflow refuses a tag whose version has no section, so an `## Unreleased` section is never published, and a
     heading that still says `unreleased`), and start a new `## Unreleased` above it later.
   - `version` in `package.json`, `apps/core/package.json` (core reports it on `/health`) and
     `apps/extension/package.json`: all must equal the tag without the `v`, including an `-rc.N` suffix
     (`1.1.0-rc.1`); the workflow refuses a mismatch.

   Merge it.
2. **Tag** the merge commit on `main` (the workflow refuses a commit that is not on `origin/main`) and push the
   tag:

   ```bash
   git switch main && git pull
   git tag -s v1.117.26 -m "Yoda 1.117.26"      # -s: a signed tag (needs a GPG or SSH signing key in git)
   git push origin v1.117.26
   ```

3. **Watch the workflow**: `gh run watch` (or Actions → Release). The multi-arch image builds take the longest.
   If a job fails, see [below](#when-a-release-run-fails).
4. **Check the release** from a clean machine with the published files:

   ```bash
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.26/install.sh
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.26/SHA256SUMS
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.117.26/SHA256SUMS.minisig
   out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
     printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.117.26' &&
     sha256sum --check --ignore-missing SHA256SUMS &&
     sh install.sh --version 1.117.26 --dir /tmp/yoda-check     # on a test host with Docker
   ```

   Each command runs only when the one before it passed; the `grep` checks that the signature is for this
   version. Then try the one-line install the README gives on a test host, once the release is the latest:
   `curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --dir /tmp/yoda-one-line`. `release.env` in the install directory then lists the four digests, and
   `docker image ls --digests ghcr.io/tantee/yoda/core` shows the same one. The first release only: make the
   packages public first (one-time setup, step 5).

## When a release run fails

- **A job after meta failed for a passing reason** (a network error, a runner problem, GHCR or the release API
  down): open the run and use **Re-run failed jobs**. It runs the same commit and reuses what the finished jobs
  kept: the image digests and the signed bundle (artifacts, 7 days). Nothing is rebuilt or signed twice. Never
  start a new run by hand for this: a manual run is always a dry run.
- **The cause is in the repository** (the changelog, a version, the code): fix it on `main` through a pull
  request, delete the tag (`git push --delete origin v1.117.26 && git tag -d v1.117.26`) and tag the fixed commit. A
  failed run tagged no image and created no release, so nothing is left to clean up (leave its untagged
  digests: see above).
- **An image job ran out of time** (45 minutes, `timeout-minutes`): a build that slow is stuck, not busy; the
  images normally build in minutes. Re-running does not help: find the slow step in the job log, fix it through a
  pull request (whose dry run builds both architectures on the same native runners, so it shows there), then
  move the tag as above.
- **Only the release job failed after the images were tagged**: re-run failed jobs. If you must re-tag instead,
  the next run tags its own new digests, and installs pin whatever their bundle signed.

## Dry runs

A pull request that touches the release files (the workflow, `ops/install`, `ops/deploy`, `ops/backup`, the
Dockerfiles, the compose files or `CHANGELOG.md`) runs the same workflow as a dry run, and so does
**Actions → Release → Run workflow**. A dry run:

- builds the four images for `linux/amd64` and `linux/arm64` on the same native runners as a release, in the
  **images-dry** job, which has no `packages` permission, no registry login and pushes nothing; it may use the
  GitHub Actions build cache, which a release never reads. **manifest-dry** copies each image's two OCI archives
  into a throwaway registry on its own runner (checking their digests did not change) and merges them with the
  same script a release uses;
- builds the bundle as version `0.0.0-dryrun.<run number>` with those images' digests and signs it with a
  throwaway key made inside the job (never stored or uploaded), so it needs no secret, no environment, and
  works from forks;
- verifies the bundle end to end with `install.sh` against a local HTTP server, using that throwaway key, checks
  the digest pins in `release.env` and the compose files, and that a signature from any other key is refused. It
  runs `install.sh` twice: as a file next to the signed `SHA256SUMS`, and piped as the one-line install does
  (`cat install.sh | sh -s -- …`, no `--version`: the latest release from a `releases/latest` redirect the local
  server answers like GitHub's, then `SHA256SUMS` and its signature downloaded);
- runs the README's one-line install on a fresh `ubuntu:24.04` (job **one-line-install**, a privileged container
  with only curl, ca-certificates and sudo, as a user with sudo): `curl … | sh -s -- --yes` against the dry run's
  bundle served on the runner. It checks that `install.sh` reports minisign, Docker and Compose missing, installs
  minisign from apt and Docker from Docker's apt repository (Compose 2.24 or later), stops at the daemon (no
  systemd); then, with `dockerd` started by hand, that it verifies the release, creates `/srv/yoda` with sudo for
  that user and unpacks it, and stops at the image pull, because a dry run's images are never pushed;
- builds the extension zip and packs it as a CRX with a throwaway key, made in a `0700` temp directory, used once
  and deleted before the CRX is verified with that key's ID (the log shows `throwaway CRX ID: …`). It never reads
  `EXTENSION_CRX_KEY`. The CRX goes into the dry-run bundle, and `check-release.sh` checks that `install.sh`
  unpacked it;
- checks that the newest `CHANGELOG.md` section extracts as notes;
- creates no release and no image tag. Its only artifacts are the four one-line digest files, kept for a day;
  no build record is uploaded (`DOCKER_BUILD_RECORD_UPLOAD=false`).

## Verifying releases

Every release's `SHA256SUMS` is signed with the Yoda release key:

- key id: `C73EF0AF404BAE84`
- public key: `RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j`
- where it lives: [`keys/yoda-release.pub`](../keys/yoda-release.pub) in this repository, and built into
  `ops/install/install.sh` (`RELEASE_PUBKEY_EMBEDDED`), which checks every download with it.

Check a release by hand (in the directory holding the downloaded assets; `1.117.26` is the version you downloaded):

```bash
out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
  printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.117.26' &&
  sha256sum --check --ignore-missing SHA256SUMS
```

`minisign` prints `Trusted comment: yoda release <version>` only for a valid signature, and the `grep` fails
unless it names the version you downloaded (an older signed `SHA256SUMS` cannot pass for a newer release). With
the repository checked out, `minisign -Vm SHA256SUMS -p keys/yoda-release.pub` does the same check of the
signature. The image digests a release runs are in its bundle: `tar -xzOf yoda-1.117.26.tar.gz bundle.env`.

## Pinned build inputs

Everything a release build pulls is pinned, so a moved upstream tag cannot change a release:

| What | Where | Pinned as |
| --- | --- | --- |
| GitHub Actions | `.github/workflows/release.yml` | full commit SHA, `# v<x.y.z>` comment |
| BuildKit | `release.yml`, `setup-buildx-action` `driver-opts` | `moby/buildkit:<tag>@sha256:…` |
| Registry (dry run only, the throwaway registry of **manifest-dry**) | `release.yml`, `services.registry.image` | `registry:<exact tag>@sha256:…` |
| Base images | `apps/core/Dockerfile`, `apps/portal/Dockerfile`, `apps/runner/Dockerfile`, `ops/backup/Dockerfile`, `ops/office/Dockerfile` | `FROM <image>:<exact tag>@sha256:…` |
| Ubuntu (dry run only, the fresh host of **one-line-install**) | `release.yml`, job `one-line-install`, `UBUNTU_IMAGE` | `ubuntu:24.04@sha256:…` (the multi-platform index; look it up with `curl -fsSL https://hub.docker.com/v2/repositories/library/ubuntu/tags/24.04` and read `.digest`) |
| Caddy (the optional built-in HTTPS proxy, [runbook 4b](operations.md#4b-built-in-https-proxy)) | `docker-compose.prod.yml`, service `proxy`, `image` | `caddy:<exact tag>@sha256:…` (the multi-platform index) |

The tag stays next to each digest for reading; the digest is what is pulled. To bump one, pick the new exact tag,
look up its digest and replace both together, in a pull request (its dry run builds with the new inputs):

```bash
docker buildx imagetools inspect node:22.23.5-alpine --format '{{json .Manifest}}' | jq -r .digest
docker buildx imagetools inspect moby/buildkit:v0.35.1 --format '{{json .Manifest}}' | jq -r .digest
gh api repos/docker/setup-buildx-action/git/ref/tags/v4.4.1 --jq .object.sha   # an action's commit (annotated tags: follow .object)
```

**The office image** (`ops/office`, 1.99.3). The runner's office sandbox: LibreOffice headless, pandoc and Thai
fonts. Its Debian packages are not pinned: every release builds it again (`apt-get upgrade` included), so a release
carries Debian's current security updates, and the runner that release builds names the new digest. A release never
reuses an image it did not build itself: a registry tag can be moved by any workflow with `packages: write`, so it is
never trusted input (security review of PR #198, B1). The release converts a Thai document in each architecture's
pushed digest before merging and signing it (`ops/office/probe.sh`, job **images**), and the **tag** job tags the
image the signed runner names `<version>` and `sha-<commit>`. The base image (`debian:<exact tag>@sha256:…`) is bumped
like the others.

**Office image updates** (`.github/workflows/office-updates.yml`, Mondays, or by hand). It downloads the latest
release's `SHA256SUMS`, its signature and `yoda-runner-<version>.mjs`, checks them with the key `install.sh` embeds,
pulls the office image that signed runner names, by digest (the one runners run; never a registry tag), and lists the
Debian security updates it lacks, held-back ones included (`apt-get -s dist-upgrade`,
`.github/scripts/office-updates.sh`). A digest that cannot be pulled (the package still private) fails the run. When there
are some, it opens the issue *Office image: Debian security updates are waiting*, or refreshes the open one. Cut a
release to ship them, then close the issue. It uses only the job token (`contents: read`, `packages: read`,
`issues: write`) and builds, pushes and signs nothing.

**Caddy.** It is pulled on the deploy hosts, not built, so the release images do not change with it, but the
signed bundle carries the compose file that names it. Take a Caddy release at least two weeks old with no open
security advisory against it, then:

```bash
docker buildx imagetools inspect caddy:2.11.4 --format '{{json .Manifest}}' | jq -r .digest   # the index digest
```

Replace both the tag and the digest of the `proxy` service's `image`. In the pull request,
`apps/core/test/ops-proxy.test.ts` runs `caddy validate` on `ops/proxy/Caddyfile` in the new image for every
certificate mode (CI, with docker), and the release dry run's `check-release.sh` does it again on the bundle,
with the environment compose gives the proxy service (empty values included). Read Caddy's release notes for changes to the Caddyfile, `tls internal`, or the `X-Forwarded-*` defaults
(section 4b of the runbook relies on them), and do one container run with the proxy (internal mode) before
merging a minor or major bump.

`node:22-alpine` and `node:22-slim` follow the `.nvmrc` major (22); `postgres` in the backup image follows the
server's major (17, `pgvector/pgvector:pg17` in `docker-compose.yml`).

## Internal mirror

Hosts that cannot reach GitHub or ghcr.io install from a mirror inside the network. `install.sh` takes the
release's directory and the image registry path:

```bash
sh install.sh --version 1.117.26 --dir /srv/yoda \
  --base-url 'https://files.example.org/yoda/releases/{version}/' \
  --image-prefix registry.example.org/group/yoda
```

`{version}` in `--base-url` becomes the version; a URL without it is used as the release's directory as is. The
same settings work as `YODA_RELEASE_BASE_URL` and `YODA_IMAGE_PREFIX`. For a registry other than ghcr.io,
`install.sh` asks for a `docker login` when the host has none saved.

Runners installed from the mirror (`install-runner.sh --base-url`) update themselves from it when it has a text file
`LATEST` with the newest version in it, beside the version directories (`https://files.example.org/yoda/releases/LATEST`);
write it last, after that version's files. The file is only a hint: a runner checks the release's signature for that
version. Installing a host still needs `--version`.

Two ways to fill the mirror:

- **Copy the published release.** Put the four GitHub Release assets in one directory per version on any static
  HTTPS server, and copy the images with their manifests, for example
  `docker buildx imagetools create -t registry.example.org/group/yoda/core:1.117.26 ghcr.io/tantee/yoda/core:1.117.26`
  for each of the four images, or set the registry up as a pull-through cache of ghcr.io. The signature stays
  valid, because the files are unchanged. Copied images keep their digests (a digest names content, not a
  registry), so a host given the mirror's `--image-prefix` still runs the digests the signed bundle pins. A mirror
  whose registry rebuilt the images has other digests: the pull fails, closed; install or deploy there with
  `YODA_IGNORE_BUNDLE_DIGESTS=1` to run its tags (it warns).
- **Build it in GitLab CI.** `.gitlab-ci.yml` builds the images into the project's registry and, on tags, the
  signed bundle (`release-bundle` job), without digests. It uploads the bundle to the file server under
  `releases/<version>/`. A mirrored GitHub tag `v1.117.26` becomes release `1.117.26` there. Its CI/CD variables are
  YODA_RELEASE_SIGNING_KEY (type File: the same `yoda.key`), YODA_RELEASE_SIGNING_PASSWORD (masked) and
  YODA_RELEASE_UPLOAD_URL and YODA_RELEASE_UPLOAD_TOKEN; see the [runbook, section 5](operations.md#5-upgrade-and-rollback).
  The GitLab pipeline also has the manual `deploy` job.

## Rotating the signing key

Make a new pair as in the one-time setup (`minisign -G -p yoda.pub -s yoda.key`), then replace the public key
everywhere it appears, in one pull request:

- `keys/yoda-release.pub` (the whole file, both lines);
- `ops/install/install.sh`: `RELEASE_PUBKEY_EMBEDDED` and the key id in the comment above it and in the
  `YODA_RELEASE_PUBKEY` warning;
- the key after `-P` in the verification snippets, and the key id, in `README.md`, `docs/guides/install.md`,
  `docs/operations.md` (sections 4 and 5) and this file (cut a release, verifying releases, one-time setup);
- the `.gitleaks.toml` allowlist entry for the public key;
- the key id the tests expect (`apps/core/test/ops-install.test.ts`).

Then set the secrets of the `release` environment again (`gh secret set --env release MINISIGN_SECRET_KEY <
yoda.key`, `gh secret set --env release MINISIGN_PASSWORD`), and the GitLab mirror's YODA_RELEASE_SIGNING_KEY and
YODA_RELEASE_SIGNING_PASSWORD if you run it, and cut the next release. Installs made with an older `install.sh`
are not affected: the script only runs once, at install time, and upgrades go through `deploy.sh`. Older
releases stay signed with the old key, so keep publishing the old public key (for example as
`keys/yoda-release-<old key id>.pub`) for anyone who checks them later.

## Rotating the extension key

Avoid it. The extension ID is derived from the key, so a new key makes a **new extension** for every browser:

- managed installs keep the old ID until IT replaces it in the policy;
- Yoda's allowlist (`extension.allowedIds`) and the connected browsers' grants belong to the old ID;
- people who loaded the zip by hand must load the new one.

Rotate only when the old private key is lost or exposed. Make a new pair as in the one-time setup (step 6), then,
in one pull request:

- `keys/yoda-reporter.pub`: the new public half (`openssl pkey -in yoda-reporter.pem -pubout -outform DER | openssl base64 -A`);
- `OFFICIAL_EXTENSION_ID` in `packages/shared/src/extension-id.ts`: the new ID (the tests compute it from the key
  and fail until the two agree), and the ID wherever the docs name it;
- the `.gitleaks.toml` allowlist entry for the public key.

Then set `EXTENSION_CRX_KEY` again (`gh secret set EXTENSION_CRX_KEY < yoda-reporter.pem`, or with
`--env release` once the secrets live in the environment) and cut a release. After that release is deployed,
**re-push the policy**: IT replaces the old ID with the new one in `ExtensionSettings` (the Yoda Tester page's managed
section shows the new JSON, and the IT guide explains the change), and admins add the new ID to
`extension.allowedIds` if they keep a list. Testers then connect the new extension again. Keep the old public key
(for example as `keys/yoda-tester-<old ID>.pub`) so that anyone can still check old CRX files.

## A release without the CRX

While `EXTENSION_CRX_KEY` is not set (or is empty), a release still publishes:

- the **bundle** job logs a warning: `EXTENSION_CRX_KEY is not set (neither in the release environment nor in the repository): this release ships
  the extension zip (in the core image) without a signed CRX, so managed installs cannot update from it`;
- the bundle has no `extension/` CRX, and the release notes end with this line:

  > This release has no signed extension package (CRX); managed Chrome and Edge installs keep their current version.

- core still serves the zip from the image (the Yoda Tester page's download, for loading by hand), but
  `/api/extension/updates.xml` answers 404 and the Yoda Tester page hides the managed install section. Managed browsers
  keep the version they have until a release with a CRX is deployed.

A key that is set but does not match `keys/yoda-reporter.pub` is **not** treated this way: the release fails
(`EXTENSION_CRX_KEY does not match keys/yoda-reporter.pub`), because its CRX would install as another extension.
Fix the secret (one-time setup, step 6) and re-run the failed jobs. The GitLab mirror pipeline
(`.gitlab-ci.yml`) builds no CRX either, so installs from it behave the same way.

## Yoda Tester in the stores

The listing kit, and the owner's checklist for the first upload of each store by hand, are in
[docs/store/](store/README.md). After the first upload, the **stores** job of every final release (not a
pre-release: a store version only goes up, and a candidate would reach everyone) runs
`.github/scripts/tester-store.sh` (which runs `apps/extension/scripts/store.ts send`) on
`yoda-tester-<version>-store.zip`, and each store gets it only when the extension changed
([below](#only-when-the-extension-changed)):

- **Chrome Web Store** (API v2): a service-account access token (JWT bearer grant, signed in the job), upload, wait
  for the upload to finish, then publish (`DEFAULT_PUBLISH`: live once review passes, with the visibility set in the
  dashboard, Unlisted).
- **Edge Add-ons** (API v1.1): upload the draft package, wait, then submit it for certification. It runs even when
  the Chrome step failed.

Each store runs only when all of its secrets are set; otherwise the step logs `skipped, not set up (missing …)`
with the names (never values) and succeeds.

### Only when the extension changed

The extension's manifest version follows the Yoda version, so every Yoda release builds a new store package even
when the extension's code is the same, and each upload starts a store review. The stores job therefore sends a
store the package only when its **content** differs from the last package that store accepted:

- **The content hash** (`packages/shared/src/extension-content.ts`, the package content hash): SHA-256 over every
  file of the unpacked store zip but `content.json`, with `manifest.json` minus `version`, `version_name`, `key` and
  `update_url`, so the self-hosted and the store package hash the same. The same hash is in the package as
  `content.json` and in core's `/api/extension/latest` (`contentHash`): the popup offers an update only when they
  differ, and tells a store install that the update comes from its store. Any change in the extension or the shared code it bundles,
  its assets, its translations, or any other manifest field (permissions, for one) changes it; a new Yoda version
  alone does not. The build is reproducible, so the same code hashes the same on any machine. The bundle job logs it
  (`store package content: sha256:…`), dry runs included; `tsx apps/extension/scripts/store-state.ts hash <zip>`
  prints it locally.
- **The record** is `extension-store-state.json`, a GitHub Release asset (public, never a secret): for each store,
  the version and hash last **sent** (submitted for review), a **pending** package that changed but could not be sent
  yet, and the last outcome. A run reads the one on the newest final release that has it and writes the new one to
  the newest of that release and the one it sends (replacing the old asset there). No record at all (the first
  release with this rule): every store gets the package once.
- **Unchanged:** that store is skipped, and the release notes (a **Yoda Tester in the stores** section the job adds)
  and the job summary say `Yoda Tester unchanged since <version>; Chrome Web Store not updated.` The self-hosted zip,
  the CRX and `yoda-tester-updates.xml` are still published with every release, so managed installs update as before
  (their version follows Yoda's, and that is harmless).
- **Changed:** uploaded and submitted as before, and recorded as sent.
- **Changed while an earlier submission is in review** (or a store refused it): recorded as **pending**, and the
  notes say so. Nothing else is needed: the next release sends its own package (it still differs from the sent one),
  or the Stores workflow sends it as soon as the review ends.
- A store not set up is not recorded as sent, so it gets the package once its secrets exist.

**A submission still in review.** A store takes no new version while an earlier one is in review (Chrome Web Store:
`NOT_UPDATEABLE`, "You may not edit or publish an item that is in review"; Edge Add-ons: `InProgressSubmission`).
That is not an error: the step succeeds with a warning on the run (`Chrome Web Store: an earlier submission of this
item is still in review, so this version was not uploaded…`), the version is recorded as pending, and the release
is complete. When the review has ended, the next release with a changed extension sends it, or push it sooner by
hand with the **Stores** workflow (below).

Any other refusal fails the step with the store's message (after the record is written, the version pending) while
the GitHub Release is already published: fix the cause and use **Re-run failed jobs**, or the Stores workflow. The
other store still runs.

### Publishing a release to the stores by hand

`.github/workflows/stores.yml` (**Actions → Stores → Run workflow**) uploads and submits the store package of an
existing release, for example after a review ended:

```bash
gh workflow run stores.yml -f tag=v1.117.26      # the newest final release, usually
gh run watch "$(gh run list --workflow stores.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

- **Inputs:** `tag`, a final release (`v<x.y.z>`); a draft or pre-release is refused. Use the newest one: a store only
  takes a version higher than the one it has. `force` (default off): upload even when the store already has this
  content (`gh workflow run stores.yml -f tag=v1.31.0 -f force=true`), for example after a rejected submission.
- It downloads `yoda-tester-<version>-store.zip` (`yoda-reporter-<version>-store.zip` before 1.15.0) from that
  GitHub Release, never builds anything, and runs the same `.github/scripts/tester-store.sh` with the same secrets,
  in the `release` environment: a store whose last sent package has the same content, or a newer version, is
  skipped unless `force`; a store without its secrets is skipped; one still in review warns again. It updates the
  `extension-store-state.json` record, and shares a concurrency group with the release workflow's stores job, so the
  two never write it at once.
- Run it from `main` (the default). If the `release` environment is later limited to `v*` tags (one-time setup,
  step 3), add `main` to its allowed branches too, or the run cannot read the secrets; the workflow publishes only
  files that are already on a release.

The secrets live where the other release secrets do: in the `release` environment (`gh secret set --env release
NAME`), or at the repository level until one-time setup step 3 moves them. `gh secret set NAME` prompts for the
value without echoing it; `< file` reads a file. Never paste a value into an issue, a commit or a chat.

### Chrome Web Store API credentials

The method the Chrome Web Store recommends for automation: a Google Cloud **service account** added to the
publisher. Three secrets: `CWS_EXTENSION_ID`, `CWS_PUBLISHER_ID`, `CWS_SERVICE_ACCOUNT_KEY`.

1. In the [Google Cloud console](https://console.cloud.google.com), create a project (for example `yoda-release`)
   with the same Google account as the Chrome Web Store publisher.
2. **APIs & Services → Library**, search **Chrome Web Store API**, **Enable**.
3. **IAM & Admin → Service accounts → Create service account**, name `yoda-cws-publisher`. Grant it no roles.
4. Open it → **Keys → Add key → Create new key → JSON**. A `.json` file downloads. (If Google refuses because key
   creation is disabled by an organisation policy, `iam.disableServiceAccountKeyCreation`, use a project outside
   that organisation; a personal Google account has no such policy.)
5. In the [Developer Dashboard](https://chrome.google.com/webstore/devconsole) → **Account**: under **Service
   account**, add the service account's email (`yoda-cws-publisher@<project>.iam.gserviceaccount.com`) and save.
   A publisher has one service account.
6. Still in **Account** (publisher settings): copy the **Publisher ID**.
7. Store the three secrets, then delete the downloaded key file:

   ```bash
   gh secret set --env release CWS_EXTENSION_ID          # the item ID (docs/store, first upload step 2)
   gh secret set --env release CWS_PUBLISHER_ID          # the Publisher ID
   gh secret set --env release CWS_SERVICE_ACCOUNT_KEY < yoda-cws-publisher-*.json
   rm yoda-cws-publisher-*.json
   ```

   (Without the `release` environment yet: drop `--env release`.)

The next final release's **stores** log then shows `Chrome Web Store: uploaded.` and `submitted (PENDING_REVIEW)`.
To revoke: delete the key in the Cloud console (or remove the service account in the dashboard).

### Edge Add-ons API credentials

Free, in Partner Center. Three secrets: `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY`.

1. After the first upload by hand ([docs/store](store/README.md#first-upload-to-edge-add-ons-optional-free)), open
   [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/public/login?ref=dd) → **Microsoft
   Edge** → **Publish API**.
2. If asked, **Enable** the new API experience, then **Create API credentials** (it can take a few minutes).
   Copy the **Client ID** and the **API key** (shown once). Note the key's **expiry date**: Partner Center shows
   it; create a new key before then (an expired key makes the step fail with HTTP 401 and a hint).
3. The **Product ID** is in **Microsoft Edge → Overview → the extension → Extension identity** (a GUID, also in
   the address bar after `microsoftedge/`).
4. Store them:

   ```bash
   gh secret set --env release EDGE_PRODUCT_ID
   gh secret set --env release EDGE_CLIENT_ID
   gh secret set --env release EDGE_API_KEY
   ```

