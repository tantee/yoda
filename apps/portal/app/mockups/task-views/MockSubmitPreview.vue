<script setup lang="ts">
/**
 * Submit preview (proposal §7): the form becomes the task result the runners, the AI and the next tasks already
 * read: markdown text, the attachments, and the structured data beside them.
 */
const json = `{
  "view": "requirements",
  "version": 1,
  "stories": [
    { "id": "US-1", "role": "ผู้ป่วยที่ผูก LINE…",
      "want": "เลือกวัน ช่วงเวลา…",
      "ac": [ { "id": "AC-1.1", "text": "…" }, … ] },
    …
  ],
  "outOfScope": [ "การชำระเงินผ่าน LINE", … ],
  "openQuestions": []
}`
</script>

<template>
  <v-card class="sp" max-width="880">
    <div class="card-head">
      <h2>ตรวจก่อนส่ง</h2>
      <v-btn icon="mdi-close" size="small" variant="text" aria-label="ปิด" />
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-3">นี่คือสิ่งที่ขั้นถัดไป ผู้ขอ และ AI จะได้รับ แบบฟอร์มของคุณถูกเขียนเป็นข้อความให้อัตโนมัติ</p>
      <div class="sp-grid">
        <section class="sp-col">
          <h3><v-icon icon="mdi-text-long" size="16" aria-hidden="true" />ข้อความ (result.text)</h3>
          <div class="sp-md">
            <h4>US-1 นัดหมายเอง</h4>
            <p><b>ในฐานะ</b> ผู้ป่วยที่ผูก LINE กับ HN แล้ว <b>ฉันต้องการ</b> เลือกวัน ช่วงเวลา และแพทย์เอง <b>เพื่อ</b> ไม่ต้องโทรมาที่คลินิก</p>
            <ul><li>AC-1.1 เมื่อเลือกวันที่เต็ม ระบบเสนอวันว่างถัดไป 3 วัน</li><li>AC-1.2 นัดได้ 1 วันทำการถึง 30 วัน</li><li>AC-1.3 แพทย์ที่ปิดรับนัดไม่ปรากฏ</li></ul>
            <h4>US-2 เตือนก่อนวันนัด</h4>
            <p class="sp-fade">…</p>
            <h4>ไม่อยู่ในขอบเขต</h4>
            <ul><li>การชำระเงินผ่าน LINE</li><li>คลินิกอื่น (ระยะแรก)</li></ul>
          </div>
          <div class="sp-attach"><v-icon icon="mdi-paperclip" size="16" aria-hidden="true" />แนบ 1 ไฟล์ · flow-นัดหมาย.png (result.attachmentIds)</div>
        </section>
        <section class="sp-col">
          <h3><v-icon icon="mdi-code-json" size="16" aria-hidden="true" />ข้อมูลโครงสร้าง (result.data)</h3>
          <pre class="sp-json">{{ json }}</pre>
          <p class="text-caption text-medium-emphasis mt-2">ขั้น "ร่างกรณีทดสอบ" และ "ทดสอบระบบ" อ่านเกณฑ์ยอมรับจากส่วนนี้โดยตรง ระบบเดิมที่อ่านแต่ข้อความยังทำงานเหมือนเดิม</p>
        </section>
      </div>
    </div>
    <div class="sp-foot">
      <v-btn variant="text">กลับไปแก้</v-btn>
      <v-btn color="primary" prepend-icon="mdi-send">ส่งงาน</v-btn>
    </div>
  </v-card>
</template>

<style scoped>
.sp { margin: 0 auto; box-shadow: 0 8px 24px rgba(11, 37, 69, .12); }
.sp-grid { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); gap: 16px; }
.sp-col h3 { display: flex; align-items: center; gap: 6px; font-size: .8125rem; font-weight: 600; margin: 0 0 6px; }
.sp-md { padding: 10px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; font-size: .875rem; line-height: 1.6; }
.sp-md h4 { font-size: .875rem; font-weight: 600; margin: 8px 0 2px; }
.sp-md h4:first-child { margin-top: 0; }
.sp-md ul { margin: 0; padding-left: 1.1rem; }
.sp-md p { margin: 0; }
.sp-fade { color: rgba(var(--v-theme-on-surface), .5); }
.sp-attach { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); }
.sp-json { margin: 0; padding: 10px 12px; border-radius: 8px; background: #0B2545; color: #DCE6F5; font-family: 'IBM Plex Mono', ui-monospace, Menlo, monospace; font-size: .75rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.sp-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
@media (max-width: 800px) { .sp-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
