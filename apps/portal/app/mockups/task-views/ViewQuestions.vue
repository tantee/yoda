<script setup lang="ts">
/** Answer-questions view (proposal §4.3): one card per question, choices first, free text and "let the team decide". */
const questions = [
  { n: 1, q: 'ผู้ป่วยยืนยันตัวตนอย่างไรก่อนนัดได้', choices: ['ผูก LINE กับ HN (แบบเดิม)', 'ใส่เลขบัตรประชาชนทุกครั้ง'], picked: 0, why: '' },
  { n: 2, q: 'นัดล่วงหน้าได้นานสุดกี่วัน', choices: ['7 วัน', '14 วัน', '30 วัน', '60 วัน'], picked: 2, why: '' },
  { n: 3, q: 'ผู้ป่วยยกเลิกนัดเองได้หรือไม่', choices: ['ได้ ก่อน 24 ชม.', 'ได้ทุกเวลา', 'ไม่ได้ ต้องโทร'], picked: 0, why: '' },
  { n: 4, q: 'แพทย์ที่ไม่รับนัดออนไลน์ ควรทำอย่างไร', choices: ['ไม่แสดงชื่อแพทย์', 'แสดงแต่กดนัดไม่ได้', 'ให้ระบบเลือกแพทย์ให้'], picked: -1, why: 'บางท่านรับเฉพาะผู้ป่วยต่อเนื่อง ทีมจึงต้องรู้ว่าผู้ป่วยควรเห็นอะไร' },
]
</script>

<template>
  <div class="qa">
    <div class="qa-progress">
      <span class="text-body-2">ตอบแล้ว <b>3</b> จาก <b>5</b> ข้อ</span>
      <v-progress-linear :model-value="60" class="flex-grow-1" />
    </div>
    <article v-for="q in questions" :key="q.n" class="qa-card" :class="{ 'qa-card--now': q.picked < 0 }">
      <div class="qa-card__q"><span class="qa-n">{{ q.n }}</span>{{ q.q }}</div>
      <p v-if="q.why" class="qa-why"><v-icon icon="mdi-information-outline" size="14" aria-hidden="true" />ทำไมถามข้อนี้: {{ q.why }}</p>
      <div class="qa-choices">
        <button v-for="(c, i) in q.choices" :key="c" type="button" class="qa-choice" :class="{ 'qa-choice--on': i === q.picked }">
          <v-icon :icon="i === q.picked ? 'mdi-radiobox-marked' : 'mdi-radiobox-blank'" size="18" aria-hidden="true" />{{ c }}
        </button>
      </div>
      <div v-if="q.picked < 0" class="qa-more">
        <v-text-field placeholder="หรือพิมพ์คำตอบเอง…" hide-details />
        <v-btn size="small" variant="text" prepend-icon="mdi-account-group-outline">ไม่แน่ใจ ให้ทีมตัดสิน</v-btn>
      </div>
    </article>
    <article class="qa-card qa-card--later">
      <div class="qa-card__q"><span class="qa-n">5</span>ต้องการให้เตือนก่อนวันนัดเมื่อไร</div>
    </article>
  </div>
</template>

<style scoped>
.qa { display: flex; flex-direction: column; gap: 10px; }
.qa-progress { display: flex; align-items: center; gap: 12px; margin-bottom: 4px; }
.qa-card { padding: 12px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 10px; }
.qa-card--now { border-color: rgb(var(--v-theme-primary)); box-shadow: 0 0 0 1px rgb(var(--v-theme-primary)) inset; }
.qa-card--later { opacity: .6; }
.qa-card__q { display: flex; gap: 10px; align-items: flex-start; font-size: 1rem; font-weight: 500; line-height: 1.5; }
.qa-n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%; background: rgb(var(--v-theme-secondary)); color: #fff; font-size: .8125rem; font-weight: 600; }
.qa-why { display: flex; gap: 4px; align-items: flex-start; margin: 6px 0 0 36px; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); }
.qa-choices { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 0 36px; }
.qa-choice { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: .9375rem; padding: 8px 14px; min-height: 44px; border-radius: 8px; border: 1px solid rgb(var(--v-theme-border-strong)); background: #fff; cursor: pointer; }
.qa-choice--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-weight: 500; }
.qa-more { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0 0 36px; }
.qa-more .v-text-field { flex: 1 1 220px; }
@media (max-width: 700px) { .qa-choices, .qa-more, .qa-why { margin-left: 0; } .qa-choice { width: 100%; } }
</style>
