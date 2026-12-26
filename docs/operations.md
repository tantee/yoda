# Yoda operations runbook

The reference for the people who run Yoda. For a guided walk-through start with the
[install and upgrade guide](guides/install.md); the [admin guide](guides/admin.md) covers System settings in the
portal, and [docs/README.md](README.md) lists every guide.

How to install, configure, upgrade, back up and troubleshoot a production Yoda. Every hostname here is a
placeholder (`portal.example.org`, `sso.example.org`, `gitlab.example.org`, `registry.example.org`,
`files.example.org`, `smtp.example.org`); use your own. Secrets live only in the deploy host's `.env` (mode `600`),
in System settings (encrypted with the master key, section 4a), in GitHub repository secrets and in GitLab CI/CD
variables, never in the repository, tickets or chat. Releases are published on GitHub (GitHub Release assets and
`ghcr.io/tantee/yoda` images, [docs/releasing.md](releasing.md)); `files.example.org` and `registry.example.org`
stand for an optional internal mirror.

Contents:

1. [Prerequisites](#1-prerequisites)
2. [Keycloak](#2-keycloak)
3. [Settings](#3-settings)
4. [First install](#4-first-install)
   - [4a. Bootstrap volume and master key](#4a-bootstrap-volume-and-master-key)
   - [4b. Built-in HTTPS proxy](#4b-built-in-https-proxy)
5. [Upgrade and rollback](#5-upgrade-and-rollback)
6. [Backups and restore](#6-backups-and-restore)
7. [GitLab and GitHub integration (code hosts)](#7-gitlab-and-github-integration-code-hosts)
   - [7a. Yoda Tester (browser extension)](#7a-yoda-tester-browser-extension)
8. [Runners](#8-runners)
9. [Email, LINE and Telegram](#9-email-line-and-telegram)
10. [Rotating secrets](#10-rotating-secrets)
11. [Troubleshooting](#11-troubleshooting)

## 1. Prerequisites

- **Host.** One Linux server (4 CPU, 8 GB RAM and enough disk for the database, the files bucket and 14 days of
  backups is a reasonable start) with Docker Engine 24+ and the Compose plugin v2.24+. A deploy user that may
  run `docker` (member of the `docker` group), and, for an internal GitLab mirror's deploy job, an SSH key pair
  (section 5).
- **Registry access.** The host pulls the public images from `ghcr.io/tantee/yoda` (no login; outbound HTTPS to
  `ghcr.io` and `github.com`). **From an internal mirror** instead (D1, [releasing](releasing.md#internal-mirror)):
  create a GitLab **deploy token** on the mirror project with the `read_registry` scope only, and log in once on
  the host as the deploy user: `docker login registry.example.org` (the user name and token are entered
  interactively, so they stay out of shell history; `install.sh` runs this for you for a registry other than
  ghcr.io when there is no saved login).
- **Tools for `install.sh`:** `curl`, `sha256sum` (or `shasum`), `tar` and `minisign` (to check the release
  signature). `install.sh` checks them and Docker first, names what is
  missing or too old (found vs needed), and on Debian, Ubuntu and the RHEL family offers to install it with sudo
  (section 4).
- **DNS and TLS.** By default (1.4.0 and later) the **built-in HTTPS proxy** (Caddy, section 4b) terminates HTTPS
  on ports 80 and 443 of the host: ports 80 and 443 must be free there and open to the staff PCs (with ufw:
  `sudo ufw allow 80,443/tcp`). It serves the server's address with its own internal CA from the first start, and
  the public name (`https://portal.example.org`, its DNS pointing at the host) with the internal CA, the
  organisation's certificate or Let's Encrypt, as set in the app. An organisation with its own reverse proxy
  (nginx, Traefik, a load balancer) installs with `--no-proxy` (`YODA_PROXY_ENABLED=false`) and has it forward
  `https://portal.example.org` to the portal on `PORTAL_PORT` (3000). Only the portal is public:
  - The prod overlay publishes the portal (`PORTAL_PORT`, 3000) and core (`CORE_PORT`, 4000) on `127.0.0.1`
    only, for the built-in proxy or a reverse proxy on the same host. Core is not exposed to users. When your own proxy runs on another
    machine, set `PORTAL_BIND` (and `CORE_BIND` only if that proxy also serves core's `/mcp`, section 8) to the
    host's internal address and firewall the ports to the proxy.
  - Postgres and RustFS publish no ports in production. Reach them through compose (`dc`, section 4): the
    database with `dc exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`, the bucket with
    `dc run --rm --no-deps --entrypoint bash backup -c 'source /opt/backup/lib.sh && setup_store && rclone lsf "store:$S3_BUCKET"'`
    (the backup image has `rclone` and the storage credentials). The RustFS web console is off in production.
  - Readiness (`/ready` on core, `/api/ready` through the portal) reports which dependency is down. Let the
    load balancer's health check use it, but **do not expose it beyond the load balancer**: deny
    `/api/ready` at the reverse proxy for outside clients.
  - Webhooks from GitLab, LINE and Telegram reach core through the portal's `/api` proxy, so the portal must be
    reachable from them (LINE and Telegram need a public HTTPS URL with a valid certificate).
- **Reaching the setup wizard.** With the built-in proxy, the first open of `/setup` is
  `https://<server address>/setup` (`install.sh` and `deploy.sh` print it), from any PC that reaches the host: the
  browser warns about the internal CA's certificate until the PC trusts its root (section 4b). With `--no-proxy`,
  it goes through your reverse proxy (`https://portal.example.org/setup`) or, before that exists, an SSH tunnel to
  the loopback-only portal: `ssh -L 3000:127.0.0.1:3000 <deploy host>`, then `http://127.0.0.1:3000/setup`.
  **Setup over plain HTTP (D8).** The public URL must be `https://`, unless its host is this machine:
  `localhost`, a `*.localhost` name, 127.0.0.0/8 (`127.0.0.1`) or `::1`. The wizard and System settings → General
  refuse anything else on `http://` (a LAN address such as `http://10.0.0.5:3000`, a host name, `0.0.0.0`) with
  `https_required`, and setup does not finish while such a URL is in effect (also one set in `PORTAL_URL`):
  browsers allow the portal's Keycloak sign-in only on https or localhost, so nobody could sign in. The wizard
  page itself may be plain HTTP (the tunnel is), and says so. To put HTTPS in front: a reverse proxy with a
  certificate for the portal's name, forwarding to `PORTAL_PORT` (3000) and passing `Host` and the
  `X-Forwarded-*` headers (section 5), plus `YODA_TRUSTED_PROXY_HOPS=2` in `.env` and a restart; or the built-in
  proxy (section 4b, the default), which sets all of that itself.
- **Outbound network.** Core needs HTTPS to the AI providers, to GitLab, to `api.line.me` and
  `api.telegram.org` when those channels are used, and SMTP to the mail relay.

## 2. Keycloak

Yoda signs everyone in through the organisation's Keycloak (OpenID Connect). The dev realm in
`infra/keycloak` is for development only; never import it in production.

Owner checklist (realm `yoda` here; an existing organisation realm works the same way):

- [ ] **Client** `yoda-portal`: OpenID Connect, **Client authentication off** (public client), **Standard
      flow** on, direct access grants off, **PKCE method `S256`** (Advanced → Proof Key for Code Exchange).
      Valid redirect URIs `https://portal.example.org/*`, valid post-logout redirect URIs
      `https://portal.example.org/*`, web origins `https://portal.example.org`.
- [ ] **Claims in the access token:** `preferred_username` (default), and a **Group Membership** mapper named
      `groups` with **Full group path** on and **Add to access token** on. `azp` must equal the client id, which
      Keycloak does for tokens issued to `yoda-portal`.
- [ ] **Employee ID (optional, staff directory 1.73):** a **User Attribute** mapper with user attribute
      `employee_id`, token claim name `employee_id`, **Add to access token** on, and the attribute in the realm's
      **User profile**. **Hard requirement:** users may only view it and never edit it (edit: `admin` only), and
      **Unmanaged attributes** is *Disabled* or administrators only, never *Enabled*. A user who can edit the claim
      can link themselves to someone else's staff record. Fill it from your directory (a read-only LDAP attribute
      mapper, section 4c) or by hand. Yoda then links each person to their staff record on sign-in, by this ID only
      (section 8g).
- [ ] **Staff group**, e.g. `/it-dev`, with every IT staff member in it. `STAFF_GROUP` is its full path.
      Everyone else who signs in is a requester. An admin can override staff status per person in
      Admin → People.
- [ ] **First admin:** the setup wizard's last step (claim) signs you in through Keycloak and makes you admin;
      later admins are made in Admin → People. (An env-based install can still set `BOOTSTRAP_ADMINS` to Keycloak
      usernames before those people first sign in; it applies only when a person is first created.)
- [ ] **Issuer:** the browser-facing issuer, e.g. `https://sso.example.org/realms/yoda` (it must equal the
      token's `iss`), entered in the wizard's sign-in step, which tests discovery, the signing keys and the
      client. If core cannot reach the public Keycloak URL, also give the internal certs URL (JWKS URL); tokens
      are still checked against the issuer. The portal no longer needs `NUXT_PUBLIC_KEYCLOAK_*`: it reads where
      to sign in from core's `/public-config`. After setup, the sign-in values change only through `/recovery`
      (section 11), so a mistake there can never lock every admin out.

### Yoda themes (optional)

`infra/keycloak/themes/yoda` is Yoda's look for Keycloak (design: `docs/design/keycloak-theme.md`): the portal's
navy and blue, IBM Plex Sans Thai and IBM Plex Sans (bundled with their OFL licence, no CDN), Thai first with
English. It has three parts, each optional:

- **login**: every sign-in page (sign-in, forgot and new password, authenticator setup and code, verify email, page
  expired, errors, sign-out, terms), on top of Keycloak's `base` login theme;
- **account**: Keycloak's account console (`keycloak.v3`) in Yoda's colours, fonts and logo;
- **email**: Keycloak's emails with a Yoda header, in HTML and plain text.

Built for Keycloak 26 (the built-in Keycloak, section 4c, uses all three and needs none of this). Install it on
the organisation's Keycloak in one of two ways:

- **Copy the folders.** Copy both theme folders, `infra/keycloak/themes/yoda` and `infra/keycloak/themes/yoda-plain`
  (the login theme without the fun touches, see below), to `/opt/keycloak/themes/` on every Keycloak node (or mount
  `infra/keycloak/themes` there read-only in a container). A theme folder needs no build step.
- **Theme JAR** (when the server is built or images are baked). From `infra/keycloak/themes`, add a
  `META-INF/keycloak-themes.json` listing both themes and zip it with both theme folders under `theme/`:

  ```bash
  mkdir -p /tmp/yoda-theme/META-INF /tmp/yoda-theme/theme
  cp -r infra/keycloak/themes/yoda infra/keycloak/themes/yoda-plain /tmp/yoda-theme/theme/
  echo '{"themes": [{"name": "yoda", "types": ["login", "account", "email"]}, {"name": "yoda-plain", "types": ["login"]}]}' > /tmp/yoda-theme/META-INF/keycloak-themes.json
  (cd /tmp/yoda-theme && zip -r ../yoda-keycloak-theme.jar META-INF theme)
  ```

  Put `yoda-keycloak-theme.jar` in `/opt/keycloak/providers/`, then run `kc.sh build` (or rebuild the image) and
  restart.

Then, in the admin console for the realm Yoda uses:

- [ ] **Realm settings → Themes:** login theme `yoda`, and if you like account theme `yoda` and email theme
      `yoda`. If the realm is shared with other systems, set the login theme on the client instead
      (**Clients → yoda-portal → Settings → Login settings → Login theme**) so only Yoda's sign-in changes (account
      and email themes are per realm).
- [ ] **Realm settings → Localization:** internationalisation on, supported locales `th` and `en`, default `th`.
      The portal sends its language as `ui_locales`, so the page follows the language chosen in the portal.
- [ ] Optional: **Realm settings → General → Display name** `Yoda` (emails name the account by it).

Fun touches on the sign-in page (docs/design/jedi-touch.md): the theme shows a faint starfield, the fun mark and
one playful line by default, on the sign-in page only. On an organisation's Keycloak the portal's admin switch
(side menu ระบบ → งบประมาณ AI / System → AI budget, card "Fun touches", switch "Playful touches in the portal")
cannot reach it, so the sign-in page has its own switch. Pick one:

- [ ] **Environment variable:** set `YODA_LOGIN_FUN_MODE=false` on the Keycloak server (read through the theme
      property `funMode=${env.YODA_LOGIN_FUN_MODE:true}`), then restart Keycloak.
- [ ] **Plain theme:** choose `yoda-plain` instead of `yoda` as the login theme (both folders are installed
      above; `yoda-plain` is a two-line child of `yoda` with `funMode=false`).

Caching: production Keycloak caches themes and templates in memory (`--spi-theme-cache-themes`,
`--spi-theme-cache-templates`), keeps a gzip copy of each theme file under its `data/tmp`, and tells browsers to
keep the files for 30 days (`--spi-theme-static-max-age`) under a path that changes only with Keycloak's version.
So after updating the files: set `YODA_THEME_REV` on the Keycloak server to a new value (the pages add it to their
CSS links, so browsers fetch the new files), and recreate the container or clear `data/tmp/kc-gzip-cache`, then
restart every node. Never turn the caches off in production; `start-dev` turns them off for development.

## 3. Settings

Configure Yoda in the portal: the setup wizard on the first install (section 4), then **Admin → System settings**
(การตั้งค่าระบบ). Nothing in the deploy host's `.env` is required for a standard install. Every setting can still
be forced from the environment: a variable set in `.env` (next to the compose files; compose reads it for
interpolation) wins over the database, and the setting shows **Set by environment** with the variable's name and
cannot be changed in the UI until the line is removed. Precedence is env, then System settings, then the default.
`YODA_VERSION` (and, after `install.sh`, `YODA_IMAGE_PREFIX`) live in `release.env` beside it, written by
`deploy.sh`.

Every name below is read by core (`apps/core/src/config.ts`), by the portal (`NUXT_*`, read at runtime) or by
`docker-compose.prod.yml`; a test keeps these tables in sync with them and with the settings registry.
"Fixed" means the prod overlay sets the value itself and ignores `.env`. **UI setting** is the System settings
page that holds it ("bootstrap" ones never are: they are needed before the database can be read); **Apply** is
when a change in the UI takes effect: *live* at once on every core instance, *live (reconnects)* at once with a
fresh connection to that service, *restart* after `dc up -d --no-build` (flagged in the UI).

Bootstrap only: release and host (compose reads them before any container exists):

| Variable | Purpose | Required | Example |
| --- | --- | --- | --- |
| `YODA_IMAGE_PREFIX` | Registry path of the images; compose uses `<prefix>/<name>:<version>`. `install.sh` pins it in `release.env` (from the bundle); `deploy.sh` uses `ghcr.io/tantee/yoda` when it is set nowhere (never Docker Hub) | optional (`ghcr.io/tantee/yoda`) | `registry.example.org/group/yoda` |
| `YODA_VERSION` | Release tag to run; `deploy.sh` pins it in `release.env`, never in `.env` (compose refuses to start without it) | yes, in `release.env` | `1.128.1` |
| `YODA_CORE_DIGEST` | Manifest digest of the core image; compose then runs `<prefix>/core:<version>@<digest>`. `deploy.sh` pins it in `release.env` from the signed `bundle.env` of the same release (any prefix: a digest names content), else empty (the tag); never set it by hand | no (`deploy.sh`) | `sha256:4f…` |
| `YODA_PORTAL_DIGEST` | Manifest digest of the portal image; compose then runs `<prefix>/portal:<version>@<digest>`. `deploy.sh` pins it in `release.env` from the signed `bundle.env` of the same release (any prefix: a digest names content), else empty (the tag); never set it by hand | no (`deploy.sh`) | `sha256:4f…` |
| `YODA_RUNNER_DIGEST` | Manifest digest of the runner image; compose then runs `<prefix>/runner:<version>@<digest>`. `deploy.sh` pins it in `release.env` from the signed `bundle.env` of the same release (any prefix: a digest names content), else empty (the tag); never set it by hand | no (`deploy.sh`) | `sha256:4f…` |
| `YODA_BACKUP_DIGEST` | Manifest digest of the backup image; compose then runs `<prefix>/backup:<version>@<digest>`. `deploy.sh` pins it in `release.env` from the signed `bundle.env` of the same release (any prefix: a digest names content), else empty (the tag); never set it by hand | no (`deploy.sh`) | `sha256:4f…` |
| `CORE_PORT` | Host port for core | optional (`4000`) | `4000` |
| `CORE_BIND` | Host address core is published on | optional (`127.0.0.1`) | `127.0.0.1` |
| `PORTAL_PORT` | Host port for the portal | optional (`3000`) | `3000` |
| `PORTAL_BIND` | Host address the portal is published on; another address only for a proxy on another machine | optional (`127.0.0.1`) | `10.0.0.5` |
| `PORT` | Port core listens on inside its container | fixed (`4000`) | `4000` |

The built-in HTTPS proxy (section 4b). The public name, the certificate mode and the ACME email are settings of
**Network / HTTPS** (the setup wizard and System settings): in `.env` they win and show locked there (an install
made with `install.sh --with-proxy` before 1.4.0 has them). The rest is bootstrap only:

| Variable | Purpose | Required | Example |
| --- | --- | --- | --- |
| `YODA_PROXY_ENABLED` | In `.env`: `false` turns the proxy off (your own reverse proxy; `install.sh --no-proxy` writes it), `true` turns it on for an install deployed without it; not set: on, except for an install whose last deploy had it off. `deploy.sh` then pins it in `release.env` on every deploy, `true` with the proxy and empty without, and compose gives core and the portal `YODA_TRUSTED_PROXY_HOPS=2` only for `true` (unless `.env` sets the hops). Any other value stops the deploy (exit 2) | optional | `false` |
| `YODA_PROXY_DOMAIN` | The public name staff open (setting `proxy.domain`; set it in Network / HTTPS). The public URL follows it: `https://<name>`, with `:<port>` when `YODA_PROXY_HTTPS_PORT` is not 443. Its DNS must point at this host | optional (in the app) | `portal.example.org` |
| `YODA_PROXY_CERT_MODE` | The public name's certificate (setting `proxy.certMode`): `internal` (Caddy's own CA), `files` (the organisation's certificate, uploaded in the app; from `.env`, without an upload, `proxy/certs/cert.pem` and `key.pem`) or `acme` (Let's Encrypt; only for a host reachable from the internet on 80 and 443) | optional (`internal`) | `files` |
| `YODA_PROXY_ACME_EMAIL` | `acme` only: the address Let's Encrypt writes to about the certificate (setting `proxy.acmeEmail`) | with `acme` | `it@example.org` |
| `YODA_PROXY_ACME_CA` | `acme` only: the ACME directory. Unset or empty, compose passes Let's Encrypt's production directory (the only issuer: no fallback to another CA); `deploy.sh` refuses a value that is not an `https://` URL. Let's Encrypt's staging directory makes trial certificates (browsers do not trust them; remove the line for a real one) | optional | `https://acme-staging-v02.api.letsencrypt.org/directory` |
| `YODA_PROXY_ADDRESS` | The server's address: the certificate a browser gets for an address it typed, and the address `deploy.sh` prints for `/setup`. `deploy.sh` finds it (the default route's source address) and pins it in `release.env`; set it in `.env` (an IPv4 address or a host name) when it guesses wrong, such as behind NAT | optional (found) | `192.0.2.10` |
| `YODA_HOST_NAMES` | The server's host names (comma-separated), with their own internal-CA certificates; `deploy.sh` pins `hostname` and `hostname -f` unless `.env` sets them | optional (found) | `yoda-01,yoda-01.example.org` |
| `YODA_PROXY_CA_LABEL` | The name in the internal CA's root (`Yoda <label> internal CA root`), applied when the CA is made on the first start; `deploy.sh` pins the `YODA_PROXY_DOMAIN` of an older install, else the host name | optional (pinned) | `yoda-01` |
| `YODA_PROXY_HTTPS_PORT` | HTTPS port of the proxy, on the host and inside its container | optional (`443`) | `443` |
| `YODA_PROXY_HTTP_PORT` | HTTP port of the proxy (redirects to HTTPS; ACME's challenge) | optional (`80`) | `80` |
| `YODA_PROXY_BIND` | Host address the proxy's ports are published on | optional (`0.0.0.0`, all) | `10.0.0.5` |
| `YODA_PROXY_STATE_DIR` | Where core writes the proxy's site file (the `proxy-state` volume) | fixed (`/var/lib/yoda-proxy`) | `/var/lib/yoda-proxy` |
| `YODA_PROXY_ADMIN_SOCKET` | The proxy's admin API socket core applies changes through (the `proxy-admin` volume) | fixed (`/run/yoda-proxy/admin.sock`) | `/run/yoda-proxy/admin.sock` |

The built-in Keycloak (section 4c; `install.sh --with-keycloak`). Bootstrap only: which Keycloak sign-in uses is
chosen in the setup wizard, and its realm follows the public URL by itself:

| Variable | Purpose | Required | Example |
| --- | --- | --- | --- |
| `YODA_KEYCLOAK_ENABLED` | In `.env`: `true` runs the built-in Keycloak (`install.sh --with-keycloak` writes it). `deploy.sh` then pins it in `release.env` on every deploy (`true`, while it is on) with the `keycloak` compose profile, so `init`, `migrate`, core, the proxy and the backups follow. It needs the built-in proxy and the bundled Postgres; any other value than `true` or `false` stops the deploy (exit 2) | optional | `true` |
| `YODA_KEYCLOAK_ADMIN_ALLOW` | The client addresses Keycloak's admin console and master realm answer through the proxy (Caddy `client_ip` ranges, space-separated); everyone else gets 403 there. Sign-in itself (realm `yoda`) is open to all | optional (`private_ranges`: the LAN and this host) | `192.168.10.0/24 127.0.0.1/8` |
| `YODA_KEYCLOAK_URL` | Where core reaches Keycloak inside compose | fixed (`http://keycloak:8080/auth`) | `http://keycloak:8080/auth` |
| `YODA_KEYCLOAK_CLIENT_SECRET_FILE` | Core's `yoda-core` client secret (generated by `init`) | fixed (`/var/lib/yoda/core/keycloak-client-secret`) | `/var/lib/yoda/core/keycloak-client-secret` |
| `YODA_KEYCLOAK_TRUSTSTORE_DIR` | Where core writes the directory's internal CA for the built-in Keycloak (the `keycloak-truststore` volume, section 4c) | fixed (`/var/lib/yoda-keycloak-truststore`) | `/var/lib/yoda-keycloak-truststore` |
| `YODA_LOGIN_FUN_MODE` | The Yoda login theme's playful touches on the built-in Keycloak's sign-in page (section 2, "Yoda themes"; the portal's own switch reaches it too): `false` turns them off for good | optional (`true`) | `false` |
| `YODA_KEYCLOAK_THEME_REV` | The Yoda themes' revision on the built-in Keycloak: `deploy.sh` pins a checksum of `infra/keycloak/themes` in `release.env`, so a release that changes the themes recreates Keycloak and cache-busts the CSS links (section 4c, "Look and branding"). Never set it yourself | set by deploy | |

Bootstrap only: database and storage (generated into the bootstrap volume when empty, section 4a; shown
read-only in System settings → Storage):

| Variable | Purpose | Required | Example |
| --- | --- | --- | --- |
| `POSTGRES_USER` | Database owner created on a fresh volume | optional (`yoda`) | `yoda` |
| `POSTGRES_PASSWORD` | Its password; only applied when the volume is created. Empty: generated into the bootstrap volume (section 4a); set, it is copied there | optional | `<random 32 chars>` |
| `POSTGRES_DB` | Database name | optional (`yoda`) | `yoda` |
| `DATABASE_URL` | Core, `migrate` and `backup` connection. Empty: derived from the bootstrap volume (host `postgres`); set it for an external Postgres | optional | `postgres://yoda:<password>@postgres:5432/yoda` |
| `MIGRATE_ON_START` | Core migrates on start; production runs the `migrate` service instead | fixed (`false`) | `false` |
| `S3_ENDPOINT` | Object storage endpoint | fixed (`http://rustfs:9000`) | `http://rustfs:9000` |
| `S3_REGION` | Storage region | optional (`us-east-1`) | `us-east-1` |
| `S3_BUCKET` | Bucket for uploaded files, created on start | optional (`yoda`) | `yoda` |
| `S3_ACCESS_KEY` | Storage access key; also RustFS's own credentials. Empty: generated into the bootstrap volume; set, it is copied there | optional | `<random 20 chars>` |
| `S3_SECRET_KEY` | Storage secret key (as `S3_ACCESS_KEY`) | optional | `<random 40 chars>` |

Bootstrap only: master key and settings import (installer proposal §3.5, §6):

| Variable | Purpose | Required | Example |
| --- | --- | --- | --- |
| `YODA_MASTER_KEY` | Master key for secrets saved in the admin settings, base64 of 32 bytes; never stored in the database. Empty: no secrets stored there (env secrets still work); a wrong key starts core in recovery | optional | `<openssl rand -base64 32>` |
| `YODA_MASTER_KEY_FILE` | File holding the master key instead; `YODA_MASTER_KEY` wins when both are set | fixed (`/var/lib/yoda/core/master-key`) | `/var/lib/yoda/core/master-key` |
| `YODA_BOOTSTRAP_FILE` | The bootstrap volume's `bootstrap.env`: fills `DATABASE_URL` and the S3 keys when env leaves them empty (core, `migrate`, `backup`) | fixed (`/var/lib/yoda/bootstrap.env`) | `/var/lib/yoda/bootstrap.env` |
| `YODA_DEV_SKIP_SETUP` | Dev only: setup counts as done without the setup wizard. Never set in production | optional (`false`) | `true` |
| `YODA_SETTINGS_IMPORT` | `false` = env secrets are not copied into the database on start (other values still are) | optional (`true`) | `true` |
| `YODA_TRUSTED_PROXY_HOPS` | How many proxies in front of core add a believed `X-Forwarded-For` entry; decides the client address in rate limits, the audit log and break-glass alerts. `1` = the portal only (the portal published directly, or reached through an SSH tunnel). Set `2` when a reverse proxy (nginx, Caddy, a load balancer) sits in front of the portal and adds `X-Forwarded-For`; otherwise every browser shows as the reverse proxy's address. Never higher than the proxies really there: a client could then choose its own address. The portal reads it too: with `1` it tells core its own `Host` (what the setup wizard detects as the public URL) and honours an incoming `X-Forwarded-Proto: https` (upgrade only); with `2` it passes on the reverse proxy's scheme and host, so the proxy must set them (see the upgrade notes in section 5) | optional (`1`) | `2` |
| `YODA_EXTENSION_DIRS` | Comma-separated directories where core finds the Yoda Tester zip and CRX it serves at `/extension/download/:file` and `/extension/updates.xml`; the first directory holding a file wins | optional (`/srv/yoda-extension,/app/extension`) | `/srv/yoda-extension,/app/extension` |
| `YODA_OUTBOUND_ALLOW_LOOPBACK` | Dev only: the admin settings tests may connect to loopback (the dev fakes). Never set in production | optional (`false`) | `false` |

In production core reads the master key from the bootstrap volume (section 4a): the `init` service generates it,
or copies `YODA_MASTER_KEY` there when `.env` sets it (so core itself never gets the key in its environment).
In development core reads the repository's `.env` (`pnpm dev` or `pnpm --filter @yoda/core dev`), so set
`YODA_MASTER_KEY` there.

On start core copies every env value it reads into the database (D4; secrets too, with a usable master key and
`YODA_SETTINGS_IMPORT` not `false`). In System settings such a value shows **Imported from environment**. So
**removing a variable from `.env` does not turn the feature off**: after the restart the imported value stays in
effect, now editable. To really disable something (email, LINE, Telegram, GitLab, an AI provider), remove the
variable and restart, then clear the value in System settings (for a secret, **Remove**), or switch the channel
off there. With `YODA_SETTINGS_IMPORT=false` (or no usable master key) env secrets are not copied, so removing one
disconnects that service until it is entered in System settings. The prod compose file passes every setting the
UI can edit with an empty default, and an empty value counts as unset, so a variable that is not in `.env` never
locks anything (only bootstrap values such as the ports and S3 have compose defaults). The portal reads the organisation name and line, its links and
where to sign in from core's `GET /api/public-config`, so those are edited in System settings (a
`NUXT_PUBLIC_*` value in `.env` still wins and locks it). The `backup` container reads the backup time and the
days kept from the database too (section 6), so they are edited in System settings → Backups.

A setting saved in the database applies without a restart, on every core instance: each one listens for
`NOTIFY settings_changed` (key names only, never values) and reloads its settings, and reloads them again after
any reconnect. That needs a session-pinned database connection, so a `DATABASE_URL` through PgBouncer in
transaction mode breaks it. `AI_WORKERS` and `MCP_ENABLED` still need a restart: a change to either is flagged as restart-required.

Saving a secret (or a sign-in setting) in the admin settings needs a sign-in within the last 10 minutes: core
reads the access token's `auth_time` claim, and the portal signs in again when it is older. Keycloak puts
`auth_time` in access tokens through the realm's default **basic** client scope (Keycloak 25 and later); keep that
scope on the `yoda-portal` client, or every secret save is refused with `reauth_required`. The settings **Test**
buttons connect only through core's outbound guard: private addresses are allowed, cloud metadata, link-local and
loopback addresses and the compose service names are not, and redirects are not followed. The service names'
addresses and core's own are looked up once at start and blocked too; that is best effort, since a container
restarted later may get an address not on the list, and other containers on the compose network (private
addresses, like the hospital's own hosts) stay reachable by design.

Backups (section 6; the `backup` container reads System settings → Backups every minute, and a value set here wins):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `BACKUP_AT` | Daily backup time, Asia/Bangkok | Backups | within a minute | optional (`02:00`) | `02:00` |
| `BACKUP_KEEP_DAYS` | Days of backups kept on the `backups` volume | Backups | within a minute | optional (`14`) | `14` |

Sign-in (section 2):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `OIDC_ISSUER` | Keycloak realm issuer, as in the token's `iss`. Empty: core starts in setup mode and refuses every sign-in with `503 not_configured` until it is set | Sign-in (the wizard, then `/recovery`) | live (reconnects) | optional | `https://sso.example.org/realms/yoda` |
| `OIDC_CLIENT_ID` | Client id; tokens' `azp` must match | Sign-in | live (reconnects) | optional (`yoda-portal`) | `yoda-portal` |
| `OIDC_JWKS_URL` | Internal URL for the signing keys, when core cannot reach the issuer | Sign-in (the wizard, then `/recovery`) | live (reconnects) | optional | `http://keycloak.internal.example.org/realms/yoda/protocol/openid-connect/certs` |
| `STAFF_GROUP` | Full path of the staff group | Sign-in | live | optional (`/it-dev`) | `/it-dev` |
| `BOOTSTRAP_ADMINS` | Usernames made admin on first sign-in, comma-separated | read-only (Sign-in) | live | optional | `somchai.p` |

Portal:

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `NUXT_CORE_URL` | Where the portal's `/api` proxy sends requests | — (bootstrap) | restart | fixed (`http://core:4000`) | `http://core:4000` |
| `NUXT_PUBLIC_KEYCLOAK_URL` | Deprecated: browser-facing Keycloak base URL. Empty: derived from `OIDC_ISSUER` (`<url>/realms/<realm>`) via `/public-config`; set, it wins, and core logs loudly at start when it disagrees with `OIDC_ISSUER` | — (bootstrap) | restart | optional | `https://sso.example.org` |
| `NUXT_PUBLIC_KEYCLOAK_REALM` | Deprecated: realm (as `NUXT_PUBLIC_KEYCLOAK_URL`) | — (bootstrap) | restart | optional | `yoda` |
| `NUXT_PUBLIC_KEYCLOAK_CLIENT_ID` | Deprecated: public client; empty = `OIDC_CLIENT_ID` | — (bootstrap) | restart | optional | `yoda-portal` |
| `NUXT_PUBLIC_RUNNER_DOCS_URL` | Setup docs linked from the Runners page | General | live | optional (README "Runners", which links to `docs/development.md`) | `https://portal.example.org/docs/runners` |
| `NUXT_PUBLIC_LINE_ADD_FRIEND_URL` | The LINE Official Account's add-friend link, shown when linking LINE | LINE | live | optional | `https://line.me/R/ti/p/@example` |
| `NUXT_PUBLIC_ORG_LINE` | Organisation line at the foot of the side menu, e.g. the department or hospital name | General | live | optional (empty: no line) | `ฝ่ายเทคโนโลยีสารสนเทศ` |
| `PORTAL_URL` | The portal's public base URL, used in links in emails, chats and GitLab issues; also System settings → General | General | live | optional (`http://localhost:3000`) | `https://portal.example.org` |

AI (since 1.8.0 the providers are a list in *System settings › AI*: add, name, switch off and remove providers,
several of one type too; their keys are one encrypted, write-only secret. The variables below still set the three
providers that were fixed slots before 1.8.0, with the ids `anthropic`, `openai` and `custom`: a field set here wins
and is locked in the UI, and a key set here also locks that provider's type and URL):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | Anthropic API key; jobs on a provider without a key are unavailable | AI | live (reconnects) | optional | `<from the provider console>` |
| `OPENAI_API_KEY` | OpenAI (or compatible) API key | AI | live (reconnects) | optional | `<from the provider console>` |
| `OPENAI_BASE_URL` | Base URL of an OpenAI-compatible provider | AI | live (reconnects) | optional | `https://llm.example.org/v1` |
| `AI_OPENAI_PRESET` | Provider preset of the `openai` slot (`openai`, `ollama`, `vllm`, `typhoon`, `openrouter`, `deepseek`, `groq`, `together`, `gemini`, `other`) | AI | live (reconnects) | optional (inferred from `OPENAI_BASE_URL`) | `openai` |
| `AI_CUSTOM_PRESET` | Provider preset of the second OpenAI-compatible slot (`custom:` models), same values | AI | live (reconnects) | optional (inferred from `AI_CUSTOM_BASE_URL`) | `ollama` |
| `AI_CUSTOM_BASE_URL` | Base URL of the second OpenAI-compatible provider | AI | live (reconnects) | optional | `http://10.0.0.20:11434/v1` |
| `AI_CUSTOM_API_KEY` | API key of the second provider (not needed for Ollama) | AI | live (reconnects) | optional | `<from the provider console>` |
| `AI_MODEL_DRAFT` | Model for drafting, briefs and the secretary, `provider:model`: the id of a provider in the list (the slots above are `anthropic`, `openai` and `custom`) | AI | live (reconnects) | optional (`anthropic:claude-opus-5-5`) | `anthropic:claude-opus-5-5` |
| `AI_MODEL_FAST` | Model for quick jobs and weekly summaries | AI | live (reconnects) | optional (`anthropic:claude-haiku-5-5`) | `anthropic:claude-haiku-5-5` |
| `AI_MODEL_DEEP` | Model for heavy one-shot generation (system designs, the SRS, mock UI sketches; 1.91.0), the AI drafts of people's tasks (1.117.28), the review of a design before its approval (1.117.41) and the data impact check (1.117.24); empty = the drafting model, and a runner does the data impact check. A project may have its own (admins, the project's AI budget tab) | AI | live (reconnects) | optional | `anthropic:claude-opus-5-5` |
| `AI_EMBEDDING_MODEL` | Embedding model; empty = trigram search only | AI | live (reconnects) | optional | `openai:text-embedding-3-small` |
| `AI_WORKERS` | AI jobs run at once | AI | restart | optional (`2`) | `2` |
| `DAILY_TASK_CAP` | Most automatic assignments per person per day (Asia/Bangkok) | General | live | optional (`8`) | `8` |

GitLab (section 7):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `GITLAB_URL` | GitLab base URL; empty = GitLab features off | GitLab | live (reconnects) | optional | `https://gitlab.example.org` |
| `GITLAB_TOKEN` | The bot user's access token (`api` scope) | GitLab | live (reconnects) | with `GITLAB_URL` | `<bot token>` |
| `GITLAB_WEBHOOK_SECRET` | Webhook secret token, at least 16 characters | GitLab | live | with `GITLAB_URL` | `<random 32 chars>` |

Runners (section 8):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `RUNNER_LEASE_SECONDS` | How long a runner's claim lasts without a heartbeat (at least 180) | Runners | live | optional (`600`) | `600` |
| `RUNNER_HOLD_HOURS` | How long a silent runner's run waits for that runner before the task goes back to the queue (0–168; 0: the lease alone decides) | Runners | live | optional (`24`) | `24` |
| `MCP_ENABLED` | Serve the runner MCP endpoint at `/mcp` | Runners | restart | optional (`true`) | `true` |
| `RUNNER_CORE_URL` | The URL runners use for core, handed to a runner when it pairs (`yoda-runner pair`); empty: the portal's `/api` | Runners | restart | optional | `https://yoda-core.example.org` |
| `YODA_RUNNER_TOKEN` | Server runner's token from the Runners page | — (runner container) | restart | with the `runner` profile | `yoda_rt_<shown once>` |
| `YODA_RUNNER_CORE_URL` | Core URL for the server runner | — (runner container) | restart | optional (`http://core:4000`) | `http://core:4000` |
| `YODA_RUNNER_ANTHROPIC_API_KEY` | Model key for the server runner's Claude Code | — (runner container) | restart | with the `runner` profile | `<from the provider console>` |
| `YODA_GIT_USERNAME` | Git user for clone and push | — (runner container) | restart | optional (`oauth2`) | `oauth2` |
| `YODA_GIT_PASSWORD` | Git token for clone and push (`write_repository`, limited to the repos) | — (runner container) | restart | with the `runner` profile | `<project or group access token>` |
| `YODA_RUNNER_GIT_NAME` | Commit author name | — (runner container) | restart | optional (`Yoda runner`) | `Yoda runner` |
| `YODA_RUNNER_GIT_EMAIL` | Commit author email | — (runner container) | restart | optional | `yoda-runner@example.org` |
| `YODA_RUNNER_CONFIG_FILE` | Runner config file mounted read-only (repos, executor; no token) | — (runner container) | restart | optional (`./runner-config.json`) | `./runner-config.json` |

Notifications (section 9):

| Variable | Purpose | UI setting | Apply | Required | Example |
| --- | --- | --- | --- | --- | --- |
| `SMTP_HOST` | Mail relay; host and `MAIL_FROM` both set = email configured | Email | live (reconnects) | optional | `smtp.example.org` |
| `SMTP_PORT` | Relay port | Email | live (reconnects) | optional (`587`) | `587` |
| `SMTP_SECURE` | `true` = TLS from the start (port 465); `false` = STARTTLS when offered | Email | live (reconnects) | optional (`false`) | `false` |
| `SMTP_USER` | Relay user | Email | live (reconnects) | optional | `yoda@example.org` |
| `SMTP_PASSWORD` | Relay password | Email | live (reconnects) | optional | `<relay password>` |
| `MAIL_FROM` | Sender address | Email | live | with `SMTP_HOST` | `Yoda <yoda@example.org>` |
| `LINE_CHANNEL_ACCESS_TOKEN` | LINE Messaging API channel access token (long-lived) | LINE | live (reconnects) | for LINE | `<from LINE Developers>` |
| `LINE_CHANNEL_SECRET` | LINE channel secret, the key of `X-Line-Signature` | LINE | live | for LINE | `<from LINE Developers>` |
| `LINE_API_URL` | LINE API base URL | — (bootstrap) | restart | optional (`https://api.line.me`) | `https://api.line.me` |
| `TELEGRAM_BOT_TOKEN` | Bot token from BotFather | Telegram | live (reconnects) | for Telegram | `<from BotFather>` |
| `TELEGRAM_BOT_USERNAME` | Bot username, without `@` | read-only (Telegram) | live | for Telegram | `example_yoda_bot` |
| `TELEGRAM_WEBHOOK_SECRET` | Webhook secret token, 16-256 of `A-Z a-z 0-9 _ -` | Telegram | live | for Telegram | `<random 48 chars>` |
| `TELEGRAM_API_URL` | Bot API base URL | — (bootstrap) | restart | optional (`https://api.telegram.org`) | `https://api.telegram.org` |
| `TELEGRAM_DELIVERY_MODE` | `webhook` (Telegram calls the public URL) or `polling` (core long-polls `getUpdates`; outbound only, no webhook secret needed). Set here, the card cannot switch it | read-only (Telegram card) | live | optional (`webhook`) | `polling` |
| `HTTPS_PROXY` | Outbound HTTP proxy for core's own connections (Telegram, LINE, AI providers), used only with `NODE_USE_ENV_PROXY=1` | — (bootstrap) | restart | optional | `http://proxy.example.org:3128` |
| `NO_PROXY` | Hosts core reaches directly, not through `HTTPS_PROXY` (comma-separated; `.example.org` covers a domain) | — (bootstrap) | restart | optional | `localhost,127.0.0.1,postgres,rustfs,keycloak,.example.org` |
| `NODE_USE_ENV_PROXY` | `1` = Node's fetch in core honours `HTTPS_PROXY` / `NO_PROXY` | — (bootstrap) | restart | optional | `1` |

Generate random values with `openssl rand -hex 24` (hex suits every field above, including the Telegram
secret). Only the server runner variables are passed to the `runner` container; core never sees them.

## 4. First install

On the deploy host, as the deploy user (it may run `docker`, and owns the deploy directory, e.g. `/srv/yoda`;
create that as root once: `install -d -o <deploy user> /srv/yoda`).

**Commands.** In this runbook `dc` stands for this alias, run in `DEPLOY_PATH` (define it once in the deploy
user's shell):

```bash
alias dc='docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml'
```

`release.env` holds `YODA_VERSION=<tag>`, `YODA_IMAGE_PREFIX` and the image digests (`YODA_<NAME>_DIGEST`, empty
when the release was deployed by tag), written by `deploy.sh`
once it has pulled that release, so every `dc` command runs the deployed images; without it compose stops with
"YODA_VERSION is required". Never build on the host: `dc up` always gets `--no-build`. A `YODA_VERSION` exported
in your shell overrides `release.env`, so leave it unset.

1. **Install the release.** On the host, as the deploy user, the one-line install (the latest release, into
   `/srv/yoda`; options after `sh -s --`):

   ```bash
   curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh
   curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --version 1.128.1 --dir /srv/yoda
   ```

   Piping trusts GitHub's TLS for `install.sh` itself; everything it downloads is signature-checked. To verify
   `install.sh` itself first, download it and its checksums for a pinned release (the latest on
   https://github.com/tantee/yoda/releases; `1.128.1` here is an example) from its GitHub Release, check them, then
   run it:

   ```bash
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.128.1/install.sh
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.128.1/SHA256SUMS
   curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.128.1/SHA256SUMS.minisig
   out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
     printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.128.1' &&
     sha256sum --check --ignore-missing SHA256SUMS &&
     sh install.sh --version 1.128.1 --dir /srv/yoda
   ```

   Each command runs only when the one before it passed: the signature, then that the signed trusted comment
   names this release (`Trusted comment: yoda release 1.128.1`), then the checksum of `install.sh`. Run that way,
   `install.sh` uses the `SHA256SUMS` next to it and checks its own checksum against it. From an
   internal mirror add `--base-url 'https://files.example.org/yoda/releases/{version}/'` and
   `--image-prefix registry.example.org/group/yoda` (`{version}` becomes the version; the mirror's `install.sh`
   installs its own release, and only the repository's copy or `--version latest` would look up a "latest",
   which a mirror does not have, so pass `--version` then; section 5, "Internal mirror").

   `install.sh` is functions called from its last line, so a download cut short runs nothing. It checks its
   dependencies first (curl, tar, sha256sum or shasum, minisign, Docker Engine 24+, Compose v2.24+, openssl for
   files mode) and names what is missing or too old, with the version found and needed. On Debian and Ubuntu it
   offers to install them: minisign with apt (enabling `universe` on Ubuntu when needed), Docker from Docker's
   own apt repository (key in `/etc/apt/keyrings`; `docker-ce docker-ce-cli containerd.io docker-buildx-plugin
   docker-compose-plugin`); the RHEL family (exactly RHEL, CentOS, Rocky, AlmaLinux, Fedora and Oracle Linux) with
   dnf (minisign from EPEL, Docker's dnf repository). It prints every command behind its one question first
   (universe, EPEL, dnf-plugins-core, Docker's key and repository file, `systemctl enable --now docker`,
   `usermod -aG docker`: that group is root-equivalent), also with `--yes`. An enabled download.docker.com apt
   source that is already there (the usual case on an upgrade; deb822 stanzas with `Enabled: no` do not count),
   or an existing `docker-ce.repo`, is used as it is: no second entry, nothing of it changed. Otherwise, before
   writing anything for Docker, it checks that Docker's repository has this release (`DEBIAN_CODENAME`,
   `UBUNTU_CODENAME`, then `VERSION_CODENAME`; none for kali-rolling, for example: manual steps) and that the
   key (downloaded, or an existing `keyrings/docker.asc`, which is never replaced) is a PGP key with Docker's
   fingerprint (when `gpg` is there); a `docker.list` without a Docker entry is never overwritten. dnf 5 adds
   the repository with `config-manager addrepo --from-repofile=`, dnf 4 with `config-manager --add-repo`. A
   failed `apt-get update` or install removes only the files this run added (a failed package install may still
   leave packages partly installed). It uses sudo when not root, stops clearly without it, and
   stops when sudo needs a password and there is no terminal; an old `docker.io` / `docker-compose-v2` (or a snap
   Docker, or the RHEL family's moby-engine) is explained, never replaced; any other system gets the manual
   steps and exit 1. A user who may not run docker
   is offered the `docker` group; the rest of the run uses it through `sg docker` (a `docker` wrapper first on
   `PATH`, for `deploy.sh` too), and new logins get it after logging out and back in. When `--dir` cannot be
   created it offers `sudo mkdir` and `chown` to the user. Every question is asked on the terminal (`/dev/tty`,
   also when piped); `--yes` answers yes, and with no terminal and no `--yes` it stops and names the flag.
   An existing install in `--dir` is upgraded instead (section 5), checked before anything else is done. It warns below 10 GB free (naming the free space
   and the path), resolves the release (`--version`; else the one the published `install.sh` names, its
   `RELEASE_VERSION`, so the one-liner of release N never installs N+1; else the release a signed `SHA256SUMS`
   next to it names; else, for the repository's copy or `--version latest`, the latest from the
   `releases/latest` redirect, then the GitHub API), downloads (https only, also after redirects, unless you
   pass an `http://` `--base-url`) `SHA256SUMS` and `SHA256SUMS.minisig`, verifies the signature (the release key is built
   into the script) and that its trusted comment is exactly `yoda release <version>`, then the bundle's checksum,
   and refuses on any mismatch. It unpacks the bundle (compose files,
   `ops/deploy/deploy.sh`, `.env.example`, this runbook), creates an empty `.env` (`0600`), logs in to a mirror's
   registry if needed (to ghcr.io only when a pull failed, because the packages are not public), and runs
   `deploy.sh`. **Without the script:** copy `docker-compose.yml`,
   `docker-compose.prod.yml` and `ops/deploy/deploy.sh` (keep the paths) from the bundle or the release tag
   into the deploy directory, for a mirror put its path in `.env` as `YODA_IMAGE_PREFIX` (without one `deploy.sh` uses
   `ghcr.io/tantee/yoda`), log in to a mirror's registry (section 1), and run `cd /srv/yoda && YODA_VERSION=1.128.1 sh ops/deploy/deploy.sh`.
2. **Deploy** (what `install.sh` runs; later releases: section 5): it creates an empty
   `.env` when there is none, pulls the images, writes `release.env`, fills the bootstrap volume (`init`),
   runs the migrations, starts everything and waits until `/api/ready` answers. While setup is not finished it
   ends by printing the setup address and the token command.
3. **Open `/setup`**: with the built-in proxy (the default) at `https://<server address>/setup`, as `deploy.sh`
   printed it (continue past the browser's certificate warning, or trust the internal CA's root first, section
   4b); with `--no-proxy` through your reverse proxy (`https://portal.example.org/setup`) or the SSH tunnel
   (section 1). The wizard asks for the setup token: `dc exec core yoda-admin setup-token` prints it (it is also
   in the "Yoda setup" banner of `dc logs core`; it is valid 24 hours, single use, and changes when core
   restarts). Behind a reverse proxy, set `YODA_TRUSTED_PROXY_HOPS=2` first (section 5, upgrade notes), so the
   wizard detects the public URL and the client addresses correctly (the built-in proxy, section 4b, sets it
   itself). With the built-in proxy the organisation step sets the public name and its certificate (Network /
   HTTPS) and the public URL follows; the claim then runs on the public URL, so its name must already resolve to
   this host on your PC (or leave the name empty and use the server address). **Tunnel or public URL:** through the SSH
   tunnel the wizard detects `http://127.0.0.1:3000` as the public URL; replace it with the real one
   (`https://portal.example.org`) in the organisation step, or the portal links, the TOTP rule (D3: TOTP is
   skipped only for a localhost URL) and the Keycloak redirect will be wrong. The claim (the last step) signs in
   through Keycloak, which sends the browser back to `<public URL>/setup`, where the setup session cookie of the
   tunnel address does not exist. So do the claim on the public URL: once the reverse proxy works, open
   `https://portal.example.org/setup`, enter a new token (`dc exec core yoda-admin setup-token --new`; the steps
   done so far are kept) and finish there.
4. **The wizard** (Thai by default, switchable): organisation, public URL and Network / HTTPS, the break-glass admin (password
   and, unless the URL is localhost, TOTP), sign-in (Keycloak, section 2, with a test), a system check, then the
   optional email, LINE, Telegram, GitLab, AI and backup settings (each can be skipped and set later in System
   settings), and the claim: you sign in through Keycloak and become the first admin.
5. **Store the recovery kit.** The last step gives one file, `yoda-recovery-kit-<first 8 characters of the
   install id>.txt` (the install id is the one the wizard shows): the master key, the break-glass username and
   its recovery codes, and the bootstrap values (the Postgres password and the storage keys of the bundled services,
   section 4a). It is
   shown once. Print it or put it in the organisation's
   password vault, **off this host and apart from the backups**: anyone with it and a database backup can read
   every secret. Setup finishes only once you confirm you stored it; a new kit can be made later on the host
   with `(umask 077; dc exec -T core yoda-admin recovery-kit > yoda-recovery-kit.txt)` (it replaces the
   recovery codes; section 10). The `umask` keeps the file readable by you only. With the built-in proxy
   (section 4b, on by default), its `proxy-data` volume goes with the kit: one encrypted copy, offline, never in the daily backups.
6. Finish the services around it:
   - [ ] **Built-in proxy data** (only with the built-in proxy, section 4b): one encrypted, offline copy of
         `proxy-data` (**Keep the proxy's data**), stored with the recovery kit; in internal mode it holds the key
         of a root every staff PC trusts.
   - [ ] **AI budgets.** In Admin → AI budget set the department's monthly budget, and on each project's AI
         settings tab its budget or no-AI. A model that is not in `apps/core/src/ai/prices.json` is logged at
         startup and refused for projects with a budget. Set a spending limit in the provider's console as well.
   - [ ] **GitLab** bot and webhook (section 7).
   - [ ] **Runners** (section 8).
   - [ ] **Email, LINE and Telegram** (section 9), then enable each channel in System settings → Notification
         channels.
   - [ ] **Backups** copied off the host (section 6), and a test restore.
   - [ ] **Monitoring:** alert on the `core`, `portal` and `backup` containers turning unhealthy (section 11).

**Advanced: external Postgres or S3, or infra-as-code.** Put the values in `.env` before step 2, starting from the
"Advanced overrides" part of `.env.example` (never copy its development part): `DATABASE_URL` for an external
Postgres, `S3_ENDPOINT` and the S3 keys for an external bucket, or any setting from section 3 you want fixed from
outside the UI (it then shows locked). An install whose `.env` sets `OIDC_ISSUER` skips the wizard: setup counts
as done, and the first admins come from `BOOTSTRAP_ADMINS`. It has no break-glass account then: create it with
`dc exec core yoda-admin create-break-glass` and make the recovery kit (section 5, upgrade notes). To run the server runner too, add
`COMPOSE_PROFILES=runner` (and create `runner-config.json`, section 8).

## 4a. Bootstrap volume and master key

The one-shot `init` service (in the core image, run by `deploy.sh` and before every start) fills the named
volume `yoda-bootstrap`, mounted at `/var/lib/yoda`:

| File | Mode | Read by |
| --- | --- | --- |
| `postgres-password` | `0640 root:10500` | postgres (`POSTGRES_PASSWORD_FILE`) |
| `s3-access-key`, `s3-secret-key` | `0640 root:10500` | rustfs (`RUSTFS_*_FILE`) |
| `bootstrap.env` | `0640 root:10500` | core, `migrate`, `backup`: `DATABASE_URL` and the S3 keys, never the master key |
| `core/master-key` | `0600`, in `core/` (`0700`, the core image's user) | core only |
| `core/setup-token` | `0600` | core, while setup is not finished |

For each value: set in `.env` → written to the file (`.env` wins, so an existing install upgrades unchanged; the
replaced value is kept as `<file>.prev`); already in the volume → kept; neither → generated. While a
`<file>.prev` holds an earlier replaced value, `init` refuses a second, different replacement (it would destroy
that value) and says so: check which value is right, remove the `.prev` once nothing needs it, and deploy again.
Going back to the `.prev` value is allowed (the two swap). `init` prints the file names, never a value. Read a
value on the host with `dc run --rm --entrypoint cat init /var/lib/yoda/<file>`. The install id (in the kit's
name) is kept in the database, not in this volume.

**Lost bootstrap volume.** When the database volume already holds a database but neither the volume nor `.env`
knows its password (the bootstrap volume was deleted or is new), `init` stops with "an existing database was
found but its password is unknown". Never let it generate a new one:

1. **With the recovery kit:** put the values of its section 3 in `.env` (`POSTGRES_PASSWORD`, `S3_ACCESS_KEY`,
   `S3_SECRET_KEY`, and `YODA_MASTER_KEY` from section 1; `POSTGRES_USER` if the kit lists one), then
   `dc up -d --no-build`. `init` writes them back into the volume; you may delete the lines afterwards. A kit made
   before the Postgres password or the storage keys were changed holds the old values: use the newest kit. The
   kit carries them only for the bundled `postgres` and `rustfs` services; for an external database or bucket it
   says "external service — credentials managed outside Yoda" (keep those with the service's owners).
2. **Without a kit, reset the Postgres password** (host access is the root of trust). The database is
   untouched; only the role's password changes. Postgres must not be running (it is not while `init` fails):

   ```bash
   dc stop postgres
   NEW=$(openssl rand -hex 24)
   printf 'ALTER ROLE "yoda" WITH PASSWORD '"'"'%s'"'"';\n' "$NEW" |
     dc run --rm -T --no-deps -u postgres --entrypoint postgres postgres --single -D /var/lib/postgresql/data postgres
   (umask 077; printf 'POSTGRES_PASSWORD=%s\n' "$NEW" >> .env)
   dc up -d --no-build
   ```

   (Use your `POSTGRES_USER` in place of `yoda` if you set one.) New storage keys are generated (RustFS
   accepts them, but a bucket written under the old keys may refuse them: set the old `S3_ACCESS_KEY` /
   `S3_SECRET_KEY` in `.env` if you know them). A new master key is generated too, so core starts in recovery
   mode: put the old key back if you have it, else `yoda-admin reset-master-key --yes` and enter the secrets
   again (section 11).

- **Never delete this volume.** `deploy.sh` never touches it, and no `dc down -v`. It is deliberately not in the
  `backups` volume (section 6).
- **The master key** encrypts every secret saved in System settings (AES-256-GCM, per-secret data keys); the
  database holds only ciphertext, and the key never reaches the database, the logs or the API. Losing it loses
  only those secrets: core starts in recovery mode and they are entered again (requests, chats and files are
  intact).
- **Restoring on a new host:** run `install.sh` (or copy the bundle), put the recovery kit's master key in `.env`
  as `YODA_MASTER_KEY=<key>` before the first deploy (`init` copies it into the volume; remove the line again
  afterwards if you like, the volume keeps it), then restore the backup (section 6). Without the key the secrets
  must be re-entered.
- **Rotating the master key:** see section 10 ("Master key rotation"). A rotation keeps the replaced key as
  `core/master-key.prev` (decrypt-only) until `yoda-admin rotate-master-key --finish` deletes it. Backups taken
  before the rotation need the old key: keep the old kit until they have all aged out (section 6).

## 4b. Built-in HTTPS proxy

From release 1.4.0 Yoda runs its own HTTPS proxy by default: the `proxy` service of `docker-compose.prod.yml`,
[Caddy](https://caddyserver.com) pinned by version and digest, under the compose profile `proxy`, which `deploy.sh`
turns on. An organisation with its own reverse proxy turns it off (**Turn it off**, below) and keeps section 1's
setup.

**What it does.** It publishes ports 80 and 443 on every address of the host (`YODA_PROXY_BIND`,
`YODA_PROXY_HTTP_PORT`, `YODA_PROXY_HTTPS_PORT`), redirects `http://` to `https://` (keeping a port other than
443), and forwards everything to the portal over the compose network, the same way section 5 asks of an external
proxy: it keeps the browser's `Host` and sets `X-Forwarded-For` (the address it saw, replacing any a client sent),
`X-Forwarded-Proto` and `X-Forwarded-Host`. The portal and core stay on `127.0.0.1`. It answers `/api/ready` with
404 (readiness stays inside the host; `deploy.sh` checks it in the portal container). The D8 rule (section 1) is met
from the first start:

- **The server address.** `https://<server address>` (for example `https://192.0.2.10`) answers at once with a
  certificate from Caddy's **internal CA**, and so does any other address or name that reaches the host (they all
  get the server address's certificate, except the host names, which get their own). So the setup wizard opens at
  `https://<server address>/setup` with no SSH tunnel. The browser warns until the PC trusts the CA's root
  (**Certificate modes**, below); the wizard explains that and links the root, which anyone can download from
  `https://<server address>/api/proxy/root.crt` (public, no key). This part is the bundle's `ops/proxy/Caddyfile`
  and never changes with the settings, so `/setup` and `/recovery` stay reachable on the server address whatever
  happens to the public name's certificate.
- **The public name** (`portal.example.org`), set in the app: the setup wizard's organisation step, then
  **System settings → Network / HTTPS**. Its certificate comes from the internal CA (the default), the
  organisation's certificate and key (uploaded there), or Let's Encrypt (**Certificate modes**). The public URL
  follows it: `https://<name>` (`https://<name>:<port>` on another port), or the server address while there is no
  name.

`deploy.sh` finds the server address (the source address of the default route, else the first non-loopback IPv4
address, else `127.0.0.1`) and the host names (`hostname`, `hostname -f`) on every deploy and pins them in
`release.env` (`YODA_PROXY_ADDRESS`, `YODA_HOST_NAMES`), with the internal CA's name (`YODA_PROXY_CA_LABEL`).
Set `YODA_PROXY_ADDRESS` (an IPv4 address or a host name) or `YODA_HOST_NAMES` (comma-separated) in `.env` when it
guesses wrong, such as a host behind NAT, and deploy again.

**How a change applies.** Core holds the Network/HTTPS settings (env, then the database: `proxy.domain`,
`proxy.certMode`, `proxy.acmeEmail`, and the uploaded certificate and key, the key encrypted with the master key
like every secret). It writes the proxy's site file (`site.caddy`, and the uploaded certificate files, the key
`0600`) into the `proxy-state` volume, which the proxy mounts read-only and imports, and tells Caddy to load it
through the admin API: a unix socket in the `proxy-admin` volume, mounted only in the proxy and in core (no TCP
port; nothing else on the compose network can reach it). **Test** checks the form without changing anything: the
name, the email (acme), the ports (acme needs 80 and 443), the name's DNS as this host sees it, and for an
uploaded certificate that it parses (the leaf first, then its chain in order), that the key is the leaf's and not
encrypted, that the leaf names the domain in its subject alternative names, and that it is valid now (fewer than
30 days left is a warning). **Apply** runs the same checks, then writes the new file, loads it, and opens a TLS
handshake to the proxy for the name until it presents the expected certificate (the uploaded one, or for Let's
Encrypt one not from the internal CA, up to 90 seconds). Caddy refusing the configuration, or the certificate never
answering, puts the previous file back and loads it again: the proxy runs what it ran before, and nothing is
saved. Only after the handshake are the settings saved (audited) and the public URL set to `https://<name>`. When
core starts it writes the file from the settings in effect and loads it once the proxy answers (the proxy starts
after core). Set in `.env` (an install made with `install.sh --with-proxy` before 1.4.0), `YODA_PROXY_DOMAIN`,
`YODA_PROXY_CERT_MODE` and `YODA_PROXY_ACME_EMAIL` win: they are imported into the settings and shown locked
until the line is removed (`deploy.sh` says so), and a form that changes one is refused.

On every deploy `deploy.sh` pins in `release.env`, which every compose command reads after `.env`:
`COMPOSE_PROFILES` (the profiles of `.env`, with `proxy` added or removed) and `YODA_PROXY_ENABLED` (`true` with the
proxy, empty without). Compose gives core and the portal `YODA_TRUSTED_PROXY_HOPS=2` only for `true` (unless
`.env` sets the hops), so there is no hop count to set by hand. Whether the proxy is on:

- `YODA_PROXY_ENABLED=false` in `.env` (or the environment): off. `install.sh --no-proxy` writes it.
- `YODA_PROXY_ENABLED=true`: on. Any other value stops the deploy (exit 2).
- Not set: on for a new install, and for one whose last deploy had it on (or `COMPOSE_PROFILES=proxy` in `.env`,
  as `install.sh --with-proxy` wrote before 1.4.0). **An install deployed before without it turns it on when
  ports 80 and 443 are free on the host** (and no `PORTAL_BIND` / `CORE_BIND` publishes the portal or core
  beyond it), and the deploy says so in a line of its own, with `https://<server address>` (and the public URL).
  When a port is taken (your own web server or reverse proxy) it **stays off** and says why and how to turn it on:
  an upgrade never takes the ports from a reverse proxy. It asks again at every deploy, so freeing the ports is
  enough. `YODA_PROXY_ENABLED=false` (or `install.sh --no-proxy`) always wins and keeps it off without the note.

With the proxy on, `deploy.sh` also:

- refuses (exit 2, before pulling) a `PORTAL_BIND` or `CORE_BIND` other than loopback: the proxy reaches the portal
  inside compose, so neither port is needed beyond the host, and a portal reachable directly with two trusted hops
  would let a client choose its own address. Staff runners reach core's `/mcp` through the proxy too (**More
  sites**, below), never through a published `CORE_BIND`;
- refuses (exit 2, before pulling) ports 80 and 443 (or the ports set) already taken on the host by something else
  (another web server or reverse proxy), unless the proxy itself holds them: free them, move the proxy
  (`YODA_PROXY_HTTP_PORT` / `YODA_PROXY_HTTPS_PORT`), or turn it off;
- refuses (exit 2, before pulling) values from `.env` the proxy cannot run with: a `YODA_PROXY_DOMAIN` that is not
  a single host name, an unknown `YODA_PROXY_CERT_MODE`, a port that is not a number, for acme a missing
  `YODA_PROXY_ACME_EMAIL` or ports other than 80 and 443, and for files mode from `.env` a `proxy/certs` without
  both files or whose key is not the certificate's;
- warns when `.env` sets `YODA_TRUSTED_PROXY_HOPS` to anything but `2` (right only with yet another proxy in
  front), and for `proxy/certs/cert.pem` (files mode from `.env`, with `openssl` on the host) when it does not name
  the domain, has expired, or expires within 30 days;
- checks the Caddyfile, the site file core last wrote and the `proxy/sites` files with `caddy validate` (the new
  release's files and image) before `release.env` or any running container is replaced (exit 2, with Caddy's
  error);
- after the start reloads the proxy's configuration (`caddy reload --force`): compose recreates the container only
  when its own settings change, so this is what applies a new Caddyfile or a changed `proxy/sites` file (exit 1 when
  the proxy does not take it; Caddy then keeps its previous configuration). The proxy reads the Caddyfile from the
  mounted `ops/proxy` directory (`/etc/caddy/yoda/Caddyfile`), not a mount of the file itself: unpacking a bundle
  writes a new file, which a single-file mount would keep hidden from the running container. Unpack bundles over
  the deploy directory as section 5 shows; never delete and recreate `ops/proxy` while the proxy runs (then
  `dc up -d --no-build --force-recreate --no-deps proxy`);
- copies the public root certificate of Caddy's internal CA to `proxy/root.crt` in the deploy directory (never a
  key), and prints the server address and, while setup is not finished, `https://<server address>/setup` with a
  word on the certificate warning and the firewall.

The proxy container runs with no Linux capabilities but binding ports 80 and 443 (`NET_BIND_SERVICE`) and reading
the `0600` keys (the uploaded one, owned by core's user, and `proxy/certs/key.pem`, owned by the deploy user), which
Caddy reads as root (`DAC_OVERRIDE`, part of Docker's default set and limited to the container's own mounts; never
`DAC_READ_SEARCH`, which re-enables `open_by_handle_at`, the "shocker" escape to host files), with
`no-new-privileges` and a read-only root file system (it writes only its volumes and `/tmp`). Slow clients get 30
seconds for their request headers and a request body is capped at 32 MiB, except Yoda Tester's defect reports
(`/api/extension/defects`, 56 MiB; section 7a); there is no body or write timeout, which would cut the portal's
server-sent events (on HTTP/1.1 Go's read timeout covers the whole request). Its healthcheck asks a listener on
`127.0.0.1:2020` inside the container. It sends no `Strict-Transport-Security` (HSTS) header: in internal mode a
lost root would otherwise lock browsers out until the new one is trusted. HSTS may come later as an option for
files and acme mode only. While the proxy is on, no request counts as coming from this machine (every one reaches
the portal through the proxy, whatever `Host` it names), so the break-glass admin always needs TOTP (D3).

The setup wizard's organisation step and **System settings → Network / HTTPS** show the server address (with the
root certificate and how to trust it), the public name and its certificate mode, and the certificate the proxy
presents (issuer, names, valid until). The system check keeps a read-only **Built-in HTTPS proxy** card. Core reads
the presented certificates with a TLS handshake to the proxy, as any browser would; it never mounts the proxy's
own volumes (`proxy-data` holds the internal CA's private key).

![Network / HTTPS in the setup wizard](images/setup-organisation-https.webp)

**At install.** `install.sh` installs with the proxy on and checks first that ports 80 and 443 are free (it names
the one that is taken). `--http-port` and `--https-port` choose other ports (written into `.env`; the public URL
then carries the HTTPS port; Let's Encrypt needs 80 and 443). `--no-proxy` leaves it off. At the end it prints
`https://<server address>/setup`, the setup-token command and, when ufw or firewalld is on, the command that opens
the ports (it never changes the firewall). It no longer takes `--domain`, `--cert-mode`, `--cert`, `--key`,
`--acme-email` or `--acme-staging` (the wizard sets those), and `--with-proxy` does nothing.

**Turn it on later** (an install where it stayed off, or turned off). Stop the external proxy on 80 and 443 (or
choose other ports), remove any `PORTAL_BIND` / `CORE_BIND` and `YODA_TRUSTED_PROXY_HOPS` line from `.env`, and
remove `YODA_PROXY_ENABLED=false` if it is there (or set it to `true`), and deploy the running release again (`cd /srv/yoda && YODA_VERSION=<current> sh ops/deploy/deploy.sh`). Then set
the public name and its certificate in **System settings → Network / HTTPS**, and the Keycloak client's redirect
URIs and web origins for the new public URL (section 2).

**Turn it off** (your own reverse proxy). Set `YODA_PROXY_ENABLED=false` in `.env` (and remove `proxy` from
`COMPOSE_PROFILES` if it is there), `dc stop proxy && dc rm -f proxy`, deploy again (`YODA_PROXY_ENABLED` is pinned
empty, so the hops go back to `1` unless `.env` sets `2` for your proxy), and put your proxy in front (section 1,
section 5 upgrade notes).

**Upgrading an install made with `install.sh --with-proxy` (1.1.0 to 1.3.x).** Nothing to do: `COMPOSE_PROFILES=proxy`
keeps it on, and the domain, mode and ACME email in `.env` are imported into Network/HTTPS (locked while the lines
stay). A files-mode certificate keeps coming from `proxy/certs/` until you upload one in the app. To manage
everything in the app, upload the certificate there (files mode), then remove `YODA_PROXY_DOMAIN`,
`YODA_PROXY_CERT_MODE` and `YODA_PROXY_ACME_EMAIL` from `.env` and deploy again: the imported values stay. The
internal CA keeps its root (the `proxy-data` volume), so the staff PCs need nothing new.

### Certificate modes

**Prefer files mode where the organisation has its own CA** (or a certificate from a public one): staff PCs then
trust nothing new. Internal mode adds a root to every staff PC, and that root has **no name constraints**: whoever
holds its key (the `proxy-data` volume, any copy of it, or root on this host) can make certificates those PCs trust
for **any** site, not only the portal (a bank, a mail service, an update server). Treat `proxy-data` like the
master key: keep exactly one encrypted copy offline (below), no other copies, and keep root on this host to the
few people who hold the recovery kit. The CA is named after the host (`Yoda <name> internal CA root`, its
intermediate `... intermediate`; the name is the `--with-proxy` domain of an older install, else the host name), so
staff and IT recognise it in the trust store and can remove it when the proxy is retired; a root made by an earlier
proxy keeps the name it was made with until `proxy-data` is replaced. A root limited by name constraints to the portal's domain would remove most of this risk;
Caddy cannot make one today (a follow-up: a constrained root made outside Caddy and given to it).

- **internal** (default, and always the server address's). Caddy runs its own certificate authority in the
  `proxy-data` volume: a root (valid 10 years) and an intermediate sign short-lived certificates for the server
  address, the host names and the public name, which Caddy renews by itself. Staff can download the root from
  `https://<server address>/api/proxy/root.crt` (the Network/HTTPS card links it). Browsers
  trust it only once the **root** is installed on each staff PC (once; it stays the same as long as `proxy-data`
  lives). `deploy.sh` copies it to `proxy/root.crt` (public, no key); copy it off with
  `scp <deploy user>@<host>:/srv/yoda/proxy/root.crt .`, or by hand: `dc cp
  proxy:/data/caddy/pki/authorities/local/root.crt proxy/root.crt`. Check the fingerprint on the PC against the
  host's (`openssl x509 -in proxy/root.crt -noout -fingerprint -sha256`; the wizard card shows the presented
  certificate's). Install it as a trusted root:
  - **Windows** (Chrome, Edge, and Firefox, which reads the Windows store by default): for all PCs, a Group Policy
    (Computer Configuration → Policies → Windows Settings → Security Settings → Public Key Policies → Trusted Root
    Certification Authorities → Import); on one PC, as administrator: `certutil -addstore -f Root root.crt`.
  - **macOS** (Safari, Chrome, Edge; Firefox reads the keychain by default): a configuration profile from the MDM,
    or `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain root.crt`.
  - **Linux** (system tools): Debian and Ubuntu `sudo cp root.crt /usr/local/share/ca-certificates/yoda-proxy.crt
    && sudo update-ca-certificates`; RHEL and Fedora `sudo cp root.crt /etc/pki/ca-trust/source/anchors/yoda-proxy.crt
    && sudo update-ca-trust`. Chrome and Chromium on Linux use their own store:
    `certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n yoda-proxy -i root.crt` (package `libnss3-tools`).
  - **Firefox** where it does not read the system store (Linux, or turned off): Settings → Privacy & Security →
    Certificates → View Certificates → Authorities → Import, tick "Trust this CA to identify websites"; for many
    PCs the enterprise policy `Certificates` → `Install` (or `ImportEnterpriseRoots` on Windows and macOS).
  - Phones and tablets: install the root as a profile (iOS: then Settings → General → About → Certificate Trust
    Settings), or use files or acme mode instead. LINE and Telegram webhooks need a publicly trusted certificate:
    internal mode cannot serve them (section 1).
- **files.** The organisation's certificate for the public name, uploaded in **Network / HTTPS**: the certificate
  (PEM, the chain after the leaf) and its unencrypted private key. Core checks it (above) and stores the key
  encrypted. It is renewed by you: upload the new one before the old one expires (the card warns 30 days before);
  the apply swaps it live. An install from before 1.4.0 with `YODA_PROXY_CERT_MODE=files` in `.env` and no uploaded
  certificate keeps using `proxy/certs/cert.pem` and `proxy/certs/key.pem` on the host: replace them, then
  `dc exec proxy caddy reload --config /etc/caddy/yoda/Caddyfile --force` (or deploy again, which reloads).
- **acme.** Let's Encrypt (and only Let's Encrypt: the issuer is named, so Caddy never falls back to another CA such
  as ZeroSSL) issues and renews the certificate (every 60 to 90 days, by itself) when the domain's
  public DNS points at this host and ports 80 and 443 are reachable from the internet. Not for a host inside the
  hospital network only. The email set with it receives Let's Encrypt's notices. `YODA_PROXY_ACME_CA` in `.env`
  points it at another ACME directory, such as Let's Encrypt's staging one for a trial. Keep `proxy-data`: it holds the
  ACME account and the certificates (issuing again and again hits Let's Encrypt's rate limits).

**Keep the proxy's data.** The `proxy-data` volume holds the certificates, and in internal mode the CA's private
keys: lose it and Caddy makes a new root, which every staff PC must then trust again. It is not in the daily
backups (like the master key, a CA key does not belong in the backups volume), and should not be: one copy, made
once after the first deploy, encrypted and kept offline next to the recovery kit (it is an item of the recovery
kit checklist, section 4 steps 5 and 6). Make a new copy only when the root changes:

```bash
(umask 077; dc run --rm --no-deps -T --entrypoint tar proxy -czf - -C /data caddy > yoda-proxy-data.tgz)
# Encrypt it before it leaves the host (a passphrase kept with the recovery kit), then delete the plain file:
gpg --symmetric --cipher-algo AES256 yoda-proxy-data.tgz && shred -u yoda-proxy-data.tgz
# On a new host, before its first start of the proxy:
dc run --rm --no-deps -T --entrypoint tar proxy -xzf - -C /data < yoda-proxy-data.tgz
```

**More sites on the proxy.** Files named `*.caddy` in `proxy/sites/` are added to the configuration (checked by
the same `caddy validate`). Nothing but the portal is routed by default: core's `/mcp` for the staff runners is
not reachable until you add it. A changed file applies on the next deploy (which reloads the proxy) or at once
with `dc run --rm --no-deps proxy caddy validate --config /etc/caddy/yoda/Caddyfile && dc exec proxy caddy reload
--config /etc/caddy/yoda/Caddyfile --force`; compose never restarts the proxy for it by itself. For example core's
runner endpoint for the staff machines (section 8), on its own name, limited to the networks the runners use:

```caddy
yoda-core.example.org {
	import tls-internal
	@runners {
		path /mcp /runner/*
		remote_ip 10.20.0.0/16
	}
	handle @runners {
		reverse_proxy core:4000
	}
	respond 404
}
```

**Client addresses.** `remote_ip` above, the rate limits, the audit log and break-glass alerts all rely on Caddy
seeing each client's own address. Docker's userland proxy (when the host's NAT rules for published ports are off
or unavailable), hairpin connections from the host itself, and rootless Docker can hand every connection to
Caddy from the Docker gateway (e.g. `172.18.0.1`) instead. Check it once after the start: sign in from a staff PC
and look at the address the audit log shows for it, or at the `from <address>` of a TLS error in `dc logs proxy`
(open the portal once with a PC that does not trust the root). If it is the gateway's, publish the ports
without the userland proxy (rootful Docker with its iptables rules on, `"userland-proxy": false` in
`/etc/docker/daemon.json`), or put the external proxy of section 1 in front instead; until then do not rely on a
`remote_ip` allow-list.

## 4c. Built-in Keycloak

For an organisation with no Keycloak of its own, Yoda can bring one: the `keycloak` service of
`docker-compose.prod.yml` ([Keycloak](https://www.keycloak.org) 26, pinned by version and digest), under the compose
profile `keycloak`. It is off unless asked for. With your organisation's Keycloak (section 2), leave it off.

**Turn it on** when installing:

```bash
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh | sh -s -- --with-keycloak
```

That writes `YODA_KEYCLOAK_ENABLED=true` into `.env`; `deploy.sh` then turns on the profile on every deploy, so
upgrades keep it. The setup wizard offers it on a new install. On an install that is set up already, the line in
`.env` and a deploy start it, but moving sign-in over to it is not offered in the app yet (it would be a sign-in
change at `/recovery`, whose test cannot reach the built-in Keycloak through the internal CA). It needs the built-in
HTTPS proxy (section 4b) and the bundled Postgres: `deploy.sh` refuses it with `YODA_PROXY_ENABLED=false` or an
external `DATABASE_URL`. Plan about 1 GB more memory.

**It needs an x86-64-v2 CPU** (on amd64; arm64 is fine). Keycloak's image is built on Red Hat UBI 9, whose glibc
stops at once on an older CPU model (`Fatal glibc error: CPU does not support x86-64-v2` in its log, the container
restarting with exit code 127). Real hardware from about 2009 on has it; virtual machines often hide it behind a
generic CPU model (Proxmox/QEMU `kvm64` or `qemu64`, an old VMware EVC mode). `install.sh --with-keycloak` and
`deploy.sh` read the flags in `/proc/cpuinfo` (`cx16 lahf_lm popcnt sse4_1 sse4_2 ssse3`) and stop before anything
is deployed when one is missing. The fix is the VM's CPU type: in Proxmox/KVM `host` or `x86-64-v2-AES` (libvirt:
`host-passthrough`), in VMware a higher EVC mode; then restart the VM and run the same command again (an install
that stopped keeps its generated secrets). Yoda's other images run on any x86-64 CPU.

**What it is.**

- Production mode (`kc.sh start`, not `start-dev`), its own database `keycloak` and role `keycloak` in the bundled
  Postgres (the `migrate` service creates them; the role reaches no other database), served by the built-in proxy
  at `https://<public name>/auth` on the same certificate as the portal. It publishes no port.
- Every secret is generated by `init` into the bootstrap volume (section 4a), none has a default:
  `keycloak/db-password` (its database role), `keycloak/admin-password` (the master realm's first admin,
  `yoda-admin`) and `core/keycloak-client-secret` (core's service account). Keycloak reads only its own copy (the
  `keycloak-bootstrap` volume, written again by `init` on every deploy); it never sees the master key.
- The realm `yoda` holds the portal's accounts. Core configures it over Keycloak's admin API as the service account
  `yoda-core` of that realm (roles to manage that realm only; never the master realm): the public client
  `yoda-portal` with PKCE (S256), its redirect URIs, post-logout URIs and web origin from the public URL, no
  implicit or password grant; the `groups` claim with full paths and the `auth_time` claim in the access token
  (re-authentication checks it); the staff group (`/yoda-staff` unless the wizard says otherwise) created and made
  the **default group of every new account**, so everyone can use Yoda; and once, on the first configuration, a
  password policy (12 to 128 characters, not the username or email), brute-force protection (10 failures, then
  growing waits up to 15 minutes), no self-registration, the Yoda themes (login, account console, email), Thai as
  the default language with English, and the display name `Yoda`.
  Those one-time defaults are yours to change in the admin console afterwards; core never applies them again.
- Sign-in points at it from the setup wizard: the issuer is `https://<public name>/auth/realms/yoda`, the client
  `yoda-portal`, and core fetches the signing keys inside compose
  (`http://keycloak:8080/auth/realms/yoda/protocol/openid-connect/certs`).

**Setup wizard.** At step 4 (Sign-in) choose **Built-in Keycloak**, keep or change the staff group, and press
**Use the built-in Keycloak**: core configures the realm and checks it. Then create the **first administrator**
there (username, optional name and email, a password Keycloak's policy accepts): the account is created in Keycloak,
in the staff group, and becomes Yoda's first administrator, which replaces the claim's Keycloak sign-in (step 10
then only says so and finishes). After **Finish**, sign in at the public URL with that account.

**The public name changes later** (System settings → Network / HTTPS, or General): core updates the realm first
(its frontend URL, so tokens name the new issuer, and the client's redirect URIs and web origin), then the issuer
Yoda checks. Nothing else to do; people sign in again. It is checked again every 10 minutes and on every start, so
a Keycloak that was down at the time catches up; **System settings → Sign-in** shows the last result.

**The admin console** is `https://<public name>/auth/admin/` (also on the server address). By default it answers
only from private addresses (the LAN and this host): `YODA_KEYCLOAK_ADMIN_ALLOW` sets the ranges (for example the IT
subnet only, `192.168.10.0/24`), and everything else gets 403 for `/auth/admin` and the master realm; sign-in to the
`yoda` realm stays open to all. Sign in there to the **master** realm as `yoda-admin` with the generated password:

```bash
dc exec -T keycloak cat /var/lib/yoda-keycloak/admin-password
```

Keycloak marks that account temporary. Do this once, right away:

1. In the master realm, **Users → Add user**: a personal admin account for each Keycloak administrator, with a
   strong password, **Role mapping → Assign role → admin**, and an authenticator app (**Authentication → Required
   actions**: Configure OTP, or set it for the user).
2. Sign out, sign in as that account, and delete `yoda-admin` (or disable it). Keep at least two master-realm
   admins. The generated password stays in the bootstrap volume; it only works while that account exists.
3. Never give a master-realm account to people who only run Yoda: everyday account work happens in the `yoda`
   realm (below), and an admin of the `yoda` realm alone can be given **realm-management** roles there instead.

Keep the master realm for those administrators only: Yoda's people never get master-realm accounts, and Yoda itself
uses the `yoda` realm's service account, never the master realm.

**Add people from Yoda (1.105).** Admin → **People** → **Accounts** → **Add person** adds a local account to the
`yoda` realm without the admin console, so it works from wherever the portal opens (the console answers only from
`YODA_KEYCLOAK_ADMIN_ALLOW`). Core does it through its own service account in the `yoda` realm, never the master realm.

- **Who:** Yoda administrators only. HR admins (the HR rights) do not add accounts: an account is sign-in to the IT
  department's system, an administrator's decision. An administrator who is also an HR admin can make the person's
  staff record (employee ID, position, unit) in the same step; it is linked to the new account at once, and the
  employee ID is also set as the account's `employee_id` attribute.
- **The form:** username (lower-case letters, digits and `. _ -`, 3 to 64 characters, inside the realm's own
  limits: an employee ID such as `014281` is fine; no `@`, so a username never reads as someone's email), first and last name, optional email; **IT staff** (the staff
  group) or **Requester** (taken out of the staff group that Keycloak's default group puts everyone in); and the
  first password: a **temporary password** the admin types or generates, checked against the realm's password policy
  (each rule shown in Thai as it is met), or, when Keycloak's email (**Realm settings → Email**) is set, an **invite
  email** (Keycloak's *Update password* email; the link works for 3 days). **Add to Yoda's people list now** (on by
  default) makes the Yoda record at once, so the person shows (marked *not signed in yet*) and can be assigned work
  before the first sign-in; the first sign-in is the same record. A username that Yoda already has a person with (a
  former account's row: resolve that first) is refused, with or without the Yoda record. So is a username
  pre-granted administrator at `/recovery` or in `BOOTSTRAP_ADMINS`, either way: whoever knew its first password
  would take the pre-grant at the first sign-in. Add that account in the Keycloak console (with the invite email, so
  the person sets their own password), or remove the pre-grant at `/recovery` first. Nobody becomes a Yoda
  administrator from this form. The address of an account added with a
  temporary password is not marked verified in Keycloak (only the invite email proves it).
- **The temporary password** goes from the admin's browser to core once and straight on to Keycloak as temporary:
  the person sets their own at the first sign-in. Yoda never stores or logs it; the dialog shows it once, to copy
  and hand over by a safe channel. If Keycloak refuses it (a rule Yoda does not check itself, such as a blocklist),
  the new account is removed again and the page names the rule.
- **Each account's menu** (⋮) turns it **off** or **on** again, and sets a **temporary password** (the person's
  sessions end) or sends the password email (it signs nobody out: nothing changes until the person uses it). No
  password for a directory account (its password is in AD/LDAP). **Off** is Yoda's too, not only Keycloak's: the
  account cannot sign in, its Keycloak sessions end, a token issued before is refused for the minutes it has left
  (401 `account_disabled`; the portal says the account is turned off rather than signing in again), its Yoda Reporter
  connections are revoked, its calendar feed links are removed (made again after it is turned on), its live
  code-agent handoffs (`yoda_ht_` tokens) end, and its runners, LINE/Telegram chat and group commands, and anything
  acting as the person (proposals on their behalf, runs they started, the coordinator) stop. Its Yoda data stays.
  Yoda's side is committed first, then Keycloak: if Keycloak does not answer, the person is still refused everywhere
  in Yoda, the answer is `keycloak_partial`, the page shows **Off in Yoda only**, and **Turn off in Keycloak too** (or
  turning it off again) finishes it; the audit row says `keycloak_partial`. A sign-out that fails after the account is
  off is a warning in the audit row (`logout_failed`), not a failure. Turning on goes the other way round (Keycloak,
  then Yoda), so a failure leaves the account off. An account turned off here stays off in Yoda even if the console
  turns it on (the page shows it *off in Yoda only*); turn it on from this page.
- **Privileged accounts:** an administrator cannot turn off, or type a password for, their own account, another Yoda
  administrator's, or (unless they are an HR admin themself) a person with HR rights: a typed password would let
  them sign in as that person. The password email still works for them (it goes to the person's own address); the
  menu says why the rest is missing for an administrator; for HR rights the action itself refuses (the page does not
  list who holds them). Such changes are for the person themself, an HR admin, or the console. Such an account that
  was turned off elsewhere (the console, a directory) is not turned on from here either (`off_elsewhere`).
- **Two-person rules (7 days):** every account added here, and every temporary password typed here, is recorded
  (`account_credential_sets`: the account, its username, who, when; never the password). For 7 days such an account
  counts as nobody's second pair of eyes, whoever else is involved. It does not approve production infra changes
  (D7) or server plans (section 8l, O4; the requester's own approval on dev stays), it does not review emergency or
  unapproved changes after the fact, it does not verify or re-verify HR certifications (1.75.0 four eyes), and it is
  not granted HR admin. On a one-approver server plan, whoever added the requester or typed their password does not
  approve it either (`credential_set_by_you`), and whoever added the recorder or reviser of an emergency or
  unapproved change, or typed their password, does not review it after the fact (`credential_set_by_you`). Otherwise one administrator could reset a second DEV/PM's (or HR
  admin's) password, or add a sock puppet, and be both people. Nobody types a password for an HR admin here at all
  (only the email). `/recovery` refuses to pre-grant admin to a username added or given a password here in those 7
  days (`account_set_recently`): the person signs in and sets their own password first. The pages say why (*You
  cannot approve yet*, the plan card, the HR error), and the calls answer 403 `credential_cooling`.
  **The effect on approvers:** a helpdesk reset by typed password stops that person approving for 7 days, and the
  password dialog says so. For PMs, asset owners, OPS and HR admins, prefer **Email a password link** (it records
  nothing, since it goes to their own address). The 7 days run from the add or the typed password, in the
  database's clock; the rows are never edited or deleted, so they cannot be shortened.
- **Safeguards:** every change needs a sign-in within the last 10 minutes (the page sends the admin to sign in
  again first, then back to the form) and is rate-limited per administrator (20 a minute, 200 an hour). Every
  change, and every refusal after the administrator check (stale sign-in, rate limit, password policy, permission),
  is in the audit log (**System settings → Audit**, category Sign-in: `account.create`, `account.disable`,
  `account.enable`, `account.password_reset`, `account.password_email`) with who, whom and the result, never a
  password; a staff record made here is also in the HR access history. A rate-limit refusal is audited once per
  window; the rest are only in the server log. The page reads each account's state from
  Keycloak at most every 30 seconds.
- **With AD/LDAP connected** the page says that directory people need no adding (they are imported at their first
  sign-in) and the form makes local accounts only. A directory provider made in the admin console that writes new
  users to the directory (edit mode *WRITABLE* with *Sync registrations*) hides the form: add those people in AD.
  So does a directory that is set up but turned off: Keycloak cannot then see the directory's usernames, and a local
  account could take a directory person's name. Turn it on, or remove it, first.
- **With your organisation's Keycloak** (not built in) the page shows a short note and the console link instead:
  accounts are managed there.
- **Edit in Keycloak** links (names, email, required actions, anything else) stay on the page when the console answers
  from the admin's address; from outside `YODA_KEYCLOAK_ADMIN_ALLOW` they are hidden and the page says why.

**Add users in the admin console.** Admin console → realm **yoda** → **Users → Add user**: username, optionally email
and names, then **Credentials → Set password** (with **Temporary** on, the person chooses their own at the first
sign-in). New users join the staff group by themselves (**Realm settings → User registration → Default groups**);
take them out of it, or remove the default, for people who should only file requests. Yoda admins are made in Yoda
(Admin → People) by someone who is one already. Or from the host, with Keycloak's own CLI:

```bash
dc exec -T keycloak sh -c '/opt/keycloak/bin/kcadm.sh config credentials --server http://127.0.0.1:8080/auth --realm master --user yoda-admin --password "$(cat /var/lib/yoda-keycloak/admin-password)" &&
  /opt/keycloak/bin/kcadm.sh create users -r yoda -s username=nurse1 -s enabled=true &&
  /opt/keycloak/bin/kcadm.sh set-password -r yoda --username nurse1 --new-password "<a password>" --temporary'
```

(after replacing `yoda-admin`, use your own admin account there).

**Connect AD or LDAP (1.88).** System settings → **Sign-in** → **Directory (AD/LDAP)** connects the built-in
realm to Active Directory or another LDAP directory, without the admin console. The card shows only with the built-in
Keycloak; with your organisation's Keycloak it shows a short note, and the federation is done there.

![The Directory (AD/LDAP) card in System settings → Sign-in](images/admin-settings-directory.webp)

- **Connection:** pick **Active Directory** or **Other LDAP**, then the connection URL (`ldaps://dc01.example.org:636`,
  or `ldap://…:389` with **StartTLS**), the bind DN and password of a read-only service account (the bind DN as a
  full DN, or for AD the account's UPN `014281@example.org` or down-level name `EXAMPLE\014281` (1.90.2); a bare
  sign-in name does not bind, and the card offers both forms for it), the users DN
  (`OU=Staff,DC=example,DC=org`), the username attribute (`sAMAccountName` for AD, `uid` for most LDAP), the search
  scope, an optional LDAP filter (in parentheses) and whether people are imported at their first sign-in only (below).
  **The bind DN is only the service account Keycloak reads the directory with; nobody signs in with it.** People sign
  in with the value of the username attribute: their `sAMAccountName` in AD (such as `014281`), not their DN, UPN or
  the bind DN. Edit mode is always
  **READ_ONLY**: Yoda never writes to the directory, and passwords stay there (Keycloak checks them at sign-in).
  `ldap://` without StartTLS works but the card warns: the bind password and every person's directory password then
  cross the network unencrypted. Use it only on a network you trust completely.
- **The bind password** is write-only: Keycloak keeps it (Yoda keeps no copy), the card shows only that it is set,
  and leaving the box empty keeps it. Changing the URL or the bind DN asks for it again. Saving, turning off, the CA
  and the Keycloak restart need a recent sign-in (re-authentication), like other sign-in settings.
- **Test connection** and **Test sign-in** run Keycloak's own check from inside Keycloak and say what failed, in
  Thai: the host does not answer, the certificate is not trusted, the bind DN or password is wrong. **Test
  connection** does not check the bind DN or password (Keycloak only reaches the server), so it can pass while **Test
  sign-in** fails: Keycloak's log then shows `error code 49`, and AD adds `data 52e` (wrong account or password).
  Check the password and the bind DN's form: the CN in a DN is often the display name, not the sign-in name, and the
  UPN avoids that. With the password box empty, both tests use the saved password. Use a dedicated read-only service
  account rather than a person's own account: when that person's password changes or the account is locked, every
  directory sign-in stops. A Save that fails says which field core refused, or Keycloak's own reason. The addresses go
  through core's outbound checks: Yoda's own services, by compose name, this install's container names (`<project>-<service>-N`,
  with the compose project read from core's own volume mounts, plus what Docker's DNS answers when core starts and
  every few minutes after) or address, are refused, while another host whose
  name only looks like a container's (`ldap-proxy-1`) is allowed; a
  private address such as a domain controller on the LAN is the normal case. Core checks the name again before every
  sync from the card and when the connection is turned on, but Keycloak looks the name up again itself when it
  connects (and for its own periodic syncs), so the check trusts your DNS: use a name your organisation controls,
  or the controller's address. A users DN that does not exist shows as a warning after **Save**. The audit log
  records the server (`ldaps://host:port`) and the bind DN of every save and test, never the password.
- **Import people at their first sign-in only (no automatic sync)** (1.91.1) is on for a new connection: Keycloak's
  periodic full and changed-users syncs are both off (`fullSyncPeriod` and `changedSyncPeriod` -1), and nobody is
  copied into Keycloak ahead of time. At a person's first sign-in Keycloak looks them up in the directory by the
  username attribute and imports only them, with their staff group membership and employee ID. Nothing Yoda does
  imports anyone else: Save (the users DN check, the employee ID mapper, the staff group's read-back), turning the
  connection off and on, and opening the card do not. This was checked against Keycloak 26.8.2 and OpenLDAP (the
  end-to-end check counts Keycloak's users after each step). Turned off, the card asks how often Keycloak fetches
  changed users (every 15 minutes to every day) and warns: **a periodic changed-users sync imports people who never
  signed in.** Its first run imports everyone the users DN and filter match, and each later run imports anyone whose
  directory entry changed (a password change counts in AD). A periodic full sync set in the admin console shows the
  option as off; the card's next Save turns it off. Before 1.91.1 a new connection fetched changed users every hour,
  so it filled Keycloak with everyone in the users DN within the hour; open the card, turn the option on and Save to
  stop that. People already imported stay (remove them in the admin console, or turn the connection off with
  **Remove, with its users** and connect again).
- **Sync all users** and **Sync changed users** stay as buttons, for when you want everyone in Keycloak ahead of their
  first sign-in: **both import everyone the users DN and filter match** (Sync changed users: those whose entry changed
  since the last sync), people who never signed in included, and the card says so under them. They show Keycloak's
  counts (added, updated, removed, failed), and the card keeps the last result and time.
- **Staff by AD group (optional):** the DN of an AD group (typed: Keycloak cannot search the directory's groups).
  Yoda adds a group mapper that brings that group into Keycloak, sets **Staff group** to its path (for example
  `/Yoda Staff`) and offers to remove the realm's default group, so only the group's members are staff. Without it,
  everyone from the directory joins the default group (staff) like other new accounts. Yoda refuses an AD group whose
  name is already a Keycloak group it did not import (a local group, or the built-in `/yoda-staff`), compared
  without case as LDAP does, so the directory never fills a local group's membership; rename one of them. It
  needs no user sync: on Save Yoda syncs only that group mapper, which brings in the group and not its members
  (1.91.1: checked against Keycloak, it imports nobody), and each member joins the group when they sign in, so
  import at first sign-in only works with it. Yoda then reads back the group the directory brought in: when it is not exactly the one group the DN
  names, the group mapper is removed and the save says so; when only its case differs, the staff group uses the
  directory's spelling. The group it imports carries the attribute `yoda.directory.group` (the AD group's DN).
- **Employee ID (optional):** the LDAP attribute that holds the ID (`employeeID` by default). Yoda adds a read-only
  mapper to `employee_id`, always read from LDAP, which links people to their staff records (section 8g). **Choose an
  attribute that is unique per person and that people cannot change themselves in the directory** (`employeeID` or
  `employeeNumber` in AD, not one of the "Personal Information" attributes users may edit): whoever carries an ID
  is linked to that HR record. Because of that, a change of where the ID comes from (turning it on or off, another
  attribute, or another server while it is on) is confirmed in a dialog that says how many HR records are linked by
  the ID today, and is in the audit log. After such a change, Yoda **pauses automatic links**: each person who signs
  in with an ID waits for an HR admin's approval (Admin → People → Staff directory, like a record that leads
  people), the HR admins are told, and the hold stays until an HR admin checks the attribute and presses **Resume
  automatic links** (in the HR log). The hold is written before Yoda changes anything in Keycloak, so a save that
  fails halfway (a directory that stalls, Keycloak down) leaves links paused, never running on a half-changed
  source. A system admin alone therefore cannot link accounts to HR records by pointing the directory elsewhere from
  Yoda. Yoda also remembers the attribute and server it last saw: a change made in the Keycloak admin console (the
  mapper's LDAP attribute, or the provider's URL) pauses links the same way, with the HR log naming the console,
  the next time the card is opened or a sync runs from it. So does an employee-ID mapper Yoda never recorded (a
  provider made in the console, also one made before 1.88.0: its first view after the upgrade pauses links once),
  and a save from Yoda that stopped before Keycloak took it is named as such in the HR log, not as the console.
  Links made between the console change and that moment are not undone: keep master-realm and `yoda`-realm console accounts for the people who run Keycloak, as above.
- **Internal CA:** when the directory's certificate comes from your organisation's own CA, upload its root (and
  intermediate) as PEM. The card shows its subject, expiry and SHA-256 fingerprint, and **Remove** takes it away.
  Keycloak reads trusted certificates only when it starts, so the card then says a restart is needed: **Restart
  Keycloak now** asks Keycloak to restart itself (sign-in pauses for about a minute; people already signed in stay
  signed in). The button needs a recent sign-in, works only while a CA change waits for a restart, and at most once
  every 10 minutes whoever asks, so no session can keep sign-in down. Or run the command it shows on the server, in
  the Yoda folder:

  ```bash
  docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml restart keycloak
  ```

  The certificates are kept in the `keycloak-truststore` volume (`KC_TRUSTSTORE_PATHS`, alongside Java's public
  CAs); a file under `proxy/` is not read by Keycloak. The backups do not include that volume: on a new host, upload
  the CA again. **Keycloak trusts it for all its outgoing TLS**, not only the directory: identity brokering to other
  providers, back-channel calls and email (SMTP with TLS) too. Keycloak has no per-connection truststore for LDAP, so
  this cannot be narrowed; upload only your organisation's own CA, ideally one with name constraints for your
  internal domains, and remove it when the directory no longer needs it.
- **Turn off:** **Disable** keeps everything but stops the directory's accounts from signing in until it is turned
  on again. **Remove** deletes the connection; choose to keep the imported accounts (they become plain Keycloak
  accounts without a password, so they cannot sign in until an admin sets one) or to remove them as well. Removing
  cannot be undone; Yoda's own records of those people (tasks, history) stay. When the staff group was the AD
  group, it returns to the built-in default (`/yoda-staff`); if the default group was removed, add it back in the
  admin console (**Realm settings → User registration → Default groups**) for new accounts to be staff again.

Every change and test is in the audit log (**System settings → Audit**, category Sign-in), without passwords.

![The Directory card on a phone](images/admin-settings-directory-mobile.webp)

**The admin console route** still works, for anything the card does not cover (more mappers, Kerberos, a second
directory). Admin console → realm **yoda** → **User federation → Add LDAP provider**: vendor, connection URL, bind
DN and password, users DN, username attribute, edit mode **READ_ONLY**, sync settings; save, then **Synchronize all
users**. For staff by AD group, add a **group-ldap-mapper** for the AD group, make that group the staff group (System
settings → Sign-in → Staff group, the full path), and remove the default group. The card takes over a provider made
there when it is the realm's only LDAP provider. Email (password reset, verification) is in **Realm settings →
Email**; until it is set, reset passwords in Admin → People (a temporary password) or the admin console.

**Employee IDs from AD (staff directory, 1.73).** Yoda keeps the built-in realm's `employee_id` user-profile
attribute and the `employee_id` token mapper in place by itself, and resets the attribute's permissions to
admin-only edit on every sync. If the realm's **Unmanaged attributes** is *Enabled*, so users can edit attributes the
profile does not declare, Yoda leaves the setting alone but shows a warning in **System settings → Sign-in** and on
**People → HR roles**. To fill the attribute from AD, turn on **Employee ID** in the Directory card (above), or in
the admin console open the LDAP provider → **Mappers → Add mapper**: type **user-attribute-ldap-mapper**, user model
attribute `employee_id`, LDAP attribute `employeeID` (or whichever attribute your directory keeps the ID in),
**Read only** on, **Always read value from LDAP** on; save, then **Synchronize all users**. Everyone who signs in
after that carries the ID, and a staff record with the same employee ID is linked to them (section 8g). Without AD,
an admin types the attribute on each user's **Details** page, or HR enrols people from the portal instead.

**Look and branding.** The built-in Keycloak uses Yoda's themes (section 2, "Yoda themes"): the sign-in pages,
the account console (`https://<public name>/auth/realms/yoda/account`, where people change their password or
authenticator app) and the emails, in Thai with English. Core sets them once on a new realm, and on a 1.6.0 realm
once at the upgrade (where the owner had not picked another theme). The admin console stays Keycloak's. Theme
updates arrive with Yoda's releases: `deploy.sh` recreates the Keycloak container when the theme files change
(`YODA_KEYCLOAK_THEME_REV` in `release.env`), so nobody sees an old cached page. To make it yours, in the admin
console → realm **yoda**:

- **Your organisation's logo and name on the sign-in page:** **Realm settings → General → HTML display name**,
  for example `<img src="https://www.example.org/logo.png" alt="" height="32"> <span>Example Hospital</span>`
  (an image on a server every browser reaches; HTTPS). It shows in a white tile above Yoda's name; Yoda's own value
  (class `yoda-dn`) is not shown there. Keep it short: one logo, one line.
- **The name in emails:** **Realm settings → General → Display name** (default `Yoda`), for example
  `Yoda · Example Hospital`: emails say "your Yoda · Example Hospital account".
- **Terms of use:** **Authentication → Required actions → Terms and Conditions** on (and "Set as default action"
  for everyone's next sign-in). Yoda's default text is short and generic; put your own in **Realm settings →
  Localization → Realm overrides**, key `termsText`, in Thai and English (simple HTML: `<p>`, `<b>`, `<a>`).
- **Other wording:** any message key of the theme (`infra/keycloak/themes/yoda/*/messages`) the same way, as a
  realm override.
- **Fun touches:** the portal's switch (System → AI budget → Fun touches) turns them off on the sign-in page too
  (core copies it into the realm attribute `yoda.funMode` within seconds); `YODA_LOGIN_FUN_MODE=false` in `.env`
  turns them off for good.
- **Back to Keycloak's look:** **Realm settings → Themes**, pick `keycloak.v2` / `keycloak.v3` / `keycloak`. Core
  never sets them back.

**Backups and upgrades.** The daily backup dumps its database too (`keycloak-<stamp>.dump`, section 6), and a
restore puts it back. Upgrades keep it (the line in `.env`); a Yoda release pins the Keycloak version, so Keycloak's
own upgrades arrive with Yoda's (its database is migrated by Keycloak on the first start of the new version; the
backup before the upgrade covers it). Its health: `dc ps keycloak` (healthy), `dc logs --tail 80 keycloak`.

**Turn it off** only before anyone uses it: remove `YODA_KEYCLOAK_ENABLED` from `.env`, deploy again, and point
sign-in at another Keycloak at `/recovery`. Its database and volume stay until you remove them yourself.

## 5. Upgrade and rollback

Releases are git tags `v<version>` (`v1.1.0`, `v1.1.1`, …, see `CHANGELOG.md`); the version without the `v` is
what a host runs (`YODA_VERSION=1.1.0`). The GitHub release workflow (`.github/workflows/release.yml`) publishes
each one: the images `core`, `portal`, `runner` and `backup` on `ghcr.io/tantee/yoda/<name>` (linux/amd64 and
linux/arm64, tagged `<version>` and `sha-<short commit>`, their digests pinned in the bundle) and the signed release bundle as the GitHub Release's
assets, which `install.sh` downloads. How to cut a release, the signing key and the repository secrets:
[docs/releasing.md](releasing.md).

**Internal mirror (optional, GitLab CI).** For hosts that cannot reach GitHub, `.gitlab-ci.yml` keeps a mirror
inside the network: it builds the four images for every pipeline on the default branch and on tags, and pushes
them to `$CI_REGISTRY_IMAGE/<name>` tagged with the commit SHA, plus the version on tags (a mirrored tag `v1.128.1`
is `1.4.0`) and `latest` on the default branch. On tags the `release-bundle` job also builds and signs the release
bundle for the internal file server (below), and the manual `deploy` job deploys a tag over SSH. The rest of this
part covers that pipeline; a host that installs from GitHub needs none of it.

**GitLab CI runner.** The build jobs use Docker-in-Docker (`docker:27.5.1` with the `docker:27.5.1-dind`
service and `DOCKER_TLS_CERTDIR=/certs`). They need a runner with the **docker executor** in **privileged** mode
and a `/certs/client` volume, in the runner's `config.toml`:

```toml
[runners.docker]
  privileged = true
  volumes = ["/certs/client", "/cache"]
```

If the runner does not set them itself, add the CI/CD variables DOCKER_HOST = `tcp://docker:2376`,
DOCKER_TLS_VERIFY = `1` and DOCKER_CERT_PATH = `/certs/client`. The `deploy` job runs in a plain `alpine`
image and needs no privileges.

**CI/CD variables** (Settings → CI/CD → Variables, all **protected**; protect the release tags under
Settings → Repository → Protected tags so only maintainers can create them):

- DEPLOY_HOST: the deploy host's name, e.g. `yoda-host.example.org`
- DEPLOY_USER: the deploy user
- DEPLOY_PATH: the deploy directory, e.g. `/srv/yoda`
- DEPLOY_SSH_KEY: type **File**, the private key whose public half is in the deploy user's
  `~/.ssh/authorized_keys`. Use a key made for this job only (`ssh-keygen -t ed25519 -C yoda-deploy`).
- DEPLOY_KNOWN_HOSTS: the host's public key lines. Get them with `ssh-keyscan <host>` and check the
  fingerprint against the host itself (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) before saving. The
  job checks the host key strictly and never accepts an unknown one.

**Release bundle on the mirror** (installer proposal §3.4, D1). On every tag the `release-bundle` job runs
`ops/install/bundle.sh`, which writes `dist/releases/<version>/` with the same files as a GitHub Release:
`yoda-<version>.tar.gz` (the compose files, `ops/deploy/deploy.sh`, `ops/install/install.sh`, `.env.example`,
`CHANGELOG.md`, this runbook and `bundle.env` with the mirror's registry path), `install.sh` on its own, and
`SHA256SUMS` of both. It signs `SHA256SUMS` with minisign (trusted comment `yoda release <version>`, which
`install.sh` checks, so an older signed file cannot be replayed for a newer version), checks the signature against
the key embedded in `install.sh`, keeps the directory as a job artifact for 90 days and uploads it to the file
server. A bundle that fails to sign or upload never blocks the deploy job. Hosts then install with
`install.sh --base-url 'https://files.example.org/yoda/releases/{version}/' --image-prefix <$CI_REGISTRY_IMAGE>`.
Simpler, when the mirror only needs to copy what GitHub publishes: put the GitHub Release's four assets under
`releases/<version>/` on the file server and copy the images to the registry
([releasing, internal mirror](releasing.md#internal-mirror)). Setup of the pipeline path, once:

- [ ] **Release signing key.** The same minisign key pair as the GitHub releases ([releasing](releasing.md#one-time-setup)):
      `install.sh` embeds one public key. Store `yoda.key` as the CI/CD variable YODA_RELEASE_SIGNING_KEY, type
      **File**, **protected**, and its password as YODA_RELEASE_SIGNING_PASSWORD (**masked**, **protected**; the
      job sends it to minisign on stdin). Until `ops/install/install.sh` embeds the matching public key
      (`RELEASE_PUBKEY_EMBEDDED`), the `release-bundle` job fails its self-check and `install.sh` refuses to run.
- [ ] **File server.** Any static HTTPS server; releases live under `<base>/releases/<version>/`, the layout
      `install.sh --base-url '<base>/releases/{version}/'` (or `YODA_RELEASE_BASE_URL`) expects.
- [ ] **Upload.** Set YODA_RELEASE_UPLOAD_URL (the same base, as the uploader sees it) and
      YODA_RELEASE_UPLOAD_TOKEN (**masked**, **protected**). The job's upload is a template: one HTTP `PUT` per
      file to `<URL>/releases/<version>/<file>`, with the token as a bearer header passed to curl on stdin. Change
      that step in `.gitlab-ci.yml` to what your file server takes (WebDAV, the GitLab generic package registry,
      `rsync` over SSH). With no URL set the upload is skipped and the bundle stays a job artifact, which you can
      copy to the server by hand.

**Upgrade.**

1. Read `CHANGELOG.md` for the release, especially new required variables; add them to the host's `.env`
   yourself (most new options are System settings now). **The upgrade never changes `.env`** (it only creates an
   empty one when there is none): it replaces the compose files, `ops/deploy/deploy.sh`, `ops/install/install.sh`,
   `ops/proxy/Caddyfile` and the runbook files (`docs/operations.md`, `.env.example`, `CHANGELOG.md`), and
   `deploy.sh` rewrites `release.env`, keeping a `YODA_IMAGE_PREFIX` pinned there.
2. **Take a backup** on the host, every time: `cd /srv/yoda && dc run --rm backup --now`
   (wait for it to finish; it is the restore point if the upgrade or a later rollback goes wrong).
3. The release is published (a maintainer pushed the tag `v1.128.1`, [releasing](releasing.md#cut-a-release)).
   **From GitHub:** on the host, as the deploy user, run the install one-liner with the install's directory
   (`--version 1.128.1` pins the release; without it, the latest):

   ```bash
   curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install.sh |
     sh -s -- --dir /srv/yoda
   ```

   `install.sh` finds the install in `--dir` (`docker-compose.yml`, `docker-compose.prod.yml`, `release.env` or
   `ops/`; `--upgrade` says so outright and fails without one) and reads the installed release from
   `release.env` (else `bundle.env`). It then:

   - **refuses a downgrade** (a release older than the installed one) before downloading anything, unless
     `--force`; `--force` is needed too when the installed release is unknown. The same release again is a repair:
     its files are unpacked again;
   - downloads `SHA256SUMS` and `SHA256SUMS.minisig`, checks the signature against the key built into the script
     and that the trusted comment is exactly `yoda release <version>`, then the bundle's checksum, exactly as an
     install does; any failure stops it with nothing changed;
   - copies every file the bundle is about to replace, and `release.env` and `bundle.env`, to
     `.upgrade-backup/<installed version>-<UTC time>/` (`0700`), then unpacks the bundle over the install.
     `.env`, `proxy/` (certificates, site files, `root.crt`), the `extension` directory's other files and every
     Docker volume are never touched;
   - runs the **new** release's `ops/deploy/deploy.sh` (step 4), with the image prefix `release.env` pins (or
     `--image-prefix`). `--no-proxy`, `--http-port` and `--https-port` are refused on an upgrade: they would change
     `.env`, so set `YODA_PROXY_ENABLED=false` or the ports there.

   It never depends on the install's own scripts, so it upgrades 1.2.0 and 1.3.0 installs as they are. **Before
   1.4.1, `cd /srv/yoda && YODA_VERSION=<version> sh ops/deploy/deploy.sh` replaced only the images:** it ran the
   old `deploy.sh` with the old compose files and Caddyfile (so after an "upgrade" to 1.4.0 the built-in proxy
   never started). Do not use it to upgrade an install from before 1.4.1. From 1.4.1 on, `deploy.sh` given another
   `YODA_VERSION` than the unpacked `bundle.env` hands over to the bundle's `ops/install/install.sh --upgrade`
   itself (`YODA_RELEASE_BASE_URL` for a mirror); `YODA_DEPLOY_FILES_AS_IS=1` deploys the files as they are.
   **From an internal mirror:** the same one-liner, with `--base-url '<base>/releases/{version}/'` and a
   `--version` (a mirror has no "latest"), or the GitLab deploy job: wait for the tag pipeline's build jobs, then
   step 4.
4. What `deploy.sh` does (the one-liner runs it, and the manual **deploy** job of a mirror's tag pipeline copies
   the tag's compose files and `ops/deploy/deploy.sh` to `DEPLOY_PATH` and runs it there with
   `YODA_DEPLOY_FILES_AS_IS=1 YODA_VERSION=<version>`): `docker compose pull`, then it pins the tag in
   `release.env` (only once every image is on the host; with the image digests of the unpacked `bundle.env`, signed
   with the bundle, when it is the same release), then `docker compose run --rm init` (the bootstrap volume) and
   `docker compose run --rm migrate` (a failed migration stops the deploy before any running container is
   replaced), then `docker compose up -d --no-build`, then it polls the portal's `/api/ready` for up to 2 minutes
   and fails if it never answers 200. Only one deploy job runs at a time. When the upgrade's deploy fails,
   `install.sh` prints the backup and how to put it back (**Rollback**, below).
5. Check the portal, and the last line of the output (or the job log), `deploy: <version> ready`.

**Upgrade notes.**

- **Image prefix (the registry path).** The prod compose has no default prefix, so a host without one never
  pulls `yoda/...` images from Docker Hub: compose stops with "YODA_IMAGE_PREFIX is required". `deploy.sh` uses
  the public release images, `ghcr.io/tantee/yoda`, when no prefix is given or pinned anywhere, and pins it.
  `install.sh` pins the prefix in `release.env` (from the bundle, or `--image-prefix`), and
  `deploy.sh` keeps it there on every deploy. Precedence: the `YODA_IMAGE_PREFIX` given to `deploy.sh`, then
  `release.env`, then `.env` (an install from before `install.sh` keeps it in `.env`; `release.env` wins when both
  hold one). **Change the registry** by logging in to the new one (`docker login`), then
  `cd /srv/yoda && YODA_IMAGE_PREFIX=<new path> YODA_VERSION=<current tag> sh ops/deploy/deploy.sh`, which pulls
  from there and pins the new prefix (editing `.env` alone has no effect while `release.env` holds one).
- **Image digests.** A GitHub release's `bundle.env` names the digest of each image; `deploy.sh` pins them in
  `release.env` (`YODA_<NAME>_DIGEST`) whenever that `bundle.env` is the release being deployed, whatever the
  prefix, and compose then runs `<prefix>/<name>:<version>@<digest>`: Docker pulls that digest, whatever the tag
  points to. A digest names content, not a registry, so a mirror that copied the images serves the same digests;
  a registry that rebuilt them has others, and the pull fails (closed). For such a registry deploy with
  `YODA_IGNORE_BUNDLE_DIGESTS=1` (it warns, and runs the tags). A deploy of another version than the unpacked
  `bundle.env` (the GitLab deploy job) runs the tags too: the variables are pinned empty.

- **From an env-based install** (a full `.env`, before the setup wizard existed): upgrade as usual with the same
  `deploy.sh`. `init` copies the Postgres password, the storage keys and `YODA_MASTER_KEY` from `.env` into the
  bootstrap volume, core imports the other values into System settings and marks setup done, and those values
  show **Set by environment** until you delete their lines from `.env` (section 3). Nothing else changes. Such an
  install has no break-glass account yet, so `/recovery` cannot help in a lockout until you create one, right
  after the upgrade:
  1. `dc exec core yoda-admin create-break-glass` prints a temporary password once (`--username <name>`
     chooses the name; `admin` by default).
  2. Sign in at `/recovery` with it (through the SSH tunnel or the public URL), choose a new password and enrol
     the authenticator (TOTP); the recovery codes are shown then.
  3. Make the recovery kit and store it off the host (section 4 step 5):
     `(umask 077; dc exec -T core yoda-admin recovery-kit > yoda-recovery-kit.txt)`.
  `yoda-admin rotate-master-key` works on such an install too.
- **The runbook and `.env.example` on the host.** The upgrade unpacks `docs/operations.md`, `.env.example` and
  `CHANGELOG.md` with the compose files, and the deploy job copies them too (never `.env`), so the runbook on the
  host matches the release it runs.
- **Backups:** the prod compose no longer passes `BACKUP_AT=02:00` / `BACKUP_KEEP_DAYS=14` by default; the
  `backup` container reads System settings → Backups (same defaults). A value in `.env` still wins.
- **The built-in proxy** (section 4b) upgrades with the release: the bundle brings `ops/proxy/Caddyfile` and the
  compose file the Caddy image pinned by digest, and `deploy.sh` validates them before anything is replaced. The
  `proxy-data` volume (certificates, internal CA) is kept. The GitLab deploy job copies the Caddyfile too.
- **1.4.0: the built-in proxy is on by default.** An install deployed before without it turns it on at the
  upgrade when ports 80 and 443 are free on the host, and `deploy.sh` prints that it did, with
  `https://<server address>` and the public URL; set the public name and certificate in Network / HTTPS (and the
  Keycloak redirect URIs if the public URL changes). With a port taken (your reverse proxy) it stays off and says
  why; `YODA_PROXY_ENABLED=false` in `.env` keeps it off for good (and silences the note). With your own reverse
  proxy on another machine or on other ports of this host, set that line **before** upgrading if you do not want
  the built-in one. An install made with `--with-proxy` keeps it on, and its
  `YODA_PROXY_DOMAIN`, `YODA_PROXY_CERT_MODE` and `YODA_PROXY_ACME_EMAIL` are imported into Network / HTTPS
  (locked while they stay in `.env`; section 4b, **Upgrading an install made with `install.sh --with-proxy`**).

- **A reverse proxy in front of the portal** (nginx, Caddy, a load balancer, usually where TLS ends): set
  `YODA_TRUSTED_PROXY_HOPS=2` in the host's `.env`, and have the proxy send `X-Forwarded-For`,
  `X-Forwarded-Proto` and `X-Forwarded-Host`, and keep the browser's `Host` (nginx: `proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-Host $host;`; nginx's `$host` has no port, so a proxy on a port other than 443 uses `$http_host` in both `Host` lines, or the wizard detects the URL without the port and the CSRF check refuses). With the default `1`, the portal still honours the proxy's `https` (so the setup and recovery cookies
  stay `Secure`), but every client shows as the proxy's address in rate limits, the audit log and break-glass
  alerts, and the setup wizard detects the portal's own `Host` as the public URL. Core logs a warning once when it
  sees a proxy in front of the portal while the value is `1`.

**Rollback.** On the host, in `/srv/yoda`. **Right after an upgrade**, put back the copy the upgrade made (its
output names the directory and the command; `1.3.0` stands for the release you go back to):

```bash
cd /srv/yoda && cp -Rp .upgrade-backup/1.3.0-20261130T101500Z/. . && YODA_VERSION=1.3.0 sh ops/deploy/deploy.sh
```

That restores the previous compose files, `deploy.sh`, Caddyfile, `bundle.env` (its image digests) and
`release.env`, then deploys that release with its own `deploy.sh`. **Any other release:** the one-liner with
`--version <older> --force` checks and unpacks that release's bundle (backing up the current files first) and
deploys it. Or unpack its bundle by hand (`1.1.0` stands for it), so the compose files, `deploy.sh` and the image
digests in `bundle.env` are that release's:

```bash
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.1.0/yoda-1.1.0.tar.gz
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.1.0/SHA256SUMS
curl -fsSLO https://github.com/tantee/yoda/releases/download/v1.1.0/SHA256SUMS.minisig
out=$(minisign -Vm SHA256SUMS -P RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j) &&
  printf '%s\n' "$out" | grep -Fx 'Trusted comment: yoda release 1.1.0' &&
  sha256sum --check --ignore-missing SHA256SUMS &&
  tar -xzf yoda-1.1.0.tar.gz --no-same-owner &&
  rm yoda-1.1.0.tar.gz SHA256SUMS SHA256SUMS.minisig &&
  YODA_VERSION=1.1.0 sh ops/deploy/deploy.sh
```

Each command runs only when the one before it passed (the `grep` checks the signature is for `1.1.0`);
`deploy.sh` then pins that release's digests in `release.env`.

**Rolling back below 1.1.0 with the built-in proxy on** (section 4b) takes the portal off HTTPS: the older compose
files have no `proxy` service, so that release's `deploy.sh` removes the proxy container (`up --remove-orphans`)
and nothing answers on 80 and 443 (the `proxy-data` volume stays). Before such a rollback, put the external proxy
of section 1 in front (or plan to reach the portal through the SSH tunnel), remove the proxy lines from `.env`,
and set `YODA_TRUSTED_PROXY_HOPS` for the external proxy. On a mirror, run the deploy job again in the **previous tag's** pipeline (CI/CD →
Pipelines, filter by tag); it pins that version in `release.env` again. Migrations only move
forward: an older release usually runs on a newer schema, but if the changelog says a release changed data in a
way the older one cannot read, restore the backup taken in step 2 of the upgrade instead (section 6).

**Rolling back below 1.106.0.** Migration 0114 moves the workspace teammates of 1.98.0 onto their tasks' teams and
drops `workspace_members` and `workspaces.owner_id`, which 1.98.0 to 1.105.x read: an older release fails on the
workspace pages afterwards. Roll back by restoring the backup taken in step 2 of the upgrade (section 6), not by
redeploying the older release alone. Teammates of a workspace whose task was deleted are not carried over (the
migration logs how many; the [changelog](../CHANGELOG.md#11060--2026-12-20) has the query to count them first).

**Rolling back below 1.96.0 after pages were edited by hand.** 1.96.0 adds a kind of mock screen round, `hand`
(migration 0108 admits it in `workspace_screens.source`). Releases before 1.96.0 know only `sketch` and `runner`,
so a workspace holding a hand-edited round would fail to show its screens. Before such a rollback, keep the pages
and relabel them as sketches the older release reads (none of them counts against the day's sketch limit: a hand
round has no day and is given no billed calls):

```bash
dc exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
update workspace_screens set source = 'sketch', calls = 0 where source = 'hand';
SQL
```

The 0108 constraint admits `sketch`, so the schema needs no change, and going forward again later needs nothing
either. The screen's `page` field in versions saved by 1.96.0 is ignored by the older release.

**Try a release locally.** The overlay needs `YODA_IMAGE_PREFIX` and `YODA_VERSION`; for a prod-like stack built from your checkout
(images `yoda/<name>:latest`), with a local `.env` holding the overlay's required variables:
`YODA_IMAGE_PREFIX=yoda YODA_VERSION=latest docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d`.

## 6. Backups and restore

`dc` as in section 4.

The `backup` service writes, every day at the backup time (Asia/Bangkok), `pg-<YYYYMMDD-HHMM>.dump`
(`pg_dump -Fc`), with the built-in Keycloak (section 4c) also `keycloak-<YYYYMMDD-HHMM>.dump` (its database), and
`storage-<YYYYMMDD-HHMM>/` (a full mirror of the bucket) to the `backups` volume, updates a
`latest` marker and deletes backups older than the days kept. Set both in **System settings → Backups** (02:00
and 14 days by default): the container reads them from the database every minute while it waits, so a change
applies within a minute, without a restart; `BACKUP_AT` / `BACKUP_KEEP_DAYS` in `.env` win and lock them there.
While the database cannot be read it keeps the last values and logs that once. A failed run is retried 3 times,
15 minutes apart. Back up now with `dc run --rm backup --now`.

**The master key is not in the backups.** Database dumps hold the System settings secrets encrypted, so a copy of
the backups alone does not expose them; but a restore on a new host needs the master key from the recovery kit
(section 4a), or the secrets must be entered again. Keep the recovery kit with your backups, but not in the same
place. **After a master key rotation, keep the old kit as well** (or at least its key): every backup taken before
the rotation needs the old key, so keep it until the last pre-rotation backup (including the off-host copies) has
aged out, then destroy it.

**Watch it.** The container turns **unhealthy** when the last backup is older than 26 hours. Alert on that
(`docker inspect -f '{{.State.Health.Status}}' <backup container>`), and read `dc logs backup` after a
failure.

**Disk usage.** Each day keeps a full copy of the bucket, so the volume holds about
`days kept × (database dump + bucket size)`. Check it with
`docker system df -v | grep backups` and lower the days kept or add disk before it fills.

**Copy backups off the host.** The `backups` volume is on the same host as the database: a lost disk or host
loses both. Copy it elsewhere every day after the backup time, e.g. from a cron job on the host:

```bash
# Path of the volume on the host (one time): docker volume inspect -f '{{.Mountpoint}}' <project>_backups
rsync -a --delete /var/lib/docker/volumes/<project>_backups/_data/ backup-user@backup.example.org:/srv/yoda-backups/
```

or with `rclone sync` to the organisation's object storage. Keep the copy at least as long as
the days kept, restrict who can read it (it holds every request, chat and file), and test a restore from
it now and then.

**Restore.** Restore into an empty database: `pg_restore --clean` replaces the objects in the backup but leaves
tables created by a newer release in place.

1. Stop everything that writes: `dc stop portal core backup` (and `runner` if you run it, and `keycloak` with the
   built-in Keycloak).
2. Recreate the database empty:
   `dc exec postgres sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'`.
3. If the backup is only on the off-host copy, copy its `pg-<stamp>.dump`, `keycloak-<stamp>.dump` (if there is
   one), `storage-<stamp>/` and (for `latest`) the `latest` marker back into the `backups` volume. With the built-in
   Keycloak, recreate its database empty as well, owned by its role:
   `dc exec postgres sh -c 'dropdb -U "$POSTGRES_USER" --force keycloak && createdb -U "$POSTGRES_USER" -O keycloak keycloak'`
   (on a new host, `dc run --rm migrate` first creates the role and the database).
4. Restore the database (and Keycloak's, when the backup has it) and the bucket:
   `dc run --rm -e RESTORE_CONFIRM=yes --entrypoint restore.sh backup <YYYYMMDD-HHMM|latest>`. It ends by
   printing the master key id the restored database needs (`key id …`); compare it with the `Key id:` line of
   your kits (and `yoda-admin status`) to know which kit's key to put back.
5. Bring the schema up to the running release and start again: `dc run --rm migrate`, then
   `dc up -d --no-build`.
6. Check `/api/ready` (section 11) and a few recent items in the portal. On a new host, or after the
   bootstrap volume was lost, core starts in recovery mode if the master key does not match the restored
   database (a backup from before a rotation needs the old key): put the key of the kit whose key id matches
   back (section 4a), or re-enter the secrets (section 11). A lost bootstrap volume also needs the Postgres
   password (section 4a, "Lost bootstrap volume").

`ops/backup/restore-check.sh` (dev only) runs the whole round trip against the dev stack and prints
`restore ok`.

## 7. GitLab and GitHub integration (code hosts)

Since 1.9, Yoda talks to **several GitLab instances** (the hospital's own and a cloud-hosted one, say), and to several
credentials on one instance (one group access token per group). Each is a **code host connection** in System
settings → **Code hosts**. Every linked repository belongs to the connection it was linked through, and every call
for it (issues, merge requests, environments, opening a runner's merge request) uses that connection's URL and
token. Since 1.14, **GitHub** (github.com) connections work the same way: a GitHub App for organisations, or a
personal access token ([proposal](design/code-hosts-proposal.md)).

**Upgrading from 1.8.** The GitLab you had (`GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET`, or the same
values saved in System settings) becomes the first connection, `gitlab`, marked *From 1.8* and set as the default.
Every repository already linked moves onto it at the first start. Nothing to do: its URL, token and webhook secret
stay where they were (the GitLab settings card under the list, or `.env`), and the old webhook URL keeps working.

Owner checklist, per connection (details in [docs/development.md, "GitLab integration"](development.md#gitlab-integration)):

- [ ] A dedicated **bot user** on `gitlab.example.org` (e.g. `yoda-bot`) with **Developer** access to every
      repository linked through this connection (never Maintainer: where a protected branch or tag needs it, a
      person merges or tags on the host and records it; Yoda's release merges and tags, 1.45, work with Developer), or a
      **group access token** (role Developer) per group: two groups can be two connections on one GitLab.
- [ ] A token with the `api` scope and an expiry date you will track (section 10); the connection's **Test**
      warns when it expires within 30 days. For the first connection, enter it in the GitLab settings card (or
      `GITLAB_TOKEN` / `GITLAB_URL` in `.env`); for others, **Add GitLab** in the list (name, short name, URL, token,
      webhook secret) and press **Test**. Tokens and secrets are stored encrypted and never shown again.
- [ ] A **webhook**, preferably once on each group: the connection's **Webhook URL** from the list
      (`https://portal.example.org/api/webhooks/gitlab/<connection id>`; the first connection also keeps
      `https://portal.example.org/api/gitlab/webhook`), secret token = that connection's webhook secret, triggers
      **Merge request events**, **Pipeline events**, **Comments**, **Deployment events** and **Push events**, SSL
      verification on. Connections on the same GitLab share webhooks: a delivery through any of them updates
      repositories linked through all of them. Deployment events keep the environments current for Yoda Tester's
      URL mapping (an environment with tier `production` counts as a production site); a nightly sync at 03:30 also
      reads them. Push events (1.21) mark knowledge that cites a changed file on the default branch "may be out of
      date" at once; without them such knowledge waits for its review period.
- [ ] Code hosts shows each connection connected, its bot user, and the time of its last webhook.

Projects link repositories in the project's **Repository** tab: pick the connection (the default is preselected),
then search, type a path (`group/sub/app`), or paste the repository's URL (its host picks the connection). A
connection with linked repositories cannot be deleted, only disabled (no calls, webhooks refused, links kept).
Merge requests from forks are never linked to work items.

Every call to a GitLab goes through the outbound rules (no cloud metadata, link-local or loopback addresses, DNS
pinned, no redirects): a GitLab on a private address (10/8, 172.16/12, 192.168/16) is fine.

GitLab does not retry failed deliveries and disables a webhook that keeps failing. After an outage, open the
webhook's **Recent events**, re-enable it if needed and **Resend** the failed deliveries; resending is harmless.
Core also re-reads the merge requests of active work items every 15 minutes.

**Runners** find a repository's clone by `<host>/<path>` in their `repos` config
(`"gitlab.example.org/team/app"`), then by the bare path (`"team/app"`) as before; qualify the key when two GitLabs
have the same path.

**GitHub.** In Code hosts, **Add code host**:

- [ ] **GitHub App** (recommended for organisations): name the connection, choose the organisation (or your own
      account) and the App's name, then **Create the App on GitHub** and confirm there. GitHub sends you back to the
      portal, which stores the App's id, private key and webhook secret (encrypted). Then **Install the App** on each
      organisation whose repositories Yoda should reach, choosing *Only select repositories*. The App's own
      webhook points at `https://portal.example.org/api/webhooks/github/<connection id>`; nothing to set up per
      repository. The App asks for: Metadata read, Contents write (for runner tokens and the release actions a person
      confirms, 1.45; core's other calls use read-only tokens), Issues and Pull requests read/write, Checks, Commit statuses, Actions and Deployments read.
- [ ] **GitHub token** (a personal account): a fine-grained token (one owner, selected repositories: Issues and Pull
      requests read/write; Contents, Commit statuses, Actions and Deployments read; Contents read/write for the
      release actions, 1.45) or a classic token with `repo`
      (it reaches every repository the user can, so prefer fine-grained). Then a webhook on the repository or the
      organisation: the connection's Webhook URL as *Payload URL*, content type `application/json`, the connection's
      webhook secret, and the events Pull requests, Issue comments, Check suites, Check runs, Statuses, Workflow runs,
      Deployment statuses and Pushes. An App created before 1.21 does not ask for push events: add **Push** under the
      App's *Permissions & events* on GitHub (no new permission is needed).
- [ ] **Test** the connection; link repositories from a project's Repository tab (search, or paste
      `https://github.com/<owner>/<repo>`).

Pull requests work like merge requests (opened accepts the implement task; every repo merged approves the review),
checks and statuses on the head commit become the pipeline state, and successful deployments feed Yoda Tester.
GitHub does not retry failed deliveries either: redeliver from the webhook's (or the App's) *Recent deliveries*;
the 15-minute reconcile also re-reads pull requests. Repositories should **delete head branches** automatically
(repository settings), or `yoda/…` branches stay after merging.

## 7a. Yoda Tester (browser extension)

Yoda Tester (Thai: Yoda เทสเตอร์) is a Chrome and Edge extension that files a UI defect, with a screenshot or a
short video, the console log and failed requests, as a `defect` work item in the right project. Staff members
of a project report to it; the extension connects to Yoda through the approve page and holds its own tokens.

**Settings** (System settings → Yoda Tester; all live):

| Setting | Default | What it does |
| --- | --- | --- |
| `extension.enabled` | on | Off: every `/extension/*` route answers 404 (connected browsers stay listed and revocable). |
| `extension.allowedIds` | empty | Extension IDs allowed besides the official one (`hcnhkfonaflhcknbhcphbfgpdfmgmibm`), e.g. a locally built copy. Removing an ID cuts its browsers at once. |
| `extension.accessTtlMinutes` | 60 | Access token lifetime. |
| `extension.refreshIdleDays` / `refreshAbsoluteDays` | 30 / 90 | A connection ends after this long unused, and after this long in any case. |
| `extension.reauthDays` | 14 | The person must have signed in to the portal within this many days for a refresh to work. |
| `extension.maxVideoSeconds` | 30 | The longest clip the extension records. |
| `extension.mediaRetentionDays` / `logRetentionDays` | 180 / 90 | Days screenshots and video, and logs, are kept after their item closes (0 keeps them). |

`YODA_EXTENSION_DIRS` (section 3) lists where core finds the release files it serves: the zip built into the
core image (`/app/extension`) and, for managed installs, the signed CRX mounted at `/srv/yoda-extension`.

**Managed installs.** A release signed with the extension key carries `extension/yoda-tester-<version>.crx` in
its bundle. `install.sh` unpacks it into the deploy directory's `extension/`, which the prod compose mounts
read-only into core at `/srv/yoda-extension` (`deploy.sh` creates the directory, so Docker never creates it as
root). Core then serves:

- `/api/extension/updates.xml`: Chrome's update manifest, which names the official ID, the extension version
  (`1.2.0` is `1.2.0.1000`) and the CRX under the portal address (`PORTAL_URL`);
- `/api/extension/download/yoda-tester-<version>.crx`: the signed package.

IT points the `ExtensionSettings` policy at the update URL. The **Yoda Tester** page's **Managed install** section gives the
ID, the update URL and the policy JSON (for example `https://yoda.example.org/api/extension/updates.xml`). A
release made without the key has no CRX ([releasing](releasing.md#a-release-without-the-crx)). Then
`updates.xml` answers 404, the Yoda Tester page hides the section, and managed browsers keep the version they have. Both
routes are public (no sign-in) and answer 404 while `extension.enabled` is off. The GitLab mirror pipeline builds
no CRX.

**Store installs.** Once the extension is listed in the Chrome Web Store or Edge Add-ons ([docs/store](store/README.md)),
set its store page in **System settings → Yoda Tester** (`extension.chromeStoreUrl`, `extension.edgeStoreUrl`,
stored in the database, live). The **Yoda Tester** page (side menu, `/reporter`) then shows **Install Yoda Tester** linking to the store (Edge
Add-ons first in Edge), and core adds the listing's item ID, which the store assigns, to the allowed extension IDs.
Clearing a store page disconnects that copy's browsers at their next request.

**Connected browsers.** Each person sees and revokes their own under their name → Connected browsers; admins see
everyone's under System → Connected browsers, and **Revoke all** (typed confirmation) ends every connection. A
refresh token used twice ends its connection at once (the browser shows "Reconnect").

**URL mapping.** The extension picks the project from the page URL, matched locally against the project's
**Application URLs** (project → App URLs tab, PM) and the GitLab environments of its linked repos (deployment
events on the webhook, section 7, and a nightly sync at 03:30). A URL marked production, or a GitLab environment
of tier `production`, is a production site: no video or replay buffer, logs off by default, and core refuses
video from it.

**Your own reverse proxy.** A defect report is one multipart request of up to 50 MiB. With the built-in proxy
(section 4b) `/api/extension/defects` is allowed 56 MiB. In front of your own proxy, allow the same for that
path only, e.g. nginx:

```nginx
location = /api/extension/defects {
    client_max_body_size 56m;
    proxy_pass http://portal;
}
```

**Retention and cleanup.** Daily at 03:00 (Asia/Bangkok) core deletes defect media and logs whose work item
closed longer ago than the retention settings; the files show as "removed" on the card and their rows stay. At
03:15 it removes defect objects older than a day that no attachment row names (left by an upload that crashed
before committing). The uploader, the project's PM or an admin can remove a defect file earlier, with a reason.

**AI.** Since 1.30.0 defect media and logs follow their own "do not send to AI": new files are sendable unless the
report came from a production site (the tester's flag or core's production URL rules: application URLs marked
production and production-tier environments) or is sensitive. People who may change the flag can always set it;
clearing it on such a report's file is refused, and every change is recorded. Console and network logs are redacted
before any AI reads them (query, fragment and cookie values, session ids, tokens, Thai ID and HN numbers); test data
must be mock data. Upgrading to 1.30.0 releases stored files once, after migrating (migration `0047` leaves a
`pending_data_steps` row): reports matching a production rule are marked production and keep their files; mark any
others you want kept from AI. **Set production application URLs before upgrading.**
When the tester marks that the text may contain
patient data, or the project is noAi, the report text stays out of the work item description and AI sees a
neutral title. Outside notifications (email, LINE, Telegram) still carry the real work item title, as for any
other item: they go to people, not to AI.
Notes written on such an item later (the triage, fix and retest results) are stored "do not send to AI" too.

**Limits.** Each person may send 20 reports an hour and 100 a day (300 MB of files a day); core reads at most 8
reports at a time and answers 429 with a retry time beyond that. Five failed connection attempts from one
address lock Connect for that address for 15 minutes; behind one hospital NAT, a misbehaving client can block
Connect for everyone for that long.

## 8. Runners

Runners work the AI tasks that need a repository; see [docs/development.md, "Runners"](development.md#runners) for the full guide.

- **Server runner.** Add `COMPOSE_PROFILES=runner` to `.env` so deploys pull and restart it. Create the token in
  the portal's Runners page (admin, choosing the staff owner), put it in `YODA_RUNNER_TOKEN`, set
  `YODA_RUNNER_ANTHROPIC_API_KEY` and `YODA_GIT_PASSWORD` (a project or group access token with
  `write_repository`, limited to the repos the runner works), and create `runner-config.json` in
  `DEPLOY_PATH` with `repos` (`cloneUrl` entries such as `https://gitlab.example.org/group/app.git`) and no
  token. The agent can read everything the runner can, so give it scoped credentials only.
- **Disk for kept worktrees (1.44).** A runner keeps each code run's worktree and Claude session for follow-ups
  until the merge request closes or 7 days pass, up to `keepWorktreesGb` (runner config, default 10 GB) under its
  `workRoot`; leave that much free on the runner's disk, or set it lower (0 keeps none). The server runner keeps
  them in its `runner-work` volume.
- **Stream branches need 1.45 (1.45).** Code tasks in a stream that uses its own branch (`stream/<key>`) are offered
  only to runners 1.45.0 or later; update the runners before a PM switches a stream to its own branch.
- **Conflict resolution needs 1.46 (1.46).** *ให้ AI แก้ conflict* tasks are offered only to runners 1.46.0 or later
  with `agentWrite` on (they push a `yoda/<id>-resolve-<n>` branch and open a merge request into the item's branch).
  A person can confirm a resolution only when its checks passed in a sandbox, so give such runners `verify` with
  `verifySandbox` (container) or the admin setting that allows host checks; without either the resolution stays
  *needs a person*. Trains open and depart through the `release-train-tick` job (every 15 minutes).
- **Imported branches need 1.47 (1.47).** Code tasks of a work item with an imported branch (a branch or merge request
  made outside Yoda) are offered only to runners 1.47.0 or later, and only for a repository on the project's
  agent-write list. The runner checks the branch on the server before each push and asks a person instead of
  pushing when someone else pushed meanwhile; it never force-pushes.
- **Knowledge capture (1.49).** No runner update. The `knowledge-capture` job (one per work item, 45 seconds after a
  capture point, on the draft model) drafts project knowledge and counts against the project's AI budget, at most 40
  calls per project a day (Asia/Bangkok); when the budget or the day's calls are used up the drafts are skipped and
  the work item says so. A merged change whose workflow captures code also queues one `refresh` agent task for the
  entries citing the changed files, within the same runner minutes and 10 entries a day as the refresh schedule.
- **File screening (1.122.0).** No setting and no runner update. The `knowledge-screen` job (one per project, 45 seconds
  after a file arrives) reads the project's new text files on the deep model (the draft model when none is set) and
  summarizes or leaves out each; `knowledge-screen-sweep` starts it every 20 minutes for projects with files left, so
  an old project is worked through after the upgrade without anyone starting it. One call reads at most 12 files, a
  project uses at most 40 calls a day (Asia/Bangkok), and they count against its AI budget. Past either limit, or
  without AI, files wait and their old entries stay. The Knowledge tab shows how many wait and why; a PM or admin can
  start it there. A call that failed is tried again after 12 hours. Nothing is deleted: a retired entry stays as an
  old version (event `knowledge.retired`), and each run records `knowledge.screened`. Without AI, people keep files by
  hand. Migration `0138_knowledge_screening` also marks, in `attachments.origin`, the files already there that came
  from outside Yoda or with a request: a summary of those always waits for a person. Design: [knowledge-screening.md](design/knowledge-screening.md).
- **Staff machines.** Each staff member adds a runner for their own machine in the Runners page, which shows a
  one-time pairing code and the command to run on the machine (`install-runner.sh --pair <portal URL> <code>`,
  [install guide, Install a runner](guides/install.md#install-a-runner)); the machine gets its token from core and
  nobody copies it. Pairing goes to the portal's `/api/runner-pairing` (public, rate limited per address: 20 calls a
  minute, 10 wrong codes per 15 minutes). The runner then talks to core at the URL pairing hands it:
  `RUNNER_CORE_URL` when set, else the portal's `/api` (`https://<portal>/api/mcp`, proxied by the portal like the
  rest of the API). To keep runners off the portal, give them their own host over HTTPS (e.g.
  `https://yoda-core.example.org` serving only core's `/mcp` and `/runner/*` (`/runner/info`, and from 1.23.0 the
  agent session steps `/runner/runs/<id>/session`), limited to the networks runners
  use) and set `RUNNER_CORE_URL` to it. With the built-in proxy that is a `proxy/sites` file (section 4b, **More
  sites**): `deploy.sh` refuses a `CORE_BIND`
  beyond loopback while the proxy is on, and the proxy routes nothing but the portal by default.
- **Upgrade staff machines** in place after a Yoda upgrade: `yoda-runner upgrade` on the machine, or the install
  one-liner again (it upgrades a configured runner without setup, pairing or questions, keeps the config and
  restarts the background service; `--setup` or `--pair` to run those on purpose;
  [install guide, Upgrade a runner](guides/install.md#upgrade-a-runner)). Runners report their version (1.21.2+),
  and the Runners page marks one older than core with **Update available**. From 1.117.16 the background service
  upgrades itself when it is idle, unless its owner turned that off (`yoda-runner auto-update off`). From 1.124.0
  an infra runner updates itself, or by `sudo yoda-runner-infra update` from an admin account that runs no agent
  (section 8l). The server runner upgrades with the deploy (its image).
- **Tool tags detected (1.99).** `yoda-runner setup` (and `install-runner.sh`'s setup) and `yoda-runner tools detect`
  test what the machine can do and add the tags to the shared part of the runner config (`agentTools`), remembering
  the ones they added in `agentToolsAuto`. **Only tags whose commands run in the sandbox container are added by
  themselves** (security review of PR #194, B1): `browser` when Docker or Podman answers (`docker info`, `podman
  info`), has or pulls `mockupImage` (pinned by digest) and runs it as the renderer does (`--network none`,
  `verifyMemory`, `verifyCpus`, `--pids-limit`, the runner's user: `--user <uid>:<gid>` on a rootful engine, none on
  rootless Docker, `--userns=keep-id` on rootless Podman) with Playwright's Chromium headless writing a page into the
  mounted folder as a file the runner's user owns; `python`, `node` and `office` as `["sandbox"]` when the engine runs
  the command in the tag's image (`toolImages`; defaults: the digest-pinned `python:3.12-bookworm` and
  `node:22-bookworm`; office has none, so it needs an owner's image). An agent task that needs a sandboxed tag gets
  `yoda-check run <command>` (`Bash(yoda-check run:*)`, check-tool.ts): the tag's image with no network, no
  capabilities, the checks' limits and timeout, the run folder read-only (its checkouts too) and only `out/` writable,
  the run's `.env` files masked, nothing of the home, credentials or git directories; with no engine the task goes
  back (`runner_environment`), never to the host. A `python3`, `node`, `soffice` or `pandoc` on the machine is only
  reported: `yoda-runner tools enable <tag> --host` writes host rules by hand (`Bash(python3:*)`, `Bash(node:*)`)
  after a warning, and the runner applies host rules only to a task that may run commands (`project.agentExec`).
  `office` has no `--host` (1.99.1, N1): `soffice --convert-to` with any extension and `--outdir` anywhere is an
  arbitrary file write, so code execution as the runner's user, and pandoc runs Lua filters; office runs only in the
  sandbox (`toolImages.office`). Since 1.99.1 the runner also adds its own PreToolUse hook (`yoda-tool-gate.mjs`, N4)
  that refuses any Bash command naming `yoda-check` unless it is one plain `yoda-check run <command> <args…>` (no shell
  operators, redirects, substitutions, line continuations), so the host side does not rest only on Claude Code's rule
  matching; the hook needs Claude Code with `agentSettings` `"isolated"`, so a runner with `"user"` does not report sandboxed
  tags (N3) and a task that needs one goes back (`runner_environment`). Since 1.117.0 Codex and OpenCode runners
  report them: the runner's gate runs the same hook on their calls. A sandboxed command's
  writes to `out/` are capped per task at `toolOutputMaxMb` (default 1024 MB, N2): the runner checks the size every
  second, stops the container past it and empties `out/`, and refuses a new command when `out/` is already full.
  `db-readonly` and other tags are never detected. A tag set by hand is never
  removed or rewritten; a tag in `agentToolsAuto` is removed when detection no longer finds it, unless its rules differ
  in any way from what detection wrote (it then counts as hand-set); a tag in `agentToolsAuto` that is missing from
  `agentTools` was deleted by hand and goes to `agentToolsOff` (M1). `--no-tool TAG` (installer, setup, `tools
  detect`) and `yoda-runner tools disable TAG` put a tag in `agentToolsOff`: detection never adds it again
  (`disable` also removes a hand-set tag; `yoda-runner tools enable TAG` tests it and takes it out of
  `agentToolsOff`). `yoda-runner tools` lists every tag, enabled (sandbox, host, auto, by hand, off) against detected,
  and only looks (M2): the engine's `info` and `image inspect`, no pull, no container run, no rewrite of the file. The
  upgrade runs `yoda-runner tools detect --quick`, the same look: it adds a tag only when the image is already here and
  never removes one it cannot check. Detection uses the PATH of the installed service (its systemd unit or launchd
  plist) when there is one, and changes the file under `<config>.lock`, re-read after the probes. With no
  `verifySandbox` in the config and only Podman working, detection sets `"verifySandbox": "podman"`. The runner reads
  the tags when it starts: the installer looks before it restarts the service; after `tools` by hand, run
  `yoda-runner service restart`. A rootless engine on Linux needs the `cpu`, `memory` and `pids` cgroup controllers
  delegated to the user (cgroup v2), else the probe fails and says so. The server runner (compose profile `runner`)
  has no container engine inside its container, so it never gets `browser`: give UI mockups to a staff machine or a
  Linux host with the runner installed by `install-runner.sh`. A queued task's card (and `GET /agent-tasks/:id`,
  the work item's and project's agent task lists: `waitReasons`) says why no runner takes it, with the runner queue's
  reasons.
- **Revoke** a runner's token in the portal when a machine is lost or a person leaves; it stops at once.
- **Agent tasks** (1.18.0): give the `agent` capability only to runners whose owner may let staff of the
  projects it reaches run read-only agents there, and update those runners to 1.18.0 or later (older runners never
  take agent tasks). The agent is read-only (development guide, "Agent tasks"); commands run only from the
  runner's `agentExecTools`. Runner minutes per project this month show on each work item's agent task list.
- **Runner minutes budget** (1.21.0, D10): each project has a monthly budget of runner minutes for agent tasks: the
  department's default (3,000 to start, **System settings → AI → Runner minutes**, since 1.122.3) unless an admin gives the
  project its own number or no limit in its **AI** tab. The department also has a total across all projects (the same
  card, empty = no limit); the limit reached first applies. All of them are read again at every claim and heartbeat, so a
  change works at once, with no restart. At 80% the project's
  PMs (and, for the department budget, the admins) get one notification a month; at 100% no new agent run starts
  (claims are refused `budget_exceeded`, queued tasks wait) and a running one is stopped at its next heartbeat (the
  task fails `budget_exceeded`). A run may last 8 hours since 1.117.41, so one run can use 480 minutes. Minutes count from each run's start to its end (or last heartbeat), rounded up,
  per Asia/Bangkok month.
- **Knowledge refresh** (1.21.0, D7): every day at 02:00 the `knowledge-refresh` job gives each project's knowledge
  that is due for review (confirmed and not checked for the project's review period, 90 days to start, or citing a
  file a push to the default branch changed) to a runner agent: one `refresh` task per project, at most 10 entries
  a day, oldest first, reading every repository of the project (and the web if the project allows it). It is on in
  `auto-assign` projects unless a PM turns it off, and off in `propose` projects until a PM turns it on (**Settings
  → AI & budget → Knowledge refresh**); never for no-AI projects or over the runner-minutes budget. The agent marks an
  entry still correct, or proposes a new version that people compare side by side and confirm, keep or edit; it
  never changes knowledge by itself. Refresh tasks have no work item: only runners 1.21.0 or later take them (older
  runners never see them). Push events on the code-host webhook (section 7) make cited-file changes count at once.
- **Knowledge onboarding** (1.117.13): linking a repository (`POST /projects/:id/repos`) queues the stately
  `knowledge-onboarding` job for that project (one running, one queued behind it). It creates or extends the
  project's one live `codebase-onboarding` task for the linked repositories: read-only, no commands, no web, 10
  repositories and a cost guide of 2 USD per task, with `knowledge_onboardings` recording each repository and default
  branch a handed-in task covered. Repositories linked while a run is running, new repositories and changed default
  branches get a later task; no-AI, archived, over-budget and no-repository projects get none. Staff who see the
  project may start or re-run it with `POST /projects/:id/knowledge/onboarding` (1.118.0: chosen repositories and topics,
  and a check of at most 60 existing entries; the cost guide is 1 USD more per topic beyond the first); drafts wait for people to confirm
  and secrets/personal data are refused (`knowledge_refused`, `report_refused`).
- **Presets, the assistant and workflow steps** (1.22.0, agent tasks phase 3, migration `0039_agent_presets`):
  - *Presets* (D3): admins add department presets in **AI**, PMs project presets in **Settings → General**: a goal
    template with form boxes, instructions, outputs (report, optional patch), whether it reads the code, commands,
    web, cost guide and who may start it. A project preset above the project's policy is refused
    (`above_project_policy`); a department preset is narrowed per project. PMs turn commands off for a project's
    agent tasks with **Runner commands** (`projects.agent_exec`, on by default). An edit bumps the preset's version;
    each task keeps the version, title and instructions it started with (`agent_tasks.preset_*`, `instructions`).
  - *Light runs* (§5.1): a task with no repository, no commands and no patch runs on core's AI gateway (job
    `agent-light-run`, the *Draft* model, Yoda's knowledge search and the web as allowed), never on a runner; its
    cost counts toward the project's AI budget, not runner minutes. **Try the built-in AI** moves a queued runner
    task there without the code (D13).
  - *The assistant* (D12): `propose_agent_task` makes a card in `propose` projects; in `auto-assign` projects a task
    without the web starts at once, at most 5 a day per project and 3 per person (Asia/Bangkok), else a card. Never in
    a work item's thread (a requester may read it) or a no-AI project. Cards nobody confirms expire after 7 days.
  - *Workflow steps*: a template task `{ "type": "ai", "capability": "agent", "agent": { "preset": "investigate",
    "goal": {...} } }` queues an agent task when its step opens, acting as the project. The bundled templates use it
    for bug-fix **Investigate before implementing** and software-change **Explore the existing system** (before
    the design draft). Keeping the result completes the step task; discarding, cancelling, failure or expiry hands it
    back (`ai.failed`, retry from the task). It is skipped with a note when the project has no linked repository or
    no runner with the *Agent tasks* capability. Work items started before 1.22.0 keep their template version.
  - *Chat*: **Ask a runner** in a person's own chat or a project thread posts the task's card there. Tasks without a
    work item go only to runners 1.21.0 or later.
- **Agent session** (1.23.0): runners 1.23.0 or later send their agent's steps (text, tool calls and short results,
  redacted on the runner and again in core, never file contents) to `POST /runner/runs/<id>/session`; staff who
  see the task watch them on the task page, live while the run works (`GET /runs/<id>/session/stream`, a stream of
  its own, never `/stream`). Core keeps at most 2,000 steps per run in `run_session_events` and the nightly
  `defect-orphan-sweep` job removes them 90 days after the run ended. A host whose runners use their own core
  host (`RUNNER_CORE_URL`, a `proxy/sites` file) must route `/runner/*`, not only `/runner/info` (example in
  section 4b); otherwise runners keep working and the page shows progress notes only.
- **Files from agent tasks** (1.24.0, agent tasks phase 4, migration `0041_agent_artifacts`):
  - *Artifacts*: a preset with the `artifact` output hands back files (Markdown, HTML, SVG, Mermaid, CSV, PDF, docx,
    pptx, xlsx; at most 10 a task, 20 MB each) through the runner tool `attach_artifact`. They are stored like other
    files (`attachments` rows with `agent_task_id`, object key `projects/<id>/agent/<task>/…`) as **drafts**: hidden
    from the file lists until a person keeps the result; discarding deletes the rows and their objects. HTML gets the
    IBM Plex Sans Thai fonts embedded, so a deck opens offline. Previews in the portal: Markdown rendered, HTML in a
    sandboxed frame (no scripts, no network), SVG and PDF; an office file shows the PDF render the runner made of it.
    Requesters never see them, unless staff share one (D9, 1.26.0, below).
  - *New presets*: **Meeting agenda**, **Meeting minutes**, **Slide deck**, **Report / diagram**, **Translate**,
    **Review a document**, **Data analysis**. Agenda and minutes need a meeting (`agenda_id`; the brief holds its
    discussions, briefs, responses and decisions, never from no-AI projects); translate and review need input files
    (`attachment_ids`: files of the project not marked no-AI, read with `read_attachment`). An agenda, minutes or
    report as Markdown with no code runs on the built-in AI (the light run stores the Markdown as the file).
  - *Minutes and decisions* (D14): the minutes name the decisions they found; keeping the result makes a
    `record_decision` proposal per undecided project discussion of the meeting, and a PM accepting it records the
    decision (department discussions are left to people).
  - *Runner tools*: a runner lists the tool tags it has in `agentTools` (section 8 of the development guide); a task
    in an office format needs `office`, data analysis needs `python`. Since 1.99.0 runners detect them (below,
    **Tool tags detected**). Tasks with files, inputs or a meeting go only
    to runners 1.24.0 or later. The MCP body limit is 28 MB (the portal proxy allows 32 MB).
- **Sharing with the requester** (1.26.0, D9, migration `0043_request_shares`): on a kept agent task of a request,
  the person who asked, the project's PMs and admins share kept files and/or a summary they write with the
  requester (`POST /agent-tasks/:id/share`; rows in `request_shares`). The requester sees them on their request
  page (`GET /me/requests/:id`, `shared`), downloads files with `GET /me/requests/:id/shared/:shareId/download` (only
  their own request; 404 for anyone else, staff included) and gets a `request_update` notification. Withdrawing
  (`DELETE /request-shares/:id`) deletes the row; events `agent_task.shared` and `agent_task.share_withdrawn`.
- **Write access** (1.27.0, phase 5, D4, migration `0044_agent_write`): a PM lists the linked repositories agent
  tasks may change (`projects.agent_write_repo_ids`, `PATCH /projects/:id` `agentWriteRepoIds`; empty by default;
  event `project.agent_write_changed`; unlinking a repository removes it). A write task (preset *Write tests*, output
  `merge_request`) changes one of them on its branch `yoda/agent-<8 hex of the task id>-<slug>` (a database check
  keeps that shape). A DEV or PM of the project starts it or approves it: other starters' tasks wait in state
  `approval` (`POST /agent-tasks/:id/approve-write`, `/decline-write`; DEVs and PMs are notified) and expire after
  7 days (`not_approved`). Write is never granted by the assistant, schedules, workflow steps or presets, and the
  built-in AI never runs a write task. Only runners with the `agent-write` capability, 1.27.0 or later, that list
  with `agent.write: true` see or claim them (`repo_write_not_allowed` if the policy changed). The runner commits,
  pushes the task's branch and calls `open_merge_request`; core opens the merge request (it never merges) and keeps
  it on the task (`agent_tasks.merge_request`). `open_merge_request` from a run without write answers
  `read_only_task`; a run that reports a pushed branch on a read-only task, or a branch other than its own, fails
  (`push_refused`). Events `agent_task.write_requested`, `write_approved`, `write_declined`, `merge_request`,
  `write_refused` and `agent_task.pushed` (branch and commit, recorded when the runner asks for the MR, before the
  code host is called, so a push whose MR fails is still visible). A runner takes write tasks only when its owner
  is a DEV or PM of the project (admins count), since it pushes with its owner's credentials (`owner_cannot_write`).
  - *Required before allowing write*: protected branches and push rules on the code host. The default and release
    branches accept pushes and merges from maintainers only; runner accounts may push `yoda/*` branches only. Core
    sees only what the runner reports: a command the task runs (tests, with code the agent wrote) runs as the
    runner's user and could use git credentials the machine keeps, so only the code host can stop a push elsewhere.
  - *Runner hardening*: the runner's own git runs with an explicit `--git-dir` in the clone and `--work-tree`, with
    `core.fsmonitor=false` and `core.hooksPath=/dev/null`, after putting the worktree's `.git` back as git made it;
    only clone, fetch and push get the runner's environment (credentials), other git commands a minimal one. The
    agent (Claude) may not write `.git`; every agent task runs without `SSH_AUTH_SOCK`, askpass programs, `GIT_SSH*`,
    code-host tokens, with git configured for no credential helper, no askpass and no ssh.
  - *Credentialed git* (1.27.1): clone, fetch and push never read the repository's config or git's config files.
    They run in a scratch bare repository that borrows the clone's objects, against the runner's own URL (the
    config's `cloneUrl`, or for a `clonePath` the clone's origin URL as the runner process first read it), with
    `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and the operator's git config as the runner process read
    it at its first credentialed command (before any task), passed as `GIT_CONFIG_*`: since 1.28.1 everything git
    reads outside a repository (the system and global files, and the files Apple's git, Homebrew's git and Git for
    Windows read besides them, such as Apple's `credential.helper=osxkeychain`), never a repository's. So a
    task that runs commands cannot redirect the runner's push or fetch, or run a command with its credentials, by
    editing the clone's config or `~/.gitconfig` (`core.sshCommand`, `credential.helper`, `url.<x>.insteadOf`,
    `http.proxy`, `remote.origin.url` / `pushurl`, `include.path`). Restart the runner after you change its git
    setup (a credential helper, `insteadOf`, a proxy). What git reads outside its config (`~/.ssh/config`, an SSH
    agent, a credential helper's own store) is still the machine's: protect the branches.
  - <a id="runner-git-credentials"></a>*Runner git credentials* (1.28.1). A run that fails with `git fetch failed:
    fatal: could not read Username for 'https://…': terminal prompts disabled` (or `git clone` / `git push`) means
    the runner's git had no credentials for that host; the error ends with what to do. As the runner's user:
    configure a credential helper (`git config --global credential.helper osxkeychain` on macOS, `manager` on
    Windows, `store` or `libsecret` on Linux) and sign in once (`git ls-remote <cloneUrl>`), or, for the server
    image, set `YODA_GIT_USERNAME` / `YODA_GIT_PASSWORD` (section 3). Then restart the runner: it reads its git
    setup once, at start. `yoda-runner doctor` tries each configured repo with exactly the runner's git
    (`git ls-remote` with the config read at start, no prompts, no secrets printed), so a helper only your own
    shell sees shows up there.
    ภาษาไทย: ถ้างานล้มเหลวด้วย `could not read Username … terminal prompts disabled` แปลว่า git ของ runner ไม่มี
    รหัสผ่านสำหรับ host นั้น ให้ตั้ง credential helper ด้วยผู้ใช้ที่รัน runner (macOS:
    `git config --global credential.helper osxkeychain`, Windows: `manager`, Linux: `store` หรือ `libsecret`) แล้ว
    ลงชื่อเข้าใช้หนึ่งครั้งด้วย `git ls-remote <cloneUrl>` หรือตั้ง `YODA_GIT_USERNAME` / `YODA_GIT_PASSWORD`
    (image ของเซิร์ฟเวอร์) จากนั้นรีสตาร์ต runner (runner อ่านค่า git ครั้งเดียวตอนเริ่ม) และตรวจด้วย
    `yoda-runner doctor`
  - <a id="runner-codex-opencode"></a>*Codex and OpenCode runners* (1.117.0). `"executor": "codex"` or
    `"opencode"` works every kind of task under the same rules and approvals as Claude Code
    ([parity matrix](design/coding-agents-parity.md)); the installer and the runner image pin codex-cli 0.179.0 and
    opencode 2.6.7 (1.117.19; 1.x still works), the versions the runner's gate was checked against. Codex signs in to the runner's own Codex
    home, never `~/.codex`: `CODEX_HOME=~/.config/yoda-runner/codex-home codex login` (config key `codexHome`; in the
    container, mount that folder). `codex could not be started: the runner's Codex home … holds …` means settings
    were put there (`config.toml`, `hooks.json`, `AGENTS.md`, skills, …): move them out; the runner gives each run
    its own. `codex was stopped: its tool calls did not reach the runner's gate` means a Codex that did not load the
    runner's hooks (a version that changed how it loads them): install the pinned version. OpenCode uses its own
    sign-in (`opencode auth login`) or a provider key in the service's environment; of the user's `opencode.json` a
    run keeps only the model and providers. Doctor reads `opencode auth list --format json` (v2.x, boolean only) then
    the text list (`N credentials` on 1.x, `stored` rows on v2.x), names the tested version when another 1.x or 2.x is
    installed, and fails for any other major, which the runner does not start. A runner upgrade leaves the installed
    OpenCode alone; to move from 1.x to the pinned version, as the runner's user:
    `npm uninstall -g --prefix ~/.local opencode-ai && npm install -g --prefix ~/.local @opencode/cli@2.6.7` (both own
    the `opencode` command, so npm refuses the second without the first; 2.x imports the 1.x sign-in). With OpenCode
    2.x use runner 1.117.19 or later: an earlier one can join the user's OpenCode background service, whose commands
    the gate does not see. `opencode was stopped: it did not load the runner's plugin` means a version that changed how
    it loads plugins: install the pinned one. `yoda-runner doctor` checks the agent CLI and its sign-in for all three.
    Switch without editing this file by hand: `yoda-runner agent` lists each CLI and sign-in and asks, or
    `yoda-runner agent claude|codex|opencode` switches directly (pinned install instructions if missing, sign-in
    step, service restart and doctor; rerunning setup or `pair` offers the switch too). `yoda-runner tui` opens
    the same actions in a terminal menu.
    ภาษาไทย: runner ที่ใช้ Codex หรือ OpenCode ทำงานได้ทุกแบบภายใต้กฎและการอนุมัติเดียวกับ Claude Code ให้ลงชื่อเข้า Codex
    ใน home ของ runner เอง (`CODEX_HOME=~/.config/yoda-runner/codex-home codex login`) ส่วน OpenCode ใช้
    `opencode auth login` หรือคีย์ของผู้ให้บริการ แล้วตรวจด้วย `yoda-runner doctor` สลับเอเจนต์ของเครื่องได้โดยไม่ต้อง
    แก้ไฟล์ด้วย `yoda-runner agent` หรือ `yoda-runner agent claude|codex|opencode` และเปิดเมนูด้วย `yoda-runner tui`
- **Infra runners** (1.28.0): a runner of kind **infra** (capability `infra` only) works no tasks; it collects
  infrastructure facts for the inventory (section 8b). Give it its own machine or container with network reach to
  Proxmox, the infra-control-panel and the DNS and TLS endpoints, and read-only credentials only. From 1.29.0 an
  admin may also give it `infra-apply`: it then runs approved direct changes on test-like environments through the
  panel's CI API (section 8c), with a CI-scoped token and `infra.apply: true` in its config.
- **Step files and file templates** (1.30.0, migration `0047_runner_step_files`,
  [design](design/runner-step-files.md)): every runner-backed workflow step gets the real files in `in/` (the work
  item's files, Yoda Tester media included, and the files of the earlier steps' results; at most 20 files, 20 MB
  each, 100 MB in all), beside the worktree for code changes so nothing is committed. **Upgrade runners to 1.30.0**:
  older runners do not take a step with files; the step waits, and when no runner of the project can take it the
  task card warns and offers **รันแบบข้อความอย่างเดียว** (run text only, event `task.text_only`). Admins keep
  department templates in **AI** and PMs project templates in **Settings → General**; objects live under
  `department/templates/` and `projects/<id>/templates/` in the bucket (include them in backups as for attachments).
  A filled template a workflow run hands back is stored under `projects/<id>/runs/<runId>/` and its row removed if
  the run does not succeed. The migration also makes stored Yoda Tester files sendable to AI unless their report
  came from a production site or is sensitive (section 7a, AI).
- **UI mockups** (1.52.0, migration `0068_ui_mockup`): the `ui-mockup` agent preset (DEV, SA and PM of a project,
  and workflow steps; never the secretary) designs screens as static HTML in the run folder's `mock/`; the runner
  then renders every screen of `mock/screens.json` at 1440×900 and 390×844 in a throwaway container
  (`mockupImage`, default `mcr.microsoft.com/playwright:v1.49.1-noble` pinned by its digest; the checks' `verifySandbox`, `verifyMemory`,
  `verifyCpus`; the containers mount only `<run>/.yoda-capture`, plus `mock/` read-only while capturing, never the
  run folder; `--network none` while rendering, the network only for the `npm install playwright@<mockupPlaywright>`
  step when `verifyInstallNetwork` allows it, so pre-pull an image with Playwright to skip it; pages may load only
  `file:` and `data:` URLs; only regular files the capture named are taken). Core adds the render time (10 + 10
  minutes) to the grace after its own 24 hour stop for a UI mockup run. It hands back `<screen>-desktop.png`, `<screen>-phone.png`, `prototype.zip` (mock/),
  `flow.webm` and the agent's `design-note.md`, up to 30 files a task. The task needs the `browser` tool tag
  (`"agentTools": { "browser": [] }` in the runner config, which runners 1.99+ set themselves when the engine really
  renders: **Tool tags detected**, below) and a runner 1.52+; with no container engine (or
  `verifySandbox: "none"`) it hands back the zip and the note only and says why: screens are never rendered on the
  runner's own machine. Reviewers comment per picture (`artifact_comments`); **แก้ตามคอมเมนต์**
  (`POST /agent-tasks/:id/revise`, event `agent_task.revised`) opens the next round (at most 6) offered first to the
  same runner for the runner-affinity window (`agent_tasks.home_runner_id` / `home_until`); that runner keeps the
  round's folder and agent session in `<workRoot>/kept-mockups.json` for 7 days (another runner unpacks the earlier
  `prototype.zip` into `mock/`, safely). The earlier round stays `submitted` until the new round hands back
  (`revision_in_progress` meanwhile); a new round that fails, expires or is cancelled leaves it as it was. A kept
  mockup can be saved as a draft knowledge document on its work item (`POST /agent-tasks/:id/save-spec`, event
  `agent_task.spec_saved`).
- `RUNNER_LEASE_SECONDS` (600) is how long a claim survives without a heartbeat; `MCP_ENABLED=false` turns
  the runner endpoint off.
- **Held runs** (1.25): past the lease, a run is held for its runner for `RUNNER_HOLD_HOURS` (24) from its last
  contact (network down, the machine asleep, the runner restarting). The task stays in progress and no other
  runner takes it; the same runner continues it when it is back (runners 1.25 or later resume the agent session).
  Held time is kept in `agent_runs.held_seconds` and left out of runner minutes and of core's 24 hour stop. The
  task page shows "รอรันเนอร์กลับมา" with since when and until when; PM or admin can release it early
  (`POST /runs/:id/release-hold`, recorded as `run.released`, reason `hold_released`). Past the hold the sweep
  expires the run as before, and the next run's context pack lists the previous attempts.

## 8a. Web lookup for the AI (1.20.0)

Staff-facing AI (the secretary in staff threads, and runner agent tasks) may search the web and read public pages.
It is **on by default**; set it in **System settings → AI → Web search and page reading**:

- **Let staff-facing AI use the web** turns it off for the whole department. It is always off for anything a
  requester reads, and for projects marked "Do not send to AI". A PM can turn it off for one project, and add
  that project's own blocked or allowed sites, in the project's **Settings → AI & budget** tab. That holds in
  personal chats too: once an answer reads a project's data (its context, knowledge, work items or to-dos), that
  project's switch and lists apply for the rest of the answer. It covers what the answer reads; an earlier reply
  in the same chat is not traced back to its projects.
- **Search backend.** *Native* (default) uses the AI provider's own search tool (Anthropic, OpenAI or
  OpenRouter, from the fast model's provider), run in a separate call that sees only the query. Other providers
  (Ollama, vLLM, ...) have no search tool: choose **SearXNG** (your own server's URL; its JSON output must be on)
  or **Brave** / **Tavily** (an API key). Without either, searches say "not available" and page reading still
  works. Backend calls go through the settings' outbound guard; **Price per search** counts their fee toward the AI
  budget. Left empty (1.21.0) each backend uses its list price from `apps/core/src/ai/search-prices.json` (Brave
  $0.005, Tavily $0.008, SearXNG free), as native searches do for their provider.
- **Blocked sites** and **Allowed sites only**: domains, subdomains included. Department and project lists both
  apply; a blocklist always wins, and each non-empty allowlist must match.

What protects the hospital:

- **Queries.** The AI is told to search with public terms only, and core refuses a query that holds an HN-like or
  ID-card-like number, an email address, a private address, an internal host name, a person's name known to Yoda,
  or a project or repository name (digits written in Thai, full width or split by spaces count too). The same
  filter runs on the host, path and query of every URL the model writes for `fetch_url`, and a long path or query
  is refused, so data cannot leave packed into a URL; URLs a search returned are read as they are. A refused query
  or URL is logged as its reason only, never its text. The filter is best effort: it cannot know patients' names,
  so the prompt rule matters as much.
- **Fetched content is untrusted.** Search results and pages reach the model wrapped as untrusted web content, and
  the rules tell it never to follow instructions found there or to build URLs out of Yoda's data.
- **Page reads** (`fetch_url`) are made by core, GET only, over HTTPS (a plain `http://` link is tried over
  HTTPS) on the standard ports, global unicast addresses only: loopback, link-local, metadata, the private
  ranges (10/8, 172.16/12, 192.168/16, fc00::/7), shared address space (100.64/10), the other special-purpose
  ranges, and private IPv4 inside NAT64 or 6to4 addresses are refused after DNS on every hop; at most 5 redirects,
  5 MB and 15 s. HTML is reduced to text in one linear pass over at most 1 MB. With a blocklist set, a bare IP
  address is refused (it could be a blocked site under another name). The AI never gets a browser or the provider's own fetch tool (the runner's `WebFetch` / `WebSearch` stay
  denied).
- **Limits.** 5 searches and 8 page reads per secretary answer, 10 and 30 per agent run (counted on the run's row,
  so parallel tool calls never pass them).
- **Audit.** Every search and page read is a row in `web_lookups` (kind, query or URL without its query string,
  project, person, agent run, backend, outcome). Search fees are `ai_calls` rows with job `web`.

```sql
SELECT created_at, via, kind, ok, reason, target FROM web_lookups ORDER BY created_at DESC LIMIT 50;
```

Answers that used the web end with a **Web sources** list (title, link, date); knowledge drafts saved from such an
answer carry it too, and agent reports cite the URLs as evidence. An agent task uses the web only when the person
who asked allowed it (on by default) and the runner is 1.20.0 or later.

## 8b. Infrastructure assets (1.28.0)

Each project's **Infrastructure** tab (โครงสร้างพื้นฐาน) lists what it runs on and depends on: hosts, VMs, stacks,
services, databases, storage, DNS records, certificates, endpoints, environments and external systems, with owners,
links and secret *references*. Yoda is an index, never the source of truth: imported facts change at their source.
Design: [docs/design/infra-assets-proposal.md](design/infra-assets-proposal.md) (phases A and B).

**Secrets are never stored.** Assets hold where a secret lives (`kv/appt/test/db`, a CI variable, …), never its
value; core refuses values that look like passwords, tokens, keys or passwords inside addresses (`secret_value`),
and drops secret-looking attributes from collector snapshots (listed by field name in the run's result).

**Sources** (admins: **Infrastructure → Infrastructure sources**, `/infra/sources`):

| Kind | Read by | Needs |
|---|---|---|
| Compose file in a repo | core, through the code-host connection (no new credential); a push touching the file re-reads it | a linked repository and the file's path |
| GitLab/GitHub environments | core, from the deployments it already tracks | nothing |
| Proxmox | the infra runner: `GET /api2/json/cluster/resources` | an API token with the **PVEAuditor** role only |
| infra-control-panel | the infra runner: `GET /api/inventory` | the panel's read-only inventory token ([requirements](design/infra-control-panel-inventory-api.md)) |
| DNS | the infra runner resolves names (empty list: the DNS assets in the inventory) | network reach |
| TLS | the infra runner reads certificates and expiry (empty list: certificates with a `host`, HTTPS endpoints) | network reach |

Each source runs every `intervalHours` (24 by default), on **Collect again** (a PM of the source's project or an
admin), and core sources also after a push. A complete run marks assets it no longer sees **missing**; facts that
differ from a hand-entered or imported asset mark it **drifted** (with the field-by-field difference); new things
a collector finds are **unmanaged** until an owner adopts or retires them. Production and high-criticality changes
notify their owners (`infra_alert`); new unmanaged assets notify the admins.

**Set up an infra runner.**

1. Portal → **Runners → Add runner**: kind **Infra runner**, capability **Collect infrastructure** (the only one
   allowed for that kind), unattended. Install and pair it like any runner ([install guide](guides/install.md#install-a-runner));
   it needs no agent CLI.
2. Give it read-only credentials **on its machine**, by name, in the runner config (`~/.config/yoda-runner/config.json`):

   ```json
   {
     "version": 2,
     "instances": [{ "name": "default", "coreUrl": "https://yoda.example.org/api", "token": "…" }],
     "infra": {
       "credentials": {
         "proxmox-readonly": { "env": "PVE_TOKEN", "hosts": ["pve.example.org:8006", "*.pve.example.org:8006"] },
         "panel-inventory": { "file": "~/.config/yoda-runner/panel-inventory.token", "hosts": ["appctl.example.org", "infractl.example.org"] }
       },
       "caFile": "/etc/ssl/certs/hospital-root.pem",
       "pollMinutes": 15
     }
   }
   ```

   A Proxmox token is `user@realm!tokenid=<secret>`: create it with **Datacenter → Permissions → API Tokens**
   (privilege separation on) and give the token the **PVEAuditor** role on `/`. A file credential is its first line;
   keep it `0600`. Each credential lists the `hosts` it may be sent to (`host`, `host:port`, or `*.domain` for one
   level of subdomain): core names a source's address and credential, so the runner refuses a source whose address
   is not HTTPS or not on that list, before reading the credential. Changing a source's address therefore needs the
   runner's config changed too.
3. Add the sources in `/infra/sources`, naming the credential (`proxmox-readonly`), never pasting it. A source with
   a secret-looking setting is refused.
4. `yoda-runner infra collect --all` collects every source once and prints the counts; `yoda-runner start` (or the
   service) then collects due sources every `pollMinutes`. Core's answer lists dropped secret-looking fields.

**What the AI sees.** Runner agents get `infra_context`, `get_infra_asset` and `infra_graph` for their run's project,
and `project_context` gains a short infrastructure summary; the assistant has `infra_status` for staff. "Do not send
to AI" projects get nothing; a **noAi** asset is hidden (counted only); patient-data assets get an alias
(`patient-data-database-1`) and show no name, title, notes or locating facts (addresses, host and database names,
URLs, paths), and cannot be looked up by their real name; a project's **AI → Infrastructure detail sent to AI: Summary**
replaces names with aliases (`host-1`) and drops every locating fact. Requesters never see infrastructure. Asset
names and addresses join the web query filter's block list.

**Reminders.** The `infra-daily` job (04:00) warns owners (else the project PMs, else admins) about certificates
expiring within 30 and 7 days (and expired ones), and about databases whose `lastBackupAt` is older than
`backupMaxAgeHours` (default 26). Hand-entered assets nobody confirmed within the project's review period show
**อาจล้าสมัย** (possibly outdated) until an owner presses **ข้อมูลยังถูกต้อง** (details still correct).

## 8c. Infrastructure changes (1.29.0)

The AI can plan changes to **test, preview and dev** environments, and people approve them before anything is
applied (phase C of the [infra assets proposal](design/infra-assets-proposal.md): D5, D8, D9, D11, D13, D14,
D15). Production is changed as code only, with two approvers (section 8d); shared hosts are never changed here.
Every change follows the same path:

**plan (AI) → dry run → people approve → apply (pipeline or panel) → verify → roll back on failure**

A DEV or PM opens an asset or the project's **Infrastructure** tab and presses **ขอเปลี่ยนแปลง** (request a change).
They give the goal, the environment and the assets the plan may touch (its scope, at most 20), and choose how the
change is made. The dialog offers only the ways these assets have, and names what a missing one needs (1.125.0); a server
Yoda logs in to has a third way, on the server itself, which goes through the chat and [section 8l](#8l-server-operations-over-ssh-11010):

| Level | Who applies it | Needs |
|---|---|---|
| **As code** (merge request) | the repository's pipeline, after people approve in Yoda and merge in GitLab/GitHub (Yoda never merges) | a repository the project lets agent tasks write (**AI → Repositories agent tasks may change**) and a runner with `agent-write` at 1.29.0 or later |
| **Directly through the panel** (test-like environments only) | the infra runner, through infra-control-panel's CI API | a panel stack in the scope, its source marked synthetic-data-only with a CI credential, and an infra runner with `infra-apply` at 1.29.0 or later |

**The plan.** An `infra-change` agent task (on a runner, never the gateway) reads the inventory and calls
`propose_infra_change` with what will change (each field from → to), the affected assets, its dry run
(`docker compose config`, `tofu plan`, `ansible --check`), the expected downtime, how to roll back, what to verify
and, for the panel, the exact action. As code, it pushes the change to its own branch (`yoda/infra-<8 hex>-<slug>`)
and opens an MR, with the 1.27.1 git isolation and branch-only pushes. Core refuses a plan that names an asset
outside the scope, acts on another panel instance, or holds anything that looks like a secret; each refusal is logged
(`infra.change.refused`). For the panel, the infra runner then asks the panel for its own dry run (`dryRun: true`,
nothing changes) and that answer is what people approve.

**Approval** (the plan card: **อนุมัติ**, **ขอแก้ไข**, **ไม่อนุมัติ**). Approvers sign the plan's hash: a plan that
changed after they opened it, or an MR whose head moved off the planned commit, is refused (`plan_changed`). A plan is
valid for 24 hours. On dev and preview, a DEV or PM of the project approves; on test, an owner of an affected asset may
too. A patient-data asset also needs its owner (or an admin), and is never changed directly through the panel. The hash
also covers each affected asset's environment, patient-data and not-for-AI flags and owners, so editing an asset after
the plan was made voids its approval, and the infra runner's apply is refused (the change fails) if an asset was
marked as holding patient data or not for AI in the meantime.

Only an asset's owner or an admin may change its owners or turn its patient-data flag off (`owner_or_admin_only`; turning it
off needs a reason and a recent sign-in since 1.126.0, section 8l);
anyone who may edit it can turn the flag on. Each such change is an audit entry (`protection_changed`).

*As code*, approving reads the MR's head commit from GitLab/GitHub (`head_unknown` when it cannot) and binds the
approval to it: the head must be the planned commit, and every file the MR changes must match the paths the admin
allowed for that repository and environment (**Change policy → Files a change as code may touch**, glob patterns
such as `envs/test/**`). An MR touching any other file (another environment, the CI file) is refused
(`paths_out_of_scope`, logged as `infra.change.refused`), and a change as code cannot be requested at all where no
paths are set (`no_code_paths`). The approval is then also given in GitLab/GitHub at that commit, **except** when the
approver is the person who asked or owns the runner that planned it (shown as "the requester's own approval"), so one
person never satisfies the host's approval rule alone. The host's own rules stay in charge, and **a pipeline job that
deploys production must require its own protected approval** (a protected environment or deployment rule): Yoda's
approval of a test-environment MR must never be enough to reach production.

**Auto-approval** (admins only: **Infrastructure → Change policy**): routine actions the admin lists are approved
without a person, on **dev and preview only**, directly through the panel only, when the person who asked is a person
(never auto mode), the panel's dry run passed, no asset holds patient data, and the dry run shows nothing but what the
routine does (anything else waits for a person, and a dry run that creates an instance always does):

| Routine | Auto-approved only when |
|---|---|
| restart | no image, seed or template change; the dry run changes at most the status |
| update an image | only images change, each in the same image repository (a new tag or digest, never another image) |
| reseed | the seed command is exactly one people approved before for that instance; nothing else but the seed and status changes |
| extend a preview, renew a certificate | never auto-approved (a person approves) |
 A change
the system starts (auto mode) may be planned, but it is never applied until a person approves it (D9). Drift is never
fixed automatically (D11).

**Applying.**
- *As code*: after the merge, the default branch's pipeline applies it. Yoda records the merge commit; a merge
  before approval in Yoda (`merged_without_yoda_approval`) or of a head other than the approved commit
  (`merged_commit_differs`) is an audit event (`infra.change.merged_unapproved`) and is told to the approvers. Only
  the code host's webhook decides the result, and only for a pipeline of that merge commit: GitLab's pipeline event,
  or on GitHub a completed `workflow_run` (with several workflows on the default branch, the first to finish on
  that commit decides, so keep the apply in one workflow). Nobody records a result by hand. Success asks the
  affected assets' sources to collect again (drift alerts follow if the facts differ). A failed pipeline fails the
  change and starts a revert plan, which people approve again like any plan (never pre-filled). With no result
  within 24 hours the change fails (`pipeline_unknown`) for people to check.
- *Directly*: the infra runner first checks that the panel supports dry runs and its audit API
  (`panel_unsupported` otherwise: nothing is sent), and refuses a dry-run answer the panel did not mark as a dry
  run. A passed dry run is an audit event (`infra.change.dry_run`). It then runs the panel's dry run again and stops if it now differs from the approved one
  (`base_changed`: nothing applied). Then it reads the instance as it is (for rollback), applies it (`PUT …?wait`), and
  verifies: the instance runs, its deployment job succeeded, and the panel's audit (`/api/inventory/audit`) shows the
  call (an audit it cannot read fails verify). A failed apply or verify creates a rollback change that restores the instance as it was (or removes one the
  change created), approved in advance by the change's approver; the same runner runs it at once.

**Limits** (D15): 20 assets per change, one change in flight per project and environment and per asset across
projects (`change_in_flight`), plans valid 24 hours, an approved change not applied within 24 hours expires (as
code: `not_merged`; directly: `no_infra_runner`), plan runs 30 minutes (one hour at most), and a step held over 30
minutes fails (`step_timed_out`) for people to check. Change rows are never deleted (a database trigger refuses it),
and the database refuses any change row for production or a shared host other than an emergency record. **บันทึกการแก้ไขฉุกเฉิน**
(record an emergency change) lets project staff record a change made outside Yoda, so the history stays complete.

**Policy per project** (its PM, or an admin; **Infrastructure → Change policy**): the most each environment allows:
read only, as code only, or as code and directly (dev, preview and test default to both; production is at most "as
code": section 8d). The auto-approved routines, the files a change as code may touch (per repository linked to the
project and per environment) and the change windows are set by admins only.

**Set up direct changes on an infra runner.**

1. On infra-control-panel, run with `SYNTHETIC_DATA_ONLY=true` and create a **CI-scoped** token for Yoda. The
   panel's dry run and audit (its MR !84) are needed: the infra runner refuses to change a panel without them.
2. On the infra runner's machine, add the CI token as a named credential pinned to the panel's host, and turn on
   apply (it is off by default):

   ```json
   "infra": {
     "credentials": {
       "panel-inventory": { "file": "~/.config/yoda-runner/panel-inventory.token", "hosts": ["appctl.example.org"] },
       "panel-ci": { "file": "~/.config/yoda-runner/panel-ci.token", "hosts": ["appctl.example.org"] }
     },
     "apply": true,
     "stepSeconds": 30
   }
   ```

   `stepSeconds` is how often the runner asks core for a change step while apply is on (collecting still follows
   `pollMinutes`). The runner holds no database credential and no patient data (D14).
3. Portal → **Runners**: give the infra runner the capability **Apply approved changes to test environments**
   (`infra-apply`).
4. In `/infra/sources`, edit the infra-control-panel source: set **CI credential name** (`panel-ci`) and turn on
   **This host holds synthetic data only** once the panel really runs with `SYNTHETIC_DATA_ONLY=true`. Without both,
   no direct change is offered for its stacks.

Events (project timeline and audit): `infra.change.requested`, `planned`, `approved`, `rejected`, `applied`,
`verified`, `rolled_back`, `failed`, `cancelled`, `refused`, `dry_run`, `merged_unapproved`,
`infra.emergency.recorded`, the asset audit's `protection_changed` and
`project.infra_policy_changed`. Failures notify the person who asked and the approvers (`infra_alert`).

## 8d. Production changes (1.32.0)

Phase D of the [infra assets proposal](design/infra-assets-proposal.md): the AI may also plan a **production** change,
**as code only** (D5). It reuses everything in section 8c (plan hash, head binding, path allow-lists, webhook-only
pipeline results, rollbacks approved again) and adds:

| Rule | What Yoda does |
|---|---|
| **As code only** (D5) | Production offers no direct panel action; the infra runner never takes a production step, and the database refuses a production row that is not as code, asked by a person (or its rollback), with a written reason. |
| **A written reason** (D7) | The request needs **why it is needed** (at least 10 characters); approvers sign it with the plan. |
| **Two approvers** (D7) | At least two different people: the project's **PM** (a real PM member, not an admin standing in) and, for each affected asset, an **owner** of it, or an **admin** (never for a patient-data asset, D14: only its own owner). The PM's approval does not count as an owner's: a PM who owns the asset still needs a second person. Neither may be the person who asked, anyone who **revised** the plan, or the person whose runner ran the plan (`self_approval`); each person approves once (`already_approved`). Until all are in, the change stays **awaiting approval** and the card lists who is still needed (`infra.change.signed` records each approval). |
| **Revise** | **Request changes** keeps the **original requester**; the reviser is recorded (`revisedBy`) and is excluded from approving too. Urgency is never carried over: whoever revises sets it again, with their own reason. |
| **Blast radius** (§6.3) | Each approver ticks that they checked what it affects, its downtime and its rollback (`blast_radius_ack_required`). |
| **Change window** (D7) | An admin sets windows per environment (**Change policy → Change windows**: days and hours, Asia/Bangkok). Production needs at least one before a change can be asked for (`no_change_window`). Approvals outside it are refused (`outside_change_window`). |
| **Urgent** | Only a **PM** of the project or an **admin** marks a change urgent (`urgent_pm_only`), with why it cannot wait; it may then be approved and merged outside the window. Each use is an audit event (`infra.change.urgent`, who and why), and admins see the count per project on the **Infrastructure** page (`GET /infra/changes/summary`). A failed production pipeline's revert plan is marked urgent by the system. |
| **Merged without Yoda's approval** | A merge in GitLab/GitHub **before** Yoda's full approval (while planning included), of **another head** than the one approved, or **outside the window** when not urgent is never `done`: the change becomes **`merged_unapproved`** (`infra.change.merged_unapproved` with `merged_without_yoda_approval`, `merged_commit_differs` or `merged_outside_window`). The project's PMs, the assets' owners and **every admin** are alerted, its pipeline result is recorded (a failure still starts a revert plan), and a PM or an admin who neither asked for nor revised it **reviews** it after the fact like break-glass (`infra.change.reviewed`). This holds for every environment. |
| **Test-like changes never touch production files** | A test, preview or dev change whose MR changes a file matching one of the repository's production globs is refused (`paths_touch_prod`, logged), even if the policy's globs overlap; the policy refuses test-like globs that overlap production's (`paths_overlap_prod`) and the editor warns as you type. |
| **Production readiness** (D7) | Production paths for a repository, production changes and their approvals need the repository's **readiness check** to pass (`prod_not_ready`): the deploy branch is protected (no force push) and the production environment is protected with at least one required approval in GitLab/GitHub. |
| **The code host** | Yoda never approves a production MR in GitLab/GitHub (`production` on the approval): the code host's own protection is the second gate, and the deploy job may also ask Yoda's **gate** (below). |
| **Database backstop** | The database refuses an approved (or applying, verifying, done) production change unless at least two people approved **this plan hash**, neither of them its requester or a reviser (`infra_change_people`), and a trigger (`infra_changes_prod_guard`) also leaves out the plan run's runner owner. |
| **Rollback** | A failed pipeline starts a revert plan that two people approve again; it is marked urgent so it can be approved outside the window. |
| **Auto mode, drift** (D9, D11) | Auto mode never asks for a production change (`auto_never_prod`); the routine auto-approve list never applies to production; drift is never fixed automatically. |

**Before the first production change**, an admin:

1. **Protects production in the code host.** GitLab: protect the deploy branch (no force push), and make the
   production environment a **protected environment** with at least one required approval (two recommended) for the
   deploy job. GitHub: branch protection on the deploy branch, and an **environment** with **required reviewers**
   (with *prevent self-review*). Yoda's approval is recorded in Yoda only and is never given in the code host for
   production.
2. Runs the **readiness check**: **Change policy → Production readiness → Check in GitLab/GitHub** for each repository
   (`POST /projects/:id/infra-prod-readiness/:repoId`, body `{ "environment": "production", "branch": "main" }`;
   defaults: `production` and the repository's default branch). Each check is an audit event
   (`infra.prod.readiness_checked`). Run it again after changing the protection; a failing check blocks new
   production changes and approvals.
3. Sets the project's production level to **As code (MR) only** (the default), the **files** a change may touch in
   production (**Files a change as code may touch**, e.g. `envs/prod/**`; never the CI file, and never overlapping a
   test-like environment's files), and at least one **change window** for production.
4. Makes sure every affected asset has an owner (**แก้ไขข้อมูล → owners**); a patient-data asset with no owner cannot
   be approved.
5. Optionally, adds **Yoda's gate** to the production deploy job (next paragraph).

**The production deploy gate (optional, recommended).** **Change policy → Create gate token** gives a per-repository
token (`yoda_ig_…`, shown once; creating a new one replaces it; `infra.gate.token_created`). Store it as a **masked,
protected** CI variable `YODA_GATE_TOKEN`. Before deploying, the job asks whether the commit carries Yoda's complete
two-person approval for a production change of that repository: `GET /api/infra/gate?commit=<sha>` with
`Authorization: Bearer <token>` answers `{ "allowed": true|false, "reason", "changeId", "approvals" }`. The commit is
allowed when it is the head both approvers approved, or the merge commit Yoda recorded from the merge webhook (so the
job retries for a short while: the webhook may land after the pipeline starts). Every answer is an audit event
(`infra.gate.checked`); a merge without the approvals answers `merged_unapproved`. GitLab:

```yaml
deploy-production:
  stage: deploy
  environment: production
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - |
      for i in 1 2 3 4 5 6; do
        answer=$(curl -fsS -H "Authorization: Bearer $YODA_GATE_TOKEN" \
          "https://yoda.example.org/api/infra/gate?commit=$CI_COMMIT_SHA") && \
          echo "$answer" | grep -q '"allowed":true' && break
        echo "Yoda gate: not allowed yet ($answer)"; sleep 10
        [ "$i" = 6 ] && exit 1
      done
    - ./deploy.sh production
```

GitHub Actions: the same `curl` loop in a step before the deploy step of the job that uses
`environment: production`, with `${{ secrets.YODA_GATE_TOKEN }}` and `${{ github.sha }}`. The gate adds to the code
host's protection; it does not replace it (a job without the step is not stopped by Yoda).

**Break-glass** (D12) stays human: people act directly outside Yoda and record it afterwards with
**บันทึกการแก้ไขฉุกเฉิน**. The project's PMs and the assets' owners are told, and a PM or an admin other than the
person who recorded it **reviews** it on its card (`POST /infra-changes/:id/review`; `infra.emergency.reviewed`).
The card shows "not reviewed yet" until then. The AI never has a break-glass path.

**Reminders.** An emergency record or a `merged_unapproved` change not reviewed a day later is reminded **once a day**
to the project's PMs and the assets' owners; after **3 days** every admin is reminded too, until someone reviews it.
The admin summary on the **Infrastructure** page lists the reviews still due per project.

The infra runner still holds no database credential and no production write credential (D4, D14): production is
applied by its own pipeline only.

## 8e. Step-by-step drafting (1.63.0)

Task drafts and discussion briefs run as an agentic step: the model plans, gathers with read-only tools, drafts,
checks the draft by code against the task's done criteria (the meta note, an **Assumptions** section, the form's
fields and checks, the template's done-when items), and revises. Design: [docs/design/agentic-steps-proposal.md](design/agentic-steps-proposal.md).

**Settings.** `department_settings.step_agent` (System settings → AI → Step-by-step drafting, `PATCH
/admin/ai-settings` `stepAgent`) holds each step kind's switch and limits, runner delegation (`runners`) and the work
log retention (`logDays`, default 180, 30–730). Defaults: drafts 40 steps / 900 s / 1,000,000 tokens / 3 check rounds;
briefs 30 / 600 / 800,000 / 3. A project's `projects.step_agent` (its AI tab) may only turn a kind or runners off or
lower a limit (`422 above_department_limit` otherwise).

**When the loop is not used.** The step takes the one-call path and records why in the work log (`fell_back`): the
kind is switched off (`switched_off`); the remaining AI budget cannot cover what a loop of that kind typically uses
(`budget_low`: twice the average tokens of the last 20 finished runs, or a quarter of the token limit until 3 have
finished; the 80% alert only warns); the provider said the model cannot call tools (`no_tools`; only its own
wordings count, and the model is remembered in `step_agent.noTools` after the second such error on an instance, until
an admin saves the step settings); or the loop produced nothing usable (`loop_failed`). At a step, time or token limit the
best draft is handed in with what is unfinished and low confidence; it never silently falls back.

**Tools and scoping.** Knowledge search (the project's and the department's, never "do not send to AI" entries or
files); earlier decisions; the project's work items (`related_items`, `read_item`; never another project's, a
sensitive defect or a restricted request), its discussions (withheld topics left out), its linked repositories (40
reads per run, the project only) and the web (per the web policy). Every tool checks the project's "do not send to
AI" flag again on each call. A step whose result a requester reads (the requirements draft, or a draft a requester's task in any
later step takes as input, such as the new-feature test cases read in UAT) gets the knowledge
search only and never asks a runner.

**Runner delegation.** A task draft may call `ask_runner` (at most 2 per draft, one at a time, and not once the
month's runner minutes are spent): an `explore`, `investigate` (only
where the project lets runners run commands) or `ui-mockup` agent task, origin `step`, read-only toward the
repositories, linked to the run (`agent_tasks.step_run_id`). The run is then `waiting_runner` (no model time is
counted while it waits; the agent task's queue hold applies, about 24 hours). When the agent task is submitted,
failed, cancelled or expires, the `step-resume` job continues the run with its report. With no runner online the
step goes on and lists the part as unchecked. A runner task that ends before the run has saved that it waits resumes
the run at once. A resume that fails on a transient error puts the run back to waiting with its saved conversation,
so the job's retry continues it. A resumed run whose process dies mid-loop (a deploy, a crash) keeps its saved
conversation; a live loop writes its row at least every minute, so once a run has had no write for 5 minutes its
next resume (the job's retry, or the daily sweep) takes it over. A runner that ends while its run's resume job is
still active is picked up by that same job. A PM, lead or admin may stop a task's run (`POST /step-runs/:id/stop`): its agent task
is cancelled and the task goes back to people (`ai.failed` reason `ai_stopped`). A stop always wins: a run never
starts or resumes waiting over it. A brief's raiser or a decider may stop a brief's run; the brief fails with
`ai_stopped` and can be retried or written by hand.

**Work log and retention.** `ai_step_runs` holds each run's plan, steps, reasoning summary, the one question, the
check problems left, what is unfinished and its numbers; the portal shows it on the task page and under a brief
(`GET /tasks/:id/step-run`, `GET /discussions/:id/step-run`, live `ai_step.progress` events). The daily
`step-log-retention` job (03:20) clears the details of runs ended more than `logDays` ago and keeps their numbers; it
closes a run left `running` with no log write for 6 hours as `failed` (a resumable one, with its saved conversation,
only after 7 days: the sweep re-queues it until then); it also re-queues the resume of a run whose runner task ended while the event was missed. Model calls are logged in
`ai_calls` as before (`feature` `drafter` / `brief`, with the task for a draft).

**Wave 2 (1.64.0).** Three more kinds run as an agentic step, each with its one-call path as the fallback (the
same `fell_back` reasons):

- `phase_plan` (job `phase-plan`, `feature` `phase-plan`; 30 steps / 600 s / 800,000 tokens / 3 check rounds). The
  check: a split has at least 2 phases with title, scope, acceptance and test cases; `dependsOn` names only earlier
  phases; a phase that ships separately has a valid feature flag and depends only on phases that also ship
  separately. A run stopped by an admin or whoever may plan the item (`POST /step-runs/:id/stop`) leaves the plan
  `single` with a reason; people may ask for a new plan.
- `deck` (job `agenda-deck`, `feature` `agenda-deck`; 20 / 480 / 500,000 / 2). The check: 5–10 usable slides, the
  `decision` slide, and only source ids the deck was given or a tool returned (tool results carry a `source` id that
  is added to the deck's sources). Whoever may edit the agenda item may stop it; the deck is then `failed` with reason
  `stopped`, and the plain deck stays. A one-slide rewrite is always one call.
- `ask` (ถาม AI on a task, `feature` `task-ask`): synchronous, on the secretary's model (`fast`) and its agentic
  limits (`chatAgent`: steps and seconds), no check rounds, no runner, no question. The answer lists the steps it took
  and cites the knowledge entries it found. It answers within the request: its step-by-step work stops after at most
  45 seconds whatever `chatAgent` allows, so the answer fits a reverse proxy's usual 60-second read timeout (keep any
  proxy in front of Yoda at 60 s or more). Since 1.117.30 it goes on when the person goes away (the page closed or a
  proxy gave up), and the person's 10 newest questions per task are kept with their answers (`task_asks.question`,
  `answer`, `failed`; secrets removed; read only by the asker with `GET /tasks/:id/ask`, never for an item or a source
  the AI may no longer read). Its live
  progress goes to the asker only, and its repository reads and web lookups are logged as theirs
  (`chat_repo_reads`, `web_lookups`). It cannot be stopped (`404`) and its runs never show in the task's draft log.
  `step_agent.ask` (default on) switches it for the department; a project may only turn it off.

None of the three asks a runner. Tools are the staff step's (scoped to the project as above) plus `project_status`
(top-level work item counts by state, the active items people may read, open topics). Its counts include items and
topics the AI may not read (sensitive defects, restricted requests, withheld topics): only numbers, never their titles. Work logs: `GET
/work-items/:id/step-run` (staff who can see the item) and `GET /agenda-items/:id/step-run` (whoever can see the
agenda item). `ai_calls.feature` is now recorded for chat-path calls too (before 1.64.0 they were logged with no
feature).

**AI drafts of people's tasks (1.117.28).** The job `task-ai-draft` (id = task id) drafts each human, review and approval
task once it has an assignee, into `task_ai_drafts` (migration `0132_task_ai_drafts`; one row per task, deleted when the
task ends). It uses the project's or department's deep model, else a read-only runner task (origin `step`, no
`step_run_id`); code reviews try the runner first. Calls are in `ai_calls` as `feature` `task-ai-draft`, job `deep`, and
count toward the project's budget: **expect more deep-model use after this upgrade**, one call per assigned task and at most 3
redrafts per task per day. There is no separate switch: a project's "does not use AI" or a spent budget stops it. The row's
`state` and `reason` say how a draft ended (`no_helper`, `budget`, `unavailable`, `failed`, `runner_failed`); a failure never
holds up the task. Rules: [design/task-ai-draft.md](design/task-ai-draft.md).

**Deep review of a design (1.117.41).** The job `design-review` (id = task id) reviews the design under *อนุมัติการออกแบบ* once
it has an assignee, and checks the team's answers to its questions. It uses the deep model only (the project's, else the
department's, else `AI_MODEL_DEEP`); without one the card says so and offers a runner. Tables: `design_reviews`,
`design_review_questions`, `design_review_answers` (migration `0134_design_reviews`). Calls are in `ai_calls` as `feature`
`design-review` (at most 10 per task per day) and `design-review-answer` (one per check, at most 300 answers per task per
day), job `deep`, and count toward the project's budget. `design_reviews.state` and `reason` say how a review ended. A failure
never holds up the approval. A person can also send the design to a runner: a read-only agent task (origin `step`,
at most 10 per task per day) that counts toward the project's runner minutes, with the time rule of every agent task and a cost guide of 5 USD; `design_reviews.runner` holds its outcome. Rules: [design/design-review-qa.md](design/design-review-qa.md).

**Wave 3 (1.67.0).** The phase coordinator's re-plan (`replan`; 25 steps / 480 s / 500,000 tokens / 2 check rounds)
runs as an agentic step inside the item's `coordinator-tick` (whose job now expires like the other step jobs, and whose
signal ends the loop), on the draft model (quality before cost; the one-call fallback stays on the coordinator's
`fast` model), logged as `feature` `coordinator` on the work item so the coordinator's spend caps count it. Its token
limit is cut to what the item's coordinator cap has left (at today's draft model price); under 50,000 tokens the loop
does not start (`budget_low`) and the one call runs. A trigger whose claim is still `pending` 40 minutes after its last
write (its tick died: a deploy, a crash) is taken again by the next tick. Besides the staff step's tools it has `read_phase` (a phase by number: its item's state, accepted task results,
send-back reasons, the latest independent review's summary and findings, its merge request's state, checks and changed
files; a sensitive phase item is refused; "do not send to AI" is checked on each call). The check is the plan's own
rules (`buildReplan`) with the reason given back, plus a change, `reasonTh` and a `why` for each change. Work log: `GET
/work-items/:id/step-run?kind=replan`, shown in the coordinator panel. An admin or whoever may plan the item may stop
it; the trigger is then settled `skipped` with why `stopped` and no question is asked. No runner, no question. Any
step stopped from another Yoda process now ends at its next log write (within about a minute) instead of at the end of
its run. `read_item` (every step) now returns the item's accepted task results; before 1.67.0 it returned none.

**Slides for a meeting (1.121.0).** Not an agentic step: the job `presentation-export` makes one PowerPoint file at a time, in a
worker thread, when a person asks. Its optional AI call (feature `presentation-export`, the `draft` model) only shortens
texts. The files are in object storage under `presentations/<person>/<export>/`, and the hourly job
`presentation-sweep` deletes them after 24 hours. Nothing is in the database, and a backup may leave this folder out.

## 8f. Calendar planning and calendar links (1.69.0)

Recurring meetings, free time, away days, holidays and calendar links need nothing to set up; migration
`0083_calendar_planning` adds `meeting_series`, `away_periods`, `holidays`, `calendar_feeds`, two columns on `agendas`
(`series_id`, `occurrence_date`) and `office_hours` on the department settings. Admins keep the working hours and the
year's holidays under **System settings → Working hours and holidays** ([admin guide](guides/admin.md)).

- **The `meeting-series` job** (01:10 Asia/Bangkok) makes each running series' meetings 12 weeks ahead. If it has not
  run for a while (core down), the next run catches up; nothing is sent for the meetings it makes (the series
  invitation covered them).
- **Calendar links** are `https://portal.example.org/api/cal/<token>.ics`, built from the public URL (`org.publicUrl`).
  They are the one part of the portal API open without a login: the random token (32 bytes) is the only key, and only
  its SHA-256 is stored. Answers are 404 for an unknown or revoked token, or when its owner is no longer staff (or no
  longer on the project of a project link). Each address may fetch 120 times a minute, and each link 10 times a minute and 120 an hour (429 after). Core writes the
  path as `/cal/[redacted]` in its request log; **if a reverse proxy in front of the portal logs request paths, drop
  or mask `/api/cal/`** (and `/api/s/`, section 8l) there too, or the log holds working links. A link revoked on the profile page or by an admin
  stops at once; calendar apps keep what they last fetched until they refresh.
- **Temporary hand-back links** (1.117.11) let an AI assistant post a result without a login, for 24 hours. The
  instruction Yoda gives sends the token in the `Authorization` header, but a tool that cannot do that uses
  `/api/outside/handback/<token>`. Core masks the token in its request log; **if a reverse proxy in front of the portal
  logs request paths, drop or mask `/api/outside/handback/`** there too, and do not log the `Authorization` header.
  Files of a dropped draft leave storage at the next hourly cleanup.
- A link carries meeting titles and times, due dates, release dates and away days for 30 days back and 180 ahead, with
  a link to each in the portal, never descriptions, places, online links or minutes; with *busy only* the titles are
  "ไม่ว่าง". Private meetings appear only in the links of the people in them.

## 8g. Staff directory (1.73.0)

The staff directory (บุคลากร, phase 1 of [the staff and competency proposal](design/staff-management-proposal.md)) is
**off by default**. Migration `0086_staff_directory` adds `org_units`, `staff_profiles`, `reporting_lines`,
`hr_grants`, `hr_audit` and `staff_module` on the department settings; nothing changes until an admin switches it on.

- **Switch it on** in **System → People → HR roles** ([admin guide](guides/admin.md#staff-directory-173)): name
  the first *directory admin* (`hr_admin`). A Yoda administrator may grant only while no directory admin is active,
  and then only that role, themselves included. After that, only directory admins grant and revoke HR roles, never
  to themselves. Yoda administrators keep the switch and see no HR data, not even the role list. Every grant and
  revoke is audited and sent as a notification to the active directory admins. Marking someone *left* revokes their
  roles. If the last directory admin leaves, a Yoda administrator can name the next one.
- **Linking accounts.** A staff record is linked to a Yoda account by an HR admin (enrolment from **Awaiting
  enrolment**, or the `username` column of the CSV), or by the `employee_id` claim when the person signs in. For a
  claim link, the claim must equal the record's employee ID and the record must not be linked yet. Names and emails
  never link. Every claim link is audited, marked in the directory and sent to the directory admins as a
  notification. A record that leads anyone, now or from a later date, is held until a directory admin approves the
  link. Only directory admins see who is waiting. The claim is
  only as trustworthy as the realm: users must never be able to edit `employee_id` (section 2). The built-in
  Keycloak has the claim mapper already (section 4c, "Employee IDs from AD"); with your own Keycloak add it as in
  section 2.
- **CSV.** **Export CSV** writes UTF-8 with a BOM, cells that start with `=`, `+`, `-` or `@` get a leading `'`
  (the import removes it again). The import checks the whole file first (dry run), including the reporting-line
  overlap and loop checks, and writes all or nothing. An apply repeated with the same command id writes once, but
  only when the same person sends the same file (SHA-256); anything else under that id is refused. At most 5,000
  rows, 4 MB.
- **Access history.** `hr_audit` keeps every write and every read of another person's HR data: list views (one
  row naming every record shown), record views, exports, the access history and role list themselves, and the
  current values an import check shows. A person's own reads are not recorded. A supervisor's views of their direct
  reports are not recorded one by one (their exports are). A person sees the rows about their account, and the rows
  about their record from the time it was linked to them. A database trigger refuses every `UPDATE`, `DELETE` and
  `TRUNCATE` on the table, and its foreign keys refuse deleting an account or staff record it names (Yoda deletes
  neither). The trigger guards against the application and other database users; it does **not** stop someone who
  owns the database (the `yoda` role, or a superuser), who can disable it: protect those credentials and the
  backups accordingly.
- **The last directory admin** cannot be revoked or marked *left* (an import row that would do it is an error):
  name another directory admin first. If none is ever left, every Yoda administrator is notified that the bootstrap
  is open again, and every Yoda administrator is notified when one of them names the first directory admin.
- **Personal data.** HR data is in the database dumps (section 6): give the backups the same care as the
  database, and when the directory is in use, keep the number of people who can read the backup volume small.
  Timesheets are never read by this module.

## 8h. Competencies, skills and cycles (1.74.0)

Phase 2 of [the staff and competency proposal](design/staff-management-proposal.md). Migration
`0087_staff_catalogue` adds `competencies`, `career_tracks`, `rubric_versions` (with `track_requirements`,
`rubric_criteria`, `rubric_thresholds`), `cert_policies`, `skills`, `skill_revisions`, `skill_decisions`,
`hr_cycles`, `hr_cycle_phases` and `skill_releases`, the `skill_code_seq` sequence, and `hr_ai` / `hr_ai_model` on
the department settings. Nothing is visible until the staff directory is on.

- **Append-only tables.** Database triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` on `skill_revisions`,
  `skill_decisions`, `hr_cycle_phases`, `skill_releases`, `cert_policies`, `rubric_versions`, `track_requirements`,
  `rubric_criteria` and `rubric_thresholds` (`TRUNCATE` on all of them), and any change to the rows of a rubric
  version that is no longer a draft (`rubric_versions` may only go from approved to retired). As in section 8g,
  the triggers stop the application and other database users, not the database owner.
- **Catalogue content** is per organisation; Yoda ships none. Import it as JSON (admin guide). Keep the source
  file with your HR records: the import stores its SHA-256, not the file.
- **HR AI** (`hr_ai`, default off; `hr_ai_model`, default `self_hosted`). Set in **System → People → HR roles**.
  With `self_hosted`, the buttons are offered only when the department's *draft* model runs on a self-hosted
  provider type (Ollama, vLLM and the like, as set in the AI settings) **and** its base-URL host is loopback, private
  (RFC 1918, ULA) or listed in `hr_ai_hosts` (the card's allow-list, at most 20 host names). Ollama cloud model tags
  (`:cloud`, `-cloud`) are refused. *Private* means reachable only inside the network, not that the model runs
  inside it: a server on a private address can still pass requests on to a cloud service, and an Ollama model alias
  (`ollama cp gpt-oss:120b-cloud hr-model`) hides the `-cloud` tag, which Yoda cannot see. Check what each server
  does before relying on it. HR AI calls refuse HTTP redirects, so the host checked is the host that receives the
  text. Only `localhost` exactly counts as a name (`*.localhost` does not), and IPv6 ULA means `fc00::/7` with a full
  first group (`fd12:…`). The fingerprint of the draft endpoint is kept in `hr_ai_draft`. When it changes while HR
  AI is on, an `ai_settings` row is written to hr_audit and the directory admins are notified (on the AI settings
  save, or else at the next HR AI use). A change of the allow-list notifies them too, naming the hosts and whether
  the draft model's host now counts. A merged skill passes on only its approved title as an alias, never a draft
  title. `POST /hr/skills/ai-draft` is limited to 10 a minute and 60 an hour per person,
  and `/hr/skills/duplicates` to 30 a minute and 300 an hour (429 with `Retry-After`). The features are logged as `hr-skill-draft` and
  `hr-skill-duplicate` in the AI work log and count against the department budget. They send skill titles, track
  names and catalogue texts only; candidates in a duplicate check go as opaque keys.
- **Deadline reminders.** The job `hr-deadline-reminders` runs daily at 08:00 (Asia/Bangkok). For each published or
  running cycle it sends a `hr_deadline` notification on the day a phase opens, three days before it closes and on
  its last day: supervisor phases to supervisors and directory admins, committee review to directory admins, the
  rest to everyone with a staff record. Each person gets each reminder once. People choose the channels under
  notification settings (*Staff and competency deadlines*).
- **Calendar.** The phase dates of published cycles appear on the personal calendar of everyone with an active staff
  record or an HR role (read from the cycle, not stored per person). They are left out of the calendar AI tool, and
  out of calendar feeds (ICS) unless the person ticks *Include my HR cycle dates* on a personal feed
  (`calendar_feeds.include_hr`).
- **Catalogue import audit.** An import writes one hr_audit row per created or changed competency, track, rubric,
  policy and skill (before and after, reason `catalogue import`), like the manual edits do.
- **Backups.** The registry and cycles are in the database dumps (section 6). They hold no personal data apart from
  who wrote or decided what.

## 8i. Planning, IDPs and certification (1.75.0)

Phase 3 of [the staff and competency proposal](design/staff-management-proposal.md). Migration
`0088_staff_planning` adds `team_plans`, `team_plan_skills`, `expectations`, `personal_goals`, `idps`,
`certifications`, `legacy_results` and `hr_import_runs`, and `hr_plan_min_skills` (default 2) on the department
settings. Nothing is visible until the staff directory is on.

- **Append-only tables.** Triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` on `expectations` and `legacy_results`.
  On `certifications` the only change allowed is verifying an unverified row (`verified`, `verified_by`,
  `verified_at`, `self_verified`, once); the facts and `created_by` never change, and `DELETE` and `TRUNCATE` are
  refused. Verifying is four-eyes: never about oneself (a record linked to the verifier now, when the certification
  was recorded (`subject_person_id`), or at any time in hr_audit), never by who recorded or imported the row
  (`created_by`). The one exception is an installation with a single HR admin, counted across the whole Yoda: no
  other `hr_admin` grant active in the last 30 days, and a reason of at least 10 characters (`self_verified`). An HR
  admin never links or unlinks their own staff record (403 `self_link`, a new record or a CSV row with their own
  username included), and a revoked HR role is notified to its holder too. Recording a staff record certifies
  nothing, so an HR admin who imported their own row is linked to it by another HR admin. A record carrying a
  certification the person recorded or verified is linked only by another HR admin with a reason (PATCH and
  pending-link approval answer `recorded_by_person` without one; a CSV row is an error row, since the file has no
  reason; the directory claim waits as a `link_hold`). While the record is that person's, such a certification
  shows `needs_reverification` and does not count (status, current level, expectations) until another HR admin, not
  who recorded it, re-verifies it with a reason (`POST /hr/certifications/:id/reverify`): a row in
  `certification_reverifications`, append-only like the rest, for that person. Verifying an unverified one after
  the link is that second look too. As in section 8g, the triggers stop the application, not the database owner.
- **Plans.** A supervisor writes only in the cycle's *supervisor planning* phase; directory admins act any time.
  The requirements come from the cycle's rubric version (choose an approved one for the cycle before the window
  opens: a cycle with none shows `no_rubric`). Submitting notifies the directory admins; approving, returning,
  resetting and reopening notify the supervisor, and approval notifies the members.
- **IDP AI draft.** `POST /hr/idps/:id/ai-draft` uses HR AI with the same self-hosted rule and redirect refusal as
  section 8h, is limited to 10 a minute and 60 an hour per person (429 with `Retry-After`), and is logged as
  `hr-idp` in the AI work log against the department budget. It sends the track, levels, competency and skill
  texts and the days left, never a name, employee ID or unit. hr_audit keeps an `idp_ai` receipt (model, prompt
  version `hr-idp/1`, input hash), not the text.
- **Cut-over import.** Run it once, at the end of phase 3 (D19), in this order: staff CSV (8g), catalogue JSON (8h),
  cycles with their timelines and rubric, then `yoda-staff-bundle` (admin guide). Keep the source file with your HR
  records: the run stores its SHA-256 in `hr_import_runs`, not the file. At most 5,000 rows a section; lookups are
  batched and each statement of the import is limited to 60 seconds (`statement_timeout`). The dry run writes in a
  savepoint and rolls back, so it reports everything the apply would refuse, including an approved plan that is not
  complete. Every imported item writes an hr_audit row
  (reason `cut-over import`). Skill history, access requests and the former system's audit history are not
  imported: keep the former system archived, read-only.
- **Verify the cut-over certifications at go-live.** Imported certifications arrive unverified, with the importer
  as `created_by`. Have a second HR admin verify them (four eyes). If the installation has only one HR admin,
  they verify with a reason and each row shows the *verified by who recorded it* badge: someone outside the HR
  admin role (the HR head, say) should then go through every row with that badge against the former system's
  records, and record that check with your HR records.
- **Two HR admins are not enough for their own certifications.** Nobody records or verifies a certification about
  themselves, and who recorded one does not verify it, so with only two HR admins a third holder of `hr_admin` (for
  example the HR head) is needed to verify an HR admin's own certification. A re-verification is refused (403
  `four_eyes`) for who recorded the certification and for who first verified it.
- **Backups.** Plans, IDPs and certifications are personal data in the database dumps (section 6); handle the dumps
  as HR records.

## 8j. Portfolios and evidence (1.76.0)

Phase 4 of [the staff and competency proposal](design/staff-management-proposal.md). Migration
`0089_staff_portfolio` adds `portfolios`, `evidence_files`, `evidence_items`, `evidence_links` and
`evidence_analyses`, `hr_evidence_retention_years` (default 2) on the department settings, and
`merge_requests.author_login` (the author the code host named: GitHub, GitLab's open event and reconcile). A
merged MR is the person's evidence only when they own its work item and, when the author is known, wrote it: the
host login is compared with the person's Yoda username (case ignored), as branch imports match writers, because
Yoda stores no separate GitLab or GitHub account per person. Readers who cannot see a Yoda item's project get its
title only, and of its AI reading only the counts and the suggested criteria with their confidence (no facts,
quotes, reasons, pages or missing items). Nothing is visible until the staff directory is on.

- **Storage.** Evidence files are stored under `hr/evidence/<staff record>/` in the same object store as
  attachments, never in `attachments`: they are not reachable through project routes. Up to 25 MB; PDF, Word
  (.docx), text, Markdown, PNG and JPEG. The text is extracted per page when the file is added (at most 200 pages
  of 20,000 characters, 1,000,000 in all) and kept in `evidence_files.page_texts`; pictures and scans have no text
  (no OCR). The bytes must match the declared type (PDF, zip, PNG, JPEG magic), and a Word file's zip directory is
  read first: over 50 MB unpacked or packed more than 100 to 1 is refused (415, an `evidence_refused` hr_audit row),
  and then every entry is inflated (streamed and counted, nothing kept) to prove its declared size: an entry that
  unpacks to more or other than it says is refused the same way.
  PDFs and Word files are parsed in a **child process** of core: `node` with the **Node permission model**
  (`--permission`, reading only the installed packages' `node_modules`; no writes, no child processes, no workers,
  no addons) and a heap limit (`--max-old-space-size`), started through `/bin/sh` with `ulimit -d` (a data-memory
  limit, which counts the buffers pdf.js and jszip inflate into, not only the heap) and `ulimit -c 0` (no core dump
  when it aborts), no environment (no database URL or keys), the temporary directory as working directory, stdout
  and stderr closed, and killed after 20 seconds. **Memory** (since 1.77.0): the data limit is derived from the
  container's cgroup memory limit (`memory.max`, or v1 `memory.limit_in_bytes`): what is left after 512 MB for core,
  split between the two parallel children, between 192 MB and 512 MB; the heap is half of it, at most 256 MB. The
  full limits need a container of **at least 1.5 GB**; below about 900 MB the children run at the 192 MB minimum and
  large PDFs fail as `memory`. Without a cgroup limit the full limits apply. Two run at a time; each person has at
  most one waiting (another gets **429** `extraction_busy`, reason `owner_busy`, with `Retry-After`); eight may
  wait in all, two of them kept for callers with no person (runner and AI task files). When the queue is full an
  evidence or project attachment upload is refused with **503** `extraction_busy` and `Retry-After: 15`, and
  nothing is stored: the person tries again (before 1.77.0 the file was stored as unreadable). Chat, runner and AI
  task files, which have no one to retry, still keep the file without text (`busy`). A parser that fails, times out or runs out of memory
  leaves the file unreadable (noted in the `evidence_add` row as `timeout`, `memory`, `crashed` or `unparsable`),
  never the server. Project attachments and chat files use the same sandbox. The core image needs `/bin/sh` (the
  Alpine base has it); if the limit cannot be set the child exits and the file stays unreadable rather than parse
  unlimited. On macOS (development) there is no data limit, only the heap limit and the timeout. Evidence,
  attachment and template uploads are each limited to 20 a minute and 120 an hour per person (429 with
  `Retry-After`).
  **Network.** The permission model limits files, child processes, workers and addons, not the network: the child
  still has core's network access (it gets no keys or database URL, and pdf.js and jszip open no connections, but a
  parser exploit could). To take that away, run core so that the child has no route out: either start the child in
  its own network namespace (`unshare -n`, which needs `CAP_SYS_ADMIN` or an unprivileged user namespace in the
  container), or run core's extraction under a separate uid and add an egress rule that drops that uid's traffic
  (`iptables -A OUTPUT -m owner --uid-owner <uid> -j REJECT` on the host or in the pod's network policy). Yoda does
  neither by itself: core's own image runs one uid with the network it needs.
- **Append-only.** Triggers refuse `DELETE` and `TRUNCATE` on `portfolios` and `evidence_items` (removing evidence
  sets `removed_at`). `evidence_files` allow only the retention purge (`purged_at` once, `page_texts` cleared).
  `evidence_analyses` allow finishing a running reading once, then only the purge (facts, suggestions and missing
  cleared); `DELETE` and `TRUNCATE` are refused. As in section 8g, the triggers stop the application, not the
  database owner.
- **AI reading.** `POST /hr/evidence/:id/ai-read` uses HR AI with the self-hosted rule and redirect refusal of
  section 8h, is limited to 10 a minute and 60 an hour per person (429 with `Retry-After`), and is logged as
  `hr-evidence` in the AI work log against the department budget. The prompt carries the redacted pages (name and
  employee ID replaced), the criteria and skills under opaque keys, and the dates; at most 60,000 characters. The
  document is fenced as data; text that reads like instructions is flagged, not followed. The answer is validated
  against a schema and against the document (pages, quotes, keys); what fails is dropped and counted. The same
  input is not sent again. hr_audit keeps an `evidence_ai` receipt (model, prompt version `hr-evidence/1`, input
  hash, counts), not the text. A reading still *running* after an hour is marked failed by the daily job.
- **Retention (D17).** The daily `hr-evidence-retention` job (03:40) removes, for staff who left more than
  `hr_evidence_retention_years` fiscal years after the fiscal year they left, the stored files, the page texts,
  the items' titles and explanations and the AI readings, and writes an `evidence_purge` hr_audit row per person.
  Links, coverage counts and hr_audit stay. Set it on แฟ้มผลงานของทีม (HR admins, 1 to 10). It acts only on a
  leaving date recorded through the directory (an hr_audit row) at least 30 days earlier, tells the HR admins who
  is due at least 14 days ahead (an `evidence_purge_notice` row and a notification), and marks a file purged only
  once storage removed it: a file storage kept, and its evidence, are retried the next day. A reading that finishes
  after its evidence was purged keeps nothing (the trigger refuses it too).
- **Backups.** Evidence files are in the object-store backup and their text in the database dumps: handle both as
  HR records. A restored backup can bring back files purged after it was taken; the next daily run removes them
  again.

## 8k. Assessment, exams and results (1.77.0)

Phase 5, the last, of [the staff and competency proposal](design/staff-management-proposal.md). Migration
`0090_staff_assessment` adds `assessment_applications`, `assessment_decisions`, `exam_groups`, `exam_configs`,
`exam_components`, `exam_sessions`, `exam_scores`, `result_publications`, `assessment_results`,
`certification_revocations`, `hr_rollovers` and `mandatory_sittings`; a `scope` on `hr_grants` (the track group of
a *committee* grant; one active grant per person, role and scope); `publication_id` (now a foreign key) and
`rollover_id` on `certifications`; and `reopened_until` on `portfolios`. Nothing is visible until the staff
directory is on.

- **Upgrading.** Before 1.77.0 nothing in Yoda granted *committee*; a committee row written by hand into
  `hr_grants` has no track group, and the migration stops with `yoda 1.77.0: N committee grant(s) in hr_grants have
  no track group`. Give each a `scope` (a track's `group_code`) or remove it, then upgrade again. The scope check is
  added `NOT VALID`, checked, then validated.
- **Append-only.** Triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` on `assessment_decisions`,
  `result_publications`, `assessment_results`, `certification_revocations`, `hr_rollovers` and
  `mandatory_sittings`. An application's snapshot (hash, evidence, submitted time) never changes once submitted; a
  published exam configuration and its components never change; a finalized exam score never changes; exam groups
  are never deleted. `certifications.publication_id` and `rollover_id` join the facts that never change. As in
  section 8g, the triggers stop the application, not the database owner.
- **Auto-submit.** The daily `hr-assessment-autosubmit` job (00:20 Asia/Bangkok) submits, for each live cycle whose last
  day to submit (the *submission* phase's last day, else the *portfolio* phase's) has passed, every open portfolio
  never submitted, and every returned one whose reopened window has ended, as it stands, as a `system` decision.
  Withdrawn applications are left alone. It is idempotent and catches up by itself after an outage.
- **Scoring.** The scorer is deterministic code over the cycle's rubric version (bands, points, `minEvidence`,
  thresholds) and the submitted snapshot, with exact fractions (no floating point): one document counts once per
  criterion, missing criteria are in the denominator, nothing is rounded across a threshold. Exam totals are exact
  weighted fractions, shown cut to two decimals. No AI is called anywhere in phase 5.
- **Who sees what when.** The committee reads an application only once the supervisor approved it (a submitted,
  returned or withdrawn one is 404 and not in `view=committee`). The person and their supervisor see the committee's
  steps as `in_review` until the result is published, and the exam only once a session is set. Values with more than
  two decimals (scores, weights, maximums, pass totals, thresholds) are refused (400), never rounded.
- **Reads recorded.** Committee and HR readers' openings of an application, its evidence file, the queue, and the
  eligibility list (as an `export`) write hr_audit read rows, also when the reader is the person's supervisor too (a
  committee step by the supervisor of record is flagged `alsoSupervisor`); every write (13 new actions: `application_submit`,
  `application_withdraw`, `application_review`, `application_score`, `exam_group`, `exam_config`, `exam_session`,
  `exam_assign`, `exam_score`, `exam_finalize`, `result_publish`, `result_correct`, `rollover`) writes one row.
  Draft exam scores are returned only by the committee's and HR admins' endpoints.
- **Publication.** `POST /hr/publications` needs a meeting that exists, is not cancelled and has started, that no
  other cycle's publication cites (`meeting_of_another_cycle`), and that was held no earlier than the latest
  submission it approves (`meeting_before_applications`; for a correction, no earlier than the meeting of the
  publication it corrects). A correction that changes an outcome or a level notifies every other HR admin. A pass
  creates an unverified certification with `created_by` the publisher (four-eyes, section 8i). A correction that
  turns a pass into a fail records a `certification_revocations` row; certifications are never deleted.
- **Rollover.** `POST /hr/cycles/:id/rollover` runs once per cycle (409 `already_rolled_over`), only when every
  application is published (409 `unpublished_applications`), and not by someone it steps down or puts on the
  mandatory list (403 `own_application`).
- **Notifications.** `hr_review` (an application waiting for you, returned or decided) and `hr_result` (your result
  is published). They carry no scores.
- **Backups.** The new tables hold HR records: handle the database dumps as such.

## 8l. Server operations over SSH (1.101.0)

Phase 1 of [server operations over SSH](design/2026-12-19-infra-ssh-operations.md): a credential vault sealed to the
infra runners, host key pinning, and read-only fact runs with a profile per server. Nothing in this phase changes a
server.

**Set up an infra runner the easy way (1.114.0).** A Linux machine or VM in the servers' network, a user with sudo,
and an admin to make the code ([design](design/2026-12-21-infra-easy-setup.md), decisions E1–E4):

1. **Runners → Add runner** (an admin). Either kind **Infra** with **Server operations over SSH** ticked, or a task
   runner with **Also server operations over SSH on this machine** switched on (one code then registers both, E3).
   With the companion switch on, **It may also run approved changes (infra-apply)** sets the code's ceiling: off, the
   infra runner gets `infra` and `infra-ssh` only, whatever the machine asks for. **Site for the infra runner's key**:
   leave it on "a new site, named after the runner's network", or pick an existing site for a second runner of that
   site. The portal shows a one-time code (15 minutes) and the one-liner.
2. On the machine, as your user (not root), run the one-liner. The installer asks for the address and the code when
   they are not on the command line, reads what the code allows (`yoda-runner pair-info`), and asks whether to set up
   server operations over SSH here (and `infra-apply` when the code allows it, and tasks as you). Then it:
   - as root, downloads Node.js from its official site (checked against its `SHASUMS256.txt`) and the runner from the release
     (its signature and checksum checked again, with that Node.js) into a directory only root can write, and installs
     both in `/opt/yoda-runner` (owned by root, no symlinks). Nothing comes from your home, your PATH or your own
     download: anything running as you, an agent task included, could have changed those, and the infra user holds
     the sealing key. A wrong checksum stops it before the OS user is made;
   - creates the OS user **`yoda-infra`** (`useradd --system`, home `/var/lib/yoda-infra` 0700, no login shell, no
     sudo) unless it exists, so the sealing key is not readable by your user, your agent runs or any other runner.
     `--infra-user` never takes root or you; an existing account must be a system account (uid below `UID_MIN`) with
     no login shell and its home under `/var/lib`;
   - pairs **as `yoda-infra`**: the runner makes its sealing key first and sends the public half with the code. The
     admin who made the code vouches for it, so core **confirms the key in the same step** (`confirmed_via` `pairing`,
     audited `infra.runner_key.paired`) and puts it in the code's site, or in a new site named after the network of the
     address the runner reaches core from (`10.20.0.0/24`), with that address as the site's `from=` (audited
     `infra.site.created`). A runner that reports no such address gets no new site (a site never starts without
     `from=`): its key stays pending (`no_address`) until an admin confirms it into a site. A second runner on the same network gets a site of its own (`10.20.0.0/24 (2)`) unless the
     code named a site: a runner never joins a site with credentials without someone choosing it;
   - writes `/etc/systemd/system/yoda-runner-infra.service` (`User=yoda-infra`, `ProtectSystem=strict`,
     `ProtectHome=yes`, `NoNewPrivileges`, `PrivateTmp`, no capabilities, `RestrictAddressFamilies`,
     `RestrictNamespaces`, `SystemCallFilter=@system-service`, `ProtectProc=invisible`, writes only under its home)
     and starts it.

   It prints the key's fingerprint and the site. Comparing it with **Infrastructure → คลังกุญแจเซิร์ฟเวอร์ → ไซต์และ
   รันเนอร์** (marked "confirmed by the pairing code") is optional. Rename the site and check its addresses there.
3. Install `openssh-client` if the installer warned it is missing. Then add servers with **Add server** (below).

Without questions (automation): `install-runner.sh --pair URL CODE --abilities tasks,infra-ssh,infra-apply --yes`
(`--abilities infra-ssh` alone sets up only the infra runner and installs no coding agent; `--infra-user NAME` another
user; `--no-service` writes the unit without starting it). The infra part runs as root, so since 1.115.0 it refuses
the test settings `YODA_INFRA_ROOT` and `YODA_NODE_DIST` from the environment unless `--allow-test-hooks` is given
(on a test machine only). With a task runner's code, `--yes` never adds the infra
runner by itself; with an infra runner's code it sets it up, as the admin made the code for that. The infra part runs
on Linux only: on macOS or WSL it stops before creating the user or the service (with `--abilities infra-ssh`, before
installing anything). `yoda-runner pair` with an infra code refuses macOS, WSL and root too, and a login account
unless `--dedicated-user` says it is kept for that runner alone. What the code confirms, and what not:

- Only a code made by an **admin** confirms a key. A code an owner who is not an admin made for their infra runner,
  or a runner without `infra-ssh`, leaves the key **pending** for the manual confirmation below; so does a key the
  runner registers later with its token alone (it lost its key file): pair it again (**Pair a machine…**, a new code)
  or confirm the fingerprint by hand. A re-paired runner with a new key keeps its site; the old key's sealed copies
  are deleted and its credentials listed to rotate, as for any key change. The same key paired with a code naming
  another site stays where it is.
- Only an admin's code allows an infra runner next to a task runner (E3), once per code; a code whose maker is no
  longer an admin when it is used adds none. That runner is **owned by the admin who made the code**, not by the task
  runner's owner, and gets `infra-apply` only when the code allows it (the admin's switch) and the machine asks for
  it. Only an admin adds or removes `infra`, `infra-ssh` or `infra-apply` on any runner (`PATCH /runners/:id`: 403
  for its owner otherwise).
- **Pair again** cancels the runner's older codes, including the infra half of a code whose task half was used: that
  is how an admin kills a code that was seen.
- **The menu (1.124.0):** `sudo yoda-runner-infra` (on a terminal; without sudo it asks for it). It shows the version and
  whether a newer one exists, Yoda and the last contact, the site and its `from=` addresses, the service, the sealing key's
  fingerprint, the site's other runners, what the runner may do, how many jobs run and wait, and the automatic updates. It
  runs as the infra user, so for what needs root (update, auto-update, restart) it names the command. *Invite a second
  runner* shows a one-time invite, only when chosen:

  ```text
  Yoda INFRA runner 1.124.0 (server operations over SSH)
  This menu is for the infra runner. A runner that works tasks on this machine has its own menu: yoda-runner
  Version: 1.124.0, the latest release
  Yoda: https://yoda.example.org/api as "dc-a-ssh"; last contact 4 s ago
  Site: dc-a
  Keys are limited to (from=): 192.0.2.10/32
  Service: running since Fri 2026-12-25 03:48:45 UTC
  Sealing key: SHA256:… (the full fingerprint)
  Other runners of the site: dc-a-ssh-2 (online, 1.124.0); this one seals to 1 of them
  May do: SSH operations, collectors
  Jobs: 0 running, 0 waiting
  Auto-update: on, about every 6 h; last check 2026-12-25 03:30 UTC: 1.124.0 is the latest release
  Doctor: 13 ok, 0 warn, 0 fail
  ----------------------------------------------------------------
  > 1. Run doctor
    2. Recent log lines
    3. Collect now (every source)
    4. Invite a second runner to this site
    5. Join this site’s other runners with an invite
    6. Update now
    7. Auto-update: on (turn off)
    8. Restart the service
    9. Refresh
  ----------------------------------------------------------------
  ↑/↓ move · Enter select · 1-9 choose · q/Esc quit
  ```

- **Upgrades (1.124.0):** the infra runner updates itself, on by default for new installs. **One installed before 1.124.0
  needs one run of the installer** on that machine, from an admin account that runs no AI agent, when no server operation runs
  (the service restarts):
  the one-liner in the [install guide, Upgrade a runner](guides/install.md#upgrade-a-runner). It upgrades the runner, adds
  the timer and asks whether to turn it on. Not the old `yoda-runner upgrade` for that one run: before 1.124.0 it still has
  the temporary-folder weakness below. By hand from then on: `sudo yoda-runner-infra update`, from the same kind of account
  (`yoda-runner upgrade` covers every runner of the machine, but do not give it your sudo password in an account that runs
  agents). On or off: `sudo yoda-runner-infra auto-update on|off`. The Runners page shows the setting, the last check, and
  the command when a runner is behind.
  - *How:* root's timer `yoda-runner-infra-update.timer` starts `yoda-runner-infra-update.service` 10 minutes after boot
    and then about every 6 hours (up to 1 hour of spread). It runs the program in `/opt/yoda-runner`, which checks the
    release's signature with the key inside it and the checksums, runs the new program once as `yoda-infra` to see that it
    starts, then asks the service (SIGUSR2) to end when it is idle. The service finishes its job, takes no other, and asks
    Yoda for its turn, so two runners of a site do not update at the same moment. Root replaces the program by one rename
    (and Node.js, against the checksum in the signed installer), starts the service, and waits up to 4 minutes for it to
    reach Yoda and stay up. If it does not, the old version comes back; the timer then leaves that release alone for a day.
    Every file is flushed to the disk before it is used, and `update-recover.sh` (root's, run before each check) puts the
    old program back when a power cut left one that does not start.
  - *It waits, and never forces.* A running operation, one-time password step or `yoda-ops` removal is finished first. After
    3 hours of waiting that check gives up and says so (`busy`); the next check tries again. Yoda gives one runner of a
    site the turn for 3 hours at most, then the others go first for an hour.
  - *What decides:* only files root owns, in `/opt/yoda-runner`: the program and its key, `update.json` (from the
    installer) and `update-state.json`. The infra user can write none of them, and root reads nothing of that user's, not
    even a log: only whether its process ended, and one exit code. A wrong answer there can delay an update or bring the old
    version back, nothing else. Settings such as `YODA_RELEASE_PUBKEY` in the environment, an older release, a symlink or a
    file others can write are refused. An automatic update means that a release signed with the project's key runs as root on
    this machine without a person: turn it off where that is not wanted.
  - *From which account:* the installer's infra part needs `sudo`, so run it from an admin account that runs no AI agent.
    Root reads no file the calling account could change (the unit files, the command and the settings never pass through a
    temporary folder, and `yoda-runner upgrade` runs the checked installer from memory). An agent with the same account
    could still put a false `sudo` in its `PATH` or `~/.profile`. `sudo yoda-runner-infra update` and the timer use only
    root's files.
  - *Release address:* root's own, in `update.json`; a `--base-url` typed on the command line changes it, after a question.
    The one saved for the task runner is never used. A mirror whose `LATEST` stands still keeps the runner on an old
    release: doctor and the Runners page say so when that release is older than Yoda.
  - *Two limits to know.* Yoda gives the turns, so a Yoda that was broken into can hold updates back (the machine's log says
    `busy`), but cannot choose a version, an address or a key. And what a runner reports is its own word: an infra user that
    was broken into can report any version, or refuse contact so that a good release is rolled back once a day. Root's log
    (`journalctl -u yoda-runner-infra-update`) stays right in both cases.
  - *Look at it:* `sudo journalctl -u yoda-runner-infra-update`, `systemctl list-timers yoda-runner-infra-update.timer`,
    `sudo yoda-runner-infra doctor`. The Runners page warns when the timer is stopped or the last check is over a day old.
  - *Remove the runner:* `install-runner.sh --remove-infra` takes the services, the timer, the command and
    `/opt/yoda-runner`; the user and its home with the sealing key stay until you remove them (it prints how). Revoke the
    runner in Yoda.

  Neither the installer's infra part nor `yoda-runner upgrade` takes
  `YODA_RELEASE_PUBKEY` or `YODA_RELEASE_BASE_URL` from the environment unless `--allow-test-hooks` is given (a test
  machine), and the infra part refuses `YODA_VERSION`, `YODA_LATEST_URL` and `YODA_TTY` too; `--base-url` on the command line is fine.
- **A second (or later) SSH runner of a site (1.116.0, the peer invite).** Make its pairing code with that site picked
  (a new runner otherwise gets a site of its own). On a runner already in the site:
  `sudo yoda-runner-infra ssh invite` prints a one-time invite (`YODA-PEER-…`, valid 30 minutes, one use). The
  installer of the new runner asks "Does this site already have SSH runners?": paste it there (or pass
  `--peer-invite FILE`, a file holding it, or `--peer-invite -` to be asked; later: `sudo yoda-runner-infra ssh join`
  and paste it when asked). Never put the invite itself on a command line: shell history and sudo's log keep it, so
  both refuse it there (make a new invite if that happened). At the next SSH check the new runner sends
  a join request MAC'd with the invite's secret; core relays it to the inviting runner, which checks the MAC, adds the
  new key to its peers, answers with its own peer list (MAC'd the same way), and introduces the new key to each of its
  other peers (MAC'd with a key only those two runners derive, X25519 between their own keys, and bound to the invite
  and the time: each introduction is taken once, within a day; one that does not go is sent again at each check).
  The inviter also refuses a joiner that is not a confirmed runner of its own site, whatever core says. Each runner logs it
  (`ssh peers: …`). Core relays these messages (`infra_peer_messages`, audited `infra.peer.*`, fingerprints and codes
  only) but never sees a secret or a private key, so it cannot add a peer; it refuses messages between runners that
  are not confirmed in the same site. A wrong MAC burns the invite; an expired or used one is refused: make a new one.
  A refusal counts on the new runner only when the inviter MAC'd it; any other (`… did not check out (core may have
  made it)`) is logged and the join waits until the invite runs out. Core, or another runner of the site, can still
  spoil an invite (a join with a wrong MAC, which core can see the invite id for): that costs only a new invite, but
  **repeated `refused the join request of … (bad_mac)` lines** on the inviter mean someone is trying invites: look at
  the `infra.peer.*` audit rows and at the runner named there.
  **Infrastructure → คลังกุญแจ → ไซต์และรันเนอร์** shows, per runner, the site's runners it does not seal to yet.
  `sudo yoda-runner-infra` is a root-only wrapper the installer writes (`/usr/local/bin`): it runs `yoda-runner` as
  the infra runner's user.
- **Peers live in a file** the runner owns, `infra-ssh-<instance>.peers.json` next to its sealing key (0600: it also
  holds open invites). `infra.sshPeers` from the config is read once into it (logged); after that, edit peers with
  `sudo yoda-runner-infra ssh peers [list|add|remove SHA256:…]` (a person on that machine is a channel core cannot
  forge). The running runner reads the file before each SSH check, so `peers remove` applies at once, even with core
  down or older than 1.116.0. A key removed by hand is remembered (`removed` in the file): no introduction or other
  runner's list adds it again, only `peers add` or a new invite between the two. **When a runner leaves the site**
  (its key removed or changed, the runner revoked), core no longer lists it and every other runner of the site drops
  it from its peers at its next SSH check (logged, and remembered as `left_site`): no edit on each machine. If that
  same key is confirmed in the site again, one invite is enough (1.116.1): the runner that made it introduces the key
  to the others, and they take it back because that peer vouched for it after the drop. A key removed by hand still
  needs `peers add` (or an invite made on that runner).
  Core can only make a runner drop a peer, never add one; the worst a hostile core does there is stop sealing.

**Add a server the easy way (1.115.0).** **Infrastructure → Add server** (admins and infra operators;
[design](design/2026-12-21-infra-easy-setup.md) §4.4, decisions E6–E9). The site needs its runner addresses (for
`from=`) and a runner of 1.115.0 or later:

1. **Where:** site, address and port, name, owning project, environment, criticality, patient data, no AI. An address
   and port Yoda already knows (`infra_ssh_hosts`) opens that server; otherwise a host asset is created with the
   project as owner. A server of another site, or one whose host key changed, is refused here. For a server Yoda
   already knows the page shows its stored name, environment and patient-data flag (those are kept; change them on
   the server page) and the login it uses now.
2. **Host key:** a runner of the site reads it (`ssh-keyscan`). The page shows the fingerprints in full and how to
   read the server's own on its console (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). **Trust** pins it as a
   vault manager's (`via` `wizard`, audited `infra.hostkey.pinned` with `compared`). Since 1.120.0 the page trusts the
   key on first contact by itself (`firstContact: true` in the audit), and only patient-data servers need a click,
   *trust this server*, recorded as `acknowledged` (`compare_required` otherwise). The click is an acknowledgement,
   not a check. A key a
   vault manager pinned before is shown with who pinned it and when, and confirmed here too (**Confirm**, audited
   `infra.hostkey.compared`, `via` `wizard`; the pin is not changed). On patient-data servers a password is sent only
   when the latest pin or confirmation of the current key carries the tick or the click. Nothing is sent to
   the server before the pin.
3. **Login**, with **full sudo** (`yoda-ops ALL=(ALL) NOPASSWD: ALL`, for upgrades and the root-only fact sets) or
   **no sudo** (read-only facts as a plain user; E7). The site gets one generated key per mode, scope the whole site
   (**yoda-ops** and **yoda-ops (no sudo)**, made by a runner on first use). Either:
   - **An existing account's password, once (E9).** The account (one that may sudo, or root) and its password, and a
     different sudo password if sudo asks for one. The page first gets the site key for the mode (a runner of 1.115.0
     or later makes it on first use and logs its fingerprint: `key_pending` until then). The page shows the key's
     fingerprint and the `from=` list; the first time from a browser, or when either changed since, the person ticks
     that they compared them with the runner's log and the site's runners. Only **the runner that made the key** takes
     the job, and it installs only a key its own record (the generations file) says it made, under that generation
     (`site_key_unverified` otherwise), so a key core made cannot be installed. The browser seals the password to every
     confirmed runner key of the
     site under the bootstrap's own AAD (`ys1|bootstrap|…`, so it never opens as a vault credential, and a runner
     refuses a vault credential carrying an expiry or a bootstrap decision), bound to a random bootstrap id and to
     this server only (address, port, account and the trusted fingerprint), with a 15-minute expiry and **what the
     person chose** inside the seal: the sudo mode, the site key's fingerprint and the `from=` list. A runner refuses
     a job whose sudo mode, key or `from=` differ (`sealed_mismatch`). Core keeps only the sealed copies, in the job
     (`infra_ssh_jobs`, kind `bootstrap`), and wipes them when the job ends, fails, expires or is cancelled (audited
     `infra.bootstrap.password_discarded`); a job no runner took in 15 minutes fails as `expired`. The runner refuses
     a seal for another bootstrap id, an expired one, another server or key (`StrictHostKeyChecking=yes` with the pin
     only), and a bootstrap id it has used before (kept with the generations file). It logs in once, checks sudo
     (`sudo -S -k`, the password on stdin), and runs **its own fixed script** as root (shown on the page; never a
     command from core; its stdin is closed): create `yoda-ops` (`useradd -m`, or `adduser -D`; no usable password),
     recording that it did in `/var/lib/yoda-ops-setup/account.made` (root-owned: the account's uid, home and the
     home's inode). **A `yoda-ops` that exists is refused, untouched (`exists`), unless that record matches it**: an
     account Yoda did not make may have left a setuid file, a mail hook or a job behind that no reset reliably finds,
     so remove or rename it first (`userdel -r yoda-ops`). One with uid 0 is refused (`uid_zero`), and so is a run
     through sudo by `yoda-ops` itself (`self`; Yoda also refuses `yoda-ops` as the login, `login_is_ops`). Then it
     writes its
     `authorized_keys` with only the site key, `restrict` and `from=` the site's
     runner addresses plus the address the runner connects from (`$SSH_CONNECTION`), write or remove
     `/etc/sudoers.d/yoda-ops` (checked with `visudo -cf`; with no sudo, an account that sudo still lets in through
     another rule is refused, `sudo_elsewhere`), and check `sshd -T` lets `yoda-ops` in (`AllowUsers`, `DenyUsers`,
     `AllowGroups`, `DenyGroups`, public keys). Root never reads, writes or chowns in the account's home (that is done
     as `yoda-ops` with `runuser` or `su`; a linked `~/.ssh` or `authorized_keys` is refused, `ssh_link`). What it
     changes is recorded first in a root-only folder per run, `/var/lib/yoda-ops-setup/<bootstrap id>` (the runner's
     undo says `nostate` when the record is gone). The runner then logs in as
     `yoda-ops` with the site key (and `sudo -n` for full). Any failure puts everything back from that record (the
     account and its record removed if the script made it, keeping a home that was there before; otherwise the
     earlier `authorized_keys`, password and sudoers) and reports
     a code only (`auth_failed`, `sudo_refused`,
     `script_failed`, `new_login_failed`, `sealed_mismatch`, …; a step ending in `undo_failed` when the account could
     not be removed: check it by hand); the server's output never leaves the runner. Prefer a
     temporary account you remove afterwards: the password passes through the browser and one runner's memory once.
   - **A snippet you run yourself:** the page shows the same script with the mode, the site's `from=` and the public
     key filled in, as `sh -s -- … <<'YODA_OPS'`, to paste into a root shell on the server, and the
     `authorized_keys` line on its own. Then **Check**. The snippet leaves no state folder behind.
4. **Check:** the key is attached to the server and a fact run starts. A server that already uses another login keeps
   it unless **Replace its current login** is ticked (`credential_in_use` otherwise; the replaced credential is in
   `infra.host.access_set`). Consent covers that one login: when another was set while a password job waited, it is
   kept, `yoda-ops` is not used (`infra.bootstrap.not_attached`), and the page says so. The first fact run skips the
   project rule only when it is the first fact run of the Add server run that **created** the server, asked by the
   person who started that run, within two hours; every other fact run follows the usual project rule. The page
   follows both, notes when the `yoda-ops` an earlier run made was used again, and links to the server. Only the
   runner that made the site key takes the bootstrap: while it waits and that runner is offline or removed, the page
   names it; start it again, or revoke the site key in Infra → Vault so an online runner makes a new one.

Everything is audited: `infra.add_server.started`, `infra.hostkey.pinned`, `infra.bootstrap.requested` (the account
name, never the password), `infra.bootstrap.done` (`created: false` when the account an earlier run made was used again) or `.failed`,
`infra.bootstrap.password_discarded`, `infra.hostkey.compared`, and the fact run.

**One page (1.120.0).** The four steps above now run from one form and one button
([guide](guides/infra-add-server.md)). What changed for operators:

- **Login methods first.** The scan job carries the account (`probeUser`). A runner of 1.120.0 asks the server which
  methods it offers that account (`PreferredAuthentications=none`, against the scanned keys only) and reports
  `authMethods`. Nothing secret is sent. A server that offers neither `password` nor `keyboard-interactive` gets the
  key-only way, and the password is not used.
- **Keyboard-interactive** is used only when the server does not offer `password`. The runner's askpass answers it only
  when the prompt is one plain password question (`Password:`, `user's password:`, `(user@host) Password:`). Any other
  prompt is refused, nothing is sent, and the job fails `prompt_refused` with the prompt text, which the page shows.
- **Plain failure codes:** `wrong_password`, `passwords_off`, `prompt_refused`, `refused`, `unreachable` and `timeout`
  are added to the earlier ones. Each failure keeps the form. **Retarget** (`POST /infra/add-server/:id/retarget`) changes
  the address, port or account before the server was reached. It drops the old pin, reads the key again and refuses an
  address another server uses (`address_in_use`), and waits while a bootstrap is queued or running (`409
  bootstrap_running`). After two wrong passwords for an account in an hour, the state reports `lockWarning`. After
  `WRONG_PASSWORD_LIMIT` (5) for the same site, address, port and account in an hour (counted over bootstrap jobs, so
  deleting and adding the server again does not reset it), `POST …/bootstrap` answers `422 {reason:
  'too_many_wrong_passwords', retryAt}` and the state carries `retryAt`.
- **Addresses refused:** start and retarget refuse loopback (`127/8`, `::1`, `localhost`, `*.localhost`), `0/8`,
  `::`, link-local (`169.254/16`, `fe80::/10`) and their IPv4-mapped forms (`address_not_allowed`). Private ranges
  stay allowed. A late scan report for an address the host no longer has is not stored (`infra.hostkey.scan_ignored`).
- **The key-only way** (`POST /infra/add-server/:id/key-wait`) attaches the site key to the server and returns one
  command in three forms (the short one since 1.123.0, below). It follows the same rules as the password way: the patient-data click (`compare_required`),
  and the project rule for anyone but the person whose own Add server run created the server (`not_operator`; only
  that person's checks carry `wizard`). Then the page's tick queues `test_login` jobs: the first a minute after the
  command is shown, then one every 2½ minutes, never more than `KEY_WAIT_TRIES_PER_10_MIN` (4) in any 10 minutes, so
  fail2ban's sshd defaults (5 failures in 10 minutes) are not reached. `POST …/key-wait/check` ("I ran it, check now")
  queues one at once within the same budget. The state shows `keyWait.nextAt`. It runs for `KEY_WAIT_MINUTES` (15).
  Audit: `infra.add_server.key_wait`, then `infra.add_server.key_login_ok`. When the time is up, the run fails
  `key_wait_expired`. The command holds no secret and is safe to run twice.
- **The short command's address** (1.123.0): `https://portal.example.org/api/s/<token>`, open without a login, serves the
  key-only script as `text/plain` for `curl -fsS … | sudo sh`. Like the calendar links it is under `/api`, which the
  built-in proxy and any outside proxy already pass on: an upgrade needs no step, and no other path is opened.
  - The token is 24 random bytes. Only its SHA-256 is stored (`infra_setup_links`, migration `0141`, one row per
    server), with its server and key wait. It works until the wait ends (15 minutes), can be fetched again until then,
    and goes earlier when the login works, a new command is made, or the server is retired, restored, deleted or started
    again. A key, site, host key or runner address changed meanwhile also ends it.
  - The address is built from the public URL (`org.publicUrl`), never from the request's host. When that is not a plain
    `https` address, the page offers only the long commands and says why.
  - An unknown, expired or ended token gets the same `404`; another method `405`. The token is looked up first, so wrong
    ones never hold back a right one from the same address: only failures count against an address (over 60 a minute they
    get `429`), and a right token has its own limit (10 a minute and 40 in 15 minutes per client address). The lookup is
    one small read of the live links, shared by all who ask, at most 20 times a second.
  - Each refusal is a line of shell that prints a message and exits 1, so it is harmless even without `curl -f`. No error
    answer of core or the portal quotes the address (also an address they cannot read, and the portal's 502 when core is
    down): `sh` would run a `$(…)` in it.
  - The `wget` form has `--max-redirect=0`: GNU `wget` then follows no redirect. BusyBox `wget` (Alpine), which may not check
    certificates, refuses the option and runs nothing. Those servers need `curl` or the long command.
  - Each fetch is in the server operations audit (`infra.add_server.script_fetched`, with the time and client address),
    and Yoda checks the login about 20 seconds later, within the same 4 checks in 10 minutes. The client address is right
    only when `YODA_TRUSTED_PROXY_HOPS` is (section 5).
  - Core writes the path as `/s/[redacted]` in its request log, and the built-in proxy's error log masks it too. **If a
    reverse proxy in front of the portal logs request paths, mask `/api/s/`** there as well, as for `/api/cal/`.
  - A server that does not trust the portal's certificate (the internal CA of the built-in proxy) refuses the download.
    Use the long command, or install the CA's root there (section 4b); never `curl -k`.
- **Self-check:** the bootstrap reports `checks` (`newLogin`, `sudo`, `restricted`). The first fact run carries
  `selfCheck`: the runner reads `id -un`, the account's `authorized_keys` (one line, the site key, `restrict` and
  `from=`) and `sudo -n` as `yoda-ops`. `GET /infra/add-server/:id/state` shows the list. The audit
  `infra.bootstrap.requested` names the runner keys the password was sealed to (`sealedToRunners`).
- **Retired servers:** `POST /infra/assets/:id/restore` (audited `restored`) and `POST /infra/assets/:id/delete` (retired
  assets only, the same rights as retiring, audited `deleted` with the name and kind). `infra_audit.asset_id` no
  longer has a foreign key, so the history stays (migration `0137`). Adding a retired server's address answers
  `409 {reason: 'retired', assetId, name}`; the start then takes `retired: 'restore'` or `'fresh'`. A server of another
  site is refused for both (`other_site`). `'fresh'` keeps *patient data* and *no AI* from the old record when it had
  them. Retire, delete and start-again wait while a bootstrap is live (`409 bootstrap_running`).
- **Removing `yoda-ops`:** retire and delete take `{ removeOps: true }`. Only admins and infra operators queue it (it
  is a root step on the server); for anyone else the answer is `removeReason: 'not_allowed'` with `removeBy` (the
  names of the admins and infra operators), and the retire or delete still happens. It queues a `remove_ops` job (a
  new job kind). A runner logs in as `yoda-ops` against the pinned key. With sudo, and when the setup record shows Yoda
  made the account, it removes the sudoers file, locks the password, empties `authorized_keys` and removes the record,
  then a detached script stops what runs as `yoda-ops` and deletes the account a few seconds after the runner logs out
  (reported `removed` with `accountRemoving`, shown as "being removed"). A `yoda-ops` made by hand keeps its account
  and home: only the sudoers file and the site key line go (`account_kept`). Without sudo, it removes only the site
  key line (`key_removed`). Other outcomes: `unreachable`, `auth_failed`, `host_key_changed`, `no_login`, `failed`.
  The runner counts a step only when it checked it: the key line comes off through a file written with `umask 077`
  and moved in place only when the cut copy is complete (a full disk or a `.ssh` it cannot write leaves the file as
  it was and reports a failure). Core counts `removed` and `account_kept` only with `keyRemoved` and `sudoRemoved`;
  anything else alerts. `removed` means the sudo file and the key are gone, the password is locked and the account
  deletes itself; Yoda does not check that afterwards, as it no longer has a login there.
  A job no runner took within `REMOVE_OPS_TTL_MINUTES` (60) ends `expired`; one a runner took and never reported ends
  `timed_out` with the same alert. A queued job is cancelled by a restore or by adding the address again in the same
  site (`infra.remove_ops.cancelled`). While a runner is doing it, restore and adding the address again answer
  `409 remove_ops_running`. It is dropped at claim time when an active server of the same site has that address and
  port, or has the same pinned host key under another address. Dropped by the host key alone (`same_host_key` in the audit), it sends the same
  security alert, as a cloned server can share the key. Restore checks for a running removal before and after it
  cancels the queued one. Runners older than 1.120.0 are not offered these jobs, so they never fill their claim window.
  `POST /infra/assets/:id/remove-ops` tries again: it needs the rights retiring needs and a retired asset (`not_retired`),
  and says `no_ops` (nothing of Yoda's to remove) before `not_allowed`. Retire, remove-ops and delete check the rights
  before they say a bootstrap is live. `PUT` and `DELETE /infra/assets/:id/ssh` answer `409 bootstrap_running` too. Each outcome is audited; when anything is left on the server, the
  person who asked and every admin and infra operator get a security alert. `GET /infra/remove-ops/:id` shows the
  result.
- **Expiry without a runner:** the job queue's runner-lease sweep (every minute) also expires queued one-time
  passwords and removals, so sealed copies are wiped at their expiry even when no runner of the site asks for work.
  Since 1.121.1 it runs first, and the other steps of the sweep run even when one fails.
- **Address checks on the runner (1.121.1):** every scan job is marked `checkAddress`; the runner resolves the name,
  refuses loopback, link-local and unspecified answers, and connects to the checked addresses in order (the next when
  one does not answer, no second lookup). Core also refuses NAT64 forms (`64:ff9b::/96`, `64:ff9b:1::/48`) of those.
- **Runner versions:** a runner older than 1.120.0 (1.115.0 or newer) still does the password bootstrap, with no
  login-method check (`authMethods` stays null), no self-check lines, no keyboard-interactive (those jobs are refused
  `runner_old`) and no `remove_ops` (refused `runner_old`).

**What first-contact trust does not protect against:** a machine that answers at the address and port on that first
contact is pinned and gets the password. Prefer a temporary account, and compare the key shown in the result on
servers that matter.

**Core never opens a sealed password, and the browser keeps it so.** The password is sealed in the browser to the
runner keys core lists for the site. The browser remembers, per site, the runner keys it sealed to. Any key it has not
seen (all of them the first time it seals to the site) needs one tick in the form, with the runner names and
fingerprints, however core says the key was confirmed (`confirmed_via` is not trusted here). A key it saw before with
another fingerprint stops the setup. It also remembers the site key and the `from=` list it sealed last for each site
and sudo mode, and shows a change with one more tick. The seal names the address and port typed in the form; if core's
state has another, nothing is sealed. The first tick for a site is the one point where the browser takes core's list
as it is: a core that lists its own key at that moment, to a browser that never sealed to the site, would be sealed
to. The tick names the runners so the person can see an unknown one.

**Set it up by hand (advanced)** (kind `infra`, 1.101.0 or later, `openssh-client` installed; the runner image has
it): for a runner in a container, an existing config, or a machine the installer does not cover.

0. **Required:** run the SSH runner as **its own OS user, or on its own machine or container**, with no other runner,
   Codex, Claude Code or shell work under that account. Its sealing key opens the site's credentials, and any program
   running as the same user can read that file. What the runner checks is narrower than this rule: it refuses
   `"ssh": true` in a config file that holds other instances, and turns SSH jobs off (logged as `ssh jobs are off:
   other runner config files for this OS user`) while another runner config file (a `.json` naming a core) sits in
   `~/.config/yoda-runner`, next to its own config or next to its key file. The agent's file tools (Claude Code's, and
   since 1.117.0 Codex's and OpenCode's through the runner's gate) are denied `~/.config/yoda-runner/**` and the key
   file in agent runs. None of this sees a shell command or a config kept elsewhere under the same account: the
   separate OS user is what protects the key.
1. In the runner's config, under `infra`, set `"ssh": true`. Optional: `sshSeconds` (how often it asks for SSH jobs,
   default 15), `sshParallel` (hosts at once, default 4), `sshKeyFile` (default
   `~/.config/yoda-runner/infra-ssh-<instance>.key.json`), and `sshPeers` (read once into the peers file, below).
2. Give the runner the `infra-ssh` capability (**Runners → edit**; it needs `infra` too).
3. Restart it. At start it makes its sealing key (X25519, a 0600 file; back it up like the runner's token: without it
   the runner cannot open what was sealed to it) and logs `ssh sealing key … fingerprint SHA256:…`.
4. An admin opens **Infrastructure → คลังกุญแจเซิร์ฟเวอร์ → ไซต์และรันเนอร์**, creates the site (with the addresses the
   runners connect from, used for `from=`), and confirms the runner's key: they type the fingerprint read **on the
   runner machine itself** (the page does not show it for a pending key). (Or pair it with
   `yoda-runner pair URL CODE` as the runner's user, with an admin's code: the key is confirmed by the code.) A key whose fingerprint does not match is
   never confirmed. A key already in one site must be removed there before it joins another.
5. With two or more runners in a site, each runner needs the **other** runners of the site as its peers: use the
   peer invite above, or by hand `yoda-runner ssh peers add SHA256:…` (as the runner's user) with fingerprints read on
   those runners. A runner seals a generated key or a re-seal only to its own key and to its peers; it also checks that
   each fingerprint is the hash of the key core sent. Core cannot add a recipient. With no peers a runner seals only to
   itself: key generation then needs every runner of the site among its peers, or it fails with `recipient … is not in
   infra.sshPeers`. Each runner logs its peers at start (`ssh peers (…peers.json): …`). Before 1.116.0 the list was
   `infra.sshPeers` in the config; it is moved into the file once. **When a runner is removed** (its key removed from
   the site, or the runner revoked), the other runners drop it themselves (1.116.0); a runner older than 1.116.0, or
   one whose core is older, still needs the fingerprint deleted from its list by hand.

**Credentials.** Prefer **สร้างกุญแจใหม่**: a runner of the site makes an ed25519 key and seals it to every confirmed
runner key of the site. Install the `authorized_keys` line the vault shows on each server, for a dedicated `yoda-ops`
account: it starts with `restrict` (no forwarding, no pty, no `~/.ssh/rc`) and `from=` the site's runner addresses. A
site without runner addresses can only generate a key after an explicit, audited acknowledgement. A generated key's
sudo mode is **none** by default; the root reads run a fixed script as `sudo -n /bin/sh -c '…'` (or `sudo -S` with a
sealed sudo password), so choosing sudo means that account's sudo rule must allow `/bin/sh`, which is root in practice:
choose it only where the root-only readers are needed. **นำเข้า** seals an existing key or password in the browser
before it is sent: OpenSSH keys without a passphrase (convert with `ssh-keygen -p -f <file>`), RSA 3072 bits or more.
The browser recomputes each runner key's fingerprint and refuses a key that does not match it, shows the fingerprints
it seals to, and asks for a check when a site's keys changed since that browser last sealed for it, or when the browser
has not sealed for the site before (compare each fingerprint with the runner's own log). A sudo password is
its own credential bound to a login. Core stores only sealed copies (`infra_credential_seals`); it cannot open them,
and no screen, API or log shows a value. Each copy is bound to the credential, its kind, the runner key and the value's
generation (bumped by **แทนที่**), so an older copy put back does not open under the current generation. Core names
the generation of what it hands out, and the one the browser seals with, so a core that kept an older copy could serve
it under its old number, or arrange for a newer value to get the same number; each runner therefore remembers the
highest generation it has opened per credential, with a digest of the value it held then
(`infra-ssh-<instance>.generations.json`, next to its key file), and refuses anything older or a different value under
the same generation (since 1.101.1; a re-seal of the same value still opens). A runner that never opened the newer one (one set up later) does not know
it. A new runner of the site gets copies with
**ปิดผนึกให้รันเนอร์ใหม่** (an existing runner of the site re-seals, to its peers only). Revoking deletes the sealed
copies and cancels the runs that would use them (a running job stops before its next host); remove the key from
`authorized_keys` as well. **Removing a runner key** from its site (or the runner coming back with a new key) deletes
every copy sealed to it and lists the credentials that machine could open: rotate them.

**Passwords are bound to hosts.** A password or sudo password is sealed together with the hosts it may be sent to:
address, port, login user and the fingerprint of the host key a vault manager confirmed. An import seals it for no
host. After attaching it to hosts and confirming their keys, a vault manager uses **อนุญาตเครื่อง** on the
credential: the page lists the login's hosts with their address, port, user and confirmed fingerprint, nothing ticked
in advance. **This list comes from core:** before ticking a host, check its address and compare its fingerprint with the
server itself (on its console: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`), above all when a host is being
authorized again after a change. The browser remembers what it last sealed for each credential and marks a host that is
new to it or whose address, port, user or fingerprint changed since; those need an explicit "I compared them"
acknowledgement. The manager types the password again, and the browser seals the value with the ticked hosts (a new
generation). Runners open the seal and refuse to
use the password unless the host they are about to connect to (address, port, user, and the pinned key ssh insists on)
is on the list inside it; core keeps only a copy of the list for the page and cannot change the sealed one. A host
whose address, port, login or key changes needs **อนุญาตเครื่อง** again (the host shows "รหัสผ่านยังไม่ได้รับอนุญาต").
A login whose sudo password is not authorized for a host is stopped there ("sudo password not authorized"), and a
runner never uses a sudo password for a host it was not sealed for. **Withdrawing a host** (unticking it) does not hold
against a compromised core that kept an older copy for a runner that never opened the newer one, nor against one that
has the old host's key: to withdraw a host for certain, change the password on the servers and replace it. Cloned VMs
that kept the image's `/etc/ssh/ssh_host_*` keys share a host key, so they are the same target to a runner: regenerate
host keys on cloned VMs before authorizing a password for them.

**Hosts.** On a host or VM, **การเข้าถึงเซิร์ฟเวอร์ → ตั้งค่าการเข้าถึง** sets its site, address and port (its OPS
members may), and its login credential and **scope tags** (vault managers only: admins and infra operators; the asset's
own `tags` attribute does not count for a credential's tag scope). When someone without vault rights changes the
address, port or site, the credential is taken off the host until a manager attaches it again. Once a vault manager has
confirmed a host's key, only a vault manager replaces that pin, moves the host (address, port or site, which drops it; since 1.101.1) or
removes the host's access settings. **อ่านกุญแจเครื่อง**
reads its host keys from inside the site; a person compares the fingerprint with the server's own
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) and confirms it, or pastes a trusted `known_hosts` line. A
**password** login or a sealed **sudo password** is sent only to a host whose key a vault manager confirmed (an OPS
member's confirmation is enough for key logins). Admins and infra operators can import a whole `known_hosts` file
(`POST /api/infra/host-keys/import`) or confirm fresh scans in bulk (`POST /api/infra/host-keys/confirm-scanned` with
the fingerprint seen per host; a host whose latest scan no longer shows it is skipped). Every connection uses only the
pinned key with no other ssh config. When a host presents another key, the host is stopped, owners and admins get a
security alert, and nothing is re-pinned until a vault manager reads and confirms the key again.

**Fact runs.** Read-only and without approval: **สำรวจใหม่** on the host, or the assistant (`gather_server_facts`).
The sets are fixed: system, packages, services, containers, storage, web and disk. All but system and packages read
as root through the credential's sudo mode. Output is parsed on the runner, masked (the values themselves and secret
patterns), and checked again by core; anything secret-looking is dropped and logged as `infra.secret_rejected`. Mount
options naming an account or a credentials file (`user=`, `username=`, `credentials=`) are hidden too. The previous
copy of each set (for "what changed") is kept 90 days. The assistant gets facts marked as untrusted data from the
server, and may start a fact run only for servers it found or read in the same reply.

**What fills a disk (1.127.0).** The `disk` set is asked for by name: **Disks → Look now** on the server's page, or the
assistant. It reads the largest folders (4 levels, each file system on its own), Docker's sizes, the journal and large
logs, the apt cache and the installed kernels, with a limit of 170 seconds per server, at most 10 servers per run, at
the lowest CPU and disk priority. Docker counts its own sizes inside its service at normal priority. The infra runner needs 1.127.0: when every
runner of the site is older, the request is refused with that reason. While it reads one server, the runner takes no
other SSH job. On a server that holds patient data the script itself keeps every name below the standard system folders
on the server. Design: [server disk use](design/2026-12-25-server-disk-use.md).

**Who may do what.** Admins and **infra operators** (Admin → People) manage the vault. OPS members of a project see the
credentials that cover their hosts and confirm host keys (not a changed one). DEV, OPS and PM of a host's owning project
start fact runs and see its run history and audit; infra operators also on shared hosts. Who is an infra operator is
shown to admins only. The assistant never sees a credential; on patient-data hosts it sees masked
facts only, and hosts or projects marked "no AI" are left out.

**Rotation and audit.** Each credential has a rotation period (180 days by default). The daily infra job reminds admins
and infra operators 14 days before it is due and once when it is overdue. `infra_ops_audit` is append-only (no update,
delete or truncate); **บันทึกการใช้งาน** exports it as CSV for change records. Treat database dumps as holding sealed
credentials: they cannot be opened without a runner's key file, but keep both apart.

**What the sealing protects, and what it does not (accepted risk, design O1).** It holds against a database dump, a
backup, or someone reading core's storage: sealed copies cannot be opened without a runner's key file. Against an
attacker in control of core itself (its host, its database, its deploy pipeline or the portal bundle it serves):

- **Key credentials** stay protected: a runner's peers (added only by an invite's MAC, a peer's introduction or a
  person on the machine) keep such a core from getting them re-sealed or new keys sealed to a key of its own, and public-key login never discloses the private key, wherever core points the runner. Such a core
  can still point a key login at a machine it controls and feed it false facts, since the host key pin is core's own
  record.
- **Passwords and sudo passwords** are bound to the hosts they were sealed for, so a core taken over *after* they
  were authorized cannot make a runner send them to a machine it chose by changing an address or a pin. What such a
  core can still do:
  - **With its database only** (no change to the code or the portal it serves): change a host's address and pin to a
    machine it controls, so the host asks to be authorized again, and offer that machine in **อนุญาตเครื่อง** with its
    own fingerprint. If the manager ticks it without comparing the address and fingerprint with the real server, the
    password is sealed for that machine and the next run sends it there. The browser's "new or changed" marks and
    the acknowledgement exist to stop exactly this; they do not help on a browser that has not sealed for the
    credential before. It can also serve an older copy (a wider host list) to a runner that never opened the newer
    one.
  - **With its code, host or portal bundle:** everything above, and a modified portal can send the typed value before
    sealing, or seal for other hosts than it shows, whenever a manager imports or authorizes a password.
  - **Anyone root on a host a password is authorized for** sees what that login receives, whatever core does.

  The fingerprints shown come from core's records; a fingerprint scanned and signed by the runner itself would need a
  runner signing key confirmed like the sealing key, which this phase does not have. Treat imported passwords as
  transitional: prefer keys Yoda generates, with sudo mode **none** or **nopasswd**.

Keep core's host, its deploy pipeline and the portal bundle under the same protection as the credentials.

### Plans, approvals and runs (1.103.0)

Phase 2 of the design: the assistant proposes a **plan** of typed steps, a runner of the site **dry-runs** it, people
**approve** it, and the runner **runs** it in batches with a log per host. Production and shared servers came in
1.107.0, with maintenance windows (next section). Infra runners need
**1.103.1** (it checks each file as the steps leave it); an older runner leaves ops jobs queued (its fact runs go on).

**How a plan is made.** In the chat, after `find_servers` or `server_profile` and a fact run under an hour old, the
assistant calls `propose_server_plan` with steps from the catalogue: `apt.update`, `apt.upgrade` (held packages stay
held, existing config files kept), `apt.full-upgrade`, `apt.hold`/`apt.unhold`, `file.backup`, `file.write`,
`file.edit` (a block between `# BEGIN YODA <marker>` and `# END YODA <marker>`), `config.test`, `service.reload`,
`service.restart`, `reboot` and a free `command`. Code, not the AI, computes each step's risk and the plan's
approval rule, and refuses what is never allowed: commands that read secrets (shadow, sudoers, `.ssh`, key files,
`.env`, the environment, database clients), that delete recursively, format disks, or touch SSH, the firewall or
accounts; file writes anywhere outside the web server folders (below); a reboot on a host tagged `no-auto-reboot`; a host whose facts are over an hour old; more
than one site, 50 hosts or 20 steps. The runner checks the same rules again before it runs anything.

**Risk and who approves (O4, O7).**

| Plan risk | When | Who approves |
| --- | --- | --- |
| low | `apt.update`, `file.backup`, `config.test` only | the requester confirms (one click) |
| medium | upgrades, holds, reloads, a free command or reboot is at least medium, the AI unsure | one approver: DEV, OPS, PM or OWNER of every target's project, or an admin; on all-dev targets the requester may approve their own |
| high | `apt.full-upgrade`, restarts, reboots, free commands, patient-data hosts, a host's first plan, a manual rollback, every file write or edit (web server config is loaded by root), a config that loads code (`load_module`, perl, lua, `js_import`), raised by the AI | two people, neither the requester; one of them OPS or PM (or an admin); for each patient-data host an OWNER of its project (an admin does not stand in); for each high-criticality host an OWNER of its project or an admin; each ticks the blast radius |

An install with one admin can let that admin approve their own medium and high plans: see "One admin approves alone" below.

An approval records the plan hash and the dry-run hash the approver saw; if either changed, the approval is refused
(409) and the person reads the plan again. A plan is valid for 24 hours after its dry run, then expires (**ลองรันใหม่**
makes a fresh plan and dry run). Only one open plan per host: a host with a plan being checked, waiting for approval,
approved or running takes no other plan.

**Dry run.** Every target, read only: `apt-get -s`, the diff of every file a step would write, `systemctl cat` for
units, `nginx -t` and the like (on the files as they are now: the plan has not written them yet). `apt.update` and a
free `command` cannot be dry-run and say so. A host that fails the dry run fails the plan (**ลองรันใหม่** after fixing).

**Runs (O8, O9, O10).** The canary first (the plan's first target unless named), then batches of 25% of the rest, at
most 5 hosts at a time, hosts sharing a `cluster:` tag never in the same batch. After the canary the run pauses for a
person unless the whole plan is low risk (or the plan asked to pause between every batch). The first failed host
stops the run: later batches are not touched. Before a file is changed it is copied to
`/var/backups/yoda/<run>/<step>/files/<path>`; a failed `config.test` or `service.reload` after it, or a failed check
after a reload, puts the files back at once (the log shows a `rollback` entry). Reboots are a step of their own, one
host at a time on the runner, waiting up to 10 minutes for SSH to answer again (`not_back` otherwise). **พัก** stops
after the current batch; **หยุด** stops at the next step on every host (a step already running finishes). Revoking or
replacing a credential the run uses stops it.

**The log (O11).** Each step's rendered command (file contents shown as their size), its output and diffs, masked on
the runner (the credential's value and its encodings, lines that look like secrets) and checked again by core before
storing (a value that still looks like a secret is replaced, and `infra.secret_rejected` is audited). Output is cut
at 256 KB per step. The run page (**งานบนเครื่อง**, `/infra/ops`) shows hosts by batch, the log per host, and the
AI's summary, written from the masked log once the run ends (hosts marked no-AI are left out; patient-data hosts are
named by alias); with no model configured it is a plain count. The log stays in core's database (the runner keeps
none); `server_plan_approvals` and `server_run_steps` are append-only, plans and runs cannot be deleted. Every plan,
approval, start, stop, step and rollback is in `infra_ops_audit`.

**Limits from the security review of PR #210.**

- **Where files may be written.** `file.write` and `file.edit` write only under `/etc/nginx`, `/etc/caddy`,
  `/etc/haproxy`, `/etc/apache2` and `/etc/httpd`, and every such write is high: the web server's root process opens
  the log, pid and temp paths a config names and can serve any folder, so one line can make root write or show any
  file. A filter reads each config the way its server does (quoted words and directive names, `#` only where the
  server takes it as a comment, Apache's case-insensitive names and line continuations) and refuses the known lines
  that would do that: `access_log`, `error_log`, `pid`, `lock_file`, `*_temp_path`, `*_cache_path`, `proxy_store`,
  Caddy's `output file`, Apache's `ErrorLog`/`CustomLog`/`PidFile` and HAProxy's `pidfile` and `stats socket` outside
  `/var/log/<server>/`, `/var/cache/<server>/`, `/var/lib/<server>/` or `/run/<server>/` (and `/run/<server>.pid`);
  Apache piped logs; `user`/`group` naming root or a group such as `shadow`, in any argument; `root`, `alias` and
  `DocumentRoot` outside `/var/www`, `/usr/share/<server>`, `/srv/<site>` or `/opt/<site>` (Caddy's `root * /path`
  matcher is understood); `include`/`import` outside the web server folders, after `..` and relative paths are
  resolved; key and password files outside `/etc/<server>`, `/etc/ssl`, `/etc/letsencrypt` or `/etc/pki/tls`;
  `ServerRoot` moved, `SSLPassPhraseDialog` other than `builtin`, HAProxy `lua-*`; any of these with a variable; and
  Caddy JSON config (`/etc/caddy/*.json`). It checks each file as the plan's steps leave it, and the runner checks the
  real file as each step leaves it, so a line split across a write and an edit, or around lines already in the file,
  is caught; lines already in a packaged file are not the step's and stay. The filter is defence in depth, not a full
  parser of every module: the approvers of these high plans still read the content. Files
  are owned by root, group root or the web server's group, mode 0644, 0640, 0600 or read only; a `file.edit` keeps the
  file's group but makes it root's and drops group and other write, setuid and setgid (the dry run shows the change). Everything else (cron,
  systemd units, apt hooks, `ld.so.preload`, `/usr/local/bin`, profile scripts, sudoers…) is refused: writing there as
  root is the same as running anything as root. Modes with execute or setuid bits are refused, and so is binary content.
  On the host every path is resolved with `realpath` first: a path that goes through a symbolic link is refused, so a
  link inside `/etc/nginx` cannot lead a write to `/etc/cron.d`. The write checks again after creating the folder, and
  refuses a folder on the way that is not root's alone (writable by a group or others); it renames with `mv -T`, so a
  folder in the file's place fails instead of receiving the file. The dry run reads only files it is allowed to write.
- **The run does what the dry run showed.** The dry run records what it saw: each file's sha256 and owner/mode, and
  for `apt.upgrade`/`apt.full-upgrade` the exact package versions, simulated against a private copy of the package
  lists (the host's own lists and package cache are not touched, and apt's update hooks do not run in a dry run;
  private copies a runner left behind are removed after a day). These are covered by the dry-run hash. A run compares
  first and fails with **base changed** when a file was edited by hand or the package set changed; `apt.upgrade` then
  installs exactly the versions shown (`install --only-upgrade pkg=version`).
- **Checked again at start.** Starting, continuing after the canary, and every batch check the hosts again: a host
  moved to production or shared, now holding patient data, retired, tagged `no-auto-reboot` for a reboot plan, or
  any change that would make the plan need more approvers stops it with `plan_context_changed`.
- **Units and config tests.** Service steps take `.service` units only and refuse SSH, networking, the firewall, dbus,
  logind, getty, journald, udev, cloud-init, time sync, directory logins (sssd, nslcd), network templates (`ifup@`),
  VPNs that may carry SSH (WireGuard, OpenVPN, Tailscale, ZeroTier, strongSwan), iSCSI and multipath, and the power,
  reboot, suspend, rescue and emergency services; `reboot` is its own step. `config.test` takes no file for
  nginx, apache and sshd, a file under `/etc/caddy` or `/etc/haproxy` for those, and a compose file under `/srv` or
  `/opt`. The assistant never reads a config test's output (it quotes the files it read); people see it in the log.
- **Free commands are not a boundary.** The list of refused commands (secrets, encodings such as base64 or `xxd`,
  `eval`, inline interpreters, shred, cron, `systemctl stop/disable/mask`, writes under `/etc`) catches mistakes; a
  free command is always high risk and two people read it before it runs. While "one admin approves alone" is on, that
  can be one person, who also asked for it: they must tick each free command as read, but nobody else reads it.
- **What approvers see.** The plan page shows each step's exact parameters: the file path and its whole content or
  block, the command as written, packages, unit, config-test file, backup paths, and the hosts a step is narrowed to.
  Titles, reasons and notes are marked as the assistant's words; file content is shown open unless it is over 60
  lines, and the diff says how many lines it hides as secrets. Confirming and approving happen on the plan page only,
  once the dry run's log has loaded: the page sends a digest of the log rows it showed, and core refuses an approval
  whose digest does not match (`log_not_seen`). The chat card links there.
- **Hiding a log row.** Masking catches `password=`, `DB_PASS=`, `MYSQL_PWD=`, `*_KEY`, `*_AUTH`, URLs with a password and
  known token shapes. When something slips through, a vault manager or admin presses **ซ่อนผลลัพธ์นี้** on the log row:
  its output, diff and note are emptied for good, the row stays marked hidden, and `infra.ops.log.redacted` is audited.
  The database allows that one change and nothing else on the log. Hiding a row of an open plan's dry run cancels the
  plan (dry run again): nobody approves what they cannot read. Hiding one while its plan runs stops the run with
  `log_redacted` (the batch on the hosts finishes its current step first). The AI summary already posted in a conversation is not
  changed; delete that message separately if it repeats the secret.
- **Plans past their time.** A plan not approved and started within 24 hours of its dry run holds its servers no
  longer: a new plan on them marks it expired.
- **Who continues a run.** After the canary or a pause, only the requester, an approver or an admin presses **ไปต่อ**;
  anyone who may see the run can pause or stop it.
- **Backups.** A `file.backup` larger than 1 GB or than half the free space on the disk fails before copying. Backups
  stay in `/var/backups/yoda` (the dry run counts those older than 30 days; remove them by hand).

**Phase 2 left to phase 3** (below): production and shared servers, compose, database, snapshot and storage steps,
a runner-side log, and an urgent path. The Ansible engine of the design is not used: steps stay rendered to fixed shell
commands on the runner (see "Not done" below).

### The AI looks at servers (1.127.0)

A person asks about one server; the AI reads it step by step and explains the cause. It changes nothing that lasts. Design and limits:
[docs/design/2026-12-25-ai-server-investigation.md](design/2026-12-25-ai-server-investigation.md).

**Turn it on: two switches, both off by default. The lower one counts.**

1. **ตั้งค่าระบบ → ความปลอดภัย → ให้ AI ดูเครื่องเซิร์ฟเวอร์** (`department_settings.server_look`): `off`, `readers` or `commands`.
2. On the infra runner's machine, in its config file, then restart its service:

   ```json
   "infra": { "look": { "mode": "readers", "servers": [] } }
   ```

   `mode` is `off`, `readers` or `commands`. `servers` lists the addresses it may look at, as entered in Yoda; empty means all its servers.
   Core cannot change this file, so a stolen admin account alone cannot start looks.

**Which servers should stay on `readers`.** Commands the AI writes can read the program folders `/usr/bin`, `/usr/sbin`, `/usr/lib`, `/usr/libexec` and `/usr/share`. Yoda closes the web and script folders it
knows there (nginx, Apache, Tomcat, `cgi-bin`, Nagios, Zabbix and a few more), but cannot tell other home-made files from programs. Do not use `commands` for a server where people put their own scripts, settings or web
pages in those folders. On Debian and Ubuntu this lists the files there that no package brought:

```sh
find /usr/bin /usr/sbin /usr/lib /usr/libexec /usr/share -xdev -type f ! -name '*.pyc' ! -name '*.cache' 2>/dev/null | sort >/tmp/have
cat /var/lib/dpkg/info/*.list | sed -E 's#^/(bin|sbin|lib|lib64)/#/usr/\1/#' | sort -u | comm -23 /tmp/have -; rm /tmp/have
```

A few generated files are normal. A script with a password in it is not: move it to `/usr/local`, which is never in the box. The mode is one for the whole runner: while such a server is in its site, leave that runner on `readers`,
or list the other servers in `servers` (a server that is not listed gets no looks at all).

When one of the closed folders is a link to another folder under `/usr` (for example `/usr/lib/cgi-bin`), the check says `failed mounts` and that server gets the readers only.

**What it needs on a server:** systemd, and a login that is root or has sudo without a password. For commands the AI writes also systemd 247, `/bin` as a link to `/usr/bin`, Perl, and x86-64 or
arm64. Tested: Debian 12 and 13, Ubuntu 22.04 and 24.04. Ubuntu 20.04 and RHEL 8 get the readers. Nothing is installed.

**What you see on the server:** units named `yoda-look-<session>-<n>` in the journal ("Yoda look: reader" or "command", without the AI's text), and a folder in memory under
`/run/yoda-look` while a session runs. Tell your monitoring about them. To end one by hand: `sudo systemctl stop 'yoda-look-*'`.

**Logs.** Core keeps every step (`infra_look_items`) and deletes outputs and the AI's answers after 30 days. The runner writes `look-<session>.jsonl` beside its other
server logs (`infra.opsLogDir`), masked, readable by its user only, for 30 days. A step that cannot be logged does not run.

**"The closed box did not pass its check".** The runner's log names what was not as expected, for example `sandbox failed (processes)`. Only the readers work on that server until it passes. The check cannot be skipped.
Usual causes: an old systemd, a container (LXC) that forbids namespaces, or a kernel without `hidepid` per mount.

**A secret or personal data reached the AI provider:**

1. Change the secret now. Deleting does not take back what was sent.
2. On the session's page press **ลบสิ่งที่อ่านมา** (Delete what was read). The list of steps stays, with how much was sent and to which model.
3. Tell the admins and the owner of the system the secret opens. For personal data also tell the data protection officer.
4. Delete `look-<session>.jsonl` on the runner if your policy asks for it.
5. Turn commands off until you know how the file or line got through, and report it.

### Cleanup plans after a look (1.128.0)

After a look has ended with an answer, a person can ask the AI for a plan. Design and rules: [section 5](design/2026-12-25-ai-server-investigation.md#5-proposing-a-plan-written-for-this-case-11280).

**Turn it on:** update the infra runners to 1.128.0, then tick **หลังดูเครื่องแล้ว ให้ AI เขียนแผนได้ด้วย** under **ตั้งค่าระบบ → ความปลอดภัย → ให้ AI ดูเครื่องเซิร์ฟเวอร์** (`department_settings.server_propose`). It is off by default and does nothing while looking is off.
It needs a recent sign-in, and every admin is told. **Turning it off, or turning looking off, also stops plans that wait**: they cannot be approved or started any more. A batch that is already running finishes; press Stop on the run to stop it.

**What counts as production.** Environment `prod`, `shared`, or a server that carries something with environment `prod` or has the same address. `shared` is also what a server has until somebody sets it, so **set the environment of your servers** (the edit form of each).
After a change away from `prod` a server still counts for 7 days. Maintenance windows go by the environment, as before.

| | Production | Other servers |
|---|---|---|
| Items listed by name (files, folders, images, packages) | The usual approvals | The usual approvals |
| A command the AI wrote, or settings that load code | Always two approvers other than the requester | The usual approvals |
| Sign-in and audit logs, also inside a folder | Refused | A warning |
| Journal entries older than 90 days | Always two approvers other than the requester | A warning |
| Younger journal entries | Refused | A warning |

This also changes plans from the chat: a free command on a production server can no longer be approved by one admin alone.
**A command is the exception to every row:** Yoda goes by the names in it and cannot know what the program does. The two people who read it are the protection. With the one-admin setting on, one admin may still approve items listed by name on production; the page then says that the AI chose them.

**What the runner does.** Each item is read again right before it goes: identity, size, times, owner. A file that is open, a folder that a container, unit or config file names, a mount, a link, an image any container uses, and a package that would take another one with it all stay.
Deleting goes by plain name from inside the checked folder. **There is no copy.** The run's log names what stayed and why.
On a production server a folder with a sign-in or audit log anywhere in it stays whole. Move those logs out by hand first if the rest may go. Elsewhere the page says how many such logs, and logs younger than 90 days, are in it.

**Folders moved aside** wait in `.yoda-aside-<run>-<step>` beside where they were, readable by root only, and still take their space. The server's page lists them. **Put back** and **Delete for good** each make a plan of one step with its own approval.
After 7 days whoever asked for the plan is reminded once. Do not move or delete such a folder by hand: Yoda then says that it changed, and leaves it alone.

**A removal broke off** (the connection was lost, or the runner died). The run says "stopped part way", and the log shows which items are not known. A folder shows on the server's page as **not certain**: **Delete what is left** makes a plan that lists what is there now and deletes just that; **Put back** works only when all of it is there.
If nothing is there any more, the dry run of such a plan takes it off the list. An empty folder `.yoda-aside-…` that stays behind can be removed by hand with `rmdir`.

**"Approving opens when the second AI has finished comparing."** That takes seconds, and 5 minutes at most. Its doubts never block an approval.

**A plan is refused again and again.** The look's page says so after four tries. The rules are fixed on purpose (no system folders, databases, disk images, volumes). Say in the wish what to leave out, or do that part by hand.

**The free space grew less than promised.** Other programs wrote meanwhile, images shared data, or items stayed. The run shows all three numbers.

### Production, shared servers and the phase 3 steps (1.107.0)

Phase 3 of the design. Plans with any of the steps or checks below, or with `stopOn`/`batchMinutes`, need an infra
runner **1.107.0**; an older runner of the site leaves those jobs to it (its phase 2 plans and fact runs go on). There
is a migration (`0115_infra_ops_phase3`: maintenance windows, a run's start time and its urgent start).

**Maintenance windows (§8.3).** **งานบนเครื่อง → ช่วงเวลาบำรุงรักษา** (`/infra/ops`): admins and infra operators add
windows per environment (`prod`, `shared`, …) or per group, a host scope tag such as `group:pacs`, with days and a
start and end in Bangkok time (no window across midnight: add two). A host's group windows replace its environment's.
Production and shared hosts must have one: a plan on them is refused with `no_change_window` until it exists. A plan
on such hosts may be started at any time: outside the window the run is **queued** until the window opens, and core
starts it then (the `runner-lease-sweep` job, every minute). The window is checked again when a runner takes the
batch: a batch the runner takes after the window closed (it was offline, or too old for the plan) is not run but waits
for the next opening (a run paused meanwhile stays paused, and "ไปต่อ" runs that batch), and when the hosts' windows
no longer meet at all the run stops with `no_window_ahead`, its hosts not counted as failed. A run waiting for its
window may be paused too. A batch that would end past the window's close (the
plan's `batchMinutes`, 30 by default) waits for the next opening (`window_closing`). A plan approved for a window
expires at the end of its next window (within 7 days) instead of after 24 hours; a start whose window opens after that
is refused (`window_after_expiry`: dry-run again nearer the window).

**Urgent start (O4).** A PM of every target's project, or an admin, may press **เริ่มทันที (เร่งด่วน)** with a reason
(at least 10 characters). The run starts now, outside the window, its later batches too. The reason and who gave it are
stored with the run and fixed by the database, and `infra.ops.urgent` is audited. An urgent start does not skip the
approvals.

**Approvals on production and shared hosts.** Every plan on `prod` or a shared host is high: two people, neither the
requester, one of them OPS or PM (or an admin), the blast radius ticked. On a shared host (several projects, or none)
infra operators count as OPS. When a plan is proposed on a shared host, the PMs of every project with an asset on it
are told (an `infra_alert` notification). The 7-day credential cooling for approvers (#208) applies as before.

**One admin approves alone (1.126.0, owner's decision of 2026-12-25).** With one admin and nobody else who may approve, a
high plan could never run. **ตั้งค่าระบบ → ความปลอดภัย** has a setting for this, off by default (`department_settings.one_admin_since`, the time it was
turned on; empty is off).
Leave it off when two people can approve: with it on nobody else checks, and one stolen admin account is enough to
change the servers.

- **Turning it on or off** is for admins, in the page. Turning on needs a sign-in within the last 10 minutes; turning off does not.
  Both write `infra.one_admin_approval` to the settings audit log and tell every admin (`security_alert`).
- **What it allows:** the admin who asked for a plan approves it alone, on the plan page, for medium plans (one other approver) and
  high ones (two). They need the plan hash, the dry-run hash and the digest of the log the page loaded, the blast radius ticked, a
  reason (at least 10 characters) and a sign-in within the last 10 minutes. An API token, the assistant, a chat channel and a
  runner cannot (`page_only`). If somebody else asked, the ordinary rules apply: the lone admin asks for the plan again themself.
- **What they tick one by one:** the dialog shows every free `command`, `ssh.config`, `firewall.ufw` and (off production and
  shared servers) `app.dcm4chee.storage` step in full, and the lines of a file that load code (the whole file when such a line goes
  on over the next ones). Core refuses the approval when one is not ticked (`alone_steps_not_read`); the audit row lists them
  (`stepsRead`).
- **What always needs two people** (`two_people_always`, looked at when approving, at the start, on continuing and for every
  batch): `storage.format`; `app.dcm4chee.storage` on production and shared servers; and a server that holds patient data. That
  is a server marked so, one that a marked asset *runs on* or is *part of* (through any number of links, retired assets too), one
  with the same site and address as a marked record, and one whose mark came off, or that lost such a link, in the last 7 days. The plan
  page names the asset and the links, so a wrong link can be corrected; approving alone then waits the 7 days. The address
  check ignores the port: servers behind one shared address are all held to two people when one of them is marked. Production changes as code (section 8d) do not read this setting.
- **Every admin is told of each approval alone,** the approver too (`security_alert`): who, which servers, the reason and a
  link to the plan. An alert about an approval you did not give means somebody uses your account: press Stop on the run, turn the
  setting off, and end your sessions.
- **What it does not touch:** maintenance windows and the urgent start (the same admin can start outside the window, with a
  reason), how long a plan stays valid, refusals, the lock-out guard, the canary and the batches.
- **The mark:** the approval row has `alone` and the reason (the database refuses one without a reason), the plan and
  the run show **อนุมัติคนเดียว**, and `infra.ops.plan.approved` and `infra.ops.run.started` carry `approvedAlone: true`.
- **Turning it off, the approver no longer being an admin, or their account being switched off** stops a plan approved alone from
  starting and a run from continuing after the canary, a pause or a batch (`approved_alone_void`). Turned on again, an
  approval from before does not come back: ask for the plan again. The batch already on the hosts finishes; press **หยุด** on the run
  to stop it at the next step.
- **An earlier refusal:** the plan page shows plans on the same servers that somebody other than their requester turned down in the 7
  days before. It does not block.
- **The 7 days after an administrator set someone's sign-in** hold for the lone admin too. The first admin of a new install is not
  caught by it: only a password or account set by *another* admin from **บุคลากร** starts the 7 days.
- **When too few people could approve,** the plan page names who could, who is within the 7 days, and shows the setting
  to admins only.
- **Taking the patient-data mark off** (on the asset's page; an owner or an admin) needs a reason and a sign-in within the last
  10 minutes, with the setting on or off (`patient_data_reason_required`, `reauth_required`). It is audited (`protection_changed`) and
  every admin is told. `infra_patient_marks_lifted` keeps the date by asset and by site and address, so deleting the server or
  moving it, and adding it again at the same address, does not start afresh. An import never takes the mark off.
- **When a link goes** (*runs on*, *part of*) between a marked asset and a server, directly or through others, the server
  keeps the same 7 days: when a person removes the link or deletes an asset on the way (every admin is told), and when a collector no longer
  sees the asset (no notice; the asset shows as missing). It needs no reason or sign-in, and two people can approve meanwhile.
- **What this does not see:** the same machine added under another name or address of its own, and a marked asset that was never
  linked to its server, or whose link went more than 7 days ago while its data stayed there. Keep the links right, and protect the admin account (two-step sign-in in
  Keycloak).

**maxFailPercent (O8).** A plan may say `stopOn: {maxFailPercent: n}` (at most 10): the run goes on past failed hosts
while at most n% of all targets failed, and ends **done** with `some_hosts_failed` listing them; beyond it the run stops
with `max_fail_exceeded`. A high-risk plan always stops at the first failure (`max_fail_not_for_high`). Each batch
carries how many more hosts may fail; the runner stops starting hosts past that.

**Compose (§7.3, O10).** `compose.pull` (pulls only), `compose.up` (sets the services' `image:` to pinned versions,
never `latest`, checks the new file with `docker compose config`, pulls, `up -d --no-build`, then waits up to
`waitSeconds` for every container to run and be healthy) and `compose.mount` (binds a mounted folder under `/mnt`,
`/srv` or `/data` into a service). Compose files live under `/srv` or `/opt`; a write keeps the file root's and backs it
up first. With rollback `previous-images`, a `compose.up` that does not come back healthy puts the old file back,
re-tags the image ids the services ran before and runs `up -d` again. **Before a compose upgrade of a stack with data**
(a service running postgres, mysql, mariadb, mongo, redis, openldap…, from the host's latest containers facts; an
upgrade is a `compose.up` with pinned images, or one after a `compose.pull` of the same file) the plan
must `db.dump` each such service first, and on a Proxmox VM `vm.snapshot` too; core refuses the plan otherwise
(`dump_before_upgrade`, `snapshot_before_upgrade`, `compose_stack_not_in_facts`: gather the containers facts first), and
the runner checks the running services again. `db.dump` runs the engine's dump inside the container (its own
environment holds the password; nothing passes through the runner) into `/var/backups/yoda/<run>/<step>/` on the host,
after checking there is room. **Backups never go to core.** A run's folder there (file backups, dumps, the guard's
script) is removed by the first run on the host after **14 days** (`OPS_BACKUP_KEEP_DAYS`; copy a dump elsewhere to keep
it longer: on a patient-data host it holds patient data). Proxmox snapshots (`yoda_*`) are not removed by Yoda. `vm.snapshot` uses the runner's own Proxmox API token:

```json
"infra": {
  "credentials": { "pve-snap": { "env": "YODA_PVE_SNAPSHOT_TOKEN", "hosts": ["pve.example.org"] } },
  "proxmoxSnapshot": { "url": "https://pve.example.org:8006", "credential": "pve-snap" }
}
```

The token (`user@realm!name=secret`) needs `VM.Snapshot` on the VMs (and `Sys.Audit` for the task status); the runner
only creates snapshots (`yoda_<run>_<step>`) and reads their status, never rolls back or deletes. A VM is known from the
Proxmox collector (asset kind `vm` with `vmid` and `node`).

**Storage (§7.3).** `storage.mount` adds an NFS, SMB or local disk mount under `/mnt`, `/srv` or `/data`: the folder
must be empty or new, the fstab line always has `nosuid,nodev,nofail` (and `_netdev` for network storage; a disk is written by its
UUID), options come from an allowlist (`rw`, `ro`, `noexec`, `nosuid`, `nodev`, `vers=`, `uid=`, …), an SMB password
lives in a root-only credentials file under `/etc/samba` or `/root` that the step names but never reads. After `mount`
it writes, reads back and removes one test file; on any failure it unmounts, puts fstab back and removes the folder it
made. Nothing is ever moved or deleted. `storage.format` formats only a whole disk named by `/dev/disk/by-id/…` whose
serial matches, with no partition, filesystem, RAID or LVM signature (`blkid -p` must say "nothing found": a probe
error or an ambivalent result is refused too; and `wipefs -n` finds nothing), held by no other device, not mounted and
not swap; the
approvers type the disk's serial on the plan page (`serials_mismatch` otherwise).

**The lock-out guard (§7.3).** `ssh.config` writes a drop-in `/etc/ssh/sshd_config.d/00-yoda-<marker>.conf` (read first,
so its settings beat other drop-ins such as `50-cloud-init.conf`; a block with `Match` ends with `Match all`) with
hardening settings only (`PasswordAuthentication`, `PermitRootLogin`, `MaxAuthTries`, ciphers, `AllowUsers`, …; never
`AuthorizedKeysCommand`, `ForceCommand`, `Include`, `HostKey`…), after `sshd -t` on the new file. `firewall.ufw`
adds or deletes ufw rules (allow, deny, reject, limit; a port or range; from a network) and may enable ufw; a rule
that would block the host's SSH port is refused, and enabling needs an allow for it. Both run under the guard: before
the change the runner leaves a revert script on the host and arms it to run in 120 seconds (`systemd-run`, or a detached
`sleep` without systemd); after the change it opens **new** SSH connections as the login and as root. Only when both
work does it cancel the timer (three tries; when it cannot, the step fails, because the host will undo the change). The
cancel stops only the timer, never a revert that already started: the revert script marks its start and its end, and a
cancel that meets a running revert waits up to 90 seconds for it and reports the change put back (or, still running,
asks you to check the host).
Otherwise it waits for the timer and tries again: the step fails with "the lock-out guard
put it back" when it can log in again, or the host ends **locked_out** (use the console) when it still cannot.

**dcm4chee and patient-data hosts (O15).** On a host that holds patient data every step is high and an OWNER of its
project approves; verify checks are limited to `service.active`, `no-new-failed-units`, `port.listening`,
`compose.healthy`, `dicom.echo`, `dcm4chee.version` and `tls.minimum`, and **no free command** is allowed at all (the
catalogue steps cover the changes such a host gets; a list of forbidden commands is never complete). The output of a
patient-data host's steps is never shown to the assistant (`get_run_log`, the run summary). Studies are never moved or
deleted. Upgrading dcm4chee is a `compose.up` of its stack (its
database dumped first). `app.dcm4chee.storage` adds a file-system storage (copied from the existing one's settings)
through the archive's configuration API on the host (`http://127.0.0.1:<port>/dcm4chee-arc`, unsecured local access
only; a secured API is refused), optionally makes it the AE's write storage, reloads the archive and checks it took;
the folder must already be writable inside the archive's container (mount and bind it first). Existing storage is
never changed or removed; when the archive does not take the new one the previous configuration is put back.
`dicom.echo` is a DICOM C-ECHO (Verification only, nothing queried or retrieved) from the runner to the host;
`dcm4chee.version` reads `dicomSoftwareVersion` from the device configuration.

**Reverse proxy hardening.** TLS settings, security headers and rate limits are `file.edit` blocks under the web
server folders (filtered as in phase 2), then `config.test` and `service.reload`. In the dry run, a `config.test` after
file steps that write in the server's folder is **not run** (`not_checked`): a server test runs as root and can load
modules, run embedded code (Lua, njs, Perl) or source shell from the files, and nobody approved them yet. The run tests
them after the approvals, before the reload, and puts the old files back when the test fails. Apache's `envvars` (a
shell script every `apachectl` sources) and `magic` are never written by plans. Checks: `http.check` (status
and the names of required headers, never their values, on the host itself) and `tls.minimum` (an older TLS version is
refused, the minimum accepted).

**The runner-side log (§7.1).** Every step of every ops job is kept on the runner for 30 days, masked like what goes to
core but not cut at 256 KB: `<dir>/<yyyy-mm-dd>/<job>.jsonl`, folder 0700, files 0600, next to the SSH key by default
(`infra-ops-logs-<instance>`; `infra.opsLogDir` to move it). Older days are removed at start-up, daily and when a job
starts.

**Not done:** the Ansible engine of the design. Steps stay rendered to fixed shell commands on the runner, checked by
the same rules on core and on the runner; adding Ansible would put a second, much larger executor (and its modules) in
the path of every change without adding a safety property the fixed commands lack.

## 9. Email, LINE and Telegram

The portal feed always works. Each outside channel is on only when its variables are set **and** an admin
enables it in System settings → Notification channels; then each person chooses channels per notification kind in
their settings. Messages carry only the notification's title, body and a portal link. Delivery is at least
once from the moment it is queued: after a crash during sending a person may rarely get the same message twice.
A channel error is retried 6 times with exponential backoff (about 30 seconds, doubling up to about 16
minutes; roughly half an hour in all) and then given up: an SMTP, LINE or Telegram outage longer than that
window drops the outside messages queued during it (they are not sent later). The portal feed is never
affected. Set each channel up in System settings (Email, LINE, Telegram; or the wizard's optional steps) with
its **Test** button; the matching variables in `.env` still work and lock the values there. Credentials are
stored encrypted with the master key, never logged, and never returned by the API.

### 9.1 Email (SMTP)

- [ ] Ask the mail team for a relay account for `yoda@example.org` on `smtp.example.org` (port 587 with
      STARTTLS, or 465 with `SMTP_SECURE=true`), and that the relay accepts the deploy host.
- [ ] In System settings → Email set the host, port, TLS, user, password and sender (`SMTP_*`, `MAIL_FROM`), and
      press **Test**.
- [ ] Enable email in System settings → Notification channels and send a test (assign yourself a task).
- [ ] SPF/DKIM for the sender domain are the mail team's; without them messages land in spam.

### 9.2 LINE Official Account (Messaging API)

- [ ] Create a **LINE Official Account** for the department and, in the LINE Developers console, a
      **Messaging API channel** for it.
- [ ] Messaging API tab: issue a **channel access token (long-lived)** and, Basic settings tab, the **Channel
      secret**; enter both in System settings → LINE (`LINE_CHANNEL_ACCESS_TOKEN`, `LINE_CHANNEL_SECRET`) and
      press **Test**.
- [ ] Messaging API tab → Webhook settings: **Webhook URL** `https://portal.example.org/api/webhooks/line`,
      press **Verify** (expects 200), and turn **Use webhook** on.
- [ ] LINE has **no polling API**: it only delivers to a webhook, so LINE needs `https://portal.example.org` to be
      reachable from the internet with a publicly trusted certificate, or a relay outside the LAN that forwards
      `POST /api/webhooks/line` (body and `X-Line-Signature` unchanged) to Yoda. Without it people cannot link
      (the link code arrives through the webhook). On a closed LAN use Telegram with long polling (9.3).
- [ ] LINE Official Account Manager → Response settings: turn **auto-reply messages off** (and greeting
      messages off, or reword them), so people see Yoda's own linking replies only. Chat mode off.
- [ ] Copy the account's add-friend link (`https://line.me/R/ti/p/@<id>`) into System settings → LINE
      (`NUXT_PUBLIC_LINE_ADD_FRIEND_URL`).
- [ ] Enable LINE in System settings → Notification channels. A person links from Settings: add the account, then send
      the `LINK-XXXXXXXX` code shown in the portal (valid 15 minutes). Blocking the account unlinks them.

### 9.3 Telegram

- [ ] In Telegram, talk to **@BotFather**: `/newbot`, choose a name and a username ending in `bot`. The token it
      returns goes in System settings → Telegram (`TELEGRAM_BOT_TOKEN`); core reads the bot's
      username from Telegram.
- [ ] Choose **How messages arrive** on the Telegram card: **Webhook** when Telegram can reach
      `https://portal.example.org` (public address, publicly trusted certificate), else **Long polling** (below).
      The card suggests long polling when the public URL is not https or resolves to an internal address.
- [ ] Webhook: generate the webhook secret there (or set `TELEGRAM_WEBHOOK_SECRET`, `openssl rand -hex 24`), then press
      **Register webhook**: core calls `setWebhook` with `https://portal.example.org/api/webhooks/telegram` and the
      secret.
- [ ] Fallback, when the button cannot be used (values in `.env`): register the webhook from `DEPLOY_PATH` on the
      deploy host. The snippet reads the two values out of
      `.env` with `sed` (it never sources `.env`, so nothing in it runs as shell code; values must be unquoted
      `NAME=value` lines) and hands them to curl on stdin (`-K -`), so the token stays out of shell history
      and of other users' `ps`:

      ```bash
      env_get() { sed -n "s/^$1=//p" .env | tail -n 1; }
      printf 'url = "https://api.telegram.org/bot%s/setWebhook"\ndata-urlencode = "secret_token=%s"\n' \
          "$(env_get TELEGRAM_BOT_TOKEN)" "$(env_get TELEGRAM_WEBHOOK_SECRET)" |
        curl -fsS -K - \
          --data-urlencode "url=https://portal.example.org/api/webhooks/telegram" \
          --data-urlencode 'allowed_updates=["message","my_chat_member","callback_query"]' \
          --data-urlencode "drop_pending_updates=true"
      ```

      Expect `{"ok":true,...}`. Check later with `.../getWebhookInfo` (look at `last_error_message`).
- [ ] Long polling (a hospital LAN, no public HTTPS address): press **Switch to long polling**. Core calls
      `deleteWebhook` first (Telegram refuses `getUpdates` while a webhook is set), saves the mode, and one core
      instance starts polling within seconds (a Postgres advisory lock; another instance takes over if it stops).
      No webhook secret is needed and `/api/webhooks/telegram` answers 404. **Register webhook** switches back
      (it calls `setWebhook`, then polling stops). With values in `.env`, set `TELEGRAM_DELIVERY_MODE=polling`
      instead (then the card cannot switch it) and press **Switch to long polling** once, or delete the webhook by
      hand with the snippet above using `deleteWebhook` in place of `setWebhook`.
  - Only an **outbound** HTTPS connection from core to `api.telegram.org:443` is needed. Each request waits up to
    50 seconds for news (`getUpdates` timeout), so a firewall or proxy must allow requests that long.
  - Through an outbound proxy: Yoda has no proxy setting of its own; set `HTTPS_PROXY`, `NO_PROXY` and
    `NODE_USE_ENV_PROXY=1` in `.env` (passed to core only). Node's fetch then sends core's outside calls through
    the proxy, so list everything core reaches directly in `NO_PROXY` (`localhost,127.0.0.1,postgres,rustfs,
    keycloak` and the hospital's own domains: GitLab, SMTP, Keycloak, an internal LLM gateway). The System
    settings **Test** buttons connect to the address they resolve themselves and may fail through a proxy-only
    network; the card's poll status is the check that counts there.
  - The offset (the next update to fetch) is stored in the database after each update, so a restart neither
    replays nor drops messages; each `update_id` is taken in once in either mode.
  - The card shows the mode, when the last message arrived, whether polling runs, and the last error:
    `telegram_conflict_webhook` (a webhook is set again: press **Switch to long polling**),
    `telegram_conflict_poller` (another program polls the same bot: a second Yoda or a script with the same token;
    stop it or give one of them its own bot), `telegram_unauthorized` (the token is wrong or revoked),
    `telegram_unreachable` / `telegram_timeout` (firewall, proxy or DNS). Errors back off from 1 second up to a
    minute (5 minutes on a rejected token) and recover by themselves once fixed.
- [ ] Enable Telegram in System settings → Notification channels. A person links from Settings with the
      `t.me/<bot>?start=<code>` link; blocking the bot unlinks them.

### 9.4 Chatting with the assistant from LINE and Telegram

On top of notifications, linked people can talk to the AI secretary from LINE or Telegram. It is off by default.

- [ ] The channel works for notifications first (9.2, 9.3) and is enabled in System settings → Notification
      channels.
- [ ] In System settings → LINE (or Telegram) turn **Chat with the assistant** on, and choose **Who may chat**
      (staff, requesters, or both). There are no environment variables for these settings; changes apply at once.
- [ ] **Wait after the last message** (default 4 seconds) and **Longest wait** (default 20 seconds): messages a
      person sends in a row are answered together as one turn once they pause, or at the latest after the
      longest wait.
- [ ] Telegram, installs set up before 1.8.0: press **Register webhook** again, so Telegram also sends button
      presses (`callback_query`) and the confirm / dismiss buttons under the assistant's proposals work.

How it behaves:

- Only linked accounts can chat; anyone else gets a short reply with how to link (once per 10 minutes). Each
  person gets the assistant of their role, with exactly the web chat's permissions: requesters their own requests
  only, staff the staff assistant. Messages go into the person's current own conversation (the last one they used,
  on the web or here; since 1.31.0 a person may keep several), marked LINE or Telegram, and the replies are saved
  there too. `/new` (or `แชทใหม่`) starts a new conversation; `/chats` (or `รายการแชท`) lists the 8 most recent
  with a button each to switch. A message posted later into another of the person's conversations (a request
  finished, an agent task's result) is pushed with that conversation's title in brackets.
- AI use is billed like the web chat, against the department AI budget; an exhausted budget is reported to the
  person in the chat.
- Images, files and voice messages are downloaded through the platform (LINE content API, Telegram `getFile`)
  into Yoda's storage as chat attachments, with the usual 25 MB limit and file types plus audio (m4a, ogg, mp3,
  aac, wav). Video and other types are refused with a note to the person. A person can mark files they send from
  LINE / Telegram as "do not send to AI" in their notification settings. The assistant never reads file content
  in chat (it sees names only, and not even those for "do not send to AI" files); noAi projects stay hidden as on
  the web.
- Timesheet (1.66, on the web and here): the assistant can add, change or delete only the person's own timesheet rows,
  in projects they can see, never on a noAi project or on a meeting with a topic of one. Text it reads (merge request
  titles, topic questions, meeting titles) could try to steer it, but at worst it adds or changes the person's own
  rows, which show on the reply's card with an undo (LINE / Telegram: the `ยกเลิกที่บันทึก` quick reply).
- Meetings (1.68, on the web and here): the assistant can find people, list the person's own calendar (meetings of a
  project with AI turned off appear without their title), propose a meeting and prepare answers to the person's own invitations. It never
  books or answers by itself: each is a card the person confirms (**Book it** / **Confirm**, or the `นัดเลย` /
  `ยืนยัน` quick reply on LINE / Telegram), and nothing is sent to anyone before that. A card tapped after the
  meeting's time is refused.
- Planning (1.69): the assistant can find free time (from Yoda's calendar only) and record the person's own away days
  (`set_away`, saved at once and repeated in its reply; a planning marker, never anyone else's days).
- LINE: replies use the event's free reply token when it is still fresh (under about 50 seconds), otherwise a push
  message, which counts against the official account's monthly message quota. When the quota is used up, replies
  stay in the web chat only; the settings change log records it (`channel_chat.push_quota`, once per 10 minutes)
  and core logs `channel-chat: LINE monthly push quota reached`. Raise the plan in LINE Official Account Manager or
  keep the debounce short so replies fit the reply token's lifetime.
- Long replies are split at line breaks (LINE 5,000, Telegram 4,096 characters per message). Thai text is kept
  whole.
- Each person may send 20 messages a minute and 300 a day across both channels; past that, messages are dropped
  with one notice, and the change log records `channel_chat.rate_limited`. Message text is never written to logs
  or the audit log.

Project bots (1.72):

- A project's PM or an admin switches the bot on in the project's **Project bot** tab. LINE groups bind to a
  project when a linked PM (or admin) types `/bind <project name>` or a one-time `BIND-XXXXXXXX` code (15 minutes)
  in a group where the main Yoda account is a member; `/unbind`, the tab, or the account leaving the group unbinds.
  In groups the bot answers only messages that mention it or start with `yoda` / `โยดา`, from linked members;
  files sent in groups are ignored. Group replies are push messages (quota as above) unless the reply token is fresh.
- A project's own LINE OA posts to `/api/webhooks/line/projects/<key>` (the tab shows the full URL; the key is
  random, the signature is checked with that OA's channel secret). An unknown key answers 404; an OA whose bot or
  channel is off, or with LINE chat off above, answers 200 and does nothing. The secret and token are sealed with
  the master key (AAD `project_bot:<project id>:secret|token`); key rotation rewraps them and a key reset clears
  them (an admin enters them again). Only an admin sets or changes an OA's credentials (a recent sign-in).
  **Trust model:** whoever holds an OA's channel secret can sign webhook events for any LINE user id, so on a
  project OA only a link made through that OA counts: a follower sends the usual link code to the OA, recorded for
  that OA only (`project_bot_links`); a link to the main Yoda account is never used there. Keep the OA's channel in
  LINE Developers (its provider) with Yoda admins only: anyone who can read its channel secret there holds the same
  power. Invalid link codes sent to one OA count against that OA (20 per 10 minutes over all its users) and not
  against the main account's channel-wide limit, so a forged flood locks only that OA's linking.
- Telegram: groups of the main Yoda bot bind the same way (`/bind`, a `BIND-` code, `/unbind`; the bot leaving
  unbinds; a group upgraded to a supergroup keeps its binding). In groups the bot takes `/ask <text>`, replies to
  its own messages, and (privacy mode off) mentions of it or `yoda` / `โยดา` first. A project's own Telegram bot:
  an admin enters its BotFather token (the main Yoda bot's, or a bot another project uses, is refused: `tg_bot_id`
  is unique); core checks it (`getMe`) outside the project lock and calls `setWebhook` for
  `/api/webhooks/telegram/projects/<key>` with a random `secret_token` it checks on every update (both sealed, AAD
  `project_bot:<project id>:tg_token|tg_secret`). It needs the portal over HTTPS from the internet (no long polling
  for project bots); **Set the webhook again** re-registers after the address changes. Its updates are de-duplicated
  per bot like the main one's. Telegram user ids are the same for every bot, and updates reach core only with the
  `secret_token` it generated (never shown), so people linked to the main bot are known; others link with their
  Telegram link code sent to the project's bot (`project_bot_links`). If storing fails after `setWebhook`, core
  removes that webhook again; a replaced bot's webhook is removed. Re-registering is audited
  (`project_bot.telegram_check`).
- A person's questions in a group go to their own conversation for that group (`conversations.bot_group`, the
  group's route key), never their private conversation with the bot: history, the already-answered check and delivery
  stay apart. Group conversations are not listed or writable on the web. Group answers (LINE and Telegram, main
  account or a project's own) are for a shared audience: no tools, no
  personal data (timesheet, calendar, to-do), no staff names, nothing confidential, no proposals, no other projects'
  bot names. In 1:1 chats the bot's timesheet and meeting tools are held to its project in code.
  `/bind` does not move a group bound to another project unless the person manages that one too. Used and expired
  bind codes are deleted.
- Binding, unbinding, settings, avatar, OA and Telegram changes are in the project's timeline and the change log
  (`project_bot.*`, key `project:<id>`). The credentials themselves are never logged.

## 10. Rotating secrets

Most secrets now live in System settings: **enter the new value there; it applies within a second on every core
instance (saving a secret needs a recent sign-in), then revoke the old one.** A secret set in `.env` instead is
changed there and applied with `dc up -d --no-build` (`dc` as in section 4; compose recreates the containers whose
environment changed). Rotate on a schedule, when a person with access leaves, and at once after a suspected leak.

| Secret | How |
| --- | --- |
| Postgres password | Host side. `dc exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`, then `\password yoda` (prompts, so the password stays out of history); put the same value in `.env` as `POSTGRES_PASSWORD` (and in `DATABASE_URL` if you set one), then `dc up -d --no-build` (`init` copies it into the bootstrap volume) and `dc restart core backup` (they read the bootstrap volume at start; core's environment did not change, so `up` leaves it running), then make a new recovery kit (`yoda-admin recovery-kit`; section 4 step 5). |
| Storage keys | Host side. RustFS takes its credentials from the bootstrap volume: set both `S3_ACCESS_KEY` and `S3_SECRET_KEY` in `.env` and `dc up -d --no-build` (restarts `rustfs`, `core`, `backup`), then make a new recovery kit (`yoda-admin recovery-kit`; section 4 step 5). |
| AI provider keys | Create the new key in the provider console, enter it in System settings → AI, then delete the old key. |
| GitLab bot token | Create a new token (`api`), enter it in System settings → GitLab (**Test** shows the bot), revoke the old one. |
| GitLab webhook secret | Generate a new one in System settings → GitLab, then put it in every webhook right away; deliveries in between are refused (resend them). |
| SMTP password | Change it with the mail team, enter it in System settings → Email, **Test**. |
| LINE token / secret | Issue a new long-lived token (or reissue the channel secret) in LINE Developers, enter it in System settings → LINE, then revoke the old token. |
| Telegram token | Save first, revoke after: BotFather `/revoke` gives the new token at once, so enter it in System settings → Telegram straight away and press **Register webhook**. |
| Telegram webhook secret | Generate a new one in System settings → Telegram and press **Register webhook**. |
| Master key | `(umask 077; dc exec -T core yoda-admin rotate-master-key > yoda-recovery-kit.txt)`, then store the new kit (see "Master key rotation" below). After a leak, also rotate every secret above: whoever had the old key and a database copy could read them. |
| Break-glass admin | Change its password (and the authenticator) at `/recovery`. `(umask 077; dc exec -T core yoda-admin recovery-kit > yoda-recovery-kit.txt)` makes a new recovery kit, which replaces the recovery codes. Lost password or authenticator: `dc exec core yoda-admin reset-break-glass` prints a temporary password (section 11). |
| Runner tokens | Revoke and re-create in the Runners page; update the runner's config or `YODA_RUNNER_TOKEN`. |
| Deploy SSH key | New key pair, add the public key to `authorized_keys`, update `DEPLOY_SSH_KEY`, remove the old public key. |
| Registry deploy token | Create a new `read_registry` token, `docker login registry.example.org` on the host, revoke the old one. |
| Release signing key, upload token | New key or token as in section 5 ("Release bundle"); embed the new public key in `install.sh` before the next tag. |

### Master key rotation

The master key wraps the data key of every secret in System settings and the break-glass authenticator seed
(proposal §3.5). Rotate it on a schedule, when someone who held a recovery kit leaves, and after a suspected leak.

1. **Try it:** `dc exec core yoda-admin rotate-master-key --dry-run` does every step inside a transaction that is
   rolled back and prints what it would change (how many secrets and seeds). Nothing is written.
2. **Rotate:** `(umask 077; dc exec -T core yoda-admin rotate-master-key > yoda-recovery-kit.txt)`. In one database
   transaction it re-wraps every data key and the TOTP seed under a new random key (the ciphertexts stay), replaces
   the break-glass recovery codes (they are keyed by the master key and cannot be carried over), ends every
   setup and recovery session, writes the key canary with the new key id and records `master_key.rotated` in the
   audit log (key ids and counts only). The new key goes to `core/master-key.next` before the transaction and
   becomes `core/master-key` after it; the old key is kept as `core/master-key.prev`. Anything the current key
   cannot open stops the rotation and nothing changes; the command names the settings (clear or re-enter them in
   System settings first). An existing `core/master-key.next` (an earlier rotation that did not finish) is never
   overwritten: the command refuses and says how to finish the move. When `YODA_MASTER_KEY` comes from this
   process's environment (not the key file), the command refuses unless `--allow-env-key` is given, because core
   cannot use the new key until the environment changes and core restarts.
3. **Store the new kit.** Standard output carries only the new recovery kit (the new key and the new recovery
   codes); messages go to standard error. The old kit's recovery codes no longer work, but **keep the old kit**
   (its key) until every backup taken before the rotation has aged out, on the host and off it: restoring one
   needs the old key (section 6). Move the new file off the host as in section 4 step 5, then delete it there.
4. **Running cores switch by themselves** on the change notification (they read the key file again and keep the
   old key, decrypt-only). If `.env` sets `YODA_MASTER_KEY`, replace it with the new key now or remove the line:
   `init` copies `.env` over the key file on every start. (If it is forgotten, core notices that the key in
   `.prev` opens the canary, uses it and logs a warning until `.env` is fixed.)
5. **Finish:** once every core runs with the new key, `dc exec core yoda-admin rotate-master-key --finish`
   re-wraps anything still under the old key (a value saved by a core in the seconds before it switched) and
   deletes `core/master-key.prev`. `yoda-admin status` shows a previous key until then. **Never delete
   `master-key.prev` by hand while core logs "the previous key does":** then `.prev` holds the only working key
   (the key file was overwritten from a stale `.env`). `--finish` and a new rotation both refuse in that state;
   fix `.env` first.

Audit fingerprints of secrets are keyed by the master key too: changes recorded before and after a rotation
cannot be compared by fingerprint (the log still shows who changed what, and when).

**The commit-to-move window.** Between the database commit and renaming the files (milliseconds), the database
names the new key while `core/master-key` still holds the old one. If the command dies there (it says so when the
rename fails), the new key is in the kit on stdout and in `core/master-key.next`: finish by hand with
`mv master-key master-key.prev && mv master-key.next master-key` inside `/var/lib/yoda/core`, then
`dc restart core`. A core that restarts inside the window starts in recovery (mismatch) until the move is done.

**Save first, revoke after (LINE and Telegram).** While core still holds a revoked token, deliveries fail with
401, which counts as a **permanent** failure: those messages are not retried for that channel, although the
portal feed has them. So save the new value first and revoke the old token afterwards (LINE keeps the old
long-lived token valid until you revoke it; Telegram's `/revoke` is immediate, so save the new token straight
after it). For a value still in `.env`, the same holds with `dc up -d --no-build` in place of saving.

## 11. Troubleshooting

`dc` as in section 4.

- **Is it up?** `dc ps` shows each container's health. Core: `dc exec core node -e "fetch('http://127.0.0.1:4000/ready').then(async (r) => console.log(r.status, await r.text()))"`
  prints `200 {"status":"ok","checks":{...}}`, or `503 {"status":"unavailable",...}` with the failing check (`database`, `storage` or
  `queue`). `/health` answers as long as the process runs and includes the version. Through the portal:
  `curl -s http://127.0.0.1:<PORTAL_PORT>/api/ready` on the host.
- **Built-in Keycloak restarting (exit code 127)**, its log saying `Fatal glibc error: CPU does not support
  x86-64-v2`: the CPU model lacks x86-64-v2 (section 4c, "It needs an x86-64-v2 CPU"); change the VM's CPU type.
  From 1.7.1 `install.sh` and `deploy.sh` refuse it before deploying, and a failed deploy prints the last 30 lines
  of every restarting service's log.
- **A run says "this runner cannot work it: git fetch failed: … could not read Username"**: the runner's git has
  no credentials for the repository's host (section 8, *Runner git credentials*; Thai there too). Check with
  `yoda-runner doctor` on the runner's machine.
- **Logs.** `dc logs --tail 200 -f core` (also `portal`, `migrate`, `backup`, `runner`, `postgres`). Logs carry
  error codes, never credentials.
- **Deploy job failed.**
  - *SSH: host key verification failed:* `DEPLOY_KNOWN_HOSTS` does not match the host (re-check the
    fingerprint; never turn host key checking off).
  - *image … is missing* or *pulling the images … failed* (exit 3): the host is not logged in to the registry,
    or the tag pipeline's build jobs did not finish. For ghcr.io: the packages are not public yet; make them
    public ([releasing](releasing.md#one-time-setup)) or `docker login ghcr.io` with a GitHub token that may read
    packages.
  - *YODA_IMAGE_PREFIX is not set: using the public release images:* neither `release.env` nor `.env` names the
    registry path, so `deploy.sh` used and pinned `ghcr.io/tantee/yoda`. For a mirror, run `deploy.sh` once with
    `YODA_IMAGE_PREFIX=<path>` (section 5, upgrade notes).
  - *migrate failed:* `dc logs migrate`. Nothing was replaced; the previous release is still running. Fix and
    deploy again, or restore (section 6).
  - *not ready after 120s:* `/ready` names the failing dependency; then `dc logs core`.
  - *init: an existing database was found but its password is unknown:* the bootstrap volume is empty or new
    while the database volume is not: put section 3 of the recovery kit in `.env`, or reset the Postgres password
    (section 4a, "Lost bootstrap volume").
  - *init: … would replace …, but ….prev already keeps an earlier replaced value:* `.env` holds a third value for
    a key or password that was replaced before (section 4a). Check which value is right; remove the `.prev` only
    when nothing needs it (for the master key: no backup from before that change).
- **install.sh refused.** *signature check FAILED* or *checksum MISMATCH*: the download does not match what the
  release job signed (a changed or partial file, the wrong base URL, or an `install.sh` with another release
  key); download again and never bypass it. *no release public key yet*: this `install.sh` still has the
  placeholder key (section 5). *already holds an install*: upgrade with `deploy.sh` instead. *There is no
  terminal to ask on*: piped without a terminal (or in automation), `install.sh` never assumes yes; run it again
  with `--yes`, or do what it names yourself. *Docker is installed, but not from Docker's own repository*: the
  distribution's `docker.io` / `docker-compose-v2` is older than Compose v2.24; remove them as it shows (data in
  `/var/lib/docker` stays) and run `install.sh` again, or update them yourself. *cannot find the latest
  release*: GitHub did not answer; pass `--version`.
- **The wizard says "csrf_failed" (or "the request was refused") on every step.** The portal checks that each
  request comes from the address the wizard is open on. Behind a reverse proxy that does not pass the browser's
  `Host` (nginx sends the upstream address by default), the portal sees another host and refuses. Add
  `proxy_set_header Host $host;` (and the `X-Forwarded-*` headers, section 5), reload the proxy, then reload the
  wizard. Through the SSH tunnel, open exactly `http://127.0.0.1:3000/setup` (not `localhost` on one tab and
  `127.0.0.1` on another), and finish in the same tab.
- **The wizard (or System settings → General) refuses the public URL: "https_required"** (*Yoda's address must
  use https*). The URL is `http://` on a host that is not this machine (D8, section 1). Enter the `https://`
  address of the reverse proxy (it may be set up later, before the claim), or finish setup through the SSH tunnel
  (`ssh -L 3000:127.0.0.1:3000 <deploy host>`, then `http://127.0.0.1:3000/setup`). If the field is locked, the
  value comes from `PORTAL_URL` in `.env`: change it there and restart. `/setup/complete` answers the same code
  when an http URL was saved before this rule: go back to the organisation step and change it.
- **Linking a repo (or importing an issue) says GitLab is unavailable** (`502 gitlab_unavailable`). From 1.62 core
  logs why: `dc logs core | grep 'repos: '` shows, for example, `repos: linking a repo of project … through gitlab
  failed: unavailable: GitLab GET request refused by the outbound rules (https_required)`. `https_required` means the
  connection's URL is `http://` on a host outside the private network: use its `https://` address. Other codes
  (`blocked_host`, `tls_failed`, `unavailable (HTTP 500)`, …) name the outbound rule or the host's answer. The line
  never carries the token or the host's address.
- **Setup token lost or expired.** `dc exec core yoda-admin setup-token` prints the current one, or a new one
  when it was used or is older than 24 hours (`--new` always makes a new one); a restart of core also makes a new
  one (in the "Yoda setup" banner of `dc logs core`). Once setup is done there is no token: the command says so.
- **Locked out of Keycloak** (a wrong issuer or client, Keycloak down, no admin left): open `/recovery` on the
  portal and sign in with the break-glass account from setup (password plus authenticator code or a recovery
  code from the kit). An install set up from `.env` (no wizard) has none until `yoda-admin create-break-glass`
  (section 5, upgrade notes). Every portal admin is notified. There you can stage new sign-in values, check them, test a
  real sign-in, apply them, or roll back to the last working ones. Lost the break-glass password or
  authenticator: `dc exec core yoda-admin reset-break-glass` (on the host) prints a temporary password once;
  the next sign-in must set a new password and authenticator first. `dc exec core yoda-admin status` shows the
  setup, master key and break-glass state without secrets. Every portal admin page shows a banner while a
  break-glass session is open. If nobody can be admin under the sign-in in effect (another identity provider
  with other usernames, or no admin left), grant admin at `/recovery` → **Portal admins**. A grant also
  pre-grants the username: the next new person with it (for example the same username under a new identity
  provider) is admin at their first sign-in, which uses the pre-grant up; it counts as admin for the test
  sign-in of a pending change. Pending pre-grants are listed there. Revoking the last admin asks for
  confirmation.
- **Maintenance lock-down.** `dc exec core yoda-admin recovery on` forces recovery mode: the portal shows only
  `/recovery` and the portal API answers 503 (`recovery_mode`); webhooks keep working. `... recovery off` ends it.
  Both are audited and the admins are told.
- **Wrong or missing master key** (recovery mode): core starts, but the secrets saved in System settings cannot
  be read; System settings → Security and `/health` say so, and those settings show **unavailable**. The
  break-glass account can still sign in at `/recovery` with its password alone, to a **status-only** session
  (the authenticator cannot be checked without the key, so nothing can be changed there; the admins are told).
  Such a session stays status-only for its whole life and ends as soon as the key works again.
  Put the right key back (from the recovery kit: `YODA_MASTER_KEY=<key>` in `.env`, then `dc up -d --no-build`
  and `dc restart core`: `init` writes the key file, but core is not recreated, since its own environment did not
  change, and reads the key only at start; section 4a). `init` keeps the wrong key as `core/master-key.prev`:
  `dc exec core yoda-admin rotate-master-key --finish` deletes it once core runs on the right key. If the key is lost for good, `dc exec core yoda-admin reset-master-key --yes` makes the key core
  has now the master key: it lists and drops the secrets the old key encrypted, removes the break-glass
  authenticator and recovery codes, ends every recovery session (including status-only ones) and core leaves
  recovery mode without a restart. Then enter the secrets again, sign in at `/recovery` (the password, which must
  be changed first, then a new authenticator; forgotten password: `yoda-admin reset-break-glass`), run
  `yoda-admin recovery-kit` and store the kit. Never delete the bootstrap volume to "fix" it.
- **A setting shows "Set by environment" and cannot be edited.** Its variable is in `.env` (the lock names it),
  or in the shell that ran compose. Remove the line from `.env` and `dc up -d --no-build`; the value
  imported from env stays in effect, now editable (section 3).
- **Everyone shows as the proxy's address, or the wizard detects the wrong URL** behind a reverse proxy: set
  `YODA_TRUSTED_PROXY_HOPS=2` and have the proxy send `X-Forwarded-For`, `X-Forwarded-Proto` and
  `X-Forwarded-Host` (section 5, upgrade notes). Core logs a warning once when it sees a proxy while the value is
  `1`. Never set it higher than the proxies really there.
- **Sign-in loops or 401s.** The issuer (System settings → Sign-in, or `OIDC_ISSUER`) must equal the token's `iss`
  exactly, `azp` must be the client id, core must reach the signing keys (the issuer's certs or the JWKS URL), and
  the client must be public with PKCE (section 2). Fix them at `/recovery` if nobody can sign in.
- **A person is a requester but should be staff.** They are not in `STAFF_GROUP` (full path) in Keycloak, or an
  admin set an override in Admin → People.
- **GitLab shows not connected.** System settings → GitLab; check `GITLAB_URL`, the token (expired?) and that core can
  reach GitLab. Missing webhook events: GitLab's webhook **Recent events** (section 7).
- **Emails, LINE or Telegram not arriving.** System settings → Notification channels shows whether each channel is
  configured and enabled; the person's settings show what they chose and whether they are linked. Core logs a
  code per failed delivery, never the message or a credential: `smtp_<reply code>` (e.g. `smtp_535`, a wrong
  password), `line_<status>` / `telegram_<status>` (`401`: a wrong or revoked token, section 10),
  `telegram_blocked`, `send_failed` (network). LINE: the webhook **Verify** button and `LINE_CHANNEL_SECRET`.
  Telegram: `getWebhookInfo`.
- **Backups.** `dc ps backup` unhealthy or `dc logs backup` (section 6). "cannot read the backup settings from the
  database" right after the first install is harmless (the migrations had not run yet); later it means the
  database is down.
- **Built-in HTTPS proxy** (section 4b). `dc ps proxy`, `dc logs --tail 100 proxy`.
  - *deploy: the built-in HTTPS proxy's configuration is invalid:* the lines above it are Caddy's: `no such file`
    or `private key does not match` (files mode from `.env`: `proxy/certs/cert.pem` and `key.pem`), a
    `YODA_PROXY_ADDRESS` Caddy cannot use, or an error in a `proxy/sites/*.caddy` file. Fix `.env` or the files and
    deploy again; `release.env` and the running containers were not changed.
  - *deploy: port 80 (or 443) is already in use on this host:* another web server or reverse proxy holds it
    (`sudo ss -ltnp 'sport = :80'` names it). Stop it, move the proxy (`YODA_PROXY_HTTP_PORT` /
    `YODA_PROXY_HTTPS_PORT`), or keep it and set `YODA_PROXY_ENABLED=false` (section 4b, **Turn it off**).
  - *deploy: YODA_PROXY_ENABLED must be true or false:* fix or delete the line in `.env`.
  - *deploy: YODA_PROXY_ENABLED=false, but COMPOSE_PROFILES in .env names the built-in HTTPS proxy:* remove one of
    the two lines.
  - *deploy: the built-in HTTPS proxy (the default since 1.4.0) stays off on this install: port … is already in
    use:* a note, not an error: your web server or reverse proxy keeps the port. Free 80 and 443 (and remove
    `PORTAL_BIND` / `CORE_BIND`) and deploy again to switch, or set `YODA_PROXY_ENABLED=false` to keep it off.
  - *deploy: the built-in HTTPS proxy is now ENABLED on this install:* an upgrade found 80 and 443 free and turned
    it on. Open the address it printed, set the public name and certificate in Network / HTTPS, and update the
    Keycloak redirect URIs if the public URL changes; `YODA_PROXY_ENABLED=false` and a deploy turn it off again.
  - *deploy: the built-in HTTPS proxy is on, but the compose files of … have no proxy service:* the release is
    older than 1.1.0. Upgrade (section 5), or set `YODA_PROXY_ENABLED=false`.
  - *`https://<server address>/setup` does not answer from a PC:* the host firewall (ufw: `sudo ufw allow
    80,443/tcp`; firewalld: `sudo firewall-cmd --permanent --add-port=80/tcp --add-port=443/tcp && sudo firewall-cmd
    --reload`) or a network firewall between them. From the host itself: `curl -kI https://127.0.0.1/setup`.
  - *Network / HTTPS: Apply says "Not applied: the proxy went back to its previous settings":* the check that
    failed is named (the proxy refused the configuration, or the new certificate did not answer in time; for
    Let's Encrypt `dc logs --tail 100 proxy` names its reason). Nothing changed: the previous name and certificate
    still work. `dc logs core` has Caddy's own error text.
  - *Network / HTTPS: "core cannot reach the proxy's settings":* the compose file predates 1.4.0 (no `proxy-state` /
    `proxy-admin` volumes): unpack the release bundle again and deploy.
  - *deploy: the built-in HTTPS proxy did not reload its configuration:* `dc logs --tail 50 proxy` names why; the
    proxy keeps running its previous configuration. `dc restart proxy` starts it on the new one.
  - *A changed `proxy/sites` file or certificate has no effect:* reload the proxy (section 4b, **More sites**), or
    deploy again.
  - *deploy: PORTAL_BIND=… publishes it beyond this host while the built-in HTTPS proxy is on:* remove
    `PORTAL_BIND` / `CORE_BIND` from `.env` (the proxy reaches the portal inside compose).
  - *Port 80 or 443 is already allocated:* another web server (or the external proxy) holds it; stop it, or set
    `YODA_PROXY_HTTP_PORT` / `YODA_PROXY_HTTPS_PORT`.
  - *The browser says the certificate is not trusted* (the server address, or internal mode): the PC does not trust `proxy/root.crt` yet
    (section 4b, per system), or `proxy-data` was recreated and the root changed (compare the fingerprints). Firefox
    on Linux needs its own import.
  - *Wrong certificate or a TLS error for the name:* the public name in Network / HTTPS must be exactly the name in
    the browser's address bar (Caddy picks the certificate by that name; any other name gets the server address's
    certificate); the card shows the one presented. On the server address the certificate names
    `YODA_PROXY_ADDRESS`: another address of the host gets the same one (a name mismatch on top of the trust
    warning) until a public name is set.
  - *acme: no certificate:* `dc logs proxy` names Let's Encrypt's reason (DNS not pointing here, port 80 or 443 not
    reachable from the internet, a rate limit). Internal-only hosts use internal or files mode.
  - *Every client shows as one address:* `.env` sets `YODA_TRUSTED_PROXY_HOPS=1`; remove the line and deploy
    again (the wizard card warns). If the hops are 2 and every client is still the Docker gateway's address, see
    **Client addresses** in section 4b.
  - *413 Request Entity Too Large:* the proxy refuses a request body above 32 MiB (the portal's own limit for an
    upload is 25 MiB), or above 56 MiB on `/api/extension/defects` (a defect report holds at most 50 MiB).
    The extension then asks the tester to remove a file.
- **Disk full.** `docker system df`; old images: `docker image prune -a` (keeps the running ones); the
  `backups` volume (section 6).
