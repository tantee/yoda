# Stacked form fields keep a gap (1.108.1)

Owner report: in the add-teammate dialog (1.106.0) the outlined label "ส่วนที่ให้เขารับผิดชอบ (ไม่ใส่ก็ได้)" sat on the person field above it, and a browser suggestion ("10") floated over the dialog. The owner asked for every screen to be reviewed.

## Cause

- An outlined field's floating label rises about 10px above its box (Thai tone marks reach higher). The shared field default `hideDetails: 'auto'` hides the empty details row that Vuetify otherwise reserves under each field, so fields placed one under another touched, and the lower label covered the upper field. Many component grids also used `gap: 0 12px` (no row gap), which only worked while a details row was there. Phones were worse because those grids fold to one column.
- Vuetify gives each input a generated id and no `name`. Chrome keyed its form history on that id and offered entries typed into unrelated fields.

## Fix (shared, not one-off margins)

- `--field-gap: 16px` in `apps/portal/app/assets/main.css`. A block body (`.dialog-card__body`, `.v-card-text`, `.card-body`, `.ws-card__body`, tabs, panels, or any block marked `.field-stack`) puts it between fields placed one after another, including a row or grid of fields that follows a field. After a field that shows a hint, counter or error, the gap is 8px. Between text and a labelled field under it, the gap is 12px. A wrapping `d-flex flex-wrap` row of fields keeps the gap between its lines.
- Component grids and repeated rows that hold fields use `var(--field-gap)` as their row gap.
- Field defaults (`packages/shared/src/ui/vuetify-theme.ts`) set `autocomplete: 'off'`. Sign-in, password and one-time-code fields keep their own `autocomplete`.
- `apps/portal/test/fieldSpacing.test.ts` reads every template. It fails when two neighbouring fields have no gap from `main.css`, from their container's row gap (12px or more under a labelled field) or from their own margin.

## How it was checked

Local dev run on the `seed-demo` data set (`yoda_demo`), driven by Playwright at 1280×800 (Thai), 1440×900 (English) and 390×844 (Thai). A DOM audit flags fields stacked less than 8px apart, a floating label that crosses another field, a counter on a message, a clipped label, chips or buttons on each other, and pages that scroll sideways. The small "1 warning" badge in some shots is the Nuxt dev overlay, not part of the portal.

## Fixed screens (before / after)

### Task page → ชวนเพื่อนร่วมทีม (add a teammate), the owner's report

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/team-add-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/team-add-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/team-add-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/team-add-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/team-add-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/team-add-390-th.png" width="360"> |

### Calendar / meetings → นัดประชุม (meeting dialog)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/meeting-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/meeting-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/meeting-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/meeting-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/meeting-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/meeting-390-th.png" width="360"> |

### Calendar → หาเวลาว่าง (find a free time)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/free-time-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/free-time-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/free-time-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/free-time-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/free-time-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/free-time-390-th.png" width="360"> |

### Timesheet → เพิ่มรายการ (time entry)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/timesheet-entry-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/timesheet-entry-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/timesheet-entry-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/timesheet-entry-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/timesheet-entry-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/timesheet-entry-390-th.png" width="360"> |

### Infra → credential vault → นำเข้า (import a key)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/vault-import-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/vault-import-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/vault-import-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/vault-import-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/vault-import-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/vault-import-390-th.png" width="360"> |

### Infra → sources → เพิ่ม (add a source)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/source-add-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/source-add-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/source-add-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/source-add-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/source-add-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/source-add-390-th.png" width="360"> |

### Workflows → สร้างขั้นตอนงานใหม่ (new workflow)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/workflow-create-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-create-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/workflow-create-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-create-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/workflow-create-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-create-390-th.png" width="360"> |

### Workflow page (editor: name/when grid, step details)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/workflow-editor-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-editor-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/workflow-editor-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-editor-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/workflow-editor-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/workflow-editor-390-th.png" width="360"> |

### System settings → working calendar (phone)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/settings-calendar-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/settings-calendar-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/settings-calendar-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/settings-calendar-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/settings-calendar-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/settings-calendar-390-th.png" width="360"> |

### Runner queue search (label cut off)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/runner-queue-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/runner-queue-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/runner-queue-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/runner-queue-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/runner-queue-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/runner-queue-390-th.png" width="360"> |

### AI errors search (label cut off on phone)

| View | Before | After |
|---|---|---|
| 1280 th | <img src="screenshots/field-spacing/before/ai-errors-1280-th.png" width="360"> | <img src="screenshots/field-spacing/after/ai-errors-1280-th.png" width="360"> |
| 1440 en | <img src="screenshots/field-spacing/before/ai-errors-1440-en.png" width="360"> | <img src="screenshots/field-spacing/after/ai-errors-1440-en.png" width="360"> |
| 390 th | <img src="screenshots/field-spacing/before/ai-errors-390-th.png" width="360"> | <img src="screenshots/field-spacing/after/ai-errors-390-th.png" width="360"> |

## Checked, already fine

Dialogs, all three views, shots in `screenshots/field-spacing/after/`: Calendar → personal entry; Runners → add a runner; Project → new work item; Discussion → add to a meeting agenda. The crawl also opened these at 1280 Thai: assign or change a person (to-do, task, work item), new project, workspace add part, import a workflow, rename a chat, add or edit a runner, add a personal entry, new vault key, admin people edit, new AI preset. All passed the audit after the fix.

Pages, all three views (68 routes, 0 findings after the fix; before it, the workflow page, the runner queue, AI errors and the calendar settings on a phone had findings): `/todo`, `/todo/841fc46c-7ab0-4172-817b-11b2ac8a02f8`, `/todo/19ef057b-1a6d-4bd1-a852-840c25a04b1e`, `/requests`, `/discussions`, `/discussions/604a61e3-8825-4955-9b66-69fcf6c31fd7`, `/agendas`, `/agendas/2a6c2b25-21ee-4102-98cb-8bd085c08fcc`, `/projects`, `/projects/48a92504-a28f-495a-8dcf-3e0e7605031b`, `/projects/48a92504-a28f-495a-8dcf-3e0e7605031b/knowledge/d107ca53-3649-42e2-9e7b-e19d612e581f`, `/work-items/c0c86272-92fa-49a3-92db-f536a95976b5`, `/workspaces/9c5ca1d8-a3af-40fb-8813-9af7392f32bd`, `/workflows`, `/workflows/access-request`, `/workflows/report`, `/chat`, `/answers`, `/calendar`, `/directory`, `/progress`, `/status`, `/shared`, `/runners`, `/runner-queue`, `/tester`, `/timesheet`, `/timesheet/team`, `/infra`, `/infra/ops`, `/infra/sources`, `/infra/vault`, `/settings/notifications`, `/settings/browsers`, `/staff/me`, `/staff/team`, `/staff/catalogue`, `/staff/competency`, `/staff/cycles`, `/staff/exams`, `/staff/plans`, `/staff/portfolio`, `/staff/portfolios`, `/staff/reports`, `/staff/results`, `/staff/reviews`, `/staff/skills`, `/admin/people`, `/admin/ai`, `/admin/ai-errors`, `/admin/agent-baseline`, `/admin/browsers`, `/admin/settings`, `/extension/connect`, `/admin/settings/audit`, `/admin/settings/general`, `/admin/settings/network`, `/admin/settings/signin`, `/admin/settings/ai`, `/admin/settings/gitlab`, `/admin/settings/channels`, `/admin/settings/runners`, `/admin/settings/extension`, `/admin/settings/backups`, `/admin/settings/storage`, `/admin/settings/security`, `/admin/settings/calendar`, `/admin/settings/audit?category=general`.

The static test covers the other dialogs and forms (about 300 neighbouring field pairs in 108 files), including those that need data the demo does not have (setup wizard, recovery, staff assessment, infra assets and change policy, task view forms).
