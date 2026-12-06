<script setup lang="ts">
/** Intake view (proposal §4.1): the secretary's summary as confirmable chips, the workflow AI chose, the gaps. */
const fields = [
  { label: 'ประเภทคำขอ', value: 'ขอฟีเจอร์ใหม่', ok: true },
  { label: 'ระบบ', value: 'ระบบนัดหมายผู้ป่วยนอก', ok: true },
  { label: 'ผู้ขอ', value: 'วรรณา · คลินิกอายุรกรรม', ok: true },
  { label: 'ความเร่งด่วน', value: 'ปกติ', ok: true },
  { label: 'ผู้ใช้', value: 'ผู้ป่วย · พยาบาลเคาน์เตอร์', ok: true },
  { label: 'อยากได้ภายใน', value: 'ไม่ระบุ', ok: false },
]
</script>

<template>
  <div class="in">
    <section class="in-summary">
      <div class="in-quote"><v-icon icon="mdi-format-quote-open" size="18" aria-hidden="true" />อยากให้ผู้ป่วยนัดผ่าน LINE ได้เอง เพราะโทรนัดไม่ติดวันละหลายร้อยสาย พยาบาลรับสายไม่ไหว</div>
      <div class="text-caption text-medium-emphasis mt-1">จากแชตกับเลขา · 18 พ.ย. 14:32 · <a href="#">ดูบทสนทนา</a></div>
    </section>

    <h3 class="in-h">ข้อมูลคำขอ <span class="text-caption text-medium-emphasis">กดเพื่อแก้ไข</span></h3>
    <div class="in-chips">
      <button v-for="f in fields" :key="f.label" type="button" class="in-chip" :class="{ 'in-chip--gap': !f.ok }">
        <span class="in-chip__label">{{ f.label }}</span>
        <span class="in-chip__value">{{ f.value }}</span>
        <v-icon :icon="f.ok ? 'mdi-check-circle' : 'mdi-help-circle-outline'" :color="f.ok ? 'success' : 'warning'" size="18" aria-hidden="true" />
      </button>
    </div>

    <h3 class="in-h">ขั้นตอนงาน</h3>
    <div class="in-flow">
      <div class="in-flow__main">
        <v-icon icon="mdi-sitemap-outline" size="22" color="primary" aria-hidden="true" />
        <div>
          <div class="font-weight-medium">งานพัฒนาฟีเจอร์ใหม่ <span class="in-ai">AI เลือก · มั่นใจสูง</span></div>
          <div class="text-body-2 text-medium-emphasis">7 ขั้น: รับเรื่อง → วิเคราะห์ → ออกแบบ → พัฒนา → ทดสอบ → ขึ้นระบบจริง → ปิดงาน</div>
          <div class="text-caption text-medium-emphasis mt-1">เหตุผล: เป็นความสามารถใหม่ที่ผู้ป่วยใช้ มีการเชื่อม LINE และต้องผ่านการทดสอบโดยผู้ใช้</div>
        </div>
      </div>
      <v-btn size="small" variant="outlined">เปลี่ยน</v-btn>
    </div>

    <h3 class="in-h">ข้อมูลที่ยังขาด</h3>
    <div class="in-gap">
      <v-checkbox :model-value="true" label="ขอวันที่อยากได้จากผู้ขอ (ไม่ระบุ)" hide-details />
      <v-checkbox :model-value="false" label="ถามว่ารวมคลินิกอื่นด้วยหรือไม่" hide-details />
      <div class="text-caption text-medium-emphasis">ข้อที่ติ๊กจะถูกส่งเป็นคำถามถึงผู้ขอพร้อมการรับเรื่อง</div>
    </div>

    <h3 class="in-h">ผู้รับผิดชอบขั้นถัดไป</h3>
    <div class="in-people">
      <v-select label="BA" :items="['สมหญิง ใจดี']" model-value="สมหญิง ใจดี" />
      <v-select label="กำหนดเสร็จเป้าหมาย" :items="['20 ธ.ค. 2569']" model-value="20 ธ.ค. 2569" />
    </div>
  </div>
</template>

<style scoped>
.in-summary { padding: 12px 14px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.in-quote { display: flex; gap: 8px; font-size: .9375rem; line-height: 1.6; }
.in-h { font-size: .875rem; font-weight: 600; margin: 18px 0 8px; display: flex; align-items: baseline; gap: 8px; }
.in-chips { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
.in-chip { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: auto auto; column-gap: 8px; align-items: center; text-align: left; font: inherit; padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: #fff; cursor: pointer; }
.in-chip .v-icon { grid-row: 1 / 3; grid-column: 2; }
.in-chip__label { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.in-chip__value { font-size: .9375rem; font-weight: 500; }
.in-chip--gap { border-style: dashed; border-color: rgb(var(--v-theme-warning-dot)); background: rgb(var(--v-theme-warning-soft)); }
.in-flow { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 12px 14px; border: 1px solid #C9DAF3; border-radius: 8px; background: rgb(var(--v-theme-primary-soft)); }
.in-flow__main { display: flex; gap: 10px; min-width: 0; }
.in-ai { font-size: .6875rem; font-weight: 600; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); margin-left: 4px; }
.in-gap { display: flex; flex-direction: column; gap: 2px; }
.in-people { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 700px) { .in-people { grid-template-columns: minmax(0, 1fr); } .in-flow { flex-direction: column; } }
</style>
