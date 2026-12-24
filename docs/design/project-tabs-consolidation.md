# Project page tabs: review and consolidation

2026-12-24. Reviewed at `origin/main` 13ed3240 (1.117.25). Approved the same day; phase 1 is built in 1.117.32,
with the board of 1.117.30 in งาน and the bulletin of 1.117.31 on top of ภาพรวม, and phase 2 in 1.117.37.

## สรุปสำหรับเจ้าของ

- ตอนนี้หน้าโครงการมี **16 แท็บ** สำหรับ PM/ผู้ดูแล และ 14 สำหรับสมาชิก บนโน้ตบุ๊กจอ 1440 เห็นราว 9 แท็บ ที่เหลือต้องเลื่อนหา รวมถึง **ความรู้** ที่ใช้บ่อย
- เสนอรวมเหลือ **7 แท็บ**: **ภาพรวม · งาน · คำขอ · แผนงาน · ความรู้ · โค้ดและระบบ · ตั้งค่า** งานประจำวันอยู่หน้า งานตั้งค่าอยู่ท้าย
- ของเดิมไม่หาย แค่ย้ายไปเป็นแท็บย่อย ลิงก์เก่า (`?tab=...`) และลิงก์ในการแจ้งเตือนใช้ได้เหมือนเดิม
- **ขอให้ตัดสินใจ 2 เรื่อง**: (1) ย้ายบอร์ดจาก "สถานะ" ไปเป็นมุมมองแรกของ "งาน" ไหม (แนะนำ: ย้าย) (2) ใช้ชื่อแท็บตามนี้ไหม

## 1. Findings

**The bar is too long.** Widths come from the real labels, fonts and Vuetify tab sizes, rendered in headless Chrome. The visible counts are calculated for an open side rail and scroll arrows; I did not run the portal itself.

| | Now, PM | Now, member | Proposed |
|---|---|---|---|
| Tabs | 16 | 14 | 7 |
| Bar width, Thai | 1,756 px | 1,541 px | 650 px |
| Bar width, English | 1,769 px | 1,551 px | 729 px |
| Fully visible at 1440 px, Thai | 9 | 9 | all |
| Fully visible at 1280 px, Thai | 8 | 8 | all |
| Fully visible on a 390 px phone, Thai | 2 | 2 | 3 (swipe, no arrows) |

**The order follows release history, not use.** New features were added as new tabs, so Knowledge is 12th, after URLs and infrastructure.

**Daily work and one-time setup are mixed.** About 6 tabs are living work, 4 are mostly setup, and the rest are reference or reports.

**The same subject is spread out:**

- *Work items* appear in three places: the board (in Status), the Work items table, and dates in Calendar.
- *AI and runner settings* are in four places: Members & settings (web lookup, language, runner commands, auto mode, code changes, knowledge refresh), AI budget, Project bot and Agent baseline.
- *"What this system is made of"* is four tabs: Repository, Relations, App URLs and Infrastructure.
- *Import into Yoda* is in two tabs: Repository (issue or branch to work item) and Requests (issues to requests).
- *AI cost* is in three: Status, AI budget and Time.

**Three problems to fix along the way** (found by reading the code, not reproduced in a browser):

1. **A link to another tab of the project you are already on does nothing.** `pages/projects/[id]/index.vue:29` reads `?tab=` once and never watches it. Clicking a "relation proposed" notification while on that project leaves you on the same tab. `RequestsTab` (`xp`) and `InboxView` (`request`) do the same.
2. **Some links open an empty page.** `?tab=time` or `baseline` for a member, and `calendar`, `streams`, `releases` or `relations` in the shared space, pass the check but have nothing to show.
3. **Old query values stick.** `overdue`, `xp`, `request`, `layout` and `entry` stay in the URL after you change tab.

### Tab audit

Frequency is my judgement from what each tab does. There is no usage data.

| Tab | Shows | Main user | Use | Seen by | Verdict |
|---|---|---|---|---|---|
| สถานะ Status | KPIs, health reasons, board, weekly summary, events, load, discussions | Everyone | Daily | All | Keep as landing page; board moves out |
| งาน Work items | Filterable table | Everyone | Daily | All | Keep; add board |
| คำขอ Requests | Inbox, incoming, outgoing, questions | PM; members file | Daily for PM | Those with inbox access | Keep top level |
| ปฏิทิน Calendar | Meetings, due dates, trains, releases | Everyone | Weekly | Not shared space | Plan |
| สายงาน Streams | Streams, leads, branch mode | PM, leads | Weekly; large projects | Not shared space | Plan |
| รุ่น Releases | Trains, releases, one branch setting | PM, OPS | Per release | Not shared space | Plan |
| สมาชิกและการตั้งค่า | Members and about 12 settings | PM | Setup | All read; PM edits | Settings, split in two |
| Repository | Repos, roles, dev profile, imports | PM, DEV | Setup | All read; PM edits | Code & systems |
| ความเชื่อมโยง Relations | Uses, used by, published surface | PM, DEV | Occasional | Not shared space | Code & systems |
| URL ของระบบ App URLs | Test environment, URL list | PM, QC | Setup | All read; PM edits | Code & systems |
| โครงสร้างพื้นฐาน Infra | Assets, drift, changes | DEV, OPS | Weekly for OPS | All read; PM/DEV edit | Code & systems |
| ความรู้ Knowledge | Wiki, search, review queue | Everyone | Daily | All | Keep top level |
| งบประมาณ AI | Budget, models, limits, coordinator, usage | Admin, PM | Setup, monthly check | All read; admin/PM edit | Settings |
| บอทโครงการ Bot | Bot setup and channels | PM | Setup | All read; PM edits | Settings (chat button stays in header) |
| เวลา Time | Hours, AI cost, runner minutes by month | PM | Monthly | PM, admin | Plan |
| ชุดตั้งค่าเอเจนต์ Baseline | Runner instructions, skills, memory | PM | Setup | PM, admin | Settings |

## 2. Recommendation: 7 tabs with sub-tabs

```
ภาพรวม   งาน 12   คำขอ 3   แผนงาน   ความรู้   โค้ดและระบบ   ตั้งค่า
                          └ ปฏิทิน | สายงาน | รุ่น (Release) | เวลา
```

| # | Thai | English | Sub-tabs | Badge |
|---|---|---|---|---|
| 1 | ภาพรวม | Overview | none | Bulletin posts to acknowledge |
| 2 | งาน | Work | บอร์ด Board · รายการ List | Active items |
| 3 | คำขอ | Requests | its own four views, as today | Open requests |
| 4 | แผนงาน | Plan | ปฏิทิน · สายงาน · รุ่น (Release) · เวลา | none |
| 5 | ความรู้ | Knowledge | its own sidebar, as today | none (today's total is not something to act on) |
| 6 | โค้ดและระบบ | Code & systems | Repository · URL ของระบบ · โครงสร้างพื้นฐาน · ความเชื่อมโยง | Repo count, on the sub-tab |
| 7 | ตั้งค่า | Settings | side menu: สมาชิก · ทั่วไป · AI และงบประมาณ · บอทโครงการ · ชุดตั้งค่าเอเจนต์ | none |

- **Default tab:** Overview, for every role.
- **Bulletin (1.117.31):** top of Overview, not a new tab.
- **Requests stays on top** because it is the PM's queue and already has four views. Inside Work it would be three levels deep.
- **Settings uses a side menu**, the pattern of System settings (`admin/settings/[page].vue`), which already becomes a chip row below 960 px. The agent baseline has its own tab row, so a horizontal row above it would be confusing.
- **Other sections** use one row of small segmented buttons, like the Requests views.
- **Header:** make "N คน" a link to Settings › Members, so members stay one click away.

### Where everything goes

The URL column is the key point: **every old `?tab=` value stays valid and stays the real address.** The section is worked out from the sub-tab, so no redirects are needed.

| Current tab | New location | URL `?tab=` | Test id |
|---|---|---|---|
| สถานะ | ภาพรวม | `status` | `tab-status` on the main tab |
| สถานะ › board | งาน › บอร์ด | `board` (new) | `tab-board` (new) |
| งาน | งาน › รายการ | `items` | `tab-items` on the sub-tab |
| คำขอ | คำขอ | `requests` (+ `xp`, `request`) | `tab-requests` on the main tab |
| ปฏิทิน | แผนงาน › ปฏิทิน | `calendar` | `tab-calendar` |
| สายงาน | แผนงาน › สายงาน | `streams` | `tab-streams` |
| รุ่น (Release) | แผนงาน › รุ่น | `releases` | `tab-releases` |
| เวลา | แผนงาน › เวลา | `time` | `tab-time` |
| ความรู้ | ความรู้ | `knowledge` (+ `entry`) | `tab-knowledge` on the main tab |
| Repository | โค้ดและระบบ › Repository | `repos` | `tab-repos` |
| URL ของระบบ | โค้ดและระบบ › URL ของระบบ | `appUrls` | `tab-app-urls` |
| โครงสร้างพื้นฐาน | โค้ดและระบบ › โครงสร้างพื้นฐาน | `infra` | `tab-infra` |
| ความเชื่อมโยง | โค้ดและระบบ › ความเชื่อมโยง | `relations` | `tab-relations` |
| สมาชิกและการตั้งค่า (members) | ตั้งค่า › สมาชิก | `overview` | `tab-overview` |
| สมาชิกและการตั้งค่า (settings) | ตั้งค่า › ทั่วไป | `general` (new) | `tab-general` (new) |
| งบประมาณ AI | ตั้งค่า › AI และงบประมาณ | `ai` | `tab-ai` |
| บอทโครงการ | ตั้งค่า › บอทโครงการ | `bot` | `tab-bot` |
| ชุดตั้งค่าเอเจนต์ | ตั้งค่า › ชุดตั้งค่าเอเจนต์ | `baseline` | `tab-baseline` |

Sections with sub-tabs get new ids: `section-work`, `section-plan`, `section-systems`, `section-settings`. Ids inside each tab do not change.

### Who sees what

Server permissions do not change.

| | Member | PM / admin | Shared space |
|---|---|---|---|
| Main tabs | 7 | 7 | 7 for PM/admin; members lose Plan, and Requests without inbox access |
| Plan | without เวลา | all | only เวลา, for PM/admin |
| Code & systems | all, read-only as today | all | without ความเชื่อมโยง |
| Settings | without baseline, read-only | all | same rule |

Rules: hide a section with no visible sub-tab; hide the sub-tab row when only one is left, and label the section with that sub-tab's name; send a link the person may not open to Overview, never to an empty page.

### Behaviour

- Clicking a section opens its last used sub-tab in this visit, else the first visible one.
- The page follows `?tab=` when it changes, and drops query values that belong to another tab.
- Changing tab adds a browser history entry, so Back returns to the previous tab.
- The overdue KPI on Overview still opens งาน › รายการ with the filter on.
- Phones: hide the scroll arrows (they take 104 px) and swipe.

## 3. Alternatives

| | A. 7 tabs (recommended) | B. 5 tabs | C. "เพิ่มเติม / More" menu |
|---|---|---|---|
| Idea | As above | Requests and Plan go inside Work | Keep 16; put the last 9 in a menu |
| Gain | Daily work one click away; clear groups | Shortest bar | Smallest change |
| Cost | Setup pages take one more click | Work gets 7 views, and Requests is three levels deep | Hides the clutter; overlaps remain and the menu keeps growing |

**Recommend A.** It fits a 1280 px laptop with room to spare. C is only worth it as a stopgap.

## 4. Implementation

**Phase 1: grouping (medium, portal only, no API or migration).**

- New `utils/projectTabs.ts`: sections, sub-tabs, visibility, fallback, query clean-up. Pure functions with unit tests.
- New `ProjectSubNav` component, and a settings side menu taken from System settings.
- `pages/projects/[id]/index.vue`: use both, watch the route, fix the three problems above.
- Move the board to Work. The page already loads its data.
- Split `MembersTab.vue` (595 lines) into Members and General.
- i18n: add section names in Thai and English; keep `projects.tabs.*` keys, because tests check some of them.

**Phase 2: tidy the contents (small to medium, separate PRs).**

Built in 1.117.37, in one PR. The language stayed in General: it is also what people read and the commit messages, not
only how the AI works. Restore stayed in the page header: it is the one action of an archived project.

- Move web lookup, language, knowledge refresh, runner commands, auto mode and code changes from General to AI และงบประมาณ.
- Move the release branch switch from Releases to General.
- Move Archive from the page header to the bottom of General.
- Put the import actions in one "นำเข้า" menu in Work and Requests, out of Repository.

**Risks**

| Risk | Note |
|---|---|
| Tests | No test in this repo uses a project `tab-*` id. `appUrls.test.ts:58` and `projects.test.ts:226` read the page's source, so keep `<ProjectAppUrlsTab` and the archive ids there, or update the tests. Any script outside the repo that clicks a moved tab should open `?tab=` instead. |
| Links | Links from core (notifications, calendar), portal pages and saved bookmarks keep working, because the values stay. |
| Text naming a tab | Sub-tab names stay, so most text is still right. Update `inbox.off` (triage now under ตั้งค่า › ทั่วไป) and the staff and admin guides, in both languages. |
| Unsaved input | Some settings forms save on a button. Today most tabs stay mounted once visited, but Bot and Baseline are rebuilt each time and lose unsaved text. Keep at least today's behaviour. |
| Fallback too early | The person's role is known only after the project loads. Decide "may not open" after that, or a PM's direct link to เวลา would land on Overview. |
| Work in progress | The board (1.117.30) and the bulletin (1.117.31) were merged first; phase 1 is built on both. |

## 5. Also worth fixing

Fixed: the first three (phase 1 renamed the AI tab and commented the code name; phase 2 the last *Repositories*). Open: the
repeated repo list.

- **Label mismatch:** the tab says งบประมาณ AI but messages and the guide say งบ AI; the English tab says Repository but a message says Repositories.
- **AI budget is the wrong name:** the tab also holds models, assistant limits and the coordinator.
- **Confusing code name:** `tab=overview` means Members, while the new first tab is called Overview. Keep the value for old links and add a comment.
- **Repeated repo list:** Overview shows the repositories again. Drop that card once Code & systems exists.
