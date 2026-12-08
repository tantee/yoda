<script setup lang="ts">
import type { AgendaItem, Deck, DeckResponse, DeckVersionSummary, Slide } from '@yoda/shared'

/**
 * An agenda item's deck (1.58): the slides, edited by the item's editors (each save a new version), one slide or the
 * whole deck prepared again by the AI, the version history, and PPTX / PDF export. Thai first; dark blue, blue, grey.
 */
const { t } = useI18n()
const route = useRoute()
const api = useApi()
const { downloadPath } = useUpload()
const { dateTime: fmt } = useDateFormat()
const id = route.params.id as string

const item = ref<AgendaItem | null>(null)
const res = ref<DeckResponse | null>(null)
useBreadcrumb(() => (item.value ? [{ label: item.value.agendaTitle, to: `/agendas/${item.value.agendaId}` }, { label: t('deck.title') }] : []))
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const error = ref('')
const busy = ref(false)
const selected = ref(0)
const draft = ref<Deck | null>(null)
const dirty = ref(false)
const regenOpen = ref(false)
const regenSlide = ref<string | null>(null)
const instruction = ref('')
const versionsOpen = ref(false)
const versions = ref<DeckVersionSummary[]>([])

const deck = computed(() => draft.value ?? res.value?.deck ?? null)
const images = useDeckImages(deck)
const slide = computed(() => deck.value?.slides[selected.value] ?? null)
const pending = computed(() => res.value?.state === 'pending')

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const [i, r] = await Promise.all([api<AgendaItem>(`/agenda-items/${id}`), api<DeckResponse>(`/agenda-items/${id}/deck`)])
    if (mine !== seq) return
    item.value = i
    res.value = r
    if (!dirty.value) draft.value = null
    selected.value = Math.min(selected.value, Math.max((r.deck?.slides.length ?? 1) - 1, 0))
    loadError.value = ''
  } catch (e) {
    if (mine !== seq) return
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}
let timer: ReturnType<typeof setTimeout> | null = null
function loadSoon() {
  if (timer) clearTimeout(timer)
  timer = setTimeout(load, 200)
}
onMounted(load)
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})
useLiveEvents((e) => {
  if (e.type === 'discussion.agenda_item') loadSoon()
}, loadSoon)

/** Edits go to a copy of the deck until saved. */
function edit(fn: (s: Slide) => void) {
  if (!deck.value || !slide.value) return
  const copy: Deck = JSON.parse(JSON.stringify(deck.value))
  fn(copy.slides[selected.value]!)
  draft.value = copy
  dirty.value = true
}
const bulletsText = computed({
  get: () => slide.value?.bullets.map(b => b.text).join('\n') ?? '',
  set: (v: string) =>
    edit((s) => {
      // Each line a bullet, keeping the source the line had (empty lines are dropped when saved).
      s.bullets = v.split('\n').slice(0, 12).map((text, i) => ({ text: text.slice(0, 300), source: s.bullets[i]?.source ?? null }))
    }),
})
function move(by: -1 | 1) {
  if (!deck.value) return
  const to = selected.value + by
  if (to < 0 || to >= deck.value.slides.length) return
  const copy: Deck = JSON.parse(JSON.stringify(deck.value))
  const [s] = copy.slides.splice(selected.value, 1)
  copy.slides.splice(to, 0, s!)
  draft.value = copy
  dirty.value = true
  selected.value = to
}
function removeSlide() {
  if (!deck.value || deck.value.slides.length <= 1) return
  const copy: Deck = JSON.parse(JSON.stringify(deck.value))
  copy.slides.splice(selected.value, 1)
  draft.value = copy
  dirty.value = true
  selected.value = Math.min(selected.value, copy.slides.length - 1)
}
function discard() {
  draft.value = null
  dirty.value = false
}
async function save() {
  if (!draft.value) return
  busy.value = true
  error.value = ''
  try {
    const { sources: _s, ...rest } = draft.value
    const body = { ...rest, slides: rest.slides.map(sl => ({ ...sl, bullets: sl.bullets.filter(b => b.text.trim()) })) }
    res.value = await api<DeckResponse>(`/agenda-items/${id}/deck`, { method: 'PUT', body: { baseVersion: res.value?.version ?? null, deck: body } })
    draft.value = null
    dirty.value = false
  } catch (e) {
    error.value = (e as { data?: { reason?: string } }).data?.reason === 'version_conflict' ? t('deck.conflict') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function openRegen(key: string | null) {
  regenSlide.value = key
  instruction.value = ''
  regenOpen.value = true
}
async function regenerate() {
  busy.value = true
  error.value = ''
  try {
    const url = regenSlide.value ? `/agenda-items/${id}/deck/slides/${regenSlide.value}/regenerate` : `/agenda-items/${id}/deck/generate`
    res.value = await api<DeckResponse>(url, { method: 'POST', body: { instruction: instruction.value.trim() } })
    regenOpen.value = false
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`deck.refused.${reason}`, t(errorKey(e))) : t(errorKey(e))
    regenOpen.value = false
  } finally {
    busy.value = false
  }
}
async function openVersions() {
  versionsOpen.value = true
  versions.value = await api<DeckVersionSummary[]>(`/agenda-items/${id}/deck/versions`).catch(() => [])
}
async function restore(v: number) {
  busy.value = true
  try {
    res.value = await api<DeckResponse>(`/agenda-items/${id}/deck/versions/${v}/restore`, { method: 'POST' })
    draft.value = null
    dirty.value = false
    versionsOpen.value = false
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
async function pptx() {
  error.value = ''
  try {
    await downloadPath(`/agenda-items/${id}/deck.pptx`, `${(deck.value?.title ?? 'deck').slice(0, 80)}.pptx`)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}
const printPdf = () => window.print()
onBeforeRouteLeave(() => (dirty.value ? window.confirm(t('deck.leaveUnsaved')) : true))
</script>

<template>
  <div>
    <div class="no-print">
      <ErrorState v-if="!res && loadError" :error="loadFailure" data-testid="load-error" @retry="load" />
      <SkeletonDetail v-else-if="!res" />
    </div>
    <template v-if="res && item">
      <div class="no-print">
        <PageHeader :title="item.question">
          <template #context>
            <v-chip size="small" variant="tonal" color="primary" prepend-icon="mdi-presentation">{{ t('deck.title') }}</v-chip>
            <v-chip v-if="res.origin" size="small" variant="outlined" data-testid="deck-origin">{{ t(`deck.origin.${res.origin}`) }} · v{{ res.version }}</v-chip>
          </template>
          <template #actions>
            <v-btn color="primary" prepend-icon="mdi-play" :to="`/agenda-items/${id}/present`" :disabled="!deck" data-testid="deck-present-btn">{{ t('deck.present') }}</v-btn>
            <v-btn variant="outlined" prepend-icon="mdi-microsoft-powerpoint" :disabled="!deck" data-testid="deck-pptx" @click="pptx">PPTX</v-btn>
            <v-btn variant="outlined" prepend-icon="mdi-file-pdf-box" :disabled="!deck" data-testid="deck-pdf" @click="printPdf">PDF</v-btn>
            <v-menu location="bottom end">
              <template #activator="{ props: act }">
                <v-btn v-bind="act" icon="mdi-dots-horizontal" variant="outlined" size="small" :aria-label="t('discussions.more')" data-testid="deck-more" />
              </template>
              <v-list density="compact">
                <v-list-item v-if="res.canEdit" prepend-icon="mdi-creation-outline" :disabled="pending || busy" :title="t('deck.regenerateAll')" data-testid="deck-regen-all" @click="openRegen(null)" />
                <v-list-item prepend-icon="mdi-history" :title="t('deck.versions')" data-testid="deck-versions" @click="openVersions" />
              </v-list>
            </v-menu>
          </template>
          <template #meta>
            <span><v-icon icon="mdi-calendar-clock-outline" size="16" aria-hidden="true" /> <NuxtLink :to="`/agendas/${item.agendaId}`">{{ item.agendaTitle }}</NuxtLink> · {{ fmt(item.meetingAt) }}</span>
            <span><v-icon icon="mdi-forum-outline" size="16" aria-hidden="true" /> <NuxtLink :to="`/discussions/${item.discussionId}`">{{ t('deck.topic') }}</NuxtLink></span>
            <span v-if="res.updatedAt">{{ t('deck.updated', { date: fmt(res.updatedAt), name: res.updatedByName ?? 'AI' }) }}</span>
          </template>
        </PageHeader>

        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="deck-error">{{ error }}</v-alert>
        <v-alert v-if="pending" type="info" variant="tonal" density="compact" class="mb-3" data-testid="deck-pending">
          <v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ res.pendingSlide ? t('deck.pendingSlide') : t('deck.pending') }}
        </v-alert>
        <v-alert v-else-if="res.state === 'failed'" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="deck-failed">
          {{ t('deck.failed', { reason: t(`deck.reason.${res.reason ?? 'failed'}`) }) }}<span v-if="res.failClass"> ({{ res.failClass }})</span>
        </v-alert>
        <!-- 1.64.0: how the AI prepared the slides step by step (live while it works); whoever may edit may stop it. -->
        <AiWorkLog :agenda-item-id="id" :can-stop="res.canEdit" class="mb-3" @ended="load" />
        <v-alert v-if="res.origin === 'plain' && res.reason" type="info" variant="outlined" density="compact" class="mb-3" data-testid="deck-plain">{{ t('deck.plainBecause', { reason: t(`deck.reason.${res.reason}`) }) }}</v-alert>
        <v-alert v-if="deck?.slides.some(s => s.aiSuggested)" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-robot-outline">{{ t('deck.aiNote') }}</v-alert>

        <div v-if="deck" class="deck-edit">
          <ol class="deck-thumbs" :aria-label="t('deck.slides')" data-testid="deck-thumbs">
            <li v-for="(s, i) in deck.slides" :key="s.key">
              <button type="button" class="deck-thumb" :class="{ 'deck-thumb--on': i === selected }" :aria-current="i === selected ? 'true' : undefined" @click="selected = i">
                <span class="deck-thumb__n tabular-nums">{{ i + 1 }}</span>
                <DeckSlideView :deck="deck" :slide="s" :n="i + 1" :images="images" thumb />
              </button>
            </li>
          </ol>
          <div v-if="slide" class="deck-main">
            <DeckSlideView :deck="deck" :slide="slide" :n="selected + 1" :images="images" data-testid="deck-slide" />
            <div class="deck-notes">
              <div class="text-caption text-medium-emphasis mb-1">{{ t('deck.notes') }}</div>
              <v-textarea v-if="res.canEdit" :model-value="slide.notes" rows="2" auto-grow density="compact" hide-details :aria-label="t('deck.notes')" data-testid="deck-notes-edit" @update:model-value="(v: string) => edit(s => { s.notes = v.slice(0, 2000) })" />
              <p v-else class="pre mb-0">{{ slide.notes || t('deck.noNotes') }}</p>
            </div>
            <v-card v-if="res.canEdit" class="deck-panel" data-testid="deck-panel">
              <div class="card-head">
                <h2>{{ t('deck.editSlide', { n: selected + 1 }) }}</h2>
                <div class="d-flex ga-1">
                  <v-btn size="small" variant="text" icon="mdi-arrow-up" :disabled="selected === 0" :aria-label="t('deck.moveUp')" @click="move(-1)" />
                  <v-btn size="small" variant="text" icon="mdi-arrow-down" :disabled="selected >= deck.slides.length - 1" :aria-label="t('deck.moveDown')" @click="move(1)" />
                  <v-btn size="small" variant="text" icon="mdi-delete-outline" :disabled="deck.slides.length <= 1" :aria-label="t('deck.removeSlide')" @click="removeSlide" />
                </div>
              </div>
              <div class="card-body">
                <v-text-field :model-value="slide.title" :label="t('deck.slideTitle')" density="compact" maxlength="120" data-testid="deck-title-edit" @update:model-value="(v: string) => edit(s => { s.title = v })" />
                <v-text-field :model-value="slide.subtitle" :label="t('deck.slideSubtitle')" density="compact" maxlength="200" @update:model-value="(v: string) => edit(s => { s.subtitle = v })" />
                <v-textarea v-if="!['options', 'table', 'image'].includes(slide.layout) || slide.bullets.length" v-model="bulletsText" :label="t('deck.bullets')" :hint="t('deck.bulletsHint')" persistent-hint rows="3" auto-grow density="compact" data-testid="deck-bullets-edit" />
                <div class="d-flex flex-wrap ga-2 mt-3">
                  <v-btn color="primary" :disabled="!dirty" :loading="busy" prepend-icon="mdi-content-save-outline" data-testid="deck-save" @click="save">{{ t('deck.save') }}</v-btn>
                  <v-btn v-if="dirty" variant="text" @click="discard">{{ t('deck.discard') }}</v-btn>
                  <v-spacer />
                  <v-btn variant="tonal" prepend-icon="mdi-creation-outline" :disabled="dirty || pending || busy || !!item.deckWithheld" data-testid="deck-regen-slide" @click="openRegen(slide.key)">{{ t('deck.regenerateSlide') }}</v-btn>
                </div>
              </div>
            </v-card>
            <div v-if="deck.sources.length" class="deck-sources">
              <h3>{{ t('deck.sources') }}</h3>
              <ul>
                <li v-for="s in deck.sources" :key="s.id"><strong>{{ s.id }}</strong> {{ t(`deck.sourceKind.${s.kind}`) }}: {{ s.title }}</li>
              </ul>
            </div>
          </div>
        </div>
        <EmptyState v-else icon="mdi-presentation" :title="t('deck.empty')" />
      </div>

      <!-- PDF: the browser prints one slide per landscape page. -->
      <div v-if="deck" class="print-only deck-print">
        <div v-for="(s, i) in deck.slides" :key="s.key" class="deck-print__page">
          <DeckSlideView :deck="deck" :slide="s" :n="i + 1" :images="images" />
        </div>
      </div>

      <AppDialog v-model="regenOpen" :title="regenSlide ? t('deck.regenerateSlide') : t('deck.regenerateAll')" size="form">
        <p class="text-body-2 mb-3">{{ regenSlide ? t('deck.regenSlideText') : t('deck.regenAllText', { n: res.runsLeft }) }}</p>
        <v-textarea v-model="instruction" :label="t('deck.instruction')" :hint="t('deck.instructionHint')" persistent-hint rows="2" maxlength="500" counter data-testid="deck-instruction" />
        <template #actions>
          <v-btn variant="text" @click="regenOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" :loading="busy" data-testid="deck-regen-submit" @click="regenerate">{{ t('deck.regenerate') }}</v-btn>
        </template>
      </AppDialog>
      <AppDialog v-model="versionsOpen" :title="t('deck.versions')" size="form">
        <v-list density="compact" data-testid="deck-version-list">
          <v-list-item v-for="v in versions" :key="v.version" :title="`v${v.version} · ${t(`deck.origin.${v.origin}`)}`" :subtitle="`${fmt(v.createdAt)} · ${v.createdByName ?? 'AI'} · ${t('deck.slideCount', { n: v.slides })}`">
            <template #append>
              <v-chip v-if="v.version === res.version" size="x-small" color="primary" variant="tonal">{{ t('deck.current') }}</v-chip>
              <v-btn v-else-if="res.canEdit" size="small" variant="text" :loading="busy" @click="restore(v.version)">{{ t('deck.restore') }}</v-btn>
            </template>
          </v-list-item>
        </v-list>
      </AppDialog>
    </template>
  </div>
</template>

<style scoped>
.deck-edit { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: 16px; align-items: start; }
.deck-thumbs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; max-height: calc(100vh - 200px); overflow: auto; }
.deck-thumb { position: relative; display: block; width: 100%; padding: 3px; border: 2px solid transparent; border-radius: 8px; background: none; cursor: pointer; }
.deck-thumb--on { border-color: rgb(var(--v-theme-primary)); }
.deck-thumb__n { position: absolute; left: 6px; top: 6px; z-index: 1; font-size: .6875rem; background: rgba(11, 42, 74, .8); color: #fff; border-radius: 4px; padding: 0 4px; }
.deck-main { min-width: 0; display: flex; flex-direction: column; gap: 12px; }
.deck-notes { padding: 8px 12px; border-left: 3px solid #1F5FA8; background: rgba(var(--v-theme-on-surface), .03); }
.deck-sources h3 { font-size: .875rem; margin: 0 0 4px; }
.deck-sources ul { margin: 0; padding-left: 18px; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.pre { white-space: pre-wrap; }
@media (max-width: 959px) {
  .deck-edit { grid-template-columns: minmax(0, 1fr); }
  .deck-thumbs { flex-direction: row; max-height: none; overflow-x: auto; }
  .deck-thumbs > li { flex: 0 0 140px; }
}
</style>

<style>
.deck-print { display: none; }
@media print {
  @page { size: A4 landscape; margin: 8mm; }
  .no-print, .v-app-bar, .v-navigation-drawer, .v-bottom-navigation, .skip-link { display: none !important; }
  .deck-print { display: block; }
  .v-main { padding: 0 !important; --v-layout-left: 0px !important; --v-layout-top: 0px !important; }
  .app-content { padding: 0 !important; }
  .deck-print__page { break-after: page; width: 100%; }
  .deck-print__page .slide { box-shadow: none; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
}
</style>
