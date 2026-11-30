# Yoda's Keycloak theme

Yoda's look on Keycloak: the sign-in pages, the account console and the emails. The theme lives in
`infra/keycloak/themes/yoda` (`login`, `account`, `email`) with `yoda-plain` (the login theme without the fun
touches). The built-in Keycloak (docs/operations.md, section 4c) mounts it and core configures the realm to use it;
an organisation's own Keycloak can install it by hand (section 2, "Yoda themes"). The admin console stays
Keycloak's.

## Why the built-in Keycloak still looked stock in 1.6.0

Checked on Keycloak 26.8.2 (the pinned image) with the 1.6.0 bundle's theme folder mounted as compose mounts it,
and the `yoda` realm configured by core's own reconcile:

- The theme **was** in the bundle (`yoda-1.6.0.tar.gz` holds `infra/keycloak/themes/`), mounted read-only at
  `/opt/keycloak/themes`, and core set `loginTheme: yoda` on the first configuration. The sign-in form was Yoda's.
- Everything around it was Keycloak's: the **account console** (`keycloak.v3`, black masthead, Keycloak logo, half
  its Thai labels in English), **every email** (no email theme), and the **admin console's sign-in** (the master
  realm, which Yoda leaves alone). The admin console is the first Keycloak page the installer points an owner at.
- Only `login.ftl` was Yoda's own page. The others (authenticator setup and code, new password, page expired,
  errors, sign-out) were Keycloak's `base` markup in Yoda colours: a heading that was the username ("otp"), two
  "click here" links on page expired, a placeholder terms text, and the starfield on error pages.
- **Caching would have hidden any theme update.** Production Keycloak caches themes and templates in memory and
  keeps a gzip copy of each theme file in the container (`data/tmp/kc-gzip-cache`, keyed by its resource version),
  which survives a restart; browsers are told to keep the files for 30 days. An upgrade that changes only the theme
  files keeps the same Keycloak image, so compose keeps the container, and nothing changes for anyone.

## Design

The portal's approved style (portal design refresh): clean, minimal enterprise; navy `#0B2545`, primary blue
`#1F5FBF`, gray page `#F4F6F9`, white cards, IBM Plex Sans Thai / IBM Plex Sans self-hosted, the original "Y" mark,
Thai first with an English switch.

**Login.** One layout (`template.ftl`): the navy brand panel (mark, "Yoda", "พอร์ทัลงานฝ่าย IT", tagline) on the
left, a white card on the right; on phones the brand becomes a band above the card. Each page Yoda owns has a
status icon above its title where it helps (mail, shield, phone, clock, error, sign-out), a short lead sentence,
one primary action, and the way back as a secondary button or link. Later steps show who is signing in as a chip
under the title ("Not you? Start again").

| Page | File | Notes |
| --- | --- | --- |
| Sign in | `login.ftl` | The only page with the fun touches. |
| Forgot password | `login-reset-password.ftl` | What happens first, then the field, the button and "Back to sign in". Shown only when the realm allows reset (core leaves it off until SMTP is set). |
| New password | `login-update-password.ftl` | First sign-in with a temporary password; the realm's minimum length as help text. |
| Authenticator setup | `login-config-totp.ftl` | Three numbered steps: install an app, scan (or type the key), enter the first code. |
| One-time code | `login-otp.ftl` | Numeric field, device choice when there are several. |
| Verify email | `login-verify-email.ftl` | Where the link went; resend. |
| Page expired | `login-page-expired.ftl` | "Continue" and "Start signing in again" instead of two "click here" links. |
| Error | `error.ftl` | Keycloak's message, the trace id for IT, "Back to Yoda". Never fun. |
| Information | `info.ftl` | Signed out, account updated, a link to follow. |
| Sign out? | `logout-confirm.ftl` | Sign out, or stay. |
| Terms | `terms.ftl` | Only when the realm turns the required action on; text from `termsText` (a realm override replaces it). |

Other pages (update profile, WebAuthn, recovery codes) come from `base` inside the same layout and class names.

**Fun touches** (docs/design/jedi-touch.md): starfield, fun mark and the playful line on the sign-in page only
(`fun=true` from `login.ftl`; error and status pages never pass it). They show when the theme property `funMode`
is true (`YODA_LOGIN_FUN_MODE`, default true) and the realm attribute `yoda.funMode` is not `false`: core copies
the portal's switch there, so on the built-in Keycloak the portal's switch reaches the sign-in page.

**Co-brand.** The realm's HTML display name, when an owner sets one, shows in a white tile above Yoda's name (a
hospital's logo and name). Core's own value carries the class `yoda-dn`, and Keycloak falls back to the realm name
when none is set; neither is shown.

**Account console.** CSS and properties only on top of `keycloak.v3`: navy masthead and side menu, primary blue,
IBM Plex fonts (the login theme's files, at the same resource version), the Yoda logo linking back to the portal,
light mode only, and Thai for the labels Keycloak's own translation leaves in English.

**Emails.** One HTML layout: gray page, white 560 px card, navy header with the "Y" tile drawn in table cells (no
image to block), the message, a blue button with the plain link under it, the expiry, and a footer. Inline styles
only. Plain text has the same words with a header line. Subjects start with "Yoda:". Covered: password reset,
verify email (link and code), new email, account actions an admin asks for, password and authenticator changes,
credential changes, failed sign-ins, lockouts, the SMTP test.

**Accessibility.** Every text pair is WCAG AA (the theme test computes them); visible focus rings; a skip link;
labels and `aria-describedby` on every field; the status icon is decorative; the TOTP QR code has alt text and a
typed-key alternative; no motion with reduced motion; the layout works at 390 px.

## Realm settings (core, `apps/core/src/keycloak/admin.ts`)

The one-time defaults are versioned in the realm attribute `yoda.defaults`:

- **No mark (a new realm):** all defaults, including `loginTheme`, `accountTheme` and `emailTheme` = `yoda`,
  internationalisation on with `th` and `en`, default `th`, display name `Yoda` and its HTML (the mark from the
  portal's `/favicon.svg`, same host). Mark `2`.
- **Mark `1` (Yoda 1.6.0, the login theme only):** once, the theme part of version 2 (`themeUpgrade`), without
  undoing an owner's choice: a theme only over none or Keycloak's own (`base`, `keycloak`, `keycloak.v2`,
  `keycloak.v3`), names only where empty, Thai and English added to the realm's languages. Mark `2`.
- **Mark `2` or later:** never again.
- **Every reconcile:** `yoda.funMode` follows the portal's switch.

## Caching

`deploy.sh` pins `YODA_KEYCLOAK_THEME_REV` (a `cksum` of the theme files' names and contents) in `release.env`;
compose passes it to Keycloak as `YODA_THEME_REV`. A release that changes the themes therefore changes the
container's environment, so compose recreates it (fresh memory and gzip caches), and the pages add the value to
their CSS and image links (`?v=`), so browsers fetch the new files. A release that does not change them keeps the
container (no sign-in downtime).

## Checks

- `apps/core/test/keycloak.test.ts`: the realm settings on a new realm, on a 1.6.0 realm (once, keeping an owner's
  own choices), a downgrade, the fun attribute; the sync copies the portal's switch.
- `apps/core/test/ops-install.test.ts`: `deploy.sh` pins the theme revision, which changes with the files.
- `apps/portal/test/keycloak-theme.test.ts`: the pages exist, every Yoda message exists in Thai and English, fun
  only on sign-in, the cache-busting links, the email layout, AA contrast of every colour pair.
- Release workflow, job `keycloak-install` (`.github/scripts/keycloak-install-e2e.sh`): through the built-in proxy,
  the sign-in page is Yoda's in Thai, its CSS is served (200, `text/css`, Yoda's) with the pinned revision, and the
  account console links Yoda's CSS; again after the public name changes and after an upgrade.
