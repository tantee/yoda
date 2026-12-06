<script setup lang="ts">
import { useDisplay } from 'vuetify'
import type { MockTask } from './types'
import AskAiPanel from './AskAiPanel.vue'

/**
 * The proposed task page (proposal §3): header, progress and the next action, the briefing (บรีฟงาน), the task's
 * own workspace (the view for its kind, with the text box always one tab away), and the side column: ask AI,
 * the done-when checklist and the "good answer" example.
 */
const props = defineProps<{
  task: MockTask
  /** Folds the briefing to its three tiles (the per-view screenshots focus on the workspace). */
  compactBriefing?: boolean
  requester?: boolean
  /** The workspace tab shown: the structured form or the plain text fallback. */
  mode?: 'form' | 'text'
  /** Hides the side column's ask-AI panel (noAi projects). */
  noAi?: boolean
}>()
const { width } = useDisplay()
const wide = computed(() => width.value >= 1280)
const mobile = computed(() => width.value < 1024)
const done = computed(() => props.task.checklist.filter(c => c.done).length)
const total = computed(() => props.task.checklist.length)
const tab = ref(props.mode ?? 'form')
const STATE = { open: 'รอเริ่ม', in_progress: 'กำลังทำ', accepted: 'เสร็จแล้ว' } as const
const TYPE = { human: 'งานของคน', review: 'งานตรวจ', approval: 'งานอนุมัติ' } as const
</script>

<template>
  <div class="tf">
    <header class="tf-head">
      <div class="tf-head__context">
        <StatusChip kind="task" :value="task.state" :label="STATE[task.state]" />
        <StatusChip v-if="!requester" kind="taskType" :value="task.type" :label="TYPE[task.type]" />
        <PriorityMark v-if="!requester" :priority="task.priority" />
        <span class="tf-view-chip"><v-icon icon="mdi-view-dashboard-outline" size="14" aria-hidden="true" />{{ task.viewName }}</span>
      </div>
      <h1 class="text-h5 tf-head__title">{{ task.title }}</h1>
      <div class="tf-head__meta text-body-2 text-medium-emphasis">
        <span><v-icon icon="mdi-clipboard-text-outline" size="16" aria-hidden="true" /> <a href="#" class="tf-link">{{ task.workItem }}</a></span>
        <span v-if="!requester"><v-icon icon="mdi-folder-outline" size="16" aria-hidden="true" /> {{ task.project }}</span>
        <span><v-icon icon="mdi-account-outline" size="16" aria-hidden="true" /> {{ task.assignee }}</span>
        <span><v-icon icon="mdi-calendar-outline" size="16" aria-hidden="true" /> {{ task.due }}</span>
      </div>
    </header>

    <!-- Progress: where the work item is, how far this task is, and the one next action. -->
    <section class="tf-progress" aria-label="ความคืบหน้า">
      <div class="tf-progress__steps">
        <div class="tf-label">{{ requester ? 'คำขอของคุณ' : 'ขั้นของงาน' }}</div>
        <StepTrack :steps="task.steps" :show-names="!mobile" :plain="requester" />
      </div>
      <div class="tf-progress__mine">
        <v-progress-circular :model-value="total ? (done / total) * 100 : 0" :size="44" :width="5" color="primary">
          <span class="text-caption font-weight-bold tabular-nums">{{ done }}/{{ total }}</span>
        </v-progress-circular>
        <div>
          <div class="tf-label">งานนี้</div>
          <div class="text-body-2">ครบ {{ done }} จาก {{ total }} ข้อ</div>
        </div>
      </div>
    </section>
    <div class="tf-next" role="status">
      <v-icon icon="mdi-arrow-right-circle" color="primary" size="22" aria-hidden="true" />
      <div><span class="tf-next__label">ขั้นต่อไป</span> {{ task.next }}</div>
    </div>

    <div class="tf-grid" :class="{ 'tf-grid--side': wide }">
      <div class="tf-main">
        <!-- บรีฟงาน -->
        <v-card class="mb-4 tf-brief" :class="{ 'tf-brief--plain': task.briefing.mode === 'plain' }">
          <div class="card-head">
            <h2 class="d-flex align-center ga-2">
              <v-icon :icon="task.briefing.mode === 'ai' ? 'mdi-creation-outline' : 'mdi-text-box-outline'" size="20" :color="task.briefing.mode === 'ai' ? 'ai' : undefined" aria-hidden="true" />
              บรีฟงาน
            </h2>
            <div class="d-flex align-center ga-2 flex-wrap">
              <span v-if="task.briefing.mode === 'ai'" class="tf-ai-tag">AI สรุปจากข้อมูลงาน</span>
              <span v-else class="tf-plain-tag">ไม่ใช้ AI</span>
              <v-btn v-if="task.briefing.mode === 'ai'" size="small" variant="text" icon="mdi-refresh" aria-label="สรุปใหม่" />
            </div>
          </div>
          <div class="card-body">
            <p class="text-caption text-medium-emphasis mb-3">{{ task.briefing.meta }}</p>
            <div class="tf-tiles">
              <div class="tf-tile">
                <div class="tf-tile__head"><v-icon icon="mdi-target" size="18" aria-hidden="true" />ทำอะไร</div>
                <p>{{ task.briefing.what }}</p>
              </div>
              <div class="tf-tile">
                <div class="tf-tile__head"><v-icon icon="mdi-lightbulb-on-outline" size="18" aria-hidden="true" />ทำไม</div>
                <p>{{ task.briefing.why }}</p>
              </div>
              <div class="tf-tile tf-tile--done">
                <div class="tf-tile__head"><v-icon icon="mdi-flag-checkered" size="18" aria-hidden="true" />เสร็จเมื่อ</div>
                <p>{{ task.briefing.doneWhen }}</p>
              </div>
            </div>
            <template v-if="!compactBriefing">
              <h3 class="tf-sub">ทำอย่างไร</h3>
              <ol class="tf-how">
                <li v-for="(h, i) in task.briefing.how" :key="i"><span class="tf-how__n">{{ i + 1 }}</span><span>{{ h }}</span></li>
              </ol>
              <h3 class="tf-sub">ข้อมูลสำคัญ</h3>
              <ul class="tf-facts">
                <li v-for="f in task.briefing.facts" :key="f.text">
                  <v-icon icon="mdi-check-decagram-outline" size="16" color="primary" aria-hidden="true" />
                  <span class="tf-facts__text">{{ f.text }}</span>
                  <span class="tf-src">{{ f.source }}</span>
                </li>
              </ul>
              <h3 class="tf-sub">เปิดดู</h3>
              <div class="tf-links">
                <a v-for="l in task.briefing.links" :key="l.label" href="#" class="tf-linkcard">
                  <v-icon :icon="l.icon" size="20" color="primary" aria-hidden="true" />
                  <span><span class="tf-linkcard__label">{{ l.label }}</span><span class="tf-linkcard__meta">{{ l.meta }}</span></span>
                </a>
              </div>
            </template>
            <v-btn v-else variant="text" size="small" color="primary" class="mt-2 ml-n2" append-icon="mdi-chevron-down">ดูวิธีทำ ข้อมูลสำคัญ และลิงก์</v-btn>
          </div>
        </v-card>

        <!-- The workspace: the view for this kind of task, the text box one tab away. -->
        <v-card class="mb-4 tf-work">
          <div class="card-head tf-work__head">
            <h2>{{ requester ? 'คำตอบของคุณ' : 'ผลงานของคุณ' }}</h2>
            <v-btn-toggle v-model="tab" density="compact" variant="outlined" divided mandatory class="tf-toggle">
              <v-btn value="form" size="small" prepend-icon="mdi-form-select">แบบฟอร์ม</v-btn>
              <v-btn value="text" size="small" prepend-icon="mdi-text-long">ข้อความ</v-btn>
            </v-btn-toggle>
          </div>
          <div class="card-body">
            <slot v-if="tab === 'form'" name="work" />
            <template v-else>
              <slot name="text">
                <v-textarea label="เขียนผลงานเป็นข้อความ" rows="8" model-value="" />
              </slot>
              <div class="d-flex align-center ga-2 mt-2">
                <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-paperclip" class="ml-n2">แนบไฟล์</v-btn>
                <span class="text-caption text-medium-emphasis">ข้อความที่เขียนในแบบฟอร์มจะรวมมาไว้ที่นี่ด้วย</span>
              </div>
            </template>
          </div>
          <div class="tf-work__foot">
            <span class="text-caption text-medium-emphasis d-inline-flex align-center ga-1"><v-icon icon="mdi-content-save-check-outline" size="16" aria-hidden="true" />บันทึกร่างอัตโนมัติ 10:45</span>
            <div class="tf-work__actions"><slot name="actions" /></div>
          </div>
        </v-card>
        <slot name="below" />
      </div>

      <aside class="tf-side" aria-label="ตัวช่วย">
        <AskAiPanel v-if="!noAi && wide" :suggestions="task.askAi" :sample="task.askSample" class="mb-4" />
        <v-card class="mb-4">
          <div class="card-head"><h2 class="d-flex align-center ga-2"><v-icon icon="mdi-clipboard-check-outline" size="20" aria-hidden="true" />เกณฑ์ตรวจรับ</h2><span class="count-pill">{{ done }}/{{ total }}</span></div>
          <ul class="tf-checks">
            <li v-for="c in task.checklist" :key="c.label" :class="{ 'tf-checks--done': c.done }">
              <v-icon :icon="c.done ? 'mdi-checkbox-marked-circle' : 'mdi-checkbox-blank-circle-outline'" :color="c.done ? 'success' : undefined" size="20" aria-hidden="true" />
              <span>{{ c.label }}<span v-if="c.auto" class="tf-auto">ตรวจจากแบบฟอร์ม</span></span>
            </li>
          </ul>
        </v-card>
        <v-card v-if="task.hint" class="mb-4 tf-hint">
          <div class="card-head"><h2 class="d-flex align-center ga-2"><v-icon icon="mdi-school-outline" size="20" aria-hidden="true" />{{ task.hint.title }}</h2></div>
          <div class="card-body">
            <div class="tf-example">{{ task.hint.example }}</div>
            <ul class="tf-tips">
              <li v-for="tip in task.hint.tips" :key="tip">{{ tip }}</li>
            </ul>
            <a href="#" class="tf-learn"><v-icon icon="mdi-book-open-page-variant-outline" size="16" aria-hidden="true" />{{ task.hint.learn }}</a>
          </div>
        </v-card>
        <slot name="side" />
      </aside>
    </div>

    <v-btn v-if="!noAi && !wide" class="tf-fab" color="ai" prepend-icon="mdi-creation-outline" rounded="pill" size="large">ถาม AI</v-btn>
  </div>
</template>

<style scoped>
.tf-head { margin-bottom: 16px; }
.tf-head__context { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin-bottom: 6px; }
.tf-head__title { margin: 0; overflow-wrap: anywhere; }
.tf-head__meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 6px; }
.tf-head__meta > span { display: inline-flex; align-items: center; gap: 4px; }
.tf-link { color: inherit; }
.tf-view-chip { display: inline-flex; align-items: center; gap: 4px; font-size: .75rem; padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(var(--v-border-color), .2); color: rgb(var(--v-theme-neutral)); }
.tf-label { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), .72); margin-bottom: 4px; }

.tf-progress { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 16px 24px; align-items: center; padding: 14px 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px 8px 0 0; background: rgb(var(--v-theme-surface)); }
.tf-progress__mine { display: flex; align-items: center; gap: 10px; padding-left: 24px; border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.tf-next { display: flex; align-items: center; gap: 10px; padding: 10px 16px; margin-bottom: 16px; border: 1px solid #C9DAF3; border-top: 0; border-radius: 0 0 8px 8px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-size: .9375rem; }
.tf-next__label { font-weight: 600; margin-right: 6px; }

.tf-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.tf-grid--side { grid-template-columns: minmax(0, 1fr) 360px; }
.tf-main, .tf-side { min-width: 0; }

.tf-ai-tag { font-size: .75rem; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.tf-plain-tag { font-size: .75rem; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.tf-brief { border-top: 3px solid rgb(var(--v-theme-ai-dot)) !important; }
.tf-brief--plain { border-top-color: rgb(var(--v-theme-neutral-dot)) !important; }
.tf-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.tf-tile { padding: 12px 14px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.tf-tile p { margin: 0; font-size: .9375rem; line-height: 1.6; }
.tf-tile__head { display: flex; align-items: center; gap: 6px; font-size: .8125rem; font-weight: 600; color: rgb(var(--v-theme-secondary)); margin-bottom: 4px; }
.tf-tile--done { background: rgb(var(--v-theme-success-soft)); }
.tf-tile--done .tf-tile__head { color: rgb(var(--v-theme-success)); }
.tf-sub { font-size: .875rem; font-weight: 600; margin: 18px 0 8px; }
.tf-how { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; counter-reset: how; }
.tf-how li { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; font-size: .875rem; line-height: 1.5; position: relative; }
.tf-how__n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: rgb(var(--v-theme-secondary)); color: #fff; font-size: .75rem; font-weight: 600; }
.tf-facts { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.tf-facts li { display: flex; align-items: flex-start; gap: 8px; font-size: .875rem; line-height: 1.5; }
.tf-facts .v-icon { margin-top: 2px; }
.tf-facts__text { flex: 1; min-width: 0; }
.tf-src { flex: none; font-size: .6875rem; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); white-space: nowrap; }
.tf-links { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
.tf-linkcard { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; text-decoration: none; color: inherit; min-width: 0; }
.tf-linkcard > span { display: flex; flex-direction: column; min-width: 0; }
.tf-linkcard__label { font-size: .875rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tf-linkcard__meta { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }

.tf-work { border-top: 3px solid rgb(var(--v-theme-primary)) !important; }
.tf-work__head h2 { font-size: 1.0625rem; }
.tf-work__foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface-light)); border-radius: 0 0 8px 8px; }
.tf-work__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }

.tf-checks { list-style: none; margin: 0; padding: 8px 16px 12px; display: flex; flex-direction: column; gap: 8px; }
.tf-checks li { display: flex; gap: 8px; align-items: flex-start; font-size: .875rem; line-height: 1.5; }
.tf-checks--done > span { color: rgba(var(--v-theme-on-surface), .72); }
.tf-auto { display: inline-block; margin-left: 6px; font-size: .6875rem; padding: 0 6px; border-radius: 4px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.tf-example { font-size: .875rem; line-height: 1.6; padding: 10px 12px; border-left: 3px solid rgb(var(--v-theme-success-dot)); background: rgb(var(--v-theme-success-soft)); border-radius: 0 6px 6px 0; white-space: pre-line; }
.tf-tips { margin: 10px 0 8px; padding-left: 1.1rem; font-size: .8125rem; line-height: 1.6; color: rgba(var(--v-theme-on-surface), .8); }
.tf-learn { display: inline-flex; align-items: center; gap: 4px; font-size: .8125rem; color: rgb(var(--v-theme-primary)); text-decoration: none; }

.tf-fab { position: fixed; right: 16px; bottom: 80px; z-index: 5; }
@media (max-width: 1023px) {
  .tf-tiles { grid-template-columns: minmax(0, 1fr); }
  .tf-progress { grid-template-columns: minmax(0, 1fr); }
  .tf-progress__mine { padding-left: 0; border-left: 0; }
  .tf-work__actions { width: 100%; }
  .tf-work__actions :deep(.v-btn) { flex: 1 1 auto; }
}
</style>
