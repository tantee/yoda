<script setup lang="ts">
import type { MyStats, TaskKudos } from '@yoda/shared'
import MockShell from '../task-views/MockShell.vue'

/**
 * Phase D screenshots (docs/design/task-views-proposal.md): ความคืบหน้าของฉัน with sample numbers.
 * Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/progress/<view>, where the view is `plain` (badges off,
 * the default), `badges` (the admin switched them on) or `todo` (the month card on top of the to-do list).
 */
const route = useRoute()
const { t } = useI18n()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'plain'))

const L = (th: string, en = th) => ({ th, en })
const k = (id: string, giver: string, title: string, tags: TaskKudos['tags'], note: string, at: string, kind: TaskKudos['kind'] = 'kudos'): TaskKudos => ({
  id, kind, taskId: id, taskTitle: L(title), workItemTitle: 'นัดและเลื่อนนัดผ่าน LINE', giver: { id: `g-${id}`, displayName: giver }, receiver: { id: 'mock', displayName: 'สมหญิง ใจดี' }, tags, note, createdAt: at,
})
const month = (m: string, done: number, firstTime: number, kudos: number) => ({ month: m, done, firstTime, kudos })
const stats = computed<MyStats>(() => ({
  month: month('2026-12', 5, 4, 3),
  months: [month('2026-07', 3, 2, 0), month('2026-08', 6, 4, 1), month('2026-09', 4, 4, 2), month('2026-10', 8, 6, 1), month('2026-11', 7, 6, 4), month('2026-12', 5, 4, 3)],
  recent: [
    k('k1', 'วิภา ทองดี', 'เขียนข้อกำหนด', ['clear', 'testable'], 'เกณฑ์ยอมรับชัด ทดสอบได้ทุกข้อ', '2026-12-07T03:00:00.000Z'),
    k('k2', 'วรรณา (ผู้ขอ)', 'เขียนข้อกำหนด', ['helpful'], '', '2026-12-07T05:00:00.000Z', 'thanks'),
    k('k3', 'ประยุทธ์ ศรีสุข', 'ตรวจโค้ด', ['clean-code'], '', '2026-12-02T08:00:00.000Z'),
  ],
  badges: view.value === 'badges'
    ? {
        streakWeeks: 4,
        items: [
          { key: 'first-criteria', earnedAt: '2026-08-12T03:00:00.000Z', progress: null },
          { key: 'first-pass-10', earnedAt: '2026-10-20T03:00:00.000Z', progress: { n: 10, of: 10 } },
          { key: 'first-kudos', earnedAt: '2026-08-15T03:00:00.000Z', progress: null },
          { key: 'evidence', earnedAt: null, progress: null },
        ],
      }
    : null,
}))
const crumbs = computed(() => (view.value === 'todo' ? [{ label: 'งานของฉัน' }] : [{ label: t('motivation.page.title') }]))
useHead({ title: 'ความคืบหน้าของฉัน · mockup' })
</script>

<template>
  <MockShell :crumbs="crumbs" active-path="/todo">
    <template v-if="view === 'todo'">
      <PageHeader title="งานของฉัน" />
      <MeMonthCard :stats="stats" />
      <v-card v-for="n in 3" :key="n" class="mb-3 pa-4">
        <div class="text-subtitle-2">{{ ['ตรวจโค้ด · นัดและเลื่อนนัดผ่าน LINE', 'เขียนกรณีทดสอบ · ระบบจองห้องประชุม', 'อนุมัติแบบ · ใบรับรองแพทย์ออนไลน์'][n - 1] }}</div>
        <div class="text-body-2 text-medium-emphasis">โครงการ OPD Digital</div>
      </v-card>
    </template>
    <div v-else class="progress-page">
      <h1 class="text-h5 mb-1">{{ t('motivation.page.title') }}</h1>
      <p class="text-body-2 text-medium-emphasis mb-4">{{ t('motivation.page.lead') }}</p>
      <MeProgressPanel :stats="stats" />
    </div>
  </MockShell>
</template>
