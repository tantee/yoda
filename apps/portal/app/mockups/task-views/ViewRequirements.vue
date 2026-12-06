<script setup lang="ts">
/** Requirements view (proposal §4.2): user stories, each with its acceptance criteria; out of scope; open questions. */
const stories = [
  {
    id: 'US-1',
    role: 'ผู้ป่วยที่ผูก LINE กับ HN แล้ว',
    want: 'เลือกวัน ช่วงเวลา และแพทย์ที่ต้องการนัดเอง',
    so: 'ไม่ต้องโทรมาที่คลินิก',
    ac: [
      { id: 'AC-1.1', text: 'เมื่อเลือกวันที่เต็ม ระบบเสนอวันว่างถัดไป 3 วัน', ai: false },
      { id: 'AC-1.2', text: 'นัดได้ตั้งแต่ 1 วันทำการถึง 30 วันข้างหน้า', ai: true },
      { id: 'AC-1.3', text: 'แพทย์ที่ปิดรับนัดออนไลน์ไม่ปรากฏในรายการ', ai: false },
    ],
  },
  {
    id: 'US-2',
    role: 'ผู้ป่วยที่นัดแล้ว',
    want: 'ได้รับข้อความเตือนก่อนวันนัด 1 วัน',
    so: 'ไม่ลืมมาตามนัด',
    ac: [
      { id: 'AC-2.1', text: 'ส่งเตือนเวลา 09:00 ของวันก่อนนัด', ai: true },
      { id: 'AC-2.2', text: 'ข้อความไม่มีชื่อโรคหรือผลตรวจ', ai: false },
    ],
  },
  { id: 'US-3', role: 'ผู้ป่วยที่นัดแล้ว', want: 'ยกเลิกหรือเลื่อนนัดผ่าน LINE', so: 'คิวว่างไปให้คนอื่นได้', ac: [{ id: 'AC-3.1', text: 'ยกเลิกได้ก่อนวันนัดอย่างน้อย 24 ชม.', ai: true }] },
]
</script>

<template>
  <div class="rq">
    <div class="rq-bar">
      <span class="text-body-2"><b>3</b> เรื่อง · <b>6</b> เกณฑ์ยอมรับ</span>
      <div class="d-flex ga-2 flex-wrap">
        <v-btn size="small" variant="outlined" prepend-icon="mdi-plus">เพิ่มเรื่อง</v-btn>
        <v-btn size="small" variant="tonal" color="ai" prepend-icon="mdi-creation-outline">AI ช่วยร่างเกณฑ์ที่ขาด</v-btn>
      </div>
    </div>

    <article v-for="s in stories" :key="s.id" class="rq-story" :class="{ 'rq-story--warn': s.ac.length < 2 }">
      <header class="rq-story__head">
        <span class="rq-id">{{ s.id }}</span>
        <span v-if="s.ac.length < 2" class="rq-warn"><v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" />ต้องมีเกณฑ์อย่างน้อย 2 ข้อ</span>
        <v-spacer />
        <v-btn icon="mdi-drag" size="x-small" variant="text" aria-label="ย้าย" />
        <v-btn icon="mdi-dots-vertical" size="x-small" variant="text" aria-label="เพิ่มเติม" />
      </header>
      <div class="rq-story__parts">
        <label><span>ในฐานะ</span><v-text-field :model-value="s.role" hide-details /></label>
        <label><span>ฉันต้องการ</span><v-text-field :model-value="s.want" hide-details /></label>
        <label><span>เพื่อ</span><v-text-field :model-value="s.so" hide-details /></label>
      </div>
      <div class="rq-ac">
        <div class="rq-ac__title">เกณฑ์ยอมรับ</div>
        <div v-for="a in s.ac" :key="a.id" class="rq-ac__row">
          <span class="rq-ac__id">{{ a.id }}</span>
          <span class="rq-ac__text">{{ a.text }}</span>
          <span v-if="a.ai" class="rq-ai">AI ร่าง</span>
        </div>
        <div v-if="s.id === 'US-3'" class="rq-ac__row rq-ac__row--new">
          <span class="rq-ac__id">AC-3.2</span>
          <v-text-field placeholder="เมื่อ… ระบบต้อง…" hide-details />
        </div>
        <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-n2 mt-1">เพิ่มเกณฑ์</v-btn>
      </div>
    </article>

    <div class="rq-two">
      <section class="rq-box">
        <h3><v-icon icon="mdi-cancel" size="16" aria-hidden="true" />ไม่อยู่ในขอบเขต</h3>
        <ul><li>การชำระเงินผ่าน LINE</li><li>คลินิกอื่นนอกจากอายุรกรรม (ระยะแรก)</li></ul>
      </section>
      <section class="rq-box rq-box--q">
        <h3><v-icon icon="mdi-help-circle-outline" size="16" aria-hidden="true" />คำถามค้าง <span class="count-pill">1</span></h3>
        <ul><li>เลื่อนนัดนับเป็นการยกเลิกแล้วนัดใหม่หรือไม่ <a href="#">ถามผู้ขอ</a></li></ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.rq { display: flex; flex-direction: column; gap: 12px; }
.rq-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.rq-story { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 10px 14px 12px; }
.rq-story--warn { border-color: rgb(var(--v-theme-warning-dot)); box-shadow: 0 0 0 1px rgb(var(--v-theme-warning-dot)) inset; }
.rq-story__head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.rq-id { font-size: .75rem; font-weight: 600; padding: 2px 8px; border-radius: 4px; background: rgb(var(--v-theme-secondary)); color: #fff; font-variant-numeric: tabular-nums; }
.rq-warn { display: inline-flex; align-items: center; gap: 4px; font-size: .75rem; color: rgb(var(--v-theme-warning)); background: rgb(var(--v-theme-warning-soft)); padding: 2px 8px; border-radius: 999px; }
.rq-story__parts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
.rq-story__parts label { display: grid; grid-template-columns: 88px minmax(0, 1fr); align-items: center; gap: 8px; }
.rq-story__parts label > span { font-size: .8125rem; font-weight: 600; color: rgb(var(--v-theme-primary)); }
.rq-ac { margin-top: 10px; padding: 8px 12px; border-radius: 6px; background: rgb(var(--v-theme-surface-light)); }
.rq-ac__title { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), .72); margin-bottom: 4px; }
.rq-ac__row { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: .875rem; border-bottom: 1px dashed rgba(var(--v-border-color), .15); }
.rq-ac__row--new { border-bottom: 0; }
.rq-ac__id { flex: none; width: 52px; font-size: .75rem; font-weight: 600; color: rgb(var(--v-theme-neutral)); font-variant-numeric: tabular-nums; }
.rq-ac__text { flex: 1; min-width: 0; }
.rq-ai { flex: none; font-size: .6875rem; padding: 0 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.rq-two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.rq-box { padding: 10px 14px; border-radius: 8px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rq-box h3 { display: flex; align-items: center; gap: 6px; font-size: .875rem; font-weight: 600; margin: 0 0 4px; }
.rq-box ul { margin: 0; padding-left: 1.1rem; font-size: .875rem; line-height: 1.6; }
.rq-box--q { background: rgb(var(--v-theme-warning-soft)); border-color: transparent; }
@media (max-width: 700px) {
  .rq-two { grid-template-columns: minmax(0, 1fr); }
  .rq-story__parts label { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
