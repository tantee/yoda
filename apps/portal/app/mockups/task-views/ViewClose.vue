<script setup lang="ts">
/** Close / acceptance view (proposal §4.10): the delivery in the requester's words, try it, accept, thank the team. */
const team = ['สมหญิง (BA)', 'ธนากร (DEV)', 'กมล (QC)', 'ประเสริฐ (PM)']
</script>

<template>
  <div class="cl">
    <section class="cl-hero">
      <v-icon icon="mdi-gift-outline" size="28" color="primary" aria-hidden="true" />
      <div>
        <div class="cl-hero__title">ผู้ป่วยนัดคลินิกอายุรกรรมผ่าน LINE ได้แล้ว</div>
        <div class="text-body-2 text-medium-emphasis">ใช้งานจริงตั้งแต่ 16 ธ.ค. · จากคำขอของคุณเมื่อ 18 พ.ย.</div>
      </div>
    </section>

    <h3 class="cl-h">ได้อะไรบ้าง</h3>
    <ul class="cl-got">
      <li><v-icon icon="mdi-check-circle" color="success" size="20" aria-hidden="true" /><span>ผู้ป่วยเลือกแพทย์ วัน และเวลาเองได้ ล่วงหน้าสูงสุด 30 วัน</span></li>
      <li><v-icon icon="mdi-check-circle" color="success" size="20" aria-hidden="true" /><span>เตือนก่อนวันนัด 1 วัน เวลา 09:00 ไม่มีข้อมูลโรคในข้อความ</span></li>
      <li><v-icon icon="mdi-check-circle" color="success" size="20" aria-hidden="true" /><span>ยกเลิกนัดเองได้ก่อน 24 ชม. คิวว่างกลับเข้าตาราง</span></li>
      <li><v-icon icon="mdi-minus-circle-outline" color="neutral" size="20" aria-hidden="true" /><span class="text-medium-emphasis">ยังไม่รวม: คลินิกอื่น และการชำระเงิน (ตามที่ตกลงไว้)</span></li>
    </ul>

    <div class="cl-try">
      <div class="cl-try__shot"><div class="cl-bar" /><div class="cl-line" /><div class="cl-line" /><div class="cl-btn" /></div>
      <div>
        <div class="font-weight-medium">ลองใช้งาน</div>
        <ol class="text-body-2">
          <li>เพิ่มเพื่อน LINE ของโรงพยาบาล</li>
          <li>กด "นัดหมาย" ที่เมนูด้านล่าง</li>
          <li>เลือกคลินิกอายุรกรรม</li>
        </ol>
        <a href="#" class="text-body-2">คู่มือสำหรับเคาน์เตอร์ (PDF)</a>
      </div>
    </div>

    <h3 class="cl-h">ขอบคุณทีม <span class="text-caption text-medium-emphasis">ไม่บังคับ · ทีมจะเห็นในหน้างานของตน</span></h3>
    <div class="cl-thanks">
      <button v-for="(p, i) in team" :key="p" type="button" class="cl-person" :class="{ 'cl-person--on': i < 3 }">
        <v-icon :icon="i < 3 ? 'mdi-hand-heart' : 'mdi-hand-heart-outline'" size="18" aria-hidden="true" />{{ p }}
      </button>
    </div>
    <v-text-field class="mt-2" placeholder="ข้อความถึงทีม (ไม่บังคับ)" model-value="เร็วกว่าที่คิดมาก พยาบาลเคาน์เตอร์ดีใจกันทั้งแผนก" />
  </div>
</template>

<style scoped>
.cl-hero { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border-radius: 8px; background: rgb(var(--v-theme-primary-soft)); }
.cl-hero__title { font-size: 1.125rem; font-weight: 600; }
.cl-h { font-size: .875rem; font-weight: 600; margin: 18px 0 8px; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.cl-got { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.cl-got li { display: flex; gap: 8px; align-items: flex-start; font-size: .9375rem; line-height: 1.5; }
.cl-try { display: flex; gap: 16px; align-items: flex-start; margin-top: 16px; padding: 12px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.cl-try ol { margin: 4px 0; padding-left: 1.2rem; line-height: 1.7; }
.cl-try__shot { flex: none; width: 72px; aspect-ratio: 9 / 16; border: 2px solid #0B2545; border-radius: 10px; padding: 5px; display: flex; flex-direction: column; gap: 4px; }
.cl-bar { height: 7px; border-radius: 3px; background: #06C755; }
.cl-line { height: 9px; border-radius: 2px; background: #EDF1F6; }
.cl-btn { margin-top: auto; height: 10px; border-radius: 3px; background: #1F5FBF; }
.cl-thanks { display: flex; flex-wrap: wrap; gap: 8px; }
.cl-person { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: .875rem; padding: 6px 12px; min-height: 40px; border-radius: 999px; border: 1px solid rgb(var(--v-theme-border-strong)); background: #fff; cursor: pointer; }
.cl-person--on { border-color: rgb(var(--v-theme-success-dot)); background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); font-weight: 500; }
</style>
