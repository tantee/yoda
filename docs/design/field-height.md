# Fields in one row share one height (1.113.5)

Owner report: in project settings, the triage rules row (เมื่อใด AI ข้ามการคัดแยกได้) showed the select "ประเภทที่ขอพิจารณาเองทุกครั้ง" visibly taller than the text field "จำนวนงานรอเริ่มสูงสุด" beside it. The owner asked for the whole portal to be checked for the same problem.

## Cause

Both fields were already `compact`, so this was not a density setting. Several separate causes produced fields of different heights:

- **The box grew with its row.** Vuetify lays out an input as a grid whose box row is `1fr`. In a grid or flex row that stretches its items, the box takes the row's full height. Next to a field with a hint, an error or a taller neighbour, the box itself got taller: 62px in the owner's row, 56px and 58px in the AI-errors and timesheet filters.
- **Per-field overrides.** 15 fields set `density="comfortable"` (48px), and file inputs had no shared default, so they were Vuetify's filled 56px box. 282 other fields repeated `density="compact"` or `variant="outlined"` by hand.
- **Date fields.** Chrome draws the date parts of a date, time or month input with their own padding, so those fields were 42px.
- **Buttons beside fields.** A default button is 36px against a 40px field. Several had a hand-tuned `mt-1` or `mt-2` to look centred.
- **A block body that is also a row.** The 1.108.1 stacked-field rule gives a field placed after a field a top margin inside a card body. Two card bodies were themselves grids of filters, so every filter after the first sat 16px lower. Stretching had hidden this until now.

## Fix (shared, not one-off patches)

- **One field default.** `packages/shared/src/ui/vuetify-theme.ts` gives text fields, text areas, selects, autocompletes, comboboxes and now file inputs the same `outlined`, `compact` default. No template sets a field's `density` or `variant` any more (311 attributes removed from 103 files).
- **`apps/portal/app/assets/main.css`.** It defines `--field-height: 40px` (a compact field) and adds three rules:
  - a field's box row is `auto`, so the box keeps its height in any row;
  - date and time parts have no extra padding;
  - a default-size button in a group of fields is `--field-height` tall. This applies to stacked groups too, so a save button right under its fields is 40px.
- **Small fixes.** The `mt-1` / `mt-2` nudges on buttons beside fields are gone (AI budget and runner minutes, project AI, holidays, secret fields, AI provider key, import-branch dialog). The AI-errors and team-timesheet filter grids sit inside their card body instead of being it.
- **1.108.1 spacing is unchanged.** `--field-gap`, the block-body rules and `test/fieldSpacing.test.ts` are as before, and that test still passes.

## Test

`apps/portal/test/fieldHeight.test.ts` checks that:

- every field kind has the shared `outlined` / `compact` default;
- no template sets a field's `density` or `variant`;
- `--field-height` equals Vuetify's compact control height;
- `main.css` has the box-row, date and button rules;
- no block body is itself a row or grid of fields;
- no default button beside a field carries an `mt-1` / `mt-2` / `my-1` / `my-2` nudge.

## How it was checked

I ran a local dev stack on the `seed-demo` data set (`yoda_demo`) and drove it with Playwright. A DOM audit visited 84 routes as the PM `somchai`: every page, every project tab and every System settings page. In each flex or grid row it compared field boxes (height, top, density, variant) with each other and with the buttons beside them.

- **Before, 1280px:** 18 routes had findings.
- **After, 1280px:** two routes remain, the request inbox and the project requests tab. Both are the same filter bar. Its two small toolbar buttons ("filters", "saved views") match the 28px filter chips beside them rather than the search field, which is deliberate.
- **After, 390px:** no findings.

Shots are element captures at 1280×800 (Thai), 1440×900 (English) and 390×844 (Thai). The small "1 warning" badge in some shots is the Nuxt dev overlay, not part of the portal.

## Fixed screens (before / after)

### Project → สมาชิกและการตั้งค่า → กฎการคัดแยกและป้าย (the owner's report)

The "always review" select was 62px, stretched to the height of the "most waiting" field with its hint. Both boxes are 40px now.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/triage-rules-1280-th.png" width="360"> | <img src="screenshots/field-height/after/triage-rules-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/triage-rules-1440-en.png" width="360"> | <img src="screenshots/field-height/after/triage-rules-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/triage-rules-390-th.png" width="360"> | <img src="screenshots/field-height/after/triage-rules-390-th.png" width="360"> |

### Timesheet → team (filters)

The date fields were 58px and 42px beside 42px pickers, and the pickers sat 16px lower (the card body's stacked-field margin inside a grid row). One 40px line now.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/timesheet-team-1280-th.png" width="360"> | <img src="screenshots/field-height/after/timesheet-team-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/timesheet-team-1440-en.png" width="360"> | <img src="screenshots/field-height/after/timesheet-team-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/timesheet-team-390-th.png" width="360"> | <img src="screenshots/field-height/after/timesheet-team-390-th.png" width="360"> |

### Admin → AI errors (filters)

The search field was 56px beside 40px selects, which sat 16px lower. Same causes as the timesheet filters.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/ai-errors-1280-th.png" width="360"> | <img src="screenshots/field-height/after/ai-errors-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/ai-errors-1440-en.png" width="360"> | <img src="screenshots/field-height/after/ai-errors-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/ai-errors-390-th.png" width="360"> | <img src="screenshots/field-height/after/ai-errors-390-th.png" width="360"> |

### System settings → working calendar → holidays (add row)

The date field was 42px beside 40px names, and the 36px add button was nudged with `mt-1`. All 40px on one line.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/holidays-1280-th.png" width="360"> | <img src="screenshots/field-height/after/holidays-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/holidays-1440-en.png" width="360"> | <img src="screenshots/field-height/after/holidays-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/holidays-390-th.png" width="360"> | <img src="screenshots/field-height/after/holidays-390-th.png" width="360"> |

### Admin → request triage → duplicate thresholds

The save button was 36px beside 40px fields.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/request-triage-1280-th.png" width="360"> | <img src="screenshots/field-height/after/request-triage-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/request-triage-1440-en.png" width="360"> | <img src="screenshots/field-height/after/request-triage-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/request-triage-390-th.png" width="360"> | <img src="screenshots/field-height/after/request-triage-390-th.png" width="360"> |

### System settings → AI → monthly budget

The save button was 36px and nudged 4px down. The runner-minutes card is the same.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/ai-budget-1280-th.png" width="360"> | <img src="screenshots/field-height/after/ai-budget-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/ai-budget-1440-en.png" width="360"> | <img src="screenshots/field-height/after/ai-budget-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/ai-budget-390-th.png" width="360"> | <img src="screenshots/field-height/after/ai-budget-390-th.png" width="360"> |

### System settings → AI → roles

The provider select and the model field were `comfortable` (48px), unlike every other field. They are the shared 40px now.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/ai-roles-1280-th.png" width="360"> | <img src="screenshots/field-height/after/ai-roles-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/ai-roles-1440-en.png" width="360"> | <img src="screenshots/field-height/after/ai-roles-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/ai-roles-390-th.png" width="360"> | <img src="screenshots/field-height/after/ai-roles-390-th.png" width="360"> |

### Project → repositories (link, import)

The link and import buttons were 36px beside 40px fields.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/project-repos-1280-th.png" width="360"> | <img src="screenshots/field-height/after/project-repos-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/project-repos-1440-en.png" width="360"> | <img src="screenshots/field-height/after/project-repos-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/project-repos-390-th.png" width="360"> | <img src="screenshots/field-height/after/project-repos-390-th.png" width="360"> |

### Project → AI (budget, deep model, runner minutes)

Three save buttons were 36px and nudged with `mt-1`.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/project-ai-1280-th.png" width="360"> | <img src="screenshots/field-height/after/project-ai-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/project-ai-1440-en.png" width="360"> | <img src="screenshots/field-height/after/project-ai-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/project-ai-390-th.png" width="360"> | <img src="screenshots/field-height/after/project-ai-390-th.png" width="360"> |

### System settings → channels (webhook address and copy)

The copy button was 36px beside its 40px field. The same copy row is on GitLab settings, Admin → GitLab and Yoda Tester.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/webhook-copy-1280-th.png" width="360"> | <img src="screenshots/field-height/after/webhook-copy-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/webhook-copy-1440-en.png" width="360"> | <img src="screenshots/field-height/after/webhook-copy-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/webhook-copy-390-th.png" width="360"> | <img src="screenshots/field-height/after/webhook-copy-390-th.png" width="360"> |

### Project → สมาชิกและการตั้งค่า → other names

The combobox was `comfortable` (48px).

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/project-aliases-1280-th.png" width="360"> | <img src="screenshots/field-height/after/project-aliases-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/project-aliases-1440-en.png" width="360"> | <img src="screenshots/field-height/after/project-aliases-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/project-aliases-390-th.png" width="360"> | <img src="screenshots/field-height/after/project-aliases-390-th.png" width="360"> |

### Project → bot

The bot's fields (name, greeting, LINE OA and Telegram keys) were `comfortable`.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/project-bot-1280-th.png" width="360"> | <img src="screenshots/field-height/after/project-bot-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/project-bot-1440-en.png" width="360"> | <img src="screenshots/field-height/after/project-bot-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/project-bot-390-th.png" width="360"> | <img src="screenshots/field-height/after/project-bot-390-th.png" width="360"> |

### Workflows → import from a file

The file field had no shared default, so it was Vuetify's grey filled 56px box between outlined 40px fields.

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-height/before/workflow-import-1280-th.png" width="360"> | <img src="screenshots/field-height/after/workflow-import-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-height/before/workflow-import-1440-en.png" width="360"> | <img src="screenshots/field-height/after/workflow-import-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-height/before/workflow-import-390-th.png" width="360"> | <img src="screenshots/field-height/after/workflow-import-390-th.png" width="360"> |

## Also changed, by the same defaults (not shot)

- **File inputs** are now outlined and compact, no longer filled: vault key import, infra import, staff CSV import, catalogue and cutover import, portfolio evidence, file templates, proxy HTTPS certificate and key, and the LDAP CA certificate.
- **Fields that were `comfortable`** are now the shared compact field: chat → rename, knowledge capture → edit, and the AI model picker with its model search.
- **Nudges removed** from buttons beside fields: secret fields (generate, cancel), the AI provider key's cancel, and import a branch → look.
