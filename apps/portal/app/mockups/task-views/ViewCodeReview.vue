<script setup lang="ts">
/** Code review view (proposal §4.6): the change in plain words per file, a checklist, comments that go to the AI. */
const files = [
  { path: 'src/booking/booking.service.ts', add: 214, del: 12, note: 'จองช่วงเวลา ตรวจวันเต็ม และเสนอวันว่างถัดไป', flag: 'บรรทัด 88 ล็อกมี HN ผู้ป่วย' },
  { path: 'src/line/reminder.job.ts', add: 96, del: 0, note: 'งานส่งข้อความเตือน 09:00 ทุกวัน', flag: '' },
  { path: 'src/booking/booking.controller.ts', add: 58, del: 4, note: 'API นัด ยกเลิก และรายการนัดของฉัน', flag: '' },
  { path: 'db/migrations/0142_booking_channel.sql', add: 18, del: 0, note: 'เพิ่มคอลัมน์ channel ในตารางนัด', flag: '' },
  { path: 'test/booking.service.test.ts', add: 180, del: 0, note: 'เทสต์ 14 ข้อ ครอบคลุม AC-1.1 ถึง AC-3.1', flag: '' },
]
</script>

<template>
  <div class="cr">
    <div class="cr-mr">
      <v-icon icon="mdi-source-merge" size="22" color="primary" aria-hidden="true" />
      <div class="flex-grow-1">
        <div class="font-weight-medium">!482 นัดหมายผ่าน LINE <a href="#" class="text-body-2">เปิดใน GitLab</a></div>
        <div class="text-body-2 text-medium-emphasis">5 ไฟล์ · <span class="text-success">+566</span> <span class="text-error">−16</span> · pipeline ผ่าน · เทสต์ 14/14</div>
      </div>
      <StatusChip kind="pipeline" value="success" label="pipeline ผ่าน" />
    </div>

    <h3 class="cr-h">เปลี่ยนอะไรบ้าง <span class="cr-ai">AI สรุป</span></h3>
    <ul class="cr-files">
      <li v-for="f in files" :key="f.path" :class="{ 'cr-files--flag': f.flag }">
        <div class="cr-files__top">
          <code>{{ f.path }}</code>
          <span class="cr-diff"><span class="text-success">+{{ f.add }}</span> <span class="text-error">−{{ f.del }}</span></span>
        </div>
        <div class="text-body-2">{{ f.note }}</div>
        <div v-if="f.flag" class="cr-flag"><v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" />AI สังเกต: {{ f.flag }}</div>
      </li>
    </ul>

    <h3 class="cr-h">ความเห็นที่จะส่งให้ AI แก้ <span class="count-pill">1</span></h3>
    <div class="cr-comment">
      <div class="cr-comment__where"><code>booking.service.ts:88</code></div>
      <v-textarea rows="2" model-value="ตัด HN ออกจากล็อก ใช้ booking id แทน และเพิ่มเทสต์ว่าล็อกไม่มี HN" hide-details />
    </div>
    <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-n2 mt-1">เพิ่มความเห็นที่ไฟล์</v-btn>
  </div>
</template>

<style scoped>
.cr-mr { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.cr-h { font-size: .875rem; font-weight: 600; margin: 16px 0 8px; display: flex; align-items: center; gap: 8px; }
.cr-ai { font-size: .6875rem; font-weight: 600; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.cr-files { list-style: none; margin: 0; padding: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.cr-files li { padding: 10px 14px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.cr-files li:first-child { border-top: 0; }
.cr-files--flag { background: rgb(var(--v-theme-warning-soft)); }
.cr-files__top { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.cr-files code, .cr-comment code { font-family: 'IBM Plex Mono', ui-monospace, Menlo, monospace; font-size: .8125rem; overflow-wrap: anywhere; }
.cr-diff { font-size: .8125rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.cr-flag { display: flex; align-items: center; gap: 4px; margin-top: 4px; font-size: .8125rem; color: rgb(var(--v-theme-warning)); font-weight: 500; }
.cr-comment { padding: 10px 12px; border-left: 3px solid rgb(var(--v-theme-ai-dot)); background: rgb(var(--v-theme-ai-soft)); border-radius: 0 8px 8px 0; }
.cr-comment__where { margin-bottom: 6px; }
</style>
