# Store listing text: Yoda Tester (English)

The text the owner pastes into the Chrome Web Store Developer Dashboard (and Edge Add-ons in Partner Center). The
extension's default language is Thai (`default_locale: th`): the Thai listing is [listing.th.md](listing.th.md);
add English as a second listing language. The upload checklist is [README.md](README.md).

## Name and summary

Both come from the package (`_locales/en/messages.json`); the dashboard shows them but does not edit them.

- **Name:** Yoda Tester
- **Summary (at most 132 characters):** File defects of the system you test into a Yoda project, with a screenshot, a short video and logs.

## Description

```text
Yoda Tester lets testers report a defect from the web page they are testing, straight into Yoda: the work portal your organisation runs on its own server.

What it does
• Takes a screenshot of the current tab, or records a short video (up to 30 seconds), with a replay of the last 30 seconds.
• Marks it up with arrows, boxes, numbered steps and text.
• Hides sensitive data with mosaic, blur or redact before sending. Nothing is masked automatically: you choose what to hide.
• Attaches the page's console log and failed network requests, once you start log capture yourself.
• Picks the project from the page address, and says when a site is production: no video there, and logs off by default.
• Files a work item in the right Yoda project, with steps to reproduce, expected and actual result.

What it works with
Yoda Tester only works with a Yoda your organisation already runs. After installing, open the extension, paste your organisation's Yoda address, press Connect, and approve on the Yoda page that opens.

Where your data goes
Screenshots, video, logs and report text go only to your organisation's Yoda. Nothing goes to the extension's developer or to any third party. No ads, no analytics, no tracking. The extension reads only the tab you use it on, and asks for each site's access when it is needed.

Privacy policy: https://github.com/tantee/yoda/blob/main/docs/store/privacy-policy.md
Source code (Apache-2.0): https://github.com/tantee/yoda
```

## Single purpose

```text
Report a defect in the web application the user is testing to the user's own organisation's Yoda server, with a screenshot or short video and the page's logs.
```

## Permission justifications

One box per permission in the dashboard's **Privacy** tab.

**activeTab**

```text
Captures a screenshot of, and reads the address of, only the tab where the user clicked the toolbar button or pressed the shortcut. No other tab is accessed.
```

**scripting**

```text
Injects the log-capture script (console messages and failed requests) into the page where the user pressed "Start log capture", and reads the page's build information (a meta tag). Only on the active tab or on a site the user granted.
```

**storage**

```text
Stores the user's settings, connected Yoda servers and URL-to-project rules, and the connection tokens (limited to extension pages, never readable by web pages). Reads the managed policy an organisation's IT may set (managed storage).
```

**identity**

```text
Opens the Yoda server's approval page with launchWebAuthFlow (OAuth 2.0 with PKCE) when the user presses Connect. The extension never sees the user's password.
```

**offscreen**

```text
An offscreen document runs MediaRecorder for the short video clip and the 30-second replay buffer of the tab; a service worker cannot record media itself.
```

**tabCapture** (optional, requested on first use)

```text
Records the current tab when the user starts a video clip or turns on the replay buffer.
```

**Host permissions** (optional: `https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`; none granted at install)

```text
Requested one origin at a time at runtime, never at install: the user's Yoda server when they connect it (to call its API), and a site under test when the user starts log capture there (so capture continues across reloads of that site). Yoda servers and test sites are self-hosted at addresses we cannot know in advance, so the optional pattern must be broad; each origin is granted by the user and can be removed on the settings page.
```

**Remote code:** No, I am not using remote code. (Everything is bundled; the default MV3 content security policy is kept.)

## Privacy practices (data usage)

Tick these data types; all of it goes only to the user's own Yoda server:

- **Personally identifiable information:** the user's Yoda account name, and whatever is visible in a capture.
- **Health information:** may appear in a screenshot or video when the page under test shows patient data and the
  user does not mask it.
- **Authentication information:** the connection tokens for the user's Yoda (never a password).
- **User activity:** the console log and failed network requests of a page where the user started log capture.
- **Website content:** screenshots, video, the page address and title, and its build information.

Not collected: financial and payment information, personal communications, location, web history.

Certify all three: not sold or transferred to third parties (outside the approved use cases); not used or
transferred for purposes unrelated to the single purpose; not used or transferred to determine creditworthiness or
for lending.
