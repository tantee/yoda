<script setup lang="ts">
/** Verify / UAT view (proposal §4.7): each test case with pass / fail / skip, a note, and Yoda Tester evidence. */
const rows = [
  { id: 'TC-01', name: 'นัดวันที่ว่าง', r: 'pass', note: '', shots: 2 },
  { id: 'TC-02', name: 'วันที่เต็ม', r: 'pass', note: '', shots: 1 },
  { id: 'TC-03', name: 'นัดเกิน 30 วัน', r: 'pass', note: '', shots: 1 },
  { id: 'TC-04', name: 'แพทย์ปิดรับนัด', r: 'fail', note: 'ยังเห็นชื่อ นพ.ก. ในรายการ', shots: 2, defect: 'D-31' },
  { id: 'TC-05', name: 'ข้อความเตือน', r: 'pass', note: '', shots: 1 },
  { id: 'TC-06', name: 'ยกเลิกนัด', r: 'now', note: '', shots: 0 },
  { id: 'TC-07', name: 'ยกเลิกช้ากว่า 24 ชม.', r: '', note: '', shots: 0 },
]
</script>

<template>
  <div class="vf">
    <div class="vf-sum">
      <span class="vf-n vf-n--pass"><b>4</b> ผ่าน</span>
      <span class="vf-n vf-n--fail"><b>1</b> ไม่ผ่าน</span>
      <span class="vf-n"><b>4</b> ยังไม่ทดสอบ</span>
      <v-spacer />
      <span class="vf-tester"><img src="/tester-icon.png" alt="" width="18" height="18">Yoda Tester เชื่อมต่อแล้ว · กำลังบันทึก</span>
    </div>
    <ul class="vf-list">
      <li v-for="row in rows" :key="row.id" class="vf-row" :class="[`vf-row--${row.r || 'todo'}`]">
        <div class="vf-row__main">
          <span class="vf-id">{{ row.id }}</span>
          <span class="vf-name">{{ row.name }}</span>
          <div class="vf-btns" role="group" :aria-label="`ผล ${row.id}`">
            <button type="button" class="vf-btn" :class="{ 'vf-btn--pass': row.r === 'pass' }"><v-icon icon="mdi-check" size="16" aria-hidden="true" />ผ่าน</button>
            <button type="button" class="vf-btn" :class="{ 'vf-btn--fail': row.r === 'fail' }"><v-icon icon="mdi-close" size="16" aria-hidden="true" />ไม่ผ่าน</button>
            <button type="button" class="vf-btn">ข้าม</button>
          </div>
        </div>
        <div v-if="row.r === 'fail'" class="vf-detail">
          <span class="text-body-2">{{ row.note }}</span>
          <span class="vf-ev"><v-icon icon="mdi-image-multiple-outline" size="16" aria-hidden="true" />{{ row.shots }} ภาพ · คอนโซล 1</span>
          <a href="#" class="vf-defect"><v-icon icon="mdi-bug-outline" size="16" aria-hidden="true" />{{ row.defect }} แจ้งแล้ว</a>
        </div>
        <div v-else-if="row.r === 'now'" class="vf-detail vf-detail--now">
          <span class="text-body-2">ทำตามขั้นตอน: นัดของฉัน → ยกเลิก · คาดหวัง: สถานะ "ยกเลิก" และช่องว่างคืนสู่ตาราง</span>
          <div class="vf-shots"><span class="vf-shot" /><span class="vf-shot" /><span class="vf-shot vf-shot--rec"><v-icon icon="mdi-record-circle-outline" size="16" aria-hidden="true" /></span></div>
        </div>
        <div v-else-if="row.shots" class="vf-ev vf-ev--quiet"><v-icon icon="mdi-image-outline" size="14" aria-hidden="true" />หลักฐาน {{ row.shots }} ภาพ</div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.vf-sum { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
.vf-n { font-size: .8125rem; padding: 4px 10px; border-radius: 999px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.vf-n--pass { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.vf-n--fail { background: rgb(var(--v-theme-error-soft)); color: rgb(var(--v-theme-error)); }
.vf-tester { display: inline-flex; align-items: center; gap: 6px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.vf-list { list-style: none; margin: 0; padding: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.vf-row { padding: 10px 14px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-left: 4px solid transparent; }
.vf-row:first-child { border-top: 0; }
.vf-row--pass { border-left-color: rgb(var(--v-theme-success-dot)); }
.vf-row--fail { border-left-color: rgb(var(--v-theme-error-dot)); background: #FFF8F7; }
.vf-row--now { border-left-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.vf-row__main { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.vf-id { font-size: .75rem; font-weight: 600; font-variant-numeric: tabular-nums; color: rgb(var(--v-theme-neutral)); width: 44px; }
.vf-name { flex: 1 1 160px; font-weight: 500; font-size: .9375rem; }
.vf-btns { display: inline-flex; border: 1px solid rgb(var(--v-theme-border-strong)); border-radius: 6px; overflow: hidden; }
.vf-btn { display: inline-flex; align-items: center; gap: 2px; font: inherit; font-size: .8125rem; padding: 4px 10px; min-height: 32px; background: #fff; border: 0; border-left: 1px solid rgba(var(--v-border-color), .2); cursor: pointer; }
.vf-btn:first-child { border-left: 0; }
.vf-btn--pass { background: rgb(var(--v-theme-success)); color: #fff; }
.vf-btn--fail { background: rgb(var(--v-theme-error)); color: #fff; }
.vf-detail { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin: 6px 0 0 56px; }
.vf-detail--now { flex-direction: column; align-items: flex-start; }
.vf-ev { display: inline-flex; align-items: center; gap: 4px; font-size: .8125rem; color: rgb(var(--v-theme-primary)); }
.vf-ev--quiet { margin: 4px 0 0 56px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), .6); }
.vf-defect { display: inline-flex; align-items: center; gap: 4px; font-size: .8125rem; color: rgb(var(--v-theme-error)); }
.vf-shots { display: flex; gap: 6px; }
.vf-shot { width: 72px; height: 48px; border-radius: 4px; background: linear-gradient(180deg, #06C755 0 8px, #fff 8px) ; border: 1px solid rgba(var(--v-border-color), .25); }
.vf-shot--rec { display: inline-flex; align-items: center; justify-content: center; background: #fff; border-style: dashed; color: rgb(var(--v-theme-error)); }
@media (max-width: 700px) { .vf-detail, .vf-ev--quiet { margin-left: 0; } .vf-id { width: auto; } }
</style>
