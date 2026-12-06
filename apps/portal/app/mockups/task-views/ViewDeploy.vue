<script setup lang="ts">
/** Deploy / release view (proposal §4.9): the runbook as a timed checklist, with the links it needs. */
const steps = [
  { text: 'แจ้งคลินิกว่าเริ่มนำขึ้นระบบ', at: '20:02', done: true },
  { text: 'สำรองฐานข้อมูลนัดหมาย', at: '20:09', done: true },
  { text: 'merge !482 และ !486 เข้า main', at: '20:14', done: true },
  { text: 'รัน migration 0142_booking_channel', at: '', done: false, now: true },
  { text: 'deploy เวอร์ชัน 3.8.0 (pipeline production)', at: '', done: false },
  { text: 'ตรวจหลังขึ้นระบบ: นัดทดสอบ 1 รายการผ่าน LINE', at: '', done: false },
  { text: 'แจ้งคลินิกว่าเสร็จ', at: '', done: false },
]
</script>

<template>
  <div class="dp">
    <div class="dp-window">
      <v-icon icon="mdi-clock-check-outline" color="success" size="22" aria-hidden="true" />
      <div><b>อยู่ในช่วงเวลาที่อนุมัติ</b> <span class="text-medium-emphasis">20:00–22:00 · เหลือ 1 ชม. 40 นาที</span></div>
    </div>
    <ol class="dp-steps">
      <li v-for="(s, i) in steps" :key="s.text" :class="{ 'dp-done': s.done, 'dp-now': s.now }">
        <v-icon :icon="s.done ? 'mdi-checkbox-marked' : 'mdi-checkbox-blank-outline'" :color="s.done ? 'success' : s.now ? 'primary' : undefined" size="22" aria-hidden="true" />
        <span class="dp-n">{{ i + 1 }}</span>
        <span class="dp-text">{{ s.text }}</span>
        <span class="dp-at">{{ s.at }}</span>
        <v-btn v-if="s.now" size="small" color="primary" variant="tonal">ทำแล้ว</v-btn>
      </li>
    </ol>
    <h3 class="dp-h">ลิงก์</h3>
    <div class="dp-links">
      <a href="#"><v-icon icon="mdi-rocket-launch-outline" size="18" aria-hidden="true" />pipeline production #9921</a>
      <a href="#"><v-icon icon="mdi-text-box-check-outline" size="18" aria-hidden="true" />บันทึกการเปลี่ยนแปลง 3.8.0</a>
      <a href="#"><v-icon icon="mdi-backup-restore" size="18" aria-hidden="true" />แผนถอยกลับ</a>
      <a href="#"><v-icon icon="mdi-book-open-page-variant-outline" size="18" aria-hidden="true" />คู่มือนำขึ้นระบบ OPD</a>
    </div>
  </div>
</template>

<style scoped>
.dp-window { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 8px; background: rgb(var(--v-theme-success-soft)); margin-bottom: 12px; font-size: .9375rem; }
.dp-steps { list-style: none; margin: 0; padding: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.dp-steps li { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); font-size: .9375rem; }
.dp-steps li:first-child { border-top: 0; }
.dp-done .dp-text { color: rgba(var(--v-theme-on-surface), .6); text-decoration: line-through; }
.dp-now { background: rgb(var(--v-theme-primary-soft)); font-weight: 500; }
.dp-n { font-size: .75rem; color: rgb(var(--v-theme-neutral)); width: 14px; }
.dp-text { flex: 1; min-width: 0; }
.dp-at { font-size: .8125rem; font-variant-numeric: tabular-nums; color: rgb(var(--v-theme-success)); }
.dp-h { font-size: .875rem; font-weight: 600; margin: 16px 0 8px; }
.dp-links { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
.dp-links a { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; font-size: .875rem; text-decoration: none; color: rgb(var(--v-theme-primary)); }
</style>
