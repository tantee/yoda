<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import { briefingWithheld, type BriefingSource, type TaskBriefingResponse } from '@yoda/shared'
import type { PlainBriefing } from '~/utils/taskView'
import { inputAnchor, SOURCE_ICONS, sourceLink } from '~/utils/taskView'

/**
 * บรีฟงาน (task views §3.2). The plain kind (§5.5) is built from the template and the inputs, without AI (grey top
 * edge). When the AI briefing (§5, phase B) is there, it takes the tiles' place (indigo top edge) with facts that
 * name their source, the links worth opening in order, a small diagram and a meta line; while it is being made the
 * plain one shows with a "กำลังสรุป…" chip. A requester sees the four tiles only: no sources, model or refresh.
 */
const props = defineProps<{
  briefing: PlainBriefing
  requester?: boolean
  ai?: TaskBriefingResponse | null
  refreshing?: boolean
  /** Where the request and knowledge links go (staff). */
  context?: { workItemId: string; projectId: string }
  /** Starts unfolded (the dev mockup's screenshots). */
  startOpen?: boolean
}>()
const emit = defineEmits<{ refresh: [] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const open = ref(!!props.startOpen)
const who = computed(() => (props.requester ? 'requester' : 'staff'))
const staff = computed(() => !props.requester)

const made = computed(() => props.ai?.briefing ?? null)
const withheld = computed(() => briefingWithheld(props.ai?.reason))
const what = computed(() => made.value?.what || props.briefing.what)
const why = computed(() => (made.value ? made.value.why : props.briefing.why))
const doneWhen = computed(() => (made.value?.doneWhen ? [made.value.doneWhen] : props.briefing.doneWhen))
const how = computed(() => (made.value?.how.length ? made.value.how : props.briefing.how))
const sourceById = computed(() => new Map((props.ai?.sources ?? []).map(s => [s.id, s])))
const facts = computed(() => (made.value?.facts ?? []).map(f => ({ ...f, src: sourceById.value.get(f.source) })).filter(f => f.src))
/** The AI's links in its order; else the inputs, as in the plain briefing. */
const aiLinks = computed(() => (made.value?.links ?? []).map(id => sourceById.value.get(id)).filter((s): s is BriefingSource => !!s))
const hasMore = computed(() => how.value.length > 0 || facts.value.length > 0 || aiLinks.value.length > 0 || props.briefing.sources.length > 0 || !!made.value?.diagram)
const linkOf = (s: BriefingSource) => (props.context ? sourceLink(s, props.context) : { href: '#task-inputs' })
const sourceLabel = (s: BriefingSource) => t(`taskView.ai.kind.${s.kind}`)
/** The note under the briefing: why it is plain, or that it follows its inputs. */
const note = computed(() => {
  const a = props.ai
  if (!a || !staff.value) return ''
  if (a.reason && !withheld.value) return t(`taskView.ai.reason.${a.reason}`)
  if (made.value && a.stale && a.state === 'pending') return t('taskView.ai.updating')
  return made.value ? t('taskView.ai.follows') : ''
})
</script>

<template>
  <v-card class="mb-4 tb" :class="{ 'tb--ai': made }" data-testid="task-briefing" :data-kind="made ? 'ai' : 'plain'">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2">
        <v-icon :icon="made ? 'mdi-creation-outline' : 'mdi-text-box-outline'" size="20" aria-hidden="true" />{{ t(`taskView.briefing.${who}.title`) }}
      </h2>
      <div v-if="staff && ai" class="d-flex align-center ga-1 tb__head-end">
        <span v-if="withheld" class="tb__tag" data-testid="briefing-no-ai">{{ t('taskView.ai.noAi') }}</span>
        <span v-else-if="ai.state === 'pending'" class="tb__tag tb__tag--ai" data-testid="briefing-pending">
          <v-progress-circular indeterminate size="12" width="2" class="mr-1" />{{ t('taskView.ai.pending') }}
        </span>
        <span v-else-if="made" class="tb__tag tb__tag--ai">{{ t('taskView.ai.byAi') }}</span>
        <v-btn
          v-if="!withheld && ai.refreshesLeft > 0 && ai.state !== 'pending'"
          icon="mdi-refresh"
          size="small"
          variant="text"
          :loading="refreshing"
          :aria-label="t('taskView.ai.refresh', { n: ai.refreshesLeft })"
          :title="t('taskView.ai.refresh', { n: ai.refreshesLeft })"
          data-testid="briefing-refresh"
          @click="emit('refresh')"
        />
      </div>
    </div>
    <div class="card-body">
      <div class="tb__tiles">
        <div class="tb__tile" data-testid="briefing-what">
          <div class="tb__tile-head"><v-icon icon="mdi-target" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.what`) }}</div>
          <p>{{ what }}</p>
        </div>
        <div v-if="why" class="tb__tile" data-testid="briefing-why">
          <div class="tb__tile-head"><v-icon icon="mdi-lightbulb-on-outline" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.why`) }}</div>
          <p>{{ why }}</p>
        </div>
        <div v-if="doneWhen.length" class="tb__tile tb__tile--done" data-testid="briefing-done">
          <div class="tb__tile-head"><v-icon icon="mdi-flag-checkered" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.doneWhen`) }}</div>
          <ul><li v-for="d in doneWhen" :key="d">{{ d }}</li></ul>
        </div>
      </div>
      <p v-if="staff && made?.next" class="tb__next" data-testid="briefing-next"><v-icon icon="mdi-arrow-right-circle-outline" size="18" aria-hidden="true" />{{ made.next }}</p>
      <template v-if="hasMore">
        <v-btn
          variant="text"
          size="small"
          color="primary"
          class="mt-2 ml-n2"
          :append-icon="open ? 'mdi-chevron-up' : 'mdi-chevron-down'"
          :aria-expanded="open"
          data-testid="briefing-more"
          @click="open = !open"
        >{{ open ? t('taskView.briefing.less') : made && staff ? t('taskView.ai.more') : t('taskView.briefing.more') }}</v-btn>
        <div v-if="open">
          <template v-if="how.length">
            <h3 class="tb__sub">{{ t('taskView.briefing.how') }}</h3>
            <ol class="tb__how">
              <li v-for="(h, i) in how" :key="i"><span class="tb__n">{{ i + 1 }}</span><span>{{ h }}</span></li>
            </ol>
          </template>
          <template v-if="facts.length">
            <h3 class="tb__sub">{{ t('taskView.ai.facts') }}</h3>
            <ul class="tb__facts" data-testid="briefing-facts">
              <li v-for="(f, i) in facts" :key="i">
                <span>{{ f.text }}</span>
                <span class="tb__src" :title="f.src!.title">{{ sourceLabel(f.src!) }} · {{ f.src!.title }}</span>
              </li>
            </ul>
          </template>
          <template v-if="made?.diagram">
            <h3 class="tb__sub">{{ t('taskView.ai.diagram') }}</h3>
            <TaskBriefingDiagram :diagram="made.diagram" />
          </template>
          <template v-if="aiLinks.length">
            <h3 class="tb__sub">{{ t('taskView.ai.links') }}</h3>
            <div class="tb__links">
              <template v-for="s in aiLinks" :key="s.id">
                <NuxtLink v-if="linkOf(s).to" :to="linkOf(s).to!" class="tb__link" data-testid="briefing-link">
                  <v-icon :icon="SOURCE_ICONS[s.kind]" size="20" color="primary" aria-hidden="true" />
                  <span class="tb__link-label">{{ s.title }}</span>
                  <span class="tb__kind">{{ sourceLabel(s) }}</span>
                </NuxtLink>
                <a v-else :href="linkOf(s).href" class="tb__link" data-testid="briefing-link">
                  <v-icon :icon="SOURCE_ICONS[s.kind]" size="20" color="primary" aria-hidden="true" />
                  <span class="tb__link-label">{{ s.title }}</span>
                  <span class="tb__kind">{{ sourceLabel(s) }}</span>
                </a>
              </template>
            </div>
          </template>
          <template v-else-if="briefing.sources.length">
            <h3 class="tb__sub">{{ t('taskView.briefing.sources') }}</h3>
            <div class="tb__links">
              <a v-for="s in briefing.sources" :key="s.key" :href="`#${inputAnchor(s.key)}`" class="tb__link" data-testid="briefing-source">
                <v-icon icon="mdi-file-document-outline" size="20" color="primary" aria-hidden="true" />
                <span class="tb__link-label">{{ s.title }}</span>
                <span v-if="s.kind" class="tb__kind">{{ t(`task.inputKind.${s.kind}`) }}</span>
              </a>
            </div>
          </template>
        </div>
      </template>
      <p v-if="staff && made && ai" class="tb__meta" data-testid="briefing-meta">
        {{ t('taskView.ai.meta', { n: ai.sources.length, time: ai.updatedAt ? dateTime(ai.updatedAt) : '' }) }}<template v-if="note"> · {{ note }}</template>
      </p>
      <p v-else-if="note" class="tb__meta" data-testid="briefing-meta">{{ note }}</p>
    </div>
  </v-card>
</template>

<style scoped>
.tb { border-top: 3px solid rgb(var(--v-theme-neutral-dot)) !important; }
.tb--ai { border-top-color: rgb(var(--v-theme-ai)) !important; }
.tb__head-end { margin-left: auto; }
.tb__tag { display: inline-flex; align-items: center; font-size: .75rem; font-weight: 500; padding: 2px 8px; border-radius: 999px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.tb__tag--ai { background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); }
.tb__tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.tb__tile { padding: 12px 14px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); min-width: 0; overflow-wrap: anywhere; }
.tb__tile p { margin: 0; font-size: .9375rem; line-height: 1.6; white-space: pre-wrap; }
.tb__tile ul { margin: 0; padding-left: 1.1rem; font-size: .875rem; line-height: 1.6; }
.tb__tile-head { display: flex; align-items: center; gap: 6px; font-size: .8125rem; font-weight: 600; color: rgb(var(--v-theme-secondary)); margin-bottom: 4px; }
.tb__tile--done { background: rgb(var(--v-theme-success-soft)); }
.tb__tile--done .tb__tile-head { color: rgb(var(--v-theme-success)); }
.tb__next { display: flex; align-items: center; gap: 6px; margin: 12px 0 0; font-size: .875rem; font-weight: 500; }
.tb__sub { font-size: .875rem; font-weight: 600; margin: 14px 0 8px; }
.tb__how { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; }
.tb__how li { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; font-size: .875rem; line-height: 1.5; }
.tb__n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: rgb(var(--v-theme-secondary)); color: #fff; font-size: .75rem; font-weight: 600; }
.tb__facts { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.tb__facts li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 8px 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); font-size: .875rem; line-height: 1.5; overflow-wrap: anywhere; }
.tb__src { font-size: .6875rem; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tb__links { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
.tb__link { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; text-decoration: none; color: inherit; min-width: 0; }
.tb__link-label { flex: 1; min-width: 0; font-size: .875rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tb__kind { flex: none; font-size: .6875rem; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.tb__meta { margin: 12px 0 0; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
