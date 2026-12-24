# Mock screens that look like the real product

Proposal, 2026-12-24, written against 1.117.33 (`db0fa3e5`). The owner approved the decisions in section 6 and phase 1 on the same day. **Phase 1 is built** (1.119.0; section 8 says what differs from the plan). Phase 3 is approved for later. Phases 2 to 4 are not built. Sections 1 to 3 describe Yoda before phase 1.

## สรุปสำหรับเจ้าของงาน

**ปัญหา:** หน้าจอจำลองทุกโครงการหน้าตาคล้ายกันหมด เพราะคำสั่งที่ส่งให้ AI กำหนดสไตล์ไว้ตายตัว (การ์ดขาว พื้นเทา ปุ่มสีน้ำเงิน) และ AI ต้องเขียนสีและขนาดเองใหม่ทุกครั้ง โดยไม่เคยเห็นระบบจริง

**ข้อเสนอ:** ให้ AI เขียนเฉพาะเนื้อหาและโครงของหน้า เช่น "ตรงนี้คือปุ่มหลัก" ส่วนสี ฟอนต์ ขนาด ความโค้ง เมนู และแถบหัว ให้ Yoda ใส่เองจาก DESIGN.md ที่ทีมยืนยันแล้ว หน้าตาจึงไม่ขึ้นกับว่า AI จำได้หรือไม่

**ทดลองแล้ว:** ใช้หน้า "เลื่อนนัด" หน้าเดียวกัน เทียบกับหน้าที่สร้างจากคอมโพเนนต์จริง (Vuetify)

| วันนี้ | เฟส 1 | คอมโพเนนต์จริง |
| --- | --- | --- |
| ![วันนี้](screenshots/mockup-realism/today.png) | ![เฟส 1](screenshots/mockup-realism/phase-1.png) | ![ของจริง](screenshots/mockup-realism/real-components.png) |

- ค่าหน้าตาของ 7 ชิ้นหลักตรงกับของจริง 68 จาก 77 ค่า วันนี้ตรง 34 จาก 77
- ลองใส่สีผิดลงไปในหน้า ระบบตัดทิ้ง และได้ภาพเหมือนเดิมทุกจุด
- ที่ยังไม่เหมือนคือไอคอนและระยะบางจุด ซึ่งเป็นงานเฟส 2
- ตอนทำเฟส 1 ให้โมเดลจริงร่างสองหน้าจากคำสั่งจริงแล้ว ทั้งสองหน้าไม่ใส่สีหรือฟอนต์เอง และได้หน้าตาตาม DESIGN.md (ดูข้อ 8)

**แผน**

1. **เฟส 1 (PR เดียว):** หน้าจอที่ร่างใหม่ใช้หน้าตาจาก DESIGN.md ที่ยืนยันแล้ว หน้าเดิมไม่เปลี่ยน
2. **เฟส 2:** ปุ่มเปลี่ยนหน้าเดิมเป็นหน้าตาล่าสุดโดยไม่ใช้ AI, ไอคอน, ฟอนต์ไทยที่ใช้บ่อย, ข้อมูลตัวอย่างที่สมจริง, โครงการที่มีหลายหน้าบ้าน (front end)
3. **เฟส 3:** runner ถ่ายแบบคอมโพเนนต์จริงจาก repo มาเก็บเป็นชุดให้ AI หยิบใช้ ได้ความเหมือนมากที่สุดเมื่อเทียบกับความเสี่ยง
4. **เฟส 4 (เฉพาะหน้าสำคัญ):** runner ประกอบหน้าจอใน repo จริงแล้วถ่ายภาพกลับมา

**ความปลอดภัย:** ข้อมูลผู้ป่วย รหัสผ่าน และภาพหน้าจอจากระบบที่ใช้งานจริงไม่ถูกส่งให้ AI หน้าจำลองยังอยู่ในกรอบปิดแบบเดิม

**เรื่องที่ตัดสินใจแล้ว (เจ้าของงานอนุมัติตามคำแนะนำในวงเล็บ เมื่อ 24 ธ.ค. 2569)**

1. DESIGN.md ที่ยังไม่ยืนยัน ใช้ได้ไหม (ไม่ใช้ แสดงหน้าตากลางและบอกว่ารอยืนยัน)
2. เมื่อ DESIGN.md เปลี่ยน หน้าเดิมเปลี่ยนเองไหม (ไม่เปลี่ยน มีปุ่มให้กด เอกสารที่ตกลงแล้วคงเดิมเสมอ)
3. ให้ Yoda บังคับสีและฟอนต์ หรือให้ AI แก้ได้ (บังคับ)
4. โครงการที่มีหลายหน้าบ้าน (เฟส 1 เลือกหน้าบ้านหลักหนึ่งตัว เฟส 2 เลือกรายหน้าจอ)
5. ใช้ภาพจากระบบจริงเป็นตัวอย่างให้ AI ไหม (ไม่ใช้ภาพจาก production เลย)
6. ให้งานดึง DESIGN.md เก็บขนาดคอมโพเนนต์และเมนูของระบบด้วยไหม (เก็บตั้งแต่ตอนนี้ เพราะเฟส 1 ต้องใช้)
7. ให้ runner รันโค้ดของ repo เพื่อถ่ายแบบคอมโพเนนต์ไหม (ให้ เฉพาะโครงการที่ PM เปิด และรันในกล่องปิด)

---

## 1. How mock screens work today

### 1.1 The path of a page

| Step | Where | What happens |
| --- | --- | --- |
| Screen in the model | `packages/shared/src/workspace.ts:196` | `WsScreen` holds a title, stories, states and the last hand-edited round. Nothing says which front end it belongs to or which existing page it resembles. |
| Page storage | `apps/core/src/db/schema.ts:3074` | `workspace_screens` keeps one row per round: `source` (`sketch`, `runner`, `hand`), sanitized `html`, `states`, `image_ids`. No record of a design system. |
| Sketch | `apps/core/src/workspace/screens.ts:700` | One `generateObject` call on the `deep` model, 16,000 output tokens at most. The model writes the whole page, CSS included. |
| Sanitize | `apps/core/src/workspace/mock.ts:45` and `sanitizeMockHtml` | An allow-list over a real HTML parse, in a worker thread with a time limit. |
| Render | `packages/shared/src/workspace-screens.ts:390` | `mockFrameDocument` writes the CSP, IBM Plex fonts, base CSS and the page as JSON data. Yoda's script rebuilds it element by element in an `<iframe sandbox="allow-scripts">`. |
| Hand edit | `apps/portal/app/utils/mockEditor.ts` | Structural edits on an inert copy. New blocks come from a palette with fixed styles. |
| SRS picture | `apps/portal/app/utils/documentScreen.ts` | The frame paints itself to a PNG when it is asked (`MOCK_SNAPSHOT`). |
| Hand-off | `screens.ts:455` | The next step gets each page's raw HTML, runner images and `screens.json`. The design AI also gets the raw HTML (`designScreensBrief`). |

A design workspace draws nothing itself: it shows the requirement's agreed screens, read only (`screensPart`).

### 1.2 API model and runner

| | Sketch (API model) | Polish (runner, `ui-mockup`) |
| --- | --- | --- |
| Sees | Screen, stories, criteria, rules, pins, last page, up to two knowledge excerpts | The same through `screens-brief.md`, plus the linked repositories, read only |
| Sees the real UI | No | Yes, by reading source. It never sees it rendered. |
| Writes | HTML and CSS from memory | HTML and CSS that imitates the components |
| Pictures | Browser snapshot | Playwright captures, no network (`apps/runner/src/mockup.ts:41`) |
| Limits | 20 calls a day per workspace | 45 minutes and $3 a run by default |

### 1.3 Why they look generic

1. **The prompt fixes the look.** `SKETCH_SYSTEM` (`screens.ts:601`) asks every project for "white cards on a light gray page, blue #1F5FBF primary, dark blue #0B2545 headers, 8 px radius".
2. **Project guidance is found by luck.** `screens.ts:727` runs one knowledge search for "UI guideline design style screens", takes two hits, keeps those whose title matches a word list and cuts each to 2,000 characters. The search does not require a confirmed entry. The fixed style line stays in the system prompt and competes with it.
3. **The model writes all the CSS, every time.** Two screens of one project are two independent guesses.
4. **The renderer knows nothing about the project.** `MOCK_BASE_CSS` (`workspace-screens.ts:377`) is the same everywhere, and a page's own CSS wins over it.
5. **There is no application around the page.** Nothing supplies the product's menu, header or breadcrumbs, so the model omits or invents them.
6. **The hand editor adds Yoda's blue.** `LOOK` (`mockEditor.ts:260`) hard-codes it, so a new button clashes even with a good runner page.
7. **Import damages runner pages, silently.** `cleanCss` removes every backslash and every `@font-face`. I ran it on typical library CSS: the icon rule `content:"\F02DC"` became the visible text `F02DC`, and `.md\:flex` became `.md:flex`, which no longer matches. `removed` was empty, so nobody is told. The runner preset tells the agent to copy "icon font names", which leads it into this.
8. **Fonts are fixed.** Only IBM Plex subsets can load. A product in Sarabun is shown in Plex.

Items 1 to 6 are fixed in phase 1, items 7 and 8 in phase 2.

## 2. How a mock follows DESIGN.md

**Principle:** the model decides *what* is on the page. Yoda's code decides *how it looks*.

### 2.1 Who owns what

| Part of DESIGN.md | In the prompt | Enforced by code |
| --- | --- | --- |
| Colours, type, radius, shadow, density | No | Yes. Parsed and compiled into a theme stylesheet that Yoda adds to the frame. |
| Component variants (button, field, table…) | Names and when to use each | Yes. A fixed set of `y-*` classes. |
| Application shell and menu | Only the menu names, so the model can say which is active | Yes. Core composes the shell around the page. |
| Layout patterns (list with filters, form, detail) | Yes, in short | Partly, through layout classes |
| Wording and formats (dates, buttons, empty states) | Yes | No |
| Component source, file paths | Runner only | No |

The prompt part is a digest built by code from the confirmed document, about 6,000 characters at most. The fixed style line leaves the system prompt. The model may not write `<style>` or a colour.

### 2.2 The renderer's four jobs

1. **Compile.** `compileLook(tokens)` in `packages/shared` parses the document's values and writes the CSS itself. It never copies a CSS string from the document.
2. **Compose.** Core puts the shell around the model's content when it saves the page. It is plain sanitized HTML, so the hand editor and pins work as they do now.
3. **Strip.** In kit mode, core drops the page's `<style>` blocks and keeps only layout properties in inline styles (display, grid, flex, gap, size, margin, padding, alignment).
4. **Apply.** `mockFrameDocument` writes the theme after `MOCK_BASE_CSS`, inside Yoda's own `<style>`.

The CSP, the sandbox, the allow-lists and Yoda's script do not change. No project code runs in the portal.

Runner pages keep their own CSS (**free mode**), because they imitate the real product more closely than the kit can. The runner gets the full DESIGN.md and the compiled CSS in `in/`.

### 2.3 Storing the look with the round

`workspace_screens` gets one nullable column, `look`:

```ts
{ mode: 'kit', entryId: string, version: number, app: string, kit: 1, css: string }
```

The compiled CSS (a few KB) is kept with the round. A round then never changes after it was made, even if the kit's CSS changes in a later Yoda release. Null means today's behaviour.

### 2.4 When the document changes

- **Existing rounds stay as they are.** Pins are points on a page and signed-off SRS pictures must not move.
- The screens tab says which DESIGN.md version a page uses and that a newer one exists.
- **Use the new look** (phase 2) makes a new round per screen with the same content and the new theme and shell. It needs no AI call.
- Agreed versions and handed-in documents keep their rounds, as `documentPages` and `pruneRounds` already ensure.
- A page in free mode has no kit classes, so it needs a new sketch or polish round. The button says so.

### 2.5 Which document applies

| Case | Behaviour |
| --- | --- |
| Confirmed, one front end | Used automatically |
| Several front ends | The project has one document with an entry per app. Phase 1 uses the app marked primary. With none marked, the sketch uses the neutral look and asks an editor to choose. Phase 2 adds a front end to each screen, defaulting to the primary. |
| No front end (API or batch) | Neutral kit, labelled "neutral look, not the product's" |
| Missing | Neutral kit, with a link to start the extraction |
| Not confirmed | Not used. A notice links to the confirmation. |
| Confirmed but partly empty | Each missing group uses the neutral value, and the notice names the groups |
| Marked "do not send to AI" | Not used: neutral look, and the reason (changed when built, section 8) |

### 2.6 What the typed token structure must contain

The extraction work has a draft of this structure, uncommitted when I read it on 2026-12-24 (`DesignSystem` in `packages/shared/src/design-system.ts`, on `tantee/knowledge-refresh`). It may still change. The mock renderer should use it, not add a second one.

| Needed by the renderer | In the draft | Gap |
| --- | --- | --- |
| Colours with a purpose | Yes: `colors[]` with `role`, `value`, `dark` | None. A missing role falls back to neutral. |
| Fonts and text sizes | Yes: `typography[]` | Names are free, so code cannot tell which entry is a heading |
| Radius, shadow, spacing | Yes, as named scales | A scale does not say which radius a **button** has |
| Library, icons, components, patterns | Yes, as names and prose | Enough for the prompt, not for the renderer |
| Several front ends | Yes: `apps[]`, up to five | Nothing marks the primary one |
| **Component sizes and variants** | No | **Needed** |
| **Shell and menu** | Only a prose pattern of kind `navigation` | **Needed** |
| Source and certainty | Yes: `source` and `guess` on each value | None |

**Ask:** add one optional group to `DesignApp`. It is additive, so documents without it stay valid. The notation is shorthand, not compilable TypeScript.

```ts
primary: boolean                                             // at most one app
kit: {
  text:    { h1, h2, h3, body, small: { size, weight, lineHeight } }
  button:  { height, radius, padX, size, weight, uppercase: boolean;
             primary, secondary: 'solid' | 'outline' | 'tonal' | 'text' }
  field:   { height, radius; variant: 'outlined' | 'filled' | 'underlined'; label: 'above' | 'floating' | 'left' }
  table:   { rowHeight, headBg, headText, headWeight; lines: 'rows' | 'grid' | 'none'; striped: boolean }
  card:    { radius, padding, border, shadow }
  alert:   { radius; variant: 'tonal' | 'solid' | 'outline' }
  choice, chip, tabs, dialog: { radius, height? }
  shell:   { kind: 'sidebar' | 'topbar' | 'both' | 'none'; navWidth, barHeight, itemRadius;
             navBg, navText, activeBg, activeText, barBg, barText;
             brand: string; menu: { label: string; icon: string | null }[] }
  content: { maxWidth; density: 'comfortable' | 'compact' }
}                                                            // every group optional, each with source and guess
```

Rules for the renderer:

- **Parse values again before use.** The draft's `DesignValue` blocks `;`, braces, tags, comments and `url(`. It still allows an unclosed `(` or quote, which can swallow the rules after it, and `var(--x)` or `calc()`, which mean nothing outside the project. `compileLook` therefore accepts only colours and lengths it can parse, converts them (`rem` to `px`), and uses the neutral value for the rest.
- **Say what fell back.** The screen names the groups that used neutral values, and values marked `guess`.
- `shell.brand` and `shell.menu` are text: length-limited, screened with `screenText`, escaped. The confirmer removes names that should not be shown.
- Colour pairs below 4.5:1 contrast are flagged to the confirmer, not silently changed.
- **`kit` matters more than extra colours.** Without it, phase 1 gets the right colours and font but guesses every size, and has no shell.

## 3. Ways to get closer to the real product

Gain is measured against phase 1. Effort: S is one PR, M is two or three, L is more. These are judgements, except where a number comes from the code.

| # | Way | Gain | Effort | Running cost | Risk | Needs from the project | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | **Tokens, kit and shell** | The base | S–M | Slightly more input, less output (no CSS) | Low | Confirmed DESIGN.md | **Phase 1** |
| B | **Icons, Thai fonts, look refresh** | Medium | S–M | None | Low; font licences | Nothing | **Phase 2** |
| C | **Realistic sample data** | Medium, most on tables | S | None | Low if generated by code | Field names from the model | **Phase 2** |
| D | **Component snapshots** (3.1) | High | M–L | One runner job per design version | Medium: runs repo code in the sandbox | A build that works without secrets; a web front end | **Phase 3** |
| E | **Storybook or stories** | High, as D's best source | M on top of D | As D | As D | Existing stories | **Phase 3, when present** |
| F | **Start from the closest existing page** | High on layout | M | More input per sketch | Medium: templates hold real names and business text | Repository; a page index | **Phase 3** |
| G | **Build it inside the real repo and capture** | Highest | L | Runner time: today's polish limit is 45 min and $3 | Highest: installs packages, runs repo code | Dev profile with `install`, `start`, `url`; mocked API | **Phase 4, chosen screens** |
| H | **Checks and one correction** | Medium | S by rules, M with vision | A correction is a second sketch call | Low by rules | Tokens | **Rules in phase 1–2** |
| I | **Live app screenshots as reference** | Medium | M | Image input | **Patient data in pixels** | A test site with made-up data | **Test sites only, later** |
| J | **Style probe** (3.2) | Medium | S–M | None | Low: takes numbers, no text or pixels | Someone who can open the app | **Phase 2–3** |
| K | **The library's own CSS in the frame** | Medium | M per library | None | Medium: large CSS, fragile markup | A supported library | **Skip**, D covers it |
| L | **Library JavaScript in the portal frame** | High | L | None | Breaks today's rule that only Yoda's script runs | A supported library | **Do not do** |
| M | **An outside design tool** | Low to medium | M | Subscription | Sends requirements to a third party | An account | **Do not do** |

### 3.1 Component snapshots (D, the best next step)

A runner renders the project's own components with made-up props in its sandbox and saves each as **static HTML with only the CSS it uses**: button variants, field, table, dialog, card, menu. A person confirms the gallery once per design version. The model then picks a component and fills its text slots.

- It is the real component's output, so spacing and icons are right without imitation.
- The result has no script, so the sandbox model does not change.
- It costs one run per design version instead of one per screen.
- The CSS must live with the look, not in the page. Vuetify's minified CSS alone is 496 KB, over the 400 KB page limit (`MOCK_HTML_MAX_BYTES`).
- Icons must be saved as inline SVG, and the CSS cleaner must handle escapes with a real CSS parser (reason 7 in 1.3).

### 3.2 Style probe (J)

A person opens the running app and Yoda's extension reads **computed styles only** of elements they pick: colours, sizes, radius. No text, picture or address is taken, so no patient data can travel. It can fill or verify tokens when the source is hard to read, or when the repository is not linked. The experiment took its tokens this way.

### 3.3 Building in the real repo (G)

`ui-mockup` runs today with `exec: false`, and the capture container sees only `mock/`. This way needs a new step: install, start with a mocked API, open the new page, then save the DOM and used CSS as a static page. It must run with no network after install, no `.env` values and no database. A project whose front end cannot start without its backend cannot use it. The result is an image and static HTML, so hand edits still work.

### 3.4 Checks (H)

- **By rules, free:** unknown `y-*` classes, removed colours, missing states, more than one primary action, low contrast. The result is shown on the screen.
- **One correction by AI:** only when a rule fails in a way code cannot fix. It counts against the 20 sketches a day, as the sample-data retry does now.
- **Visual comparison by AI:** not yet. The kit already enforces what it would find, and core has no browser to take the picture.

### 3.5 Sample data (C)

The model marks a cell with a kind (`hn`, `name`, `date`, `clinic`), and code fills it from fixed made-up lists: names such as "นายสมมติ ตัวอย่าง", masked HNs, `@example.com`, Thai dates. The same record keeps its values on every screen. It never reads a database, fixture or log.

One gap to close at the same time: `projectPeople` (`screens.ts:634`) always returns `phones: []`, so the check that a page does not show a team member's phone number can never fire.

## 4. Plan

### Phase 1: new sketches wear the project's look (one PR)

**In**

- `packages/shared`: `compileLook(tokens)`, the kit CSS (about 20 classes: heading, text, button, field, table, card, alert, chip, tabs, choice, layout), the digest builder and the neutral look.
- `apps/core`: resolve the confirmed document and its primary app; the new sketch prompt; compose the shell; strip to layout; the `look` column (one migration).
- `mockFrameDocument`: an optional theme after the base CSS.
- Every reader of a kit page's HTML gets the CSS too: `handoffScreenFiles`, `designScreensBrief`, and the runner's sketch input files. Without this the next step receives an unstyled page.
- A hand save copies the base round's `look`, and is stripped the same way. The palette uses kit classes on kit pages and `LOOK` on old ones.
- The screens tab says which design version the page uses, or why it is neutral.

**Out:** changing existing rounds, icons, new fonts, a front end per screen, any runner change beyond its input files.

**A detail to test:** use `px`, not `rem`, in the kit. The SRS snapshot draws the page inside an SVG, where the root font size differs from the page's.

**Done when**

- [x] The same page with two token sets gives two looks, with no AI call
- [x] A page with its own colours renders the same as one without
- [x] A hostile token value (`red;} body{…`) is refused
- [x] A round from before the release renders exactly as before
- [x] The frame, SRS picture, requester view and handed-off HTML show the same look
- [x] With no confirmed document, the page says it is neutral
- [ ] Ten real sketches by the configured model use only known classes, or the unknown ones are listed (two done so far, not through Yoda's gateway; section 8)

It depends on the design document being merged. If that ships without the `kit` group (2.6), phase 1 adds the group and the lines that ask the extraction for it. With fixture tokens the renderer half can start earlier.

If the PR grows too large, ship the shell second. Do not split off the hand-off change.

### Later phases

- **Phase 2:** use the new look without AI; icons by name as inline SVG; a small set of open-licence Thai fonts; sample data by code; a front end per screen; a CSS parser instead of `cleanCss`'s text replacement; rule checks on screen.
- **Phase 3:** component snapshots, from stories when the repository has them; the closest existing page as a structure outline (tags, components and layout, with text removed); the style probe if tokens prove hard to extract.
- **Phase 4:** build in the real repo, per screen, on request.

Stop after any phase if the result is good enough. Phase 3 should start only after two or three real projects have used phase 1.

## 5. Safety

| Rule | How |
| --- | --- |
| No credentials or patient data to the AI | The sketch gets only the digest of a confirmed document. Repository files, screenshots and databases are never inputs of a sketch. |
| No-AI projects, sensitive and restricted items | `aiBlocked` and `projectOk` stay in front of every call |
| Generated pages stay sandboxed | Same sandbox, CSP, allow-lists and single script |
| Untrusted tokens | Parsed values, compiled by code |
| Runner running repo code (phases 3–4) | Off by default; the checks' container; no network while rendering; `.env` files masked; made-up props only |
| Existing pages as input (phase 3) | Text and literals removed before the AI reads the outline |
| Screenshots of a live system | Never from production. Masking pixels is not reliable enough for patient data. |

## 6. Decisions

The owner approved decisions 1 to 6 on 2026-12-24 as recommended; 6 is for phase 3, later. Decisions 7 and 8 were approved with phase 1, which needs them. Decision 9 stays as recommended until someone asks for it.

| # | Decision | Approved answer | Why |
| --- | --- | --- | --- |
| 1 | May an unconfirmed DESIGN.md style a mock? | No. Neutral look and a link to confirm. | A requester would take a wrong look as a promise. |
| 2 | Do existing screens change when DESIGN.md does? | No. One button makes new rounds. | Pins and signed-off pictures stay valid. |
| 3 | May the model override colours and fonts? | No, in kit mode. | It is the reason the look holds. A special screen can use a runner page. |
| 4 | Several front ends in phase 1? | One primary; choose per screen in phase 2. | Keeps phase 1 to one PR. |
| 5 | Screenshots of the running system as reference? | Never production. Test sites with made-up data may be considered later. | Patient data in pixels cannot be screened reliably. |
| 6 | May a runner run repository code to snapshot components? | Yes, per project, turned on by a PM, in the sandbox. | Largest gain after phase 1, but it executes project code. |
| 7 | Show the product's real menu in the shell? | Yes, from the confirmed document. | It gives most of the "this is our system" feeling. |
| 8 | Should the extraction also collect component sizes and the menu (`kit`, 2.6)? | Yes, in the extraction work now. | Phase 1 needs it, and adding it later means extracting and confirming every project twice. |
| 9 | Is a department-wide default look wanted for projects with no front end? | Not now. Use the neutral look. | No one has asked for it yet. |

## 7. The experiment

**Question:** if Yoda's renderer applies the design system, does a page get close to the real product without relying on the model?

**Screen:** S-2 "เลื่อนนัด" from the portal's sample workspace, at 1280 × 720.

| Picture | How it was made |
| --- | --- |
| [Today](screenshots/mockup-realism/today.png) | The sample page committed in `apps/portal/app/mockups/workspace/sample.ts`, unchanged, through Yoda's sanitizer and frame |
| [Phase 1](screenshots/mockup-realism/phase-1.png) | The same words in kit classes, plus shell and theme, through the same sanitizer and frame |
| [Real components](screenshots/mockup-realism/real-components.png) | The same screen built with Vuetify 3.13.8 (public, MIT) and a made-up theme |
| [Other system](screenshots/mockup-realism/phase-1-other-system.png) | The phase 1 page with other tokens; only the tokens differ |

**Results**

- Eleven computed style properties on seven shared elements: today matches the real components on **34 of 77**, phase 1 on **68 of 77**. Including the shell, phase 1 matches 99 of 121.
- A page with `hotpink !important`, a yellow button label and a grey card, passed through the strip step, gave a **byte-identical PNG** to the clean page.
- Yoda's existing SRS snapshot message drew the phase 1 page correctly with no change.
- The remaining visible gaps are icons, menu item height and the alert's height.

**What it does not prove**

- I wrote the kit page and the kit. No model was called, so how well a model keeps to the contract is still open. That is why phase 1 has a ten-sketch check.
- "Today" is Yoda's hand-written sample of a sketch, not a live AI sketch.
- The tokens were measured from the reference, so 68 of 77 shows what the kit can reach with **correct** tokens, not how good extraction will be.
- One simple screen. Dense tables and long forms will be harder.
- The prototype used raw CSS strings for tokens and a text pattern for stripping. The real one must parse both.

The prototype is not in the repository.

## 8. Phase 1 as built

**Where:** `packages/shared/src/mock-look.ts` (reading values, the style sheet, the shell, the digest), `apps/core/src/workspace/look.ts` and `design-source.ts` (which document), `mock.ts` (what is stripped), `screens.ts` (prompt, storage, every reader), `LookNote.vue` (what the screen says).

**Different from the plan**

- The design AI (`designScreensBrief`) gets the page's markup and a note about the `y-*` classes, not the CSS. The classes say what each part is, and the style sheet would use up its reading budget.
- The hand-off file and the runner's input file carry the CSS; the text kept for AI reading does not.
- The page is always drawn in IBM Plex Sans Thai. When the product uses another font, the screen names it.
- The requester is told only when a page has the neutral look. The document, its version and its gaps are for staff.
- A menu label or brand that looks like a secret or a person's data is left out of the shell.
- A document marked "do not send to AI" gives no look. A finished page goes on to the design AI and to runners, and its menu and colours would go with it.

**A real model's sketches.** No AI provider is configured in this development setup, so the exact prompt (`SKETCH_SYSTEM` and `sketchPrompt`) went to Claude Opus 5.6 through the Claude Code command line, with no tools and made-up data. It is not Yoda's gateway, and only two screens.

| Screen | Desktop | Phone |
| --- | --- | --- |
| Move an appointment | ![](screenshots/mockup-realism/built-model-move.png) | ![](screenshots/mockup-realism/built-model-move-phone.png) |
| Today's queue | ![](screenshots/mockup-realism/built-model-queue.png) | ![](screenshots/mockup-realism/built-model-queue-phone.png) |

- Neither page brought a colour, font, border or shadow. Nothing had to be stripped, and inline styles were layout only.
- One class was unknown (`y-select`). It did no harm, because plain `select` elements have the look too.
- Next to the phase 1 picture in section 7, the shell, cards, buttons and choices are the same. The model chose fuller content than the hand-written page.
- It found faults the hand-written page had not: a red text button was invisible, cards ended in an empty gap, and tables were squeezed on a phone. All three are fixed.
- The queue is a nurse's screen under a patient portal's menu, and the model said so in its note. One primary app per project has this limit until phase 2.

**In the portal** (sample data): [from the document](screenshots/mockup-realism/built-look-th.png), [in English](screenshots/mockup-realism/built-look-en.png), [neutral, and why](screenshots/mockup-realism/built-neutral-th.png), [blocks added by hand](screenshots/mockup-realism/built-hand-edit.png).

**How the document reaches a sketch** (`designSource`, over `projectDesignSystem`)

| The project's document | New sketch |
| --- | --- |
| Confirmed, one app or one marked primary | Its look, header and menu; the AI gets the digest |
| None, waiting for a person, not readable, or several apps with none primary | Neutral look, and the reason |
| Marked "do not send to AI" | Neutral look, and the reason |
| A new version proposed | The confirmed one, until the new one is accepted |
| Changed after a sketch | Screens already made keep their look, also when edited by hand; the next sketch takes the new one |

The search for UI guidance skips the document, so the prompt has it once. A runner that polishes screens gets it as `in/DESIGN.md`.
