<script setup lang="ts">
/** The workflow editor's task panel (proposal §7.3): the task's view, its briefing and its checklist. */
const views = ['อัตโนมัติ (ข้อกำหนด)', 'ข้อความอย่างเดียว', 'รับเรื่อง', 'ข้อกำหนด (user stories)', 'ถาม-ตอบ', 'การออกแบบ', 'กรณีทดสอบ', 'ตรวจโค้ด', 'ทดสอบ / UAT', 'อนุมัติ', 'นำขึ้นระบบ', 'ส่งมอบ / ตรวจรับ']
</script>

<template>
  <div class="ed">
    <div class="ed-canvas">
      <div class="ed-step">
        <div class="ed-step__name">วิเคราะห์ความต้องการ</div>
        <div class="ed-task ed-task--ai">ร่างข้อกำหนด <span>AI</span></div>
        <div class="ed-task">ตอบคำถามเพิ่มเติม <span>ผู้ขอ</span></div>
        <div class="ed-task ed-task--sel">ทำข้อกำหนดให้ชัดเจน <span>BA</span></div>
        <div class="ed-task">ยืนยันขอบเขตงาน <span>ผู้ขอ</span></div>
      </div>
      <div class="ed-step ed-step--dim">
        <div class="ed-step__name">ออกแบบระบบ</div>
        <div class="ed-task">สำรวจระบบเดิม <span>AI</span></div>
        <div class="ed-task">ร่างการออกแบบ <span>AI</span></div>
      </div>
    </div>
    <v-card class="ed-panel">
      <div class="card-head"><h2>ทำข้อกำหนดให้ชัดเจน</h2><v-chip size="x-small">human · BA</v-chip></div>
      <div class="card-body">
        <div class="ed-tabs"><span>ทั่วไป</span><span class="ed-tabs--on">มุมมองงาน</span><span>ข้อมูลเข้า</span><span>SLA</span></div>
        <label class="setting-label">มุมมองงาน</label>
        <v-select :items="views" model-value="ข้อกำหนด (user stories)" />
        <p class="setting-meta">ช่องข้อความยังอยู่เสมอ ผู้ทำงานสลับไปใช้ได้ทุกเมื่อ</p>

        <label class="setting-label mt-4">บรีฟงาน</label>
        <v-switch :model-value="true" label="ให้ AI สรุปบรีฟจากข้อมูลงาน" />
        <p class="setting-meta">โครงการที่ตั้ง "ไม่ใช้ AI" หรือข้อมูลอ่อนไหว จะได้บรีฟแบบไม่ใช้ AI เสมอ</p>

        <label class="setting-label mt-4">เกณฑ์ตรวจรับ (เพิ่มจากของมุมมอง)</label>
        <div class="ed-checks">
          <div><v-icon icon="mdi-lock-outline" size="14" aria-hidden="true" />ทุกเรื่องมีเกณฑ์ยอมรับ 2 ข้อขึ้นไป <span>จากมุมมอง</span></div>
          <div><v-icon icon="mdi-lock-outline" size="14" aria-hidden="true" />ไม่มีคำถามค้าง <span>จากมุมมอง</span></div>
          <div><v-icon icon="mdi-drag" size="14" aria-hidden="true" />ใช้คำตอบของผู้ขอครบ</div>
        </div>
        <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-n2">เพิ่มข้อ</v-btn>

        <label class="setting-label mt-4">ตัวอย่างคำตอบที่ดี</label>
        <v-select :items="['แนวทางเขียน user story ของฝ่าย']" model-value="แนวทางเขียน user story ของฝ่าย" prepend-inner-icon="mdi-book-open-page-variant-outline" />
        <p class="setting-meta">จากคลังความรู้ของฝ่ายหรือโครงการ</p>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.ed { display: grid; grid-template-columns: minmax(0, 1fr) 400px; gap: 16px; align-items: start; }
.ed-canvas { display: flex; gap: 16px; padding: 16px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); overflow-x: auto; min-height: 520px; }
.ed-step { flex: 0 0 220px; display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 8px; background: #fff; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); align-self: flex-start; }
.ed-step--dim { opacity: .7; }
.ed-step__name { font-size: .8125rem; font-weight: 600; }
.ed-task { display: flex; justify-content: space-between; gap: 6px; font-size: .8125rem; padding: 8px 10px; border-radius: 6px; border: 1px solid rgba(var(--v-border-color), .2); }
.ed-task span { font-size: .6875rem; color: rgb(var(--v-theme-neutral)); }
.ed-task--ai { background: rgb(var(--v-theme-ai-soft)); }
.ed-task--sel { border: 2px solid rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); font-weight: 500; }
.ed-tabs { display: flex; gap: 16px; margin: -4px 0 14px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); font-size: .875rem; }
.ed-tabs span { padding: 6px 0; }
.ed-tabs--on { color: rgb(var(--v-theme-primary)); font-weight: 600; border-bottom: 2px solid rgb(var(--v-theme-primary)); }
.ed-checks { display: flex; flex-direction: column; gap: 4px; font-size: .8125rem; }
.ed-checks div { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 6px; background: rgb(var(--v-theme-surface-light)); }
.ed-checks span { margin-left: auto; font-size: .6875rem; color: rgb(var(--v-theme-neutral)); }
@media (max-width: 1023px) { .ed { grid-template-columns: minmax(0, 1fr); } .ed-canvas { min-height: 0; } }
</style>
