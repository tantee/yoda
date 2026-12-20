<script setup lang="ts">
import { useDisplay } from 'vuetify'
import MockShell from '../task-views/MockShell.vue'
import { DIGEST, ITEM, LOG, PHASES, type PhaseCard } from './data'

/**
 * Phase coordinator screenshots (docs/design/phase-coordinator-proposal.md): ผู้ประสานงาน AI on a work item with
 * phases, with sample data. Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/coordinator/<view>, where the
 * view is `panel` (the coordinator panel on the work item), `question` (one question with choices), `review` (the
 * independent review of a phase), `merge` (the proposed merge and release order), `digest` (the daily digest),
 * `settings` (the project's coordinator settings) or `paused` (the panel after a person paused it).
 */
const route = useRoute()
const { width } = useDisplay()
const mobile = computed(() => width.value < 1024)
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'panel'))
const paused = computed(() => view.value === 'paused')

const crumbs = computed(() =>
  view.value === 'settings'
    ? [{ label: 'โครงการ', to: '#' }, { label: ITEM.project, to: '#' }, { label: 'ตั้งค่า AI' }]
    : [{ label: 'งาน', to: '#' }, { label: ITEM.project, to: '#' }, { label: `${ITEM.key} ${ITEM.title}` }],
)
useHead({ title: () => `ผู้ประสานงาน AI (${view.value}) · mockup` })

const stateColor: Record<PhaseCard['state'], string> = { done: 'success', running: 'primary', stalled: 'error', review: 'info', waiting: 'grey' }
const stateIcon: Record<PhaseCard['state'], string> = { done: 'mdi-check-circle', running: 'mdi-progress-wrench', stalled: 'mdi-alert-circle', review: 'mdi-shield-search', waiting: 'mdi-timer-sand' }
const checkIcon = { passed: 'mdi-check', failed: 'mdi-close', running: 'mdi-dots-horizontal' } as const
const checkColor = { passed: 'success', failed: 'error', running: 'info' } as const
const kindLabel = { auto: 'ทำเอง', proposed: 'เสนอ', person: 'คน', watch: 'เฝ้าดู' } as const

// The timeline: hours from 08:00 to 18:00 today, a bar per phase.
const bars = [
  { n: 1, from: 0, to: 18, color: 'success', label: 'เฟส 1 · รวมแล้ว' },
  { n: 2, from: 10, to: 30, color: 'primary', label: 'เฟส 2 · 60%' },
  { n: 3, from: 14, to: 27, color: 'error', label: 'เฟส 3 · หยุด' },
  { n: 4, from: 30, to: 40, color: 'grey', label: 'เฟส 4 · รอ' },
]
const now = 27
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="view === 'settings' ? '/projects' : '/work-items'">
    <!-- ======================= Settings ======================= -->
    <div v-if="view === 'settings'" class="page">
      <PageHeader title="ผู้ประสานงาน AI">
        <template #context>{{ ITEM.project }} · ตั้งค่า AI</template>
        <template #meta>ใช้กับงานที่แบ่งเป็นเฟส · ค่าของโครงการต้องไม่เกินค่าของฝ่าย</template>
      </PageHeader>
      <v-card class="pa-4 mb-4">
        <div class="row-between">
          <div>
            <div class="text-subtitle-1 font-weight-medium">เปิดผู้ประสานงานสำหรับงานที่มีเฟส</div>
            <div class="text-body-2 text-medium-emphasis">ทำงานบน server ของ Yoda · ใช้ runner เฉพาะงานที่ต้องอ่านโค้ด (ตรวจอิสระ, แก้ conflict)</div>
          </div>
          <v-switch :model-value="true" color="primary" hide-details inset />
        </div>
      </v-card>
      <v-card class="pa-4 mb-4">
        <div class="text-subtitle-1 font-weight-medium mb-1">สิ่งที่ผู้ประสานงานทำได้</div>
        <div class="text-body-2 text-medium-emphasis mb-3">โครงการนี้: <b>เสนอ</b> (propose) · ประตูอนุมัติเดิมยังอยู่ทุกข้อ ไม่มีอะไรรวมหรือออกรุ่นข้ามประตู</div>
        <v-table density="comfortable" class="settings-table">
          <thead><tr><th>การกระทำ</th><th>ตั้งไว้</th><th>ขีดจำกัด</th></tr></thead>
          <tbody>
            <tr><td>เฝ้าดู · บันทึก · สรุปรายวัน</td><td><v-chip size="small" color="success" variant="tonal">ทำเอง</v-chip></td><td>—</td></tr>
            <tr><td>เตือน · ลองใหม่หลังเครือข่ายหลุด</td><td><v-chip size="small" color="success" variant="tonal">ทำเอง</v-chip></td><td>2 ครั้ง / เฟส / วัน</td></tr>
            <tr><td>ส่งให้ AI แก้ (pipeline ล้ม, ผลตรวจอิสระ)</td><td><v-chip size="small" color="success" variant="tonal">ทำเอง</v-chip></td><td>3 รอบ / เฟส</td></tr>
            <tr><td>ย้ายเฟสไป runner อื่น</td><td><v-chip size="small" color="success" variant="tonal">ทำเอง</v-chip></td><td>หลังพักไว้ 1 ชม.</td></tr>
            <tr><td>แบ่ง / เพิ่ม / ยกเลิกเฟส (วางแผนใหม่)</td><td><v-chip size="small" color="warning" variant="tonal">เสนอ</v-chip></td><td>2 ครั้ง / งาน</td></tr>
            <tr><td>ส่งกลับไปขั้นก่อนหน้า</td><td><v-chip size="small" color="warning" variant="tonal">เสนอ</v-chip></td><td>ตามกติกา D14</td></tr>
            <tr><td>ลำดับการรวม · อัปเดตจาก main</td><td><v-chip size="small" color="warning" variant="tonal">เสนอ</v-chip></td><td>—</td></tr>
            <tr><td>รวม MR · ออกรุ่น</td><td><v-chip size="small" variant="tonal">คนเท่านั้น</v-chip></td><td>ประตูเดิม (1.45)</td></tr>
          </tbody>
        </v-table>
      </v-card>
      <div class="grid2">
        <v-card class="pa-4 field-stack">
          <div class="text-subtitle-1 font-weight-medium mb-3">งบต่องาน</div>
          <v-text-field label="AI สูงสุดต่องาน (USD)" model-value="15" density="comfortable" suffix="USD" class="mb-2" />
          <v-text-field label="เวลา runner สูงสุดต่องาน" model-value="600" density="comfortable" suffix="นาที" class="mb-2" />
          <div class="text-body-2 text-medium-emphasis">ถึง 80% แจ้ง PM · ถึง 100% ผู้ประสานงานหยุดเอง เหลือแค่เฝ้าดู</div>
        </v-card>
        <v-card class="pa-4 field-stack">
          <div class="text-subtitle-1 font-weight-medium mb-3">ผู้ตรวจอิสระ</div>
          <v-select label="โมเดลผู้ตรวจ" :items="['Claude Sonnet 5.5 (ต่างจากผู้เขียน)']" model-value="Claude Sonnet 5.5 (ต่างจากผู้เขียน)" density="comfortable" class="mb-2" />
          <v-select label="ตรวจเมื่อ" :items="['ทุกเฟสก่อนขอตรวจโค้ด']" model-value="ทุกเฟสก่อนขอตรวจโค้ด" density="comfortable" class="mb-2" />
          <div class="text-body-2 text-medium-emphasis">ข้อบล็อก (ความปลอดภัย, ความถูกต้อง) ส่งกลับให้ AI แก้แล้วตรวจซ้ำ · ไม่แทนการตรวจโค้ดโดยคน</div>
        </v-card>
      </div>
      <v-alert type="error" variant="tonal" class="mt-4" icon="mdi-power">
        <div class="row-between">
          <span>ปุ่มหยุดทั้งหมด: หยุดผู้ประสานงานของทุกงานในโครงการทันที งานที่กำลังทำบน runner ทำต่อจนจบ แต่จะไม่มีการกระทำใหม่</span>
          <v-btn color="error" variant="outlined">หยุดทั้งหมด</v-btn>
        </div>
      </v-alert>
    </div>

    <!-- ======================= Digest ======================= -->
    <div v-else-if="view === 'digest'" class="page narrow">
      <PageHeader title="สรุปประจำวัน">
        <template #context>ผู้ประสานงาน AI · {{ ITEM.key }} {{ ITEM.title }}</template>
        <template #meta>{{ DIGEST.date }} · 17:30 · ส่งถึง PM, SA และผู้ทำแต่ละเฟส · ใน Yoda และ LINE</template>
      </PageHeader>
      <v-card class="pa-4 mb-4">
        <div class="text-subtitle-1 font-weight-medium mb-2">วันนี้</div>
        <div v-for="l in DIGEST.lines" :key="l.text" class="digest-line">
          <v-icon :icon="l.icon" :color="l.color" size="20" />
          <span>{{ l.text }}</span>
        </div>
      </v-card>
      <v-card class="pa-4 mb-4">
        <div class="text-subtitle-1 font-weight-medium mb-2">พรุ่งนี้ผู้ประสานงานจะ</div>
        <ol class="text-body-2 plan">
          <li>ขอผู้ตรวจอิสระตรวจเฟส 2 เมื่อ AC-1.1 ผ่าน</li>
          <li>เสนอให้เฟส 3 อัปเดตจาก main หลังเฟส 2 รวม</li>
          <li>เริ่มเฟส 4 เมื่อเฟส 2 รวม (ตามแผนที่ยืนยัน)</li>
        </ol>
      </v-card>
      <v-card class="pa-4">
        <div class="text-subtitle-1 font-weight-medium mb-2">ค่าใช้จ่ายของงานนี้</div>
        <div class="row-between text-body-2 mb-1"><span>AI</span><span>{{ DIGEST.spent.usd.toFixed(2) }} / {{ DIGEST.spent.cap }} USD</span></div>
        <v-progress-linear :model-value="(DIGEST.spent.usd / DIGEST.spent.cap) * 100" color="primary" height="8" rounded class="mb-3" />
        <div class="row-between text-body-2"><span>เวลา runner</span><span>{{ DIGEST.spent.runnerMin }} / 600 นาที</span></div>
      </v-card>
    </div>

    <!-- ======================= Question ======================= -->
    <div v-else-if="view === 'question'" class="page narrow">
      <PageHeader title="ผู้ประสานงาน AI ถาม">
        <template #context>งานของฉัน · {{ ITEM.key }} {{ ITEM.title }}</template>
        <template #meta>ถึง วิภา (SA) · คำถามที่ 1 จาก 1 · ไม่มีเวลาบังคับ จะเตือนอีกครั้งพรุ่งนี้ 09:00</template>
      </PageHeader>
      <v-card class="pa-4 mb-4">
        <div class="text-subtitle-1 font-weight-medium mb-2">เฟส 2 พบงานที่ไม่อยู่ในแผน: ตาราง audit ของการเลื่อนนัด</div>
        <div class="text-body-2 mb-3">
          ระหว่างทำ AC-1.2 AI พบว่าการเลื่อนนัดต้องเก็บประวัติ (ใครเลื่อน, เมื่อไร, จากวันไหน) เพื่อให้รายงานในเฟส 4 ทำได้ แบบที่อนุมัติไม่ได้พูดถึงตารางนี้
        </div>
        <div class="text-caption text-medium-emphasis mb-1">หลักฐาน</div>
        <ul class="text-body-2 mb-1 evidence">
          <li>แบบ §4.2 "รายงานจำนวนการเลื่อนนัดต่อคลินิก" (เฟส 4)</li>
          <li>เฟส 2 session digest: "ไม่มีตารางที่เก็บวันเดิม"</li>
        </ul>
      </v-card>
      <div class="choices">
        <v-card class="pa-4 choice choice--rec" variant="outlined">
          <div class="row-between mb-1"><b>ก. แยกเป็นเฟส 2b หลังเฟส 2</b><v-chip size="small" color="primary" variant="flat">แนะนำ</v-chip></div>
          <div class="text-body-2">เฟส 2 ส่งตามขอบเขตเดิม · เฟส 2b ทำตาราง + migration · เฟส 4 รอ 2b · เพิ่มประมาณ 0.5 วัน, ~1.50 USD</div>
        </v-card>
        <v-card class="pa-4 choice" variant="outlined">
          <div class="mb-1"><b>ข. ขยายขอบเขตเฟส 2</b></div>
          <div class="text-body-2">MR เดียว ใหญ่ขึ้น · ต้องตรวจโค้ดใหม่ทั้งเฟส · เฟส 2 ช้าลง ~1 วัน</div>
        </v-card>
        <v-card class="pa-4 choice" variant="outlined">
          <div class="mb-1"><b>ค. ไม่ทำตอนนี้ — เปิดงานใหม่</b></div>
          <div class="text-body-2">เฟส 4 ทำรายงานได้เฉพาะนัดใหม่ · ส่งกลับให้ผู้ขอยืนยันว่ายอมรับได้</div>
        </v-card>
      </div>
      <v-textarea label="หมายเหตุถึงผู้ประสานงาน (ไม่บังคับ)" rows="2" class="mt-4" />
      <div class="actions">
        <v-btn color="primary" size="large" variant="flat" prepend-icon="mdi-check">เลือก ก. (แนะนำ)</v-btn>
        <v-btn variant="outlined">เลือก ข.</v-btn>
        <v-btn variant="outlined">เลือก ค.</v-btn>
        <v-btn variant="text">ส่งต่อให้ PM</v-btn>
      </div>
      <div class="text-caption text-medium-emphasis mt-3">โครงการนี้ใช้โหมด "เสนอ" · การวางแผนใหม่ต้องมีคนเลือกเสมอ · บันทึกใน log ของงานพร้อมเหตุผล</div>
    </div>

    <!-- ======================= Independent review ======================= -->
    <div v-else-if="view === 'review'" class="page">
      <PageHeader title="ผู้ตรวจอิสระ · เฟส 2">
        <template #context>{{ ITEM.key }} {{ ITEM.title }} · MR !418</template>
        <template #meta>
          <span>รอบ 1 · Claude Sonnet 5.5 บน runner lab-mac-05 (ไม่ใช่ runner ที่เขียน)</span>
          <span>อ่าน 14 ไฟล์ · ที่ commit a41f9c2</span>
        </template>
        <template #actions>
          <v-chip color="error" variant="flat" prepend-icon="mdi-block-helper">มีข้อบล็อก 1</v-chip>
        </template>
      </PageHeader>
      <div class="grid-review">
        <div>
          <v-card class="pa-4 mb-3 finding finding--block">
            <div class="row-between mb-1"><b>บล็อก · ความปลอดภัย</b><span class="text-caption">api/slots.ts:88</span></div>
            <div class="text-body-2 mb-2">รับ <code>patientId</code> จาก query string แล้วใช้ค้นนัดโดยไม่ตรวจกับ LINE user ที่ login อยู่ — ผู้ป่วยคนหนึ่งดูนัดของคนอื่นได้</div>
            <div class="text-body-2 text-medium-emphasis">แนะนำ: อ่าน patientId จาก session ของ LIFF เท่านั้น และเพิ่ม test ว่าคนอื่นได้ 403</div>
          </v-card>
          <v-card class="pa-4 mb-3 finding finding--warn">
            <div class="row-between mb-1"><b>ควรแก้ · ความถูกต้อง</b><span class="text-caption">web/SlotPicker.vue:41</span></div>
            <div class="text-body-2">วันทำการถัดไปนับวันหยุดราชการเป็นวันทำการ (AC-1.2 "1 วันทำการ")</div>
          </v-card>
          <v-card class="pa-4 mb-3 finding">
            <div class="row-between mb-1"><b>ข้อสังเกต</b><span class="text-caption">api/slots.ts:12</span></div>
            <div class="text-body-2">ชื่อตัวแปร <code>d2</code> ไม่สื่อความหมาย</div>
          </v-card>
        </div>
        <div>
          <v-card class="pa-4 mb-3">
            <div class="text-subtitle-2 mb-2">ผู้ประสานงานทำต่อ</div>
            <div class="digest-line"><v-icon icon="mdi-send" color="primary" size="18" /><span>ส่งข้อบล็อกและข้อควรแก้ให้ AI ของเฟส 2 แก้ (session เดิม บน lab-mac-02)</span></div>
            <div class="digest-line"><v-icon icon="mdi-comment-text-outline" size="18" /><span>ข้อสังเกตลงเป็นความเห็นใน MR ไม่บังคับแก้</span></div>
            <div class="digest-line"><v-icon icon="mdi-shield-refresh" color="info" size="18" /><span>ตรวจรอบ 2 อัตโนมัติเมื่อมี commit ใหม่ (สูงสุด 3 รอบ แล้วถามคน)</span></div>
            <div class="digest-line"><v-icon icon="mdi-account-check" size="18" /><span>ผ่านแล้วจึงขอตรวจโค้ดจากคน · การตรวจนี้ไม่นับแทนการตรวจโค้ด</span></div>
          </v-card>
          <v-card class="pa-4">
            <div class="text-subtitle-2 mb-2">ตรวจอะไรบ้าง</div>
            <div class="text-body-2">ความปลอดภัย · ความถูกต้องเทียบเกณฑ์ยอมรับของเฟส · test ครอบคลุม AC · migration ย้อนได้ · ไม่แตะไฟล์นอกขอบเขตเฟส</div>
          </v-card>
        </div>
      </div>
    </div>

    <!-- ======================= Merge and release order ======================= -->
    <div v-else-if="view === 'merge'" class="page">
      <PageHeader title="ลำดับการรวมและออกรุ่น">
        <template #context>ผู้ประสานงาน AI เสนอ · {{ ITEM.key }} {{ ITEM.title }}</template>
        <template #meta>PM ยืนยันลำดับ · การรวมจริงผ่านหน้ารุ่นเดิม (1.45) และประตูตรวจทุกข้อ</template>
        <template #actions>
          <v-btn color="primary" variant="flat" prepend-icon="mdi-check">ยืนยันลำดับ</v-btn>
          <v-btn variant="outlined">จัดลำดับเอง</v-btn>
        </template>
      </PageHeader>
      <v-card class="mb-4">
        <v-table>
          <thead><tr><th>#</th><th>เฟส</th><th>MR</th><th>สถานะ</th><th>ทำไมลำดับนี้</th><th>ก่อนรวม</th></tr></thead>
          <tbody>
            <tr><td>1</td><td>เฟส 2 หน้าเลือกวันนัด</td><td>!418</td><td><v-chip size="small" color="info" variant="tonal">รอตรวจโค้ด</v-chip></td><td>เฟส 4 รอ · ไม่ชนไฟล์กับใคร</td><td>—</td></tr>
            <tr><td>2</td><td>เฟส 2b ตาราง audit</td><td>!421</td><td><v-chip size="small" color="primary" variant="tonal">กำลังพัฒนา</v-chip></td><td>ซ้อนบนเฟส 2 · มี migration</td><td>migration เลข 0071 ชนกับ !419 → เปลี่ยนเป็น 0072</td></tr>
            <tr><td>3</td><td>เฟส 3 ข้อความเตือน</td><td>!419</td><td><v-chip size="small" color="error" variant="tonal">หยุด</v-chip></td><td>แตะ <code>notify.ts</code> ร่วมกับเฟส 2</td><td>อัปเดตจาก main หลังเฟส 2 · conflict ให้ AI แก้ (1.46)</td></tr>
            <tr><td>4</td><td>เฟส 4 รายงาน</td><td>—</td><td><v-chip size="small" variant="tonal">รอ</v-chip></td><td>ต้องมีข้อมูล audit จาก 2b</td><td>—</td></tr>
          </tbody>
        </v-table>
      </v-card>
      <v-alert type="info" variant="tonal" icon="mdi-tag-outline">
        ออกรุ่น: ทุกเฟสไปกับงานหลัก (ไม่มีเฟสที่ออกเอง) · เข้ารถไฟรุ่น <b>2.4</b> วันพฤหัสถ้าเฟส 4 รวมก่อนพุธ 18:00 ไม่เช่นนั้นรุ่น 2.5 · แจ้งผู้ขอพร้อมหมายเหตุอัปเกรดหลังออกรุ่น
      </v-alert>
    </div>

    <!-- ======================= Panel (and paused) ======================= -->
    <div v-else class="page">
      <PageHeader :title="`${ITEM.key} ${ITEM.title}`">
        <template #context>{{ ITEM.project }} · ขั้น {{ ITEM.step }}</template>
      </PageHeader>
      <v-card class="coord mb-4">
        <div class="coord__head">
          <div class="coord__title">
            <v-icon icon="mdi-robot-outline" color="primary" />
            <span class="text-subtitle-1 font-weight-medium">ผู้ประสานงาน AI</span>
            <v-chip v-if="paused" size="small" color="warning" variant="flat" prepend-icon="mdi-pause">หยุดชั่วคราวโดย ประยุทธ์ 11:05</v-chip>
            <v-chip v-else size="small" color="success" variant="tonal" prepend-icon="mdi-circle-medium">ทำงานอยู่ · โหมดเสนอ</v-chip>
          </div>
          <div class="coord__actions">
            <v-btn v-if="paused" color="primary" variant="flat" prepend-icon="mdi-play" size="small">ทำต่อ</v-btn>
            <v-btn v-else variant="outlined" prepend-icon="mdi-pause" size="small">หยุดชั่วคราว</v-btn>
            <v-btn variant="text" prepend-icon="mdi-hand-back-right-outline" size="small">สั่งเอง</v-btn>
          </div>
        </div>
        <div class="coord__budget text-body-2">
          <span>AI {{ DIGEST.spent.usd.toFixed(2) }} / {{ DIGEST.spent.cap }} USD</span>
          <v-progress-linear :model-value="28" color="primary" height="6" rounded class="coord__bar" />
          <span>runner 212 / 600 นาที</span>
          <span>วางแผนใหม่ 0/2</span>
        </div>
        <v-alert v-if="paused" type="warning" variant="tonal" density="compact" class="mx-4 mb-3">
          หยุดไว้: ไม่ส่งงาน ไม่ลองใหม่ ไม่ถาม · เฟสที่กำลังทำบน runner ทำต่อจนจบรอบนี้ · ยังบันทึกสิ่งที่เห็นใน log
        </v-alert>

        <!-- Timeline -->
        <div v-if="!mobile" class="timeline mx-4 mb-4">
          <div class="timeline__axis text-caption text-medium-emphasis">
            <span>จ. 08:00</span><span>จ. 18:00</span><span>อ. 08:00</span><span>อ. 18:00</span><span>พ. 08:00</span>
          </div>
          <div v-for="b in bars" :key="b.n" class="timeline__row">
            <div class="timeline__bar" :class="`bg-${b.color}`" :style="{ left: `${(b.from / 40) * 100}%`, width: `${((b.to - b.from) / 40) * 100}%` }">{{ b.label }}</div>
          </div>
          <div class="timeline__now" :style="{ left: `${(now / 40) * 100}%` }"><span>ตอนนี้</span></div>
        </div>

        <!-- Phase cards -->
        <div class="phases mx-4 mb-4">
          <v-card v-for="p in PHASES" :key="p.n" variant="outlined" class="phase" :class="{ 'phase--stalled': p.state === 'stalled' }">
            <div class="row-between mb-1">
              <span class="text-caption text-medium-emphasis">เฟส {{ p.n }}/4</span>
              <v-chip size="x-small" :color="stateColor[p.state]" variant="tonal" :prepend-icon="stateIcon[p.state]">{{ p.stateLabel }}</v-chip>
            </div>
            <div class="text-subtitle-2 mb-2">{{ p.title }}</div>
            <v-progress-linear :model-value="p.progress" :color="stateColor[p.state]" height="6" rounded class="mb-2" />
            <div class="phase__meta text-caption">
              <span v-if="p.runner"><v-icon icon="mdi-laptop" size="14" /> {{ p.runner }}</span>
              <span v-if="p.mr"><v-icon icon="mdi-source-pull" size="14" /> {{ p.mr }}
                <v-icon v-if="p.checks" :icon="checkIcon[p.checks]" :color="checkColor[p.checks]" size="14" />
              </span>
            </div>
            <div class="text-caption text-medium-emphasis mt-1">ล่าสุด: {{ p.lastActivity }}</div>
            <div v-if="p.waitsFor" class="text-caption mt-1">{{ p.waitsFor }}</div>
            <div v-if="p.note" class="text-caption mt-1">{{ p.note }}</div>
            <v-alert v-if="p.warning" type="error" variant="tonal" density="compact" class="mt-2 text-caption">{{ p.warning }}</v-alert>
            <div v-if="p.state === 'stalled'" class="phase__btns mt-2">
              <v-btn size="small" variant="outlined">ย้าย runner เลย</v-btn>
              <v-btn size="small" variant="text">รอต่อ</v-btn>
            </div>
          </v-card>
        </div>

        <div class="split mx-4 mb-4">
          <!-- Pending question -->
          <v-card variant="tonal" color="warning" class="pa-3 question">
            <div class="text-subtitle-2 mb-1"><v-icon icon="mdi-help-circle-outline" size="18" /> รอคำตอบ (1)</div>
            <div class="text-body-2 mb-2">ถึง วิภา (SA): เฟส 2 พบงานเพิ่ม — ตาราง audit การเลื่อนนัด จะทำอย่างไร</div>
            <div class="text-body-2 mb-2">แนะนำ <b>ก. แยกเป็นเฟส 2b</b> · ข. ขยายเฟส 2 · ค. เปิดงานใหม่</div>
            <v-btn size="small" color="primary" variant="flat">ดูและตอบ</v-btn>
          </v-card>
          <!-- Decision log -->
          <div class="log">
            <div class="row-between mb-2">
              <span class="text-subtitle-2">บันทึกการตัดสินใจ</span>
              <v-btn size="small" variant="text" append-icon="mdi-chevron-right">ทั้งหมด</v-btn>
            </div>
            <div v-for="l in (mobile ? LOG.slice(0, 3) : LOG)" :key="l.at + l.text" class="log__row">
              <span class="log__at text-caption">{{ l.at }}</span>
              <v-icon :icon="l.icon" :color="l.color" size="18" />
              <div class="log__body">
                <div class="text-body-2">{{ l.text }} <v-chip size="x-small" variant="outlined" class="ml-1">{{ kindLabel[l.kind] }}</v-chip></div>
                <div v-if="l.detail" class="text-caption text-medium-emphasis">{{ l.detail }} · {{ l.who }}</div>
              </div>
            </div>
          </div>
        </div>
      </v-card>
      <v-card class="pa-4 text-body-2 text-medium-emphasis">การ์ดอื่นของหน้างาน (เฟสการพัฒนา, โค้ด, ขั้นตอน, ไทม์ไลน์) อยู่ต่อจากนี้เหมือนเดิม</v-card>
    </div>
  </MockShell>
</template>

<style scoped>
.page { max-width: 1240px; }
.narrow { max-width: 760px; }
.row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.grid-review { display: grid; grid-template-columns: 3fr 2fr; gap: 16px; }
.settings-table td:first-child { width: 50%; }
.digest-line { display: flex; gap: 10px; align-items: flex-start; padding: 6px 0; font-size: .9375rem; }
.plan { padding-left: 20px; }
.plan li { margin: 4px 0; }
.evidence { padding-left: 20px; }
.choices { display: grid; gap: 10px; }
.choice--rec { border: 2px solid rgb(var(--v-theme-primary)); }
.actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.finding { border-left: 4px solid rgba(var(--v-border-color), .3); }
.finding--block { border-left-color: rgb(var(--v-theme-error)); }
.finding--warn { border-left-color: rgb(var(--v-theme-warning)); }

.coord__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 14px 16px 6px; }
.coord__title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.coord__actions { display: flex; gap: 6px; flex-wrap: wrap; }
.coord__budget { display: flex; align-items: center; gap: 6px 16px; flex-wrap: wrap; padding: 0 16px 12px; color: rgba(var(--v-theme-on-surface), .72); }
.coord__bar { max-width: 140px; }

.timeline { position: relative; padding-top: 20px; }
.timeline__axis { position: absolute; top: 0; left: 0; right: 0; display: flex; justify-content: space-between; }
.timeline__row { position: relative; height: 26px; margin: 4px 0; background: rgba(var(--v-theme-on-surface), .04); border-radius: 4px; }
.timeline__bar { position: absolute; top: 0; bottom: 0; border-radius: 4px; color: #fff; font-size: .75rem; padding: 4px 8px; white-space: nowrap; overflow: hidden; }
.timeline__now { position: absolute; top: 16px; bottom: 0; border-left: 2px dashed rgb(var(--v-theme-error)); }
.timeline__now span { position: absolute; top: -16px; left: 4px; white-space: nowrap; font-size: .7rem; color: rgb(var(--v-theme-error)); }

.phases { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.phase { padding: 12px; }
.phase--stalled { border-color: rgb(var(--v-theme-error)); }
.phase__meta { display: flex; gap: 12px; flex-wrap: wrap; }
.phase__btns { display: flex; gap: 6px; flex-wrap: wrap; }

.split { display: grid; grid-template-columns: 1fr 2fr; gap: 16px; align-items: start; }
.log__row { display: grid; grid-template-columns: 44px 20px 1fr; gap: 8px; padding: 6px 0; border-top: 1px solid rgba(var(--v-border-color), .08); }
.log__at { padding-top: 2px; color: rgba(var(--v-theme-on-surface), .6); }

@media (max-width: 1023px) {
  .grid2, .grid-review, .split { grid-template-columns: 1fr; }
  .phases { grid-template-columns: 1fr; }
}
</style>
