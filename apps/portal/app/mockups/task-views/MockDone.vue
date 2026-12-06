<script setup lang="ts">
/** A finished task (proposal §6): the reviewer's "ทำได้ดี", what was good, a learning tip, the next task. */
</script>

<template>
  <div class="dn">
    <header class="mb-4">
      <div class="d-flex flex-wrap align-center ga-2 mb-1">
        <StatusChip kind="task" value="accepted" label="เสร็จแล้ว" />
        <span class="text-body-2 text-medium-emphasis">ส่งเมื่อ 10 ธ.ค. 11:05 · ใช้เวลา 1 วัน 2 ชม. (เร็วกว่ากำหนด)</span>
      </div>
      <h1 class="text-h5 ma-0">ทำข้อกำหนดให้ชัดเจน</h1>
    </header>

    <div class="dn-grid">
      <div>
        <v-card class="mb-4 dn-kudos">
          <div class="card-body">
            <div class="dn-kudos__top">
              <v-avatar color="secondary" size="40">ปร</v-avatar>
              <div>
                <div class="font-weight-medium">ประเสริฐ (PM) ให้ "ทำได้ดี"</div>
                <div class="text-caption text-medium-emphasis">เมื่อยืนยันขอบเขต · 10 ธ.ค. 15:20</div>
              </div>
              <v-spacer />
              <v-icon icon="mdi-hand-clap" color="success" size="28" aria-hidden="true" />
            </div>
            <blockquote class="dn-quote">เกณฑ์ยอมรับชัดมาก QC เอาไปเขียนกรณีทดสอบได้เลยไม่ต้องถามกลับ ส่วน "ไม่อยู่ในขอบเขต" ช่วยให้ผู้ขอไม่เข้าใจผิด</blockquote>
            <div class="dn-tags">
              <span class="dn-tag"><v-icon icon="mdi-check" size="14" aria-hidden="true" />เกณฑ์ทดสอบได้</span>
              <span class="dn-tag"><v-icon icon="mdi-check" size="14" aria-hidden="true" />ขอบเขตชัด</span>
              <span class="dn-tag"><v-icon icon="mdi-check" size="14" aria-hidden="true" />ใช้คำตอบผู้ขอครบ</span>
            </div>
          </div>
        </v-card>

        <v-card class="mb-4">
          <div class="card-head"><h2 class="d-flex align-center ga-2"><v-icon icon="mdi-school-outline" size="20" aria-hidden="true" />เรียนรู้ต่อ</h2></div>
          <div class="card-body">
            <p class="text-body-2 mb-2">QC เพิ่มกรณี "ยกเลิกช้ากว่า 24 ชม." เอง เพราะเกณฑ์ AC-3.2 ยังไม่ระบุว่าเกิดอะไรขึ้นเมื่อเลยเวลา ครั้งหน้าลองเขียนทั้งกรณีปกติและกรณีเลยเงื่อนไข</p>
            <a href="#" class="text-body-2 d-inline-flex align-center ga-1"><v-icon icon="mdi-book-open-page-variant-outline" size="16" aria-hidden="true" />แนวทาง: เขียนเกณฑ์ยอมรับให้ครอบคลุมขอบเขต (5 นาที)</a>
          </div>
        </v-card>
      </div>

      <div>
        <v-card class="mb-4">
          <div class="card-head"><h2>งานถัดไปของคุณ</h2></div>
          <div class="card-body dn-next">
            <div class="font-weight-medium">ทำข้อกำหนดให้ชัดเจน</div>
            <div class="text-body-2 text-medium-emphasis">ขอรายงานยอดผู้ป่วยรายเดือน · ภายใน 15 ธ.ค.</div>
            <v-btn color="primary" class="mt-3" append-icon="mdi-arrow-right">เริ่มงานถัดไป</v-btn>
          </div>
        </v-card>
        <v-card>
          <div class="card-head"><h2>เดือนนี้</h2><span class="text-caption text-medium-emphasis">เห็นเฉพาะคุณ</span></div>
          <div class="card-body dn-stats">
            <div><b>7</b><span>งานเสร็จ</span></div>
            <div><b>6</b><span>ผ่านครั้งแรก</span></div>
            <div><b>3</b><span>ทำได้ดี</span></div>
          </div>
          <div class="dn-optional">
            <v-icon icon="mdi-medal-outline" size="18" aria-hidden="true" />
            <span>เหรียญและสถิติต่อเนื่อง <b>ปิดอยู่</b> · ผู้ดูแลเปิดได้ใน "ตั้งค่า &gt; การแสดงผล"</span>
          </div>
        </v-card>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dn-grid { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; }
.dn-kudos { border-top: 3px solid rgb(var(--v-theme-success-dot)) !important; }
.dn-kudos__top { display: flex; align-items: center; gap: 12px; }
.dn-quote { margin: 12px 0; padding: 10px 14px; border-left: 3px solid rgb(var(--v-theme-success-dot)); background: rgb(var(--v-theme-success-soft)); border-radius: 0 6px 6px 0; font-size: .9375rem; line-height: 1.6; }
.dn-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.dn-tag { display: inline-flex; align-items: center; gap: 4px; font-size: .75rem; padding: 2px 8px; border-radius: 999px; background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.dn-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; text-align: center; }
.dn-stats > div { display: flex; flex-direction: column; }
.dn-stats b { font-size: 1.375rem; font-variant-numeric: tabular-nums; }
.dn-stats span { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.dn-optional { display: flex; gap: 8px; align-items: flex-start; padding: 10px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
@media (max-width: 1023px) { .dn-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
