<script setup lang="ts">
/** Test cases view (proposal §4.5): a table editor, each case linked to the acceptance criteria it covers. */
const cases = [
  { id: 'TC-01', name: 'นัดวันที่ว่าง', steps: 'เลือกแพทย์ → เลือกวันว่าง → ยืนยัน', expect: 'ได้เลขนัด และข้อความยืนยันใน LINE', pri: 'สูง', ac: 'AC-1.1', ai: true },
  { id: 'TC-02', name: 'วันที่เต็ม', steps: 'เลือกวันที่เต็ม', expect: 'แสดง "วันนี้เต็ม" และวันว่างถัดไป 3 วัน', pri: 'สูง', ac: 'AC-1.1', ai: true },
  { id: 'TC-03', name: 'นัดเกิน 30 วัน', steps: 'เลื่อนปฏิทินไปวันที่ 31', expect: 'เลือกวันไม่ได้ พร้อมเหตุผล', pri: 'กลาง', ac: 'AC-1.2', ai: true },
  { id: 'TC-04', name: 'แพทย์ปิดรับนัด', steps: 'ค้นชื่อแพทย์ที่ปิดรับนัด', expect: 'ไม่พบในรายการ', pri: 'กลาง', ac: 'AC-1.3', ai: false },
  { id: 'TC-05', name: 'ข้อความเตือน', steps: 'ตั้งนัดพรุ่งนี้ → รอ 09:00', expect: 'ได้ข้อความเตือน ไม่มีชื่อโรค', pri: 'สูง', ac: 'AC-2.1, 2.2', ai: true },
  { id: 'TC-06', name: 'ยกเลิกนัด', steps: 'นัดของฉัน → ยกเลิก', expect: 'สถานะ "ยกเลิก" และช่องว่างคืนสู่ตาราง', pri: 'สูง', ac: 'AC-3.1', ai: true },
]
const PRI: Record<string, string> = { สูง: 'error', กลาง: 'warning', ต่ำ: 'neutral' }
</script>

<template>
  <div class="tc">
    <div class="tc-cover">
      <div class="tc-cover__label">ครอบคลุมเกณฑ์ยอมรับ</div>
      <div class="tc-cover__acs">
        <span v-for="a in ['1.1', '1.2', '1.3', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2']" :key="a" class="tc-ac" :class="{ 'tc-ac--miss': a === '3.2' }">AC-{{ a }}</span>
      </div>
      <span class="text-body-2"><b>8</b>/9 · ขาด AC-3.2</span>
    </div>
    <div class="tc-table-wrap">
      <table class="tc-table">
        <thead>
          <tr><th>รหัส</th><th>กรณีทดสอบ</th><th>ขั้นตอน</th><th>ผลที่คาดหวัง</th><th>ความสำคัญ</th><th>เกณฑ์</th></tr>
        </thead>
        <tbody>
          <tr v-for="c in cases" :key="c.id">
            <td class="tc-id">{{ c.id }}<span v-if="c.ai" class="tc-aimark" title="AI ร่าง">AI</span></td>
            <td class="font-weight-medium">{{ c.name }}</td>
            <td>{{ c.steps }}</td>
            <td>{{ c.expect }}</td>
            <td><v-chip :color="PRI[c.pri]" size="x-small">{{ c.pri }}</v-chip></td>
            <td class="tc-acref">{{ c.ac }}</td>
          </tr>
          <tr class="tc-new">
            <td class="tc-id">TC-07</td>
            <td><v-text-field model-value="ยกเลิกช้ากว่า 24 ชม." hide-details /></td>
            <td><v-text-field placeholder="ขั้นตอน" hide-details /></td>
            <td><v-text-field placeholder="ผลที่คาดหวัง" hide-details /></td>
            <td><v-select :items="['สูง', 'กลาง', 'ต่ำ']" model-value="สูง" hide-details /></td>
            <td><v-select :items="['AC-3.2']" model-value="AC-3.2" hide-details /></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="d-flex flex-wrap ga-2">
      <v-btn size="small" variant="outlined" prepend-icon="mdi-plus">เพิ่มกรณี</v-btn>
      <v-btn size="small" variant="tonal" color="ai" prepend-icon="mdi-creation-outline">AI ร่างกรณีให้เกณฑ์ที่ขาด</v-btn>
      <v-btn size="small" variant="text" prepend-icon="mdi-file-delimited-outline">นำเข้า CSV</v-btn>
    </div>
  </div>
</template>

<style scoped>
.tc { display: flex; flex-direction: column; gap: 12px; }
.tc-cover { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.tc-cover__label { font-size: .8125rem; font-weight: 600; }
.tc-cover__acs { display: flex; flex-wrap: wrap; gap: 4px; flex: 1; }
.tc-ac { font-size: .6875rem; font-weight: 600; padding: 2px 6px; border-radius: 4px; background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.tc-ac--miss { background: rgb(var(--v-theme-warning-soft)); color: rgb(var(--v-theme-warning)); outline: 1px dashed rgb(var(--v-theme-warning-dot)); }
.tc-table-wrap { overflow-x: auto; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.tc-table { width: 100%; min-width: 760px; border-collapse: collapse; font-size: .8125rem; }
.tc-table th { text-align: left; font-weight: 600; font-size: .75rem; padding: 8px 10px; background: rgb(var(--v-theme-surface-light)); color: rgba(var(--v-theme-on-surface), .8); white-space: nowrap; }
.tc-table td { padding: 8px 10px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); vertical-align: top; line-height: 1.5; }
.tc-id { white-space: nowrap; font-weight: 600; font-variant-numeric: tabular-nums; }
.tc-aimark { margin-left: 4px; font-size: .625rem; padding: 0 4px; border-radius: 3px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); vertical-align: middle; }
.tc-acref { white-space: nowrap; color: rgb(var(--v-theme-primary)); }
.tc-new td { background: rgb(var(--v-theme-primary-soft)); vertical-align: middle; }
</style>
