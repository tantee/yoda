<script setup lang="ts">
import { computed, ref, useApi, useI18n, watch } from '#imports'
import { knowledgeProposalKind, splitDesignDoc, type KnowledgeDecideResult, type KnowledgeEntry, type KnowledgeProposalKind, type Repo } from '@yoda/shared'
import ConfirmDialog from '~/components/ConfirmDialog.vue'
import { agentErrorText } from '~/utils/agentTasks'
import { countKinds, decideAll, PROPOSAL_ICONS, PROPOSAL_KINDS } from '~/utils/knowledgeReview'
import { knowledgeHref, sourceHref } from '~/utils/knowledgeView'
import { renderMarkdownDoc } from '~/utils/markdown'
import KnowledgeArticle from './Article.vue'
import KnowledgeVersionDiff from './VersionDiff.vue'

/**
 * The drafts waiting for a person (1.118.0), already narrowed by the page's filters: new knowledge, changed (current
 * text beside the proposed one, with the reason and sources) and no longer true. Selected ones are confirmed or
 * discarded together after one dialog; confirmed text is replaced or taken out of use only when chosen there.
 */
const props = defineProps<{ projectId: string; entries: KnowledgeEntry[]; all: KnowledgeEntry[]; repos: Repo[]; canDecide: boolean }>()
const emit = defineEmits<{ open: [id: string]; changed: [] }>()
const { t, te } = useI18n()
const api = useApi()

const PAGE = 20
const kind = ref<KnowledgeProposalKind | null>(null)
const shown = ref(PAGE)
const picked = ref<string[]>([])
const expanded = ref<string[]>([])
const asking = ref<'confirm' | 'discard' | null>(null)
const withChanged = ref(false)
const withRetired = ref(false)
const busy = ref(false)
const error = ref('')
const result = ref<(KnowledgeDecideResult & { action: 'confirm' | 'discard' }) | null>(null)

const counts = computed(() => countKinds(props.entries))
const rows = computed(() => props.entries.flatMap((e) => {
  const k = knowledgeProposalKind(e)
  return k && (!kind.value || kind.value === k) ? [{ e, kind: k, current: e.supersedesId ? props.all.find(x => x.id === e.supersedesId) ?? null : null }] : []
}))
const page = computed(() => rows.value.slice(0, shown.value))
const selected = computed(() => rows.value.filter(r => picked.value.includes(r.e.id)))
const allPicked = computed(() => rows.value.length > 0 && selected.value.length === rows.value.length)
const chosen = computed(() => countKinds(selected.value.map(r => r.e)))
const kinds = computed<KnowledgeProposalKind[]>(() => ['new', ...(withChanged.value ? ['changed' as const] : []), ...(withRetired.value ? ['retired' as const] : [])])
/** What the button in the dialog will do, in numbers. */
const willDo = computed(() => (asking.value === 'discard' ? selected.value.length : kinds.value.reduce((n, k) => n + chosen.value[k], 0)))

// What left the list (decided, or filtered away) leaves the selection: a button never acts on what is not shown.
watch(rows, (list) => {
  const ids = new Set(list.map(r => r.e.id))
  picked.value = picked.value.filter(id => ids.has(id))
})
watch(kind, () => (shown.value = PAGE))
watch(() => props.entries, () => {
  if (kind.value && !counts.value[kind.value]) kind.value = null
})

const toggle = (id: string) => (expanded.value = expanded.value.includes(id) ? expanded.value.filter(x => x !== id) : [...expanded.value, id])
function ask(what: 'confirm' | 'discard') {
  withChanged.value = false
  withRetired.value = false
  error.value = ''
  asking.value = what
}

async function decide() {
  const action = asking.value
  if (!action || busy.value || !willDo.value) return
  busy.value = true
  error.value = ''
  result.value = null
  // The kinds left out in the dialog are not sent: they simply stay in the list.
  const ids = selected.value.filter(r => action === 'discard' || kinds.value.includes(r.kind)).map(r => r.e.id)
  const r = await decideAll(body => api<KnowledgeDecideResult>(`/projects/${props.projectId}/knowledge/decide`, { method: 'POST', body }), action, ids, kinds.value)
  busy.value = false
  if (r.done.length || r.skipped.length) result.value = { ...r, action }
  if (r.failed) error.value = agentErrorText(r.failed, t, te)
  if (!r.failed || r.done.length) {
    asking.value = null
    picked.value = []
    emit('changed')
  }
}
function openRow(ev: MouseEvent, id: string) {
  if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return
  ev.preventDefault()
  emit('open', id)
}
/** The design document reads as its prose; its values are checked on its own page. */
const textOf = (e: KnowledgeEntry) => renderMarkdownDoc(e.topic === 'design' ? splitDesignDoc(e.body).prose : e.body).html
const sourceText = (s: KnowledgeEntry['sources'][number]) => ('repo' in s ? s.path : 'url' in s ? s.url.replace(/^https?:\/\//, '') : '')
</script>

<template>
  <div class="rl" data-testid="review-list">
    <div class="rl__filters" role="group" :aria-label="t('knowledge.bulk.kind')">
      <v-chip :variant="kind ? 'outlined' : 'flat'" :color="kind ? undefined : 'primary'" size="small" :aria-pressed="!kind" data-testid="kind-all" @click="kind = null">{{ t('knowledge.bulk.all') }} {{ entries.length }}</v-chip>
      <template v-for="k in PROPOSAL_KINDS" :key="k">
        <v-chip v-if="counts[k]" :variant="kind === k ? 'flat' : 'outlined'" :color="kind === k ? 'primary' : undefined" :prepend-icon="PROPOSAL_ICONS[k]" size="small" :aria-pressed="kind === k" :data-testid="`kind-${k}`" @click="kind = kind === k ? null : k">{{ t(`knowledge.bulk.kinds.${k}`) }} {{ counts[k] }}</v-chip>
      </template>
    </div>

    <v-alert v-if="result" :type="result.skipped.length ? 'warning' : 'success'" variant="tonal" density="compact" class="mb-3" closable data-testid="bulk-result" @click:close="result = null">
      {{ t(`knowledge.bulk.done.${result.action}`, { n: result.done.length }) }}
      <template v-if="result.skipped.length">
        {{ t('knowledge.bulk.skipped', { n: result.skipped.length }) }}
        <ul class="rl__skipped"><li v-for="s in result.skipped" :key="s.id">{{ s.title || t('knowledge.bulk.unnamed') }} — {{ t(`knowledge.bulk.skip.${s.reason}`) }}</li></ul>
      </template>
    </v-alert>
    <v-alert v-if="error && !asking" type="error" variant="tonal" density="compact" class="mb-3" data-testid="bulk-error">{{ error }}</v-alert>

    <div v-if="canDecide" class="rl__bar">
      <v-checkbox :model-value="allPicked" :indeterminate="!allPicked && selected.length > 0" :label="selected.length ? t('knowledge.bulk.selected', { n: selected.length, total: rows.length }) : t('knowledge.bulk.selectAll', { n: rows.length })" density="compact" hide-details data-testid="select-all" @update:model-value="picked = allPicked ? [] : rows.map(r => r.e.id)" />
      <div class="rl__buttons">
        <v-btn variant="outlined" :disabled="!selected.length" data-testid="bulk-discard" @click="ask('discard')">{{ t('knowledge.bulk.discard') }}</v-btn>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-check-all" :disabled="!selected.length" data-testid="bulk-confirm" @click="ask('confirm')">{{ t('knowledge.confirm') }}</v-btn>
      </div>
    </div>

    <ul class="rl__rows">
      <li v-for="r in page" :key="r.e.id" class="rl__row" :data-kind="r.kind" data-testid="review-row">
        <v-checkbox-btn v-if="canDecide" v-model="picked" :value="r.e.id" :aria-label="t('knowledge.bulk.pick', { title: r.e.title })" density="compact" class="rl__check" data-testid="review-pick" />
        <div class="rl__main">
          <div class="rl__line">
            <v-chip size="x-small" variant="tonal" :color="r.kind === 'new' ? 'success' : r.kind === 'changed' ? 'ai' : 'warning'" :prepend-icon="PROPOSAL_ICONS[r.kind]">{{ t(`knowledge.bulk.kinds.${r.kind}`) }}</v-chip>
            <a :href="knowledgeHref(projectId, r.e.id)" class="rl__title" @click="openRow($event, r.e.id)">{{ r.e.title }}</a>
          </div>
          <p v-if="r.e.proposalReason" class="rl__reason" data-testid="review-reason">{{ r.e.proposalReason }}</p>
          <p v-if="r.e.supersedesId && !r.current" class="rl__reason text-warning" data-testid="review-conflict">{{ t('knowledge.bulk.conflict') }}</p>
          <div class="rl__meta">
            <span>{{ t(`knowledge.types.${r.e.type}`) }}</span>
            <span v-if="r.e.sourceRef?.startsWith('screen:')" data-testid="review-from-files"><v-icon icon="mdi-file-document-check-outline" size="14" aria-hidden="true" /> {{ t('knowledge.files.chip') }}</span>
            <template v-for="(s, i) in r.e.sources.filter(sourceText).slice(0, 3)" :key="i">
              <a v-if="sourceHref(s, repos, projectId)" :href="sourceHref(s, repos, projectId)!" target="_blank" rel="noopener noreferrer">{{ sourceText(s) }}</a>
              <span v-else>{{ sourceText(s) }}</span>
            </template>
          </div>
          <div v-if="expanded.includes(r.e.id)" class="rl__text" data-testid="review-text">
            <KnowledgeVersionDiff v-if="r.kind === 'changed' && r.current" :old-title="r.current.title" :old-body="r.current.body" :new-title="r.e.title" :new-body="r.e.body" />
            <KnowledgeArticle v-else :html="textOf(r.e)" />
          </div>
        </div>
        <v-btn variant="text" size="small" color="primary" class="rl__more" :aria-expanded="expanded.includes(r.e.id)" data-testid="review-expand" @click="toggle(r.e.id)">{{ t(expanded.includes(r.e.id) ? 'knowledge.bulk.hide' : r.kind === 'changed' ? 'knowledge.bulk.compare' : 'knowledge.bulk.read') }}</v-btn>
      </li>
    </ul>
    <div v-if="rows.length > shown" class="text-center mt-3">
      <v-btn variant="outlined" size="small" data-testid="review-more" @click="shown += PAGE">{{ t('knowledge.list.more', { n: Math.min(PAGE, rows.length - shown), left: rows.length - shown }) }}</v-btn>
    </div>

    <ConfirmDialog
      :model-value="!!asking"
      :title="t(asking === 'discard' ? 'knowledge.bulk.discardTitle' : 'knowledge.bulk.confirmTitle', { n: selected.length })"
      :text="asking === 'discard' ? t('knowledge.bulk.discardText') : chosen.new ? t('knowledge.bulk.confirmText', { n: chosen.new }) : t('knowledge.bulk.confirmPick')"
      :confirm-label="t(asking === 'discard' ? 'knowledge.bulk.discardN' : 'knowledge.bulk.confirmN', { n: willDo })"
      :destructive="asking === 'discard'"
      :disabled="!willDo"
      :busy="busy"
      :error="error"
      confirm-testid="bulk-ok"
      @update:model-value="v => { if (!v) asking = null }"
      @confirm="decide"
    >
      <template v-if="asking === 'confirm'">
        <v-checkbox v-if="chosen.changed" v-model="withChanged" :label="t('knowledge.bulk.withChanged', { n: chosen.changed })" density="compact" hide-details data-testid="with-changed" />
        <v-checkbox v-if="chosen.retired" v-model="withRetired" :label="t('knowledge.bulk.withRetired', { n: chosen.retired })" density="compact" hide-details data-testid="with-retired" />
      </template>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
.rl__filters { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.rl__bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; padding: 4px 0; }
.rl__bar > :first-child { flex: 0 1 auto; }
.rl__buttons { display: flex; gap: 8px; }
.rl__rows { list-style: none; margin: 0; padding: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); }
.rl__row { display: flex; align-items: flex-start; gap: 4px; padding: 10px 12px; }
.rl__row + .rl__row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rl__check { flex: none; margin-top: -4px; }
.rl__main { flex: 1 1 auto; min-width: 0; }
.rl__line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.rl__title { color: inherit; font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
.rl__title:hover { color: rgb(var(--v-theme-primary)); }
.rl__reason { margin: 4px 0 0; font-size: .875rem; overflow-wrap: anywhere; }
.rl__meta { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-top: 4px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); overflow-wrap: anywhere; }
.rl__meta > * { min-width: 0; }
.rl__meta a { color: rgb(var(--v-theme-primary)); text-decoration: none; }
.rl__text { margin-top: 10px; max-height: 480px; overflow-y: auto; }
.rl__more { flex: none; }
.rl__skipped { margin: 4px 0 0; padding-left: 18px; max-height: 200px; overflow-y: auto; }
@media (max-width: 599px) {
  .rl__row { flex-wrap: wrap; }
  .rl__main { flex: 1 1 calc(100% - 44px); }
  .rl__more { margin-left: 32px; }
  .rl__buttons { width: 100%; }
  .rl__buttons .v-btn { flex: 1 1 0; }
}
</style>
