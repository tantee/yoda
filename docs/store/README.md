# Yoda Tester in the Chrome Web Store and Edge Add-ons

Everything for listing Yoda Tester in the stores, so staff install it with one click instead of developer mode.
The first upload to each store is made by hand (neither store's API can create an item); after that the release
workflow uploads and submits a release's package only when the extension changed since the version last sent to
that store, so a Yoda release that leaves Yoda Tester as it was starts no new store review
([docs/releasing.md](../releasing.md#only-when-the-extension-changed)). The store's version therefore lags Yoda's;
that is expected, and the release notes say `Yoda Tester unchanged since <version>`.

| File | What it is |
|---|---|
| [listing.th.md](listing.th.md) | Thai listing text (the extension's default language): description, single purpose, data use |
| [listing.en.md](listing.en.md) | English listing text, and the permission justifications the dashboard asks for |
| [privacy-policy.md](privacy-policy.md) | The privacy policy (Thai and English); its GitHub page is the policy URL |
| [images/icon-128.png](images/icon-128.png) | Store icon, 128x128 (the extension's own icon) |
| [images/icon-300.png](images/icon-300.png) | Edge Add-ons logo, 300x300 ([source](source/icon-300.html)) |
| [images/screenshot-1-popup.png](images/screenshot-1-popup.png), [-2-editor](images/screenshot-2-editor.png), [-3-settings](images/screenshot-3-settings.png) | Screenshots, 1280x800, 24-bit PNG |
| [images/promo-small-440x280.png](images/promo-small-440x280.png) | Small promo tile, 440x280, 24-bit PNG (original art, [source](source/promo-tile.html)) |

**The package.** Each GitHub Release has `yoda-tester-<version>-store.zip`: the same files as the self-hosted
`yoda-tester-<version>.zip`, with the store manifest (no `key`, no `update_url`; `check:dist` refuses either). A
store assigns the item **its own ID**, which is not the self-hosted ID `hcnhkfonaflhcknbhcphbfgpdfmgmibm`; Yoda
allows the store's ID to connect once its listing URL is set in **System settings → Yoda Tester** (step 6 below).
Locally: `pnpm --filter @yoda/extension build:zip` writes it to `apps/extension/release-store/`.

**Permissions** (unchanged, already minimal): `activeTab`, `scripting`, `storage`, `identity`, `offscreen`; optional
`tabCapture`; optional host access, requested one site at a time. No host access at install, no remote code.

## First upload to the Chrome Web Store (owner, by hand)

Before you start: the developer account is registered (done), the account has 2-step verification on, and the
release you upload exists on GitHub (1.13.0 or later). Download its `yoda-tester-<version>-store.zip` from
<https://github.com/tantee/yoda/releases/latest>.

1. **Create the item.** Open the [Developer Dashboard](https://chrome.google.com/webstore/devconsole) →
   **Items** → **New item** → upload `yoda-tester-<version>-store.zip`. The dashboard opens the new item.
2. **Write down the item ID.** It is the 32-letter ID under the item name at the top of the item's pages (also
   in the address bar, `…/devconsole/<publisher id>/<item id>/edit`, and on the **Package** tab). This is
   `CWS_EXTENSION_ID` (step 7) and the end of the store URL (step 6).
3. **Store listing** tab (the language menu at the top starts on Thai; then choose **English** and fill it again
   from [listing.en.md](listing.en.md)):
   - **Description:** the "คำอธิบายเต็ม" block of [listing.th.md](listing.th.md) (English: "Description").
   - **Category:** *Developer Tools* (or *Workflow & Planning*).
   - **Language:** Thai (the default locale).
   - **Store icon:** `images/icon-128.png`.
   - **Screenshots:** the three `images/screenshot-*.png` (the same set for English).
   - **Small promo tile:** `images/promo-small-440x280.png`. Leave the marquee tile empty.
   - **Official URL:** none. **Homepage URL:** `https://github.com/tantee/yoda`.
     **Support URL:** `https://github.com/tantee/yoda/issues`.
4. **Privacy** tab:
   - **Single purpose description:** the "Single purpose" block of [listing.en.md](listing.en.md#single-purpose).
   - **Permission justification:** one box each for `activeTab`, `scripting`, `storage`, `identity`, `offscreen`,
     `tabCapture` and **Host permission**, from [listing.en.md](listing.en.md#permission-justifications).
   - **Are you using remote code?** *No, I am not using remote code.*
   - **Data usage:** tick *Personally identifiable information*, *Health information*, *Authentication
     information*, *User activity* and *Website content*; tick all three certifications
     ([listing.en.md](listing.en.md#privacy-practices-data-usage) says why).
   - **Privacy policy URL:** `https://github.com/tantee/yoda/blob/main/docs/store/privacy-policy.md`
5. **Distribution** tab: **Payments:** free. **Visibility: Unlisted** (only people with the link can find it).
   **Regions:** all regions (or Thailand only). Then **Submit for review**. Unlisted items are reviewed like public
   ones; the optional broad host permission can make the first review take a few days.
6. **When it is published,** open the item's store page (**View in Chrome Web Store** in the dashboard) and copy
   its address, `https://chromewebstore.google.com/detail/<name>/<item id>`. In each Yoda: **System settings →
   Yoda Tester → Chrome Web Store page**, paste it, save. The **Yoda Tester** page in Yoda's side menu then shows **Install Yoda Tester** (the store)
   instead of the zip steps, and the store copy may connect.
7. **Automatic updates from now on:** create the API credentials and the three repository secrets
   `CWS_EXTENSION_ID`, `CWS_PUBLISHER_ID`, `CWS_SERVICE_ACCOUNT_KEY`
   ([docs/releasing.md](../releasing.md#chrome-web-store-api-credentials)). Without them each release still
   publishes on GitHub, and the stores job says which secrets are missing and skips the store.

Keep the visibility as it is afterwards: the API publishes with the visibility already in the dashboard, and after a
change made in the dashboard the API cannot publish until one manual publish with the new visibility.

## First upload to Edge Add-ons (optional, free)

1. Register at [Partner Center, Microsoft Edge](https://partner.microsoft.com/dashboard/microsoftedge/public/login?ref=dd)
   (free, individual or company account).
2. **Microsoft Edge** → **Overview** → **Create new extension** → upload the same
   `yoda-tester-<version>-store.zip`.
3. **Availability:** visibility **Hidden** (Edge's "unlisted": only people with the link), markets: all or
   Thailand.
4. **Properties:** category *Developer tools*; **Privacy policy:** yes, the URL above; **Website:**
   `https://github.com/tantee/yoda`; **Support contact:** `https://github.com/tantee/yoda/issues`.
5. **Store listings:** Thai and English, the same description, `images/icon-300.png` as the extension logo
   (300x300), the screenshots and the small promo tile.
6. **Submission options → Notes for certification:** "Works with a self-hosted Yoda server; reviewers can see the
   flow in the screenshots. Host access is optional and requested per site at runtime." Then **Publish**.
7. When it is live, copy its page address, `https://microsoftedge.microsoft.com/addons/detail/<name>/<id>`, into
   **System settings → Yoda Tester → Edge Add-ons page**. Edge users then get Edge Add-ons first.
8. For automatic updates, the secrets `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY`
   ([docs/releasing.md](../releasing.md#edge-add-ons-api-credentials)).

## Images

The screenshots come from the real extension against the e2e stub Yoda and the synthetic app under test (no real
data):

```bash
pnpm --filter @yoda/extension build:e2e
cd apps/extension && STORE_SHOTS=1 pnpm exec playwright test store-shots
```

They are written to `docs/store/images/`. The stores want 24-bit PNG (no alpha); flatten after a re-render, for
example `python3 -c "from PIL import Image; import sys; [Image.open(f).convert('RGB').save(f) for f in sys.argv[1:]]" docs/store/images/screenshot-*.png`.
The promo tile is [source/promo-tile.html](source/promo-tile.html) rendered at 440x280 in Chromium (it loads the
IBM Plex fonts from `apps/extension/node_modules`), then flattened the same way.
