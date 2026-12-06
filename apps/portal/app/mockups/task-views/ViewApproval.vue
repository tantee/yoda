<script setup lang="ts">
/** Approval view (proposal §4.8): what is being approved, the evidence, the risks, and one decision with a reason. */
const risks = [
  { level: 'กลาง', color: 'warning', text: 'ผู้ป่วยจำนวนมากนัดพร้อมกันเช้าวันจันทร์ อาจช้า', fix: 'มี cache ตารางแพทย์ 5 นาที และทดสอบโหลด 200 คน/นาทีแล้ว' },
  { level: 'ต่ำ', color: 'neutral', text: 'D-31 แพทย์ปิดรับนัดยังแสดงชื่อ (ระดับรอง)', fix: 'แก้แล้วใน !486 รอขึ้นพร้อมกัน' },
]
</script>

<template>
  <div class="ap">
    <section class="ap-what">
      <div class="ap-what__label">คุณกำลังอนุมัติ</div>
      <div class="ap-what__title">นำ "นัดหมายผ่าน LINE" ขึ้นระบบจริง</div>
      <div class="text-body-2 text-medium-emphasis">MR !482 และ !486 · ช่วงเวลา 13 ธ.ค. 20:00–22:00 · ผู้ทำ ธนากร</div>
    </section>

    <div class="ap-evidence">
      <div class="ap-ev"><v-icon icon="mdi-check-circle" color="success" size="22" aria-hidden="true" /><div><b>9/9</b><span>กรณีทดสอบผ่าน</span></div></div>
      <div class="ap-ev"><v-icon icon="mdi-account-check-outline" color="success" size="22" aria-hidden="true" /><div><b>ผ่าน</b><span>ผู้ใช้ทดสอบ (UAT)</span></div></div>
      <div class="ap-ev"><v-icon icon="mdi-bug-check-outline" color="success" size="22" aria-hidden="true" /><div><b>0</b><span>ข้อบกพร่องที่ขวาง</span></div></div>
      <div class="ap-ev"><v-icon icon="mdi-backup-restore" color="primary" size="22" aria-hidden="true" /><div><b>15 นาที</b><span>แผนถอยกลับ</span></div></div>
    </div>

    <h3 class="ap-h">ความเสี่ยง <span class="ap-ai">AI รวบรวม ตรวจโดย QC</span></h3>
    <ul class="ap-risks">
      <li v-for="r in risks" :key="r.text">
        <v-chip :color="r.color" size="x-small">{{ r.level }}</v-chip>
        <div><div class="text-body-2 font-weight-medium">{{ r.text }}</div><div class="text-body-2 text-medium-emphasis">รับมือ: {{ r.fix }}</div></div>
      </li>
    </ul>

    <h3 class="ap-h">ถ้าไม่อนุมัติ เพราะ</h3>
    <div class="ap-reasons">
      <button v-for="r in ['ผลทดสอบยังไม่พอ', 'ความเสี่ยงสูงเกินไป', 'ช่วงเวลาไม่เหมาะ', 'อื่น ๆ']" :key="r" type="button" class="ap-reason">{{ r }}</button>
    </div>
  </div>
</template>

<style scoped>
.ap-what { padding: 14px 16px; border-radius: 8px; background: rgb(var(--v-theme-secondary)); color: #fff; }
.ap-what__label { font-size: .75rem; opacity: .8; }
.ap-what__title { font-size: 1.125rem; font-weight: 600; margin: 2px 0; }
.ap-what .text-medium-emphasis { color: #C3D0E2 !important; opacity: 1; }
.ap-evidence { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
.ap-ev { display: flex; gap: 8px; align-items: center; padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.ap-ev > div { display: flex; flex-direction: column; }
.ap-ev b { font-size: 1rem; font-variant-numeric: tabular-nums; }
.ap-ev span { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.ap-h { font-size: .875rem; font-weight: 600; margin: 18px 0 8px; display: flex; align-items: center; gap: 8px; }
.ap-ai { font-size: .6875rem; font-weight: 600; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.ap-risks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.ap-risks li { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.ap-reasons { display: flex; flex-wrap: wrap; gap: 6px; }
.ap-reason { font: inherit; font-size: .8125rem; padding: 6px 12px; border-radius: 999px; border: 1px solid rgb(var(--v-theme-border-strong)); background: #fff; cursor: pointer; }
@media (max-width: 900px) { .ap-evidence { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
