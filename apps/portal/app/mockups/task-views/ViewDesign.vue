<script setup lang="ts">
/** Design view (proposal §4.4): the design by section, screen mockups, a diagram, and a verdict per section. */
const sections = [
  { key: 'overview', name: 'ภาพรวม', state: 'ok' },
  { key: 'screens', name: 'หน้าจอ', state: 'ok' },
  { key: 'data', name: 'ข้อมูล', state: 'now' },
  { key: 'api', name: 'API และระบบที่เชื่อม', state: 'comment' },
  { key: 'risks', name: 'ความเสี่ยง', state: 'todo' },
]
const ICON: Record<string, string> = { ok: 'mdi-check-circle', comment: 'mdi-comment-text-outline', now: 'mdi-circle-slice-4', todo: 'mdi-circle-outline' }
const COLOR: Record<string, string | undefined> = { ok: 'success', comment: 'warning', now: 'primary', todo: undefined }
const screens = ['เลือกแพทย์', 'เลือกวันและเวลา', 'ยืนยันนัด', 'นัดของฉัน']
</script>

<template>
  <div class="ds">
    <nav class="ds-nav" aria-label="หัวข้อการออกแบบ">
      <a v-for="s in sections" :key="s.key" href="#" class="ds-nav__item" :class="{ 'ds-nav__item--now': s.state === 'now' }">
        <v-icon :icon="ICON[s.state]" :color="COLOR[s.state]" size="18" aria-hidden="true" />{{ s.name }}
      </a>
    </nav>

    <div class="ds-body">
      <section>
        <h3 class="ds-h">หน้าจอ <span class="ds-ai">ภาพจำลองโดย AI · 4 ภาพ</span></h3>
        <div class="ds-gallery">
          <figure v-for="(s, i) in screens" :key="s" class="ds-shot">
            <div class="ds-phone">
              <div class="ds-phone__bar" />
              <div class="ds-phone__title">{{ s }}</div>
              <template v-if="i === 1">
                <div class="ds-cal"><span v-for="d in 14" :key="d" :class="{ full: d % 5 === 0, on: d === 9 }" /></div>
                <div class="ds-slot" /><div class="ds-slot ds-slot--on" /><div class="ds-slot" />
              </template>
              <template v-else>
                <div class="ds-row" /><div class="ds-row" /><div class="ds-row ds-row--short" />
              </template>
              <div class="ds-phone__btn" />
            </div>
            <figcaption>{{ i + 1 }}. {{ s }}</figcaption>
          </figure>
          <button type="button" class="ds-add"><v-icon icon="mdi-image-plus-outline" size="22" aria-hidden="true" />แนบหรือให้ AI วาดเพิ่ม</button>
        </div>
      </section>

      <section>
        <h3 class="ds-h">ข้อมูล <span class="text-caption text-medium-emphasis">กำลังตรวจ</span></h3>
        <svg class="ds-diagram" viewBox="0 0 560 150" role="img" aria-label="แผนภาพข้อมูลการนัด">
          <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#465264" /></marker></defs>
          <g font-size="13" font-family="IBM Plex Sans Thai, sans-serif">
            <rect x="10" y="45" width="130" height="60" rx="8" fill="#E8F0FB" stroke="#1F5FBF" /><text x="75" y="72" text-anchor="middle" fill="#0B2545" font-weight="600">LINE OA</text><text x="75" y="91" text-anchor="middle" fill="#465264" font-size="11">ผู้ป่วย</text>
            <rect x="215" y="45" width="130" height="60" rx="8" fill="#fff" stroke="#0B2545" /><text x="280" y="72" text-anchor="middle" fill="#0B2545" font-weight="600">Booking API</text><text x="280" y="91" text-anchor="middle" fill="#465264" font-size="11">ใหม่</text>
            <rect x="420" y="10" width="130" height="50" rx="8" fill="#EDF1F6" stroke="#7A8699" /><text x="485" y="40" text-anchor="middle" fill="#0B2545">ตารางแพทย์ (เดิม)</text>
            <rect x="420" y="90" width="130" height="50" rx="8" fill="#EDF1F6" stroke="#7A8699" /><text x="485" y="120" text-anchor="middle" fill="#0B2545">นัดหมาย OPD (เดิม)</text>
            <line x1="140" y1="75" x2="213" y2="75" stroke="#465264" stroke-width="1.5" marker-end="url(#arr)" />
            <line x1="345" y1="65" x2="418" y2="40" stroke="#465264" stroke-width="1.5" marker-end="url(#arr)" />
            <line x1="345" y1="85" x2="418" y2="113" stroke="#465264" stroke-width="1.5" marker-end="url(#arr)" />
          </g>
        </svg>
        <div class="ds-verdict">
          <span class="text-body-2 font-weight-medium">หัวข้อนี้</span>
          <v-btn-toggle density="compact" variant="outlined" divided>
            <v-btn size="small" prepend-icon="mdi-check">ทำได้</v-btn>
            <v-btn size="small" prepend-icon="mdi-comment-text-outline">มีความเห็น</v-btn>
            <v-btn size="small" prepend-icon="mdi-close">ทำไม่ได้</v-btn>
          </v-btn-toggle>
        </div>
        <v-textarea label="ความเห็นต่อหัวข้อ ข้อมูล" rows="2" model-value="ตารางนัดเดิมไม่มีคอลัมน์ช่องทาง ต้องเพิ่ม channel เพื่อแยกนัดจาก LINE" />
      </section>
    </div>
  </div>
</template>

<style scoped>
.ds { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: 16px; }
.ds-nav { display: flex; flex-direction: column; gap: 2px; position: sticky; top: 72px; align-self: start; }
.ds-nav__item { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; font-size: .875rem; color: inherit; text-decoration: none; }
.ds-nav__item--now { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-weight: 600; }
.ds-body { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
.ds-h { font-size: .9375rem; font-weight: 600; margin: 0 0 8px; display: flex; align-items: center; gap: 8px; }
.ds-ai { font-size: .6875rem; font-weight: 600; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.ds-gallery { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
.ds-shot { margin: 0; }
.ds-shot figcaption { font-size: .75rem; text-align: center; margin-top: 4px; color: rgba(var(--v-theme-on-surface), .72); }
.ds-phone { aspect-ratio: 9 / 16; border: 2px solid #0B2545; border-radius: 12px; padding: 6px; display: flex; flex-direction: column; gap: 5px; background: #fff; }
.ds-phone__bar { height: 8px; border-radius: 4px; background: #06C755; }
.ds-phone__title { font-size: .625rem; font-weight: 600; }
.ds-row { height: 14px; border-radius: 3px; background: #EDF1F6; }
.ds-row--short { width: 60%; }
.ds-cal { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.ds-cal span { aspect-ratio: 1; border-radius: 2px; background: #E8F0FB; }
.ds-cal span.full { background: #C4CCD8; }
.ds-cal span.on { background: #1F5FBF; }
.ds-slot { height: 10px; border-radius: 3px; border: 1px solid #C4CCD8; }
.ds-slot--on { border-color: #1F5FBF; background: #E8F0FB; }
.ds-phone__btn { margin-top: auto; height: 14px; border-radius: 4px; background: #1F5FBF; }
.ds-add { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; font: inherit; font-size: .75rem; text-align: center; padding: 8px; aspect-ratio: 9 / 16; border: 1px dashed rgb(var(--v-theme-border-strong)); border-radius: 12px; background: rgb(var(--v-theme-surface-light)); color: rgb(var(--v-theme-primary)); cursor: pointer; }
.ds-diagram { width: 100%; height: auto; max-height: 170px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px; margin-bottom: 10px; }
.ds-verdict { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 10px; }
@media (max-width: 700px) {
  .ds { grid-template-columns: minmax(0, 1fr); }
  .ds-nav { position: static; flex-direction: row; overflow-x: auto; }
  .ds-nav__item { white-space: nowrap; }
  .ds-gallery { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
