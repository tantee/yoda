# Yoda Tester: managed install and policy (IT guide)

Yoda Tester is the browser extension staff use to report defects into Yoda. This guide is for the IT team that
installs it on managed Chrome and Edge and presets it with policy. Staff can also install it themselves from
Yoda's **Yoda Tester** page in the side menu (one click from the store once the extension is listed there); nothing here is required for
that.

Throughout, `yoda.example.org` stands for your Yoda's address.

## 1. Choose where the extension comes from

Pick **one** source per fleet. The store copy and the self-hosted copy have different extension IDs, so a browser
given both would show two Yoda Tester icons.

| Source | Extension ID | Updates | Machines |
|---|---|---|---|
| **A. Chrome Web Store / Edge Add-ons** (recommended once listed) | the store's item ID: the last part of the store page address, also on Yoda's Yoda Tester page under "Managed install" | from the store, automatically | any managed machine |
| **B. Self-hosted CRX from GitHub Releases** | `hcnhkfonaflhcknbhcphbfgpdfmgmibm` | `https://github.com/tantee/yoda/releases/latest/download/yoda-tester-updates.xml` (the newest release; the old name `yoda-reporter-updates.xml` keeps working) | domain-joined, cloud-managed or MDM-managed only |
| **C. Self-hosted CRX from your Yoda** | `hcnhkfonaflhcknbhcphbfgpdfmgmibm` | `https://yoda.example.org/api/extension/updates.xml` (always the version your Yoda runs) | domain-joined, cloud-managed or MDM-managed only |

- **A** needs the Yoda admin to set the store page in **System settings → Yoda Tester** (Chrome Web Store page,
  Edge Add-ons page): Yoda then lets the store's ID connect. The listing is *unlisted* (or *hidden* in Edge): it
  installs by ID and link, it is not found by search.
- **B** and **C** use the signed CRX of each release (the same ID forever, fixed by the committed public key).
  **C** keeps the extension exactly in step with your server; **B** needs no access to your Yoda from the update
  check, but follows the newest GitHub release, which can be ahead of your server. Prefer **C** for a hospital
  network. The machines need to reach the update URL and the CRX it names (B: `github.com` and
  `objects.githubusercontent.com`).
- Chrome and Edge on Windows force-install an extension from outside their stores only on managed machines:
  joined to an Active Directory domain, or enrolled in Chrome Browser Cloud Management (Chrome) or Intune /
  Microsoft Entra (Edge). On macOS the machine must be managed through MDM. On an unmanaged machine the policy is
  shown but a self-hosted extension is not installed; a store extension is.
- Chrome or Edge 116 or later.

## 2. Force-install it

### From a store (A): `ExtensionInstallForcelist`

One entry, `<id>;<store update URL>`:

| Browser | Entry |
|---|---|
| Chrome (Chrome Web Store) | `<store id>;https://clients2.google.com/service/update2/crx` |
| Edge (Edge Add-ons) | `<edge store id>;https://edge.microsoft.com/extensionwebstorebase/v1/crx` |
| Edge, from the Chrome Web Store listing | `<store id>;https://clients2.google.com/service/update2/crx` |

Yoda's **Yoda Tester** page shows the exact entries, with a copy button, once the store pages are set.

| | Chrome | Edge |
|---|---|---|
| Group Policy (ADMX) | Google Chrome → Extensions → "Configure the list of force-installed apps and extensions" → Show → add the entry | Microsoft Edge → Extensions → "Control which extensions are installed silently" → Show → add the entry |
| Registry (Windows) | `HKLM\Software\Policies\Google\Chrome\ExtensionInstallForcelist`, a REG_SZ value named `1` holding the entry | `HKLM\Software\Policies\Microsoft\Edge\ExtensionInstallForcelist`, value `1` |
| Intune (Windows) | Settings catalog → Google Chrome → Extensions → "Configure the list of force-installed apps and extensions" (after importing the Chrome ADMX) | Settings catalog → Microsoft Edge → Extensions → "Control which extensions are installed silently" |
| macOS configuration profile (plist) | domain `com.google.Chrome`, key `ExtensionInstallForcelist`, an array of strings | domain `com.microsoft.Edge`, key `ExtensionInstallForcelist` |

macOS profile payload (Chrome; for Edge use `com.microsoft.Edge` and the Edge entry):

```xml
<dict>
  <key>PayloadType</key>
  <string>com.google.Chrome</string>
  <key>ExtensionInstallForcelist</key>
  <array>
    <string>STORE_ID;https://clients2.google.com/service/update2/crx</string>
  </array>
</dict>
```

Put a pin on the toolbar with `ExtensionSettings` if you like (`{"STORE_ID": {"toolbar_pin": "force_pinned"}}`).

### Self-hosted (B or C): `ExtensionSettings`

The self-hosted CRX has no update URL in its manifest. `ExtensionInstallForcelist` would install it, but Chrome and
Edge use a forcelist URL only for the first install and then look for updates in their store, where this ID does
not exist: the extension would never update. `ExtensionSettings` has `override_update_url`, which keeps every
update on your URL, so use it for B and C:

```json
{
  "hcnhkfonaflhcknbhcphbfgpdfmgmibm": {
    "installation_mode": "force_installed",
    "update_url": "https://yoda.example.org/api/extension/updates.xml",
    "override_update_url": true,
    "toolbar_pin": "force_pinned"
  }
}
```

For B, the `update_url` is `https://github.com/tantee/yoda/releases/latest/download/yoda-tester-updates.xml`.
Yoda's **Yoda Tester** page shows the C values and this JSON, with copy buttons, under "Managed install" (when the running
release includes a CRX; otherwise that section is missing and managed installs keep their version until a release
with one).

| | Chrome | Edge |
|---|---|---|
| Group Policy (ADMX) | Google Chrome → Extensions → "Extension management settings" | Microsoft Edge → Extensions → "Configure extension management settings" |
| Registry (Windows), value `ExtensionSettings` (REG_SZ, the JSON on one line) | `HKLM\Software\Policies\Google\Chrome` | `HKLM\Software\Policies\Microsoft\Edge` |
| macOS configuration profile (plist) | domain `com.google.Chrome`, key `ExtensionSettings` (a dictionary) | domain `com.microsoft.Edge`, key `ExtensionSettings` |
| Intune | Settings catalog, the same policy names as Group Policy | Settings catalog, the same policy names as Group Policy |

### Check it

On a managed machine, `chrome://policy` or `edge://policy` lists the policy with no error, and
`chrome://extensions` or `edge://extensions` shows Yoda Tester as installed by your organisation.

**Moving from self-hosted to the store:** add the store entry and remove the self-hosted one in the same policy
change. Users connect the store copy once (its ID is new to Yoda); the old copy's connections stop working when the
self-hosted ID is uninstalled.

## 3. Preset the extension (optional)

The extension reads its own managed settings. The schema it accepts is `managed-schema.json` in the extension; all
keys are optional:

| Key | Type | What it does |
|---|---|---|
| `instances` | array of `{ name, url, default }` | Yodas every user starts with. They cannot be removed. Each user still approves the connection once in Yoda: policy never carries a password or token. |
| `rules` | array of `{ pattern, instance, projectId, environment, production }` | Map application addresses (Chrome match patterns such as `https://*.uat.example.org/*`) to a Yoda (`instance`: its name or address) and, optionally, a project. `production: true` marks a production site: no video, and logs off by default. Users cannot change or remove these rules, and their own rules can never remove a production mark. |
| `allowVideo` | boolean, default `true` | `false` turns video clips off for everyone. |
| `allowBuffer` | boolean, default `true` | `false` turns the rolling replay buffer off. |
| `sessionOnly` | boolean, default `false` | `true` signs users out of every Yoda when the browser closes. |

Example:

```json
{
  "instances": [{ "name": "Yoda", "url": "https://yoda.example.org", "default": true }],
  "rules": [
    { "pattern": "https://his.example.org/*", "instance": "Yoda", "production": true },
    { "pattern": "https://his-uat.example.org/*", "instance": "Yoda", "environment": "uat" }
  ],
  "allowVideo": true,
  "sessionOnly": false
}
```

**Where to set it:**

The policy is keyed by the extension ID: `hcnhkfonaflhcknbhcphbfgpdfmgmibm` for the self-hosted copy, the store's
item ID for a store copy (written `<id>` below).

- **Windows (Group Policy or Intune with a registry setting):** under
  `HKLM\Software\Policies\Google\Chrome\3rdparty\extensions\<id>\policy` for Chrome,
  or `HKLM\Software\Policies\Microsoft\Edge\3rdparty\extensions\<id>\policy` for Edge.
  `allowVideo`, `allowBuffer` and `sessionOnly` are REG_DWORD values (0 or 1). `instances` and `rules` are
  REG_SZ values holding the JSON array on one line.
- **macOS:** a configuration profile for the domain
  `com.google.Chrome.extensions.<id>` (Chrome) or `com.microsoft.Edge.extensions.<id>` (Edge), with the keys above.

Check it at `chrome://policy` (or `edge://policy`) → **Reload policies**: the extension's policies are listed under
its ID. Changes apply without a restart. If the values do not match the schema, the extension ignores the whole
policy and shows "Your organisation's policy for this extension is invalid" on its settings page.

## 4. Notes

- **Developer mode is not needed**, neither for a force-installed extension nor for one installed from a store.
  The zip with developer mode ("Load unpacked") is only the fallback while the extension is not listed for your
  browser. If you block developer mode
  (`DeveloperToolsAvailability` or `ExtensionDeveloperModeSettings`), staff cannot load an unpacked copy, which is
  the point.
- **Edge:** Edge accepts the same CRX and update URL as Chrome, and installs from the Chrome Web Store listing too
  (with the Chrome Web Store update URL); the sign-in window during "Connect" works the same
  way. One manual check on a managed Edge machine before the rollout is recommended (connect once, record one clip).
- **Updates:** the browser checks for a new version every few hours on its own. A user can also choose
  **Check for updates** (ตรวจสอบอัปเดต) in the popup's menu (⋮), which shows the installed version, asks the
  browser to check the store or your update URL now and, when a new version is ready, offers to reload the extension
  to install it (1.78.0). The reload waits while a clip, the replay buffer, a capture or a send is running; open
  reports are saved first and open again afterwards. An unpacked copy says its updates come from the Chrome Web
  Store.
- **Permissions:** the extension asks for no host access at install. It asks for each Yoda's address when a user
  connects it, and for a site only when the user starts capturing logs there. Video asks for tab capture on first
  use.
- **Data:** screenshots, video and logs go only to your Yoda; Yoda's own rules decide what AI may read (production-site
  files never).
- **Standalone mode (1.35.0):** a user can also use the extension without connecting a Yoda. Reports are then kept in
  the browser's IndexedDB for that extension, with logs already redacted, until the user deletes them or exports
  them (a .zip download, a GitLab issue, a LINE text or share). Policy still applies: `allowVideo` and
  `allowBuffer` turn video and the replay buffer off there too, and every production rule in the policy (and in the
  mappings of a Yoda the browser connected before) still marks a page as production (no video). Without a known
  production rule, standalone video is allowed on any web page, since nothing leaves the browser unless the user
  exports it. A GitLab personal access token, if the user saves one for "Create issue with token", stays in
  `chrome.storage.local` (never synced), and the extension asks for the GitLab host when it is first used. There is
  no policy key for standalone mode in this release.
