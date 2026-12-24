<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, useDateFormat, useI18n, watch } from '#imports'
import { shown, WORKSPACE_HEARTBEAT_MS, type WorkspaceAutoSketch, type WorkspaceMockDoc, type WorkspaceModel, type ScreenPin, type ScreenPinInput, type WorkspaceScreenRound, type WsChange } from '@yoda/shared'
import { clickThrough, pinsOfScreen, screenRows } from '~/utils/mockFrame'
import { handIdle, WORKSPACE_TEAM } from '~/utils/workspaceTeam'

/**
 * The mock UI tab (หน้าจอจำลอง, requirements workspace §4.3, §8): the screens of the version on the left with the
 * stories each shows, the selected screen in a device frame (desktop or phone) with its states, pins, and "ลองกดตาม
 * flow" (click through the screens by their `data-goto` links). Editors sketch a screen with the AI, send screens to a
 * runner to polish, and turn pins into questions; in the requester's plain view (`plain`) only pins are offered.
 * 1.96.0: editors also edit a screen's page by hand (`WorkspaceScreenEditor`) and save it as its next round.
 */
const props = defineProps<{
  model: WorkspaceModel
  rounds: WorkspaceScreenRound[]
  pins: ScreenPin[]
  loadDoc: (roundId: string, state: string | null) => Promise<WorkspaceMockDoc>
  canEdit: boolean
  canPin: boolean
  sketchesLeft: number
  /** Yoda sketching several screens in a row (1.117.21): running, or what the last run left out. */
  autoSketch?: WorkspaceAutoSketch | null
  /** Offer to sketch every screen without a picture (the main line's newest version only). */
  canSketchAll?: boolean
  polish: boolean
  busy: boolean
  error: string
  plain?: boolean
  /** For the link to the project's design document (staff). */
  projectId?: string
  initialScreen?: string
  initialDevice?: 'desktop' | 'phone'
  /** The version a hand edit is made from (the head looked at), and what changed in it (screens marked). */
  base?: number
  /** The base's revision as read (`headRev`), sent back with a hand save (1.98.0: required). */
  rev?: string
  changes?: Map<string, WsChange> | null
  /** Open the hand editor on the first screen's page with this element selected (the mockup's screenshots). */
  initialEdit?: string
}>()
const emit = defineEmits<{
  sketch: [screen: string, request: string]
  sketchAll: []
  polish: [screens: string[], note: string]
  pin: [input: ScreenPinInput]
  pinAction: [id: string, action: 'resolve' | 'question' | 'reopen']
  open: [id: string]
  add: []
  image: [attachmentId: string, title: string]
  /** A page edited by hand; `done` gets '' when it was kept, else what went wrong (the editor stays open). */
  hand: [input: { screen: string; baseRoundId: string; base: number; rev: string; html: string }, done: (error: string) => void]
}>()
const { t } = useI18n()
const { dateTime } = useDateFormat()

const rows = computed(() => screenRows(props.model, props.rounds))
const selected = ref<string | null>(props.initialScreen ?? null)
watch(
  rows,
  (list) => {
    if (!list.some((r) => r.id === selected.value)) selected.value = list.find((r) => r.ready)?.id ?? list[0]?.id ?? null
  },
  { immediate: true },
)
const row = computed(() => rows.value.find((r) => r.id === selected.value) ?? null)
/** Being drawn, or waiting its turn, in the run of sketches (1.117.21). */
const comingUp = (key: string) => !!props.autoSketch?.running && props.autoSketch.screens.includes(key)
const noPicture = computed(() => rows.value.filter((r) => !r.ready && !r.pending))
const offerAll = computed(() => !!props.canSketchAll && props.canEdit && !props.plain && !props.autoSketch?.running && noPicture.value.length > 0)
const screen = computed(() => props.model.screens.find((s) => s.id === selected.value) ?? null)
const device = ref<'desktop' | 'phone'>(props.initialDevice ?? 'desktop')
const state = ref<string | null>(null)
const doc = ref<WorkspaceMockDoc | null>(null)
const docError = ref(false)
const pinMode = ref(false)
const through = ref(false)
const request = ref('')
const draft = ref<{ x: number; y: number } | null>(null)
const draftText = ref('')
const active = ref<string | null>(null)
const polishOpen = ref(false)
const polishPick = ref<string[]>([])
const polishNote = ref('')

let seq = 0
watch(
  () => row.value?.ready?.id ?? null,
  async (roundId) => {
    const mine = ++seq
    doc.value = null
    docError.value = false
    draft.value = null
    if (!roundId) return
    const states = row.value?.ready?.states ?? []
    state.value = states[0]?.id ?? null
    try {
      const d = await props.loadDoc(roundId, state.value)
      if (mine === seq) doc.value = d
    } catch {
      if (mine === seq) docError.value = true
    }
  },
  { immediate: true },
)
// ---- the hand editor (1.96.0): it keeps the page it started from, whatever arrives meanwhile
const editing = ref<{ screen: string; roundId: string; doc: string; base: number; rev: string } | null>(null)
const handBusy = ref(false)
const handError = ref('')
const handDirty = ref(false)
const stale = computed(() => !!editing.value && row.value?.ready?.id !== editing.value.roundId)
// 1.98.0: one person at a time edits a screen by hand (the soft lock, D10); the page's team context takes it.
const team = inject(WORKSPACE_TEAM, null)
const lockOf = (key: string) => team?.part.value?.screenLocks.find((l) => l.screenKey === key && !l.mine) ?? null
const locked = ref<{ holder: string; canTakeOver: boolean } | null>(null)
let lockTimer: ReturnType<typeof setInterval> | null = null
// Review of #193, L2 (1.98.1): the last input anywhere on the page while the hand editor is open.
let lastInput = Date.now()
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const
const onInput = () => (lastInput = Date.now())
function watchInput(on: boolean) {
  if (typeof window === 'undefined') return
  for (const ev of INPUT_EVENTS) {
    if (on) window.addEventListener(ev, onInput, { capture: true, passive: true })
    else window.removeEventListener(ev, onInput, { capture: true })
  }
}
async function startEdit(takeOver = false) {
  const r = row.value?.ready
  if (!r || !doc.value || doc.value.id !== r.id || !selected.value) return
  const key = selected.value
  if (team) {
    const res = await team.lockScreen(key, takeOver)
    if (!res.ok) return void (locked.value = { holder: res.holder, canTakeOver: res.canTakeOver })
  }
  locked.value = null
  if (selected.value !== key || row.value?.ready?.id !== r.id || !doc.value) return team?.unlockScreen(key)
  editing.value = { screen: key, roundId: r.id, doc: doc.value.doc, base: props.base ?? 0, rev: props.rev ?? '' }
  handError.value = ''
  pinMode.value = false
  through.value = false
}
watch(selected, () => (locked.value = null))
watch(editing, (now, before) => {
  if (before && before.screen !== now?.screen) team?.unlockScreen(before.screen)
  if (lockTimer) clearInterval(lockTimer)
  lockTimer = null
  watchInput(false)
  team?.report({ tab: 'screens', elementId: now?.screen ?? null, editing: !!now })
  if (!now || !team) return
  lastInput = Date.now()
  watchInput(true)
  // The editor's heartbeat keeps the lock; when someone took it over, the editor says so (its edits stay to copy).
  lockTimer = setInterval(async () => {
    // A hidden tab lets the lock run out (2 minutes), so an editor left open overnight frees the screen (review of
    // #193, L2); the next refresh when the tab shows again takes it back if nobody else did.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    // A visible tab nobody touched for a while does the same (1.98.1); the next input takes it back the same way.
    if (handIdle(lastInput, Date.now())) return
    const res = await team.lockScreen(now.screen)
    if (!res.ok) handError.value = t('workspace.team.locked', { name: res.holder })
  }, WORKSPACE_HEARTBEAT_MS)
})
onBeforeUnmount(() => {
  if (lockTimer) clearInterval(lockTimer)
  watchInput(false)
  if (editing.value) team?.unlockScreen(editing.value.screen)
})
function saveHand(html: string) {
  const e = editing.value
  if (!e) return
  handBusy.value = true
  handError.value = ''
  emit('hand', { screen: e.screen, baseRoundId: e.roundId, base: e.base, rev: e.rev, html }, (err) => {
    handBusy.value = false
    if (err) handError.value = err
    else editing.value = null
  })
}
let opened = false
watch(doc, (d) => {
  if (opened || props.initialEdit === undefined || !d || !props.canEdit) return
  opened = true
  startEdit()
})
const otherScreens = computed(() => props.model.screens.filter((s) => s.id !== editing.value?.screen).map((s) => ({ id: s.id, title: shown(s.title) })))

const pins = computed(() => (selected.value ? pinsOfScreen(props.pins, selected.value) : []))
const elementPins = computed(() => props.pins.filter((p) => p.elementId))

function onGoto(key: string) {
  if (!through.value) return
  const next = clickThrough(props.model, key)
  if (next) selected.value = next
}
function onPin(p: { x: number; y: number }) {
  draft.value = p
  draftText.value = ''
}
function savePin() {
  const r = row.value?.ready
  if (!r || !draft.value || !draftText.value.trim()) return
  emit('pin', { roundId: r.id, state: state.value ?? undefined, x: draft.value.x, y: draft.value.y, body: draftText.value.trim() })
  draft.value = null
  pinMode.value = false
}
function sketch() {
  if (!selected.value || comingUp(selected.value)) return
  emit('sketch', selected.value, request.value.trim())
  request.value = ''
}
function openPolish() {
  polishPick.value = selected.value ? [selected.value] : []
  polishNote.value = ''
  polishOpen.value = true
}
function sendPolish() {
  if (!polishPick.value.length) return
  emit('polish', polishPick.value, polishNote.value.trim())
  polishOpen.value = false
}
const storyTitle = (id: string) => {
  const s = props.model.stories.find((x) => x.id === id)
  return s ? `${s.id} ${shown(s.title) || shown(s.want)}` : id
}
const statusText = (r: WorkspaceScreenRound | null) => {
  if (!r) return t('workspace.screens.none')
  if (r.status === 'pending') return r.source === 'runner' ? t('workspace.screens.polishing') : t('workspace.screens.sketching')
  if (r.status === 'failed') return t('workspace.screens.failed')
  return t(r.source === 'runner' ? 'workspace.screens.roundRunner' : r.source === 'hand' ? 'workspace.screens.roundHand' : 'workspace.screens.roundSketch', { n: r.round })
}
</script>

<template>
  <section class="ws-card ws-screens" data-testid="ws-screens">
    <header class="ws-card__head">
      <v-icon icon="mdi-cellphone-link" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.screens.title') }}</h2>
      <span class="ws-screens__safe text-caption"><v-icon icon="mdi-shield-lock-outline" size="14" aria-hidden="true" />{{ t('workspace.screens.isolated') }}</span>
      <v-spacer />
      <v-btn v-if="canEdit && !plain" size="small" variant="text" color="primary" prepend-icon="mdi-plus" data-testid="ws-add-screen" @click="emit('add')">{{ t('workspace.screens.add') }}</v-btn>
      <v-btn v-if="canEdit && polish && !plain && rows.length" size="small" variant="tonal" color="primary" prepend-icon="mdi-auto-fix" data-testid="ws-polish" @click="openPolish">{{ t('workspace.screens.polish') }}</v-btn>
    </header>
    <div class="ws-card__body">
      <p v-if="!rows.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="ws-screens-empty">{{ plain ? t('workspace.plain.noScreens') : t('workspace.screens.empty') }}</p>
      <v-alert v-if="offerAll && !editing" :type="autoSketch?.reason && autoSketch.reason !== 'stopped' ? 'warning' : 'info'" variant="tonal" density="compact" class="mb-3 text-body-2" icon="mdi-image-multiple-outline" data-testid="ws-sketch-all-note">
        <div class="d-flex align-center ga-2 flex-wrap">
          <span><template v-if="autoSketch?.reason">{{ t(`workspace.screens.autoEnded.${autoSketch.reason}`) }} </template>{{ t('workspace.screens.withoutPicture', { n: noPicture.length }) }}</span>
          <v-btn size="small" color="ai" variant="flat" prepend-icon="mdi-creation-outline" class="ml-auto" :loading="busy" :disabled="!sketchesLeft" data-testid="ws-sketch-all" @click="emit('sketchAll')">{{ t('workspace.screens.sketchAll') }}</v-btn>
        </div>
      </v-alert>
      <div v-if="rows.length" class="ws-screens__grid" :class="{ 'ws-screens__grid--editing': editing }">
        <nav v-if="!editing" class="ws-screens__list" :aria-label="t('workspace.screens.title')">
          <button v-for="r in rows" :key="r.id" type="button" class="ws-screens__item" :class="{ 'ws-screens__item--on': r.id === selected, 'ws-new': changes?.get(r.id) === 'added', 'ws-changed': changes?.get(r.id) === 'changed' }" :data-testid="`ws-screen-${r.id}`" @click="selected = r.id">
            <span class="ws-screens__name"><b>{{ r.id }}</b> {{ r.title }}<WorkspaceOthersOn :id="r.id" /><v-icon v-if="lockOf(r.id)" icon="mdi-lock-outline" size="14" class="ml-1" :title="t('workspace.team.locked', { name: lockOf(r.id)!.name })" :data-testid="`ws-screen-locked-${r.id}`" /><WorkspaceChangeMark :change="changes?.get(r.id)" class="ml-1" :data-testid="`ws-screen-changed-${r.id}`" /></span>
            <span class="text-caption text-medium-emphasis">{{ !r.ready && comingUp(r.id) ? t('workspace.screens.sketching') : statusText(r.ready ?? r.pending) }}<template v-if="r.pending && r.ready"> · {{ statusText(r.pending) }}</template></span>
            <span v-if="r.stories.length" class="ws-screens__stories">
              <span v-for="sid in r.stories.slice(0, 4)" :key="sid" class="ws-screens__story">{{ sid }}</span>
            </span>
          </button>
        </nav>

        <div v-if="row && screen" class="ws-screens__main">
          <div class="ws-screens__bar">
            <v-btn-toggle v-model="device" density="compact" mandatory variant="outlined" divided>
              <v-btn value="desktop" size="small" prepend-icon="mdi-monitor" :aria-label="t('workspace.screens.desktop')">{{ t('workspace.screens.desktop') }}</v-btn>
              <v-btn value="phone" size="small" prepend-icon="mdi-cellphone" :aria-label="t('workspace.screens.phone')">{{ t('workspace.screens.phone') }}</v-btn>
            </v-btn-toggle>
            <div v-if="row.ready?.states.length" class="ws-screens__states" role="group" :aria-label="t('workspace.screens.states')">
              <v-chip v-for="s in row.ready.states" :key="s.id" size="small" :color="state === s.id ? 'primary' : undefined" :variant="state === s.id ? 'flat' : 'outlined'" @click="state = s.id">{{ s.label }}</v-chip>
            </div>
            <v-spacer />
            <template v-if="!editing">
            <v-btn v-if="canEdit && !plain && row.ready" size="small" variant="tonal" color="primary" prepend-icon="mdi-cursor-default-click-outline" :disabled="!doc || doc.id !== row.ready.id" data-testid="ws-hand-edit" @click="startEdit()">{{ t('workspace.handEdit.open') }}</v-btn>
            <v-btn v-if="row.ready" size="small" :variant="through ? 'flat' : 'text'" :color="through ? 'primary' : undefined" prepend-icon="mdi-gesture-tap" data-testid="ws-click-through" @click="through = !through">{{ t('workspace.screens.clickThrough') }}</v-btn>
            <v-btn v-if="row.ready && (canPin || canEdit)" size="small" :variant="pinMode ? 'flat' : 'text'" :color="pinMode ? 'warning' : undefined" prepend-icon="mdi-map-marker-plus-outline" data-testid="ws-pin-mode" @click="pinMode = !pinMode">{{ t('workspace.screens.pin') }}</v-btn>
            <v-btn v-if="canEdit && !plain" size="small" variant="text" prepend-icon="mdi-pencil-outline" @click="emit('open', row.id)">{{ t('workspace.screens.editScreen') }}</v-btn>
            </template>
          </div>
          <p v-if="shown(screen.detail)" class="text-body-2 text-medium-emphasis mb-2">{{ shown(screen.detail) }}</p>
          <div v-if="screen.stories.length" class="ws-screens__shows text-caption mb-2">
            {{ t('workspace.screens.shows') }}
            <span v-for="sid in screen.stories" :key="sid" class="ws-screens__story ws-screens__story--long" :title="storyTitle(sid)">{{ storyTitle(sid) }}</span>
          </div>
          <v-alert v-if="through" type="info" variant="tonal" density="compact" class="mb-2">{{ t('workspace.screens.throughHint') }}</v-alert>
          <v-alert v-if="pinMode" type="warning" variant="tonal" density="compact" class="mb-2">{{ t('workspace.screens.pinHint') }}</v-alert>

          <v-alert v-if="locked && !editing" type="warning" variant="tonal" density="compact" class="mb-2 text-body-2" icon="mdi-lock-outline" data-testid="ws-screen-locked">
            <div class="d-flex align-center ga-2 flex-wrap">
              <span><strong>{{ t('workspace.team.locked', { name: locked.holder }) }}</strong> {{ t('workspace.team.lockedHint') }}</span>
              <v-btn v-if="locked.canTakeOver" size="small" variant="text" color="warning" class="ml-auto" data-testid="ws-screen-take-over" @click="startEdit(true)">{{ t('workspace.team.takeOver') }}</v-btn>
            </div>
          </v-alert>
          <WorkspaceScreenEditor
            v-if="editing"
            :doc="editing.doc"
            :device="device"
            :state="state"
            :states="row.ready?.states ?? []"
            :screens="otherScreens"
            :title="t('workspace.screens.frameTitle', { id: screen.id, title: shown(screen.title) })"
            :busy="handBusy"
            :error="handError"
            :stale="stale"
            :initial-select="initialEdit || undefined"
            :kit="!!row.ready?.look"
            @save="saveHand"
            @cancel="editing = null"
            @dirty="(d: boolean) => (handDirty = d)"
          />
          <div v-else-if="row.ready">
            <WorkspaceLookNote v-if="row.ready.look" :look="row.ready.look" :plain="plain" :project-id="projectId" class="mb-2" />
            <v-alert v-if="docError" type="warning" variant="tonal" density="compact">{{ t('workspace.screens.loadFailed') }}</v-alert>
            <WorkspaceMockFrame
              v-else
              :doc="doc?.doc ?? null"
              :device="device"
              :state="state"
              :pins="pins"
              :pin-mode="pinMode"
              :active="active"
              :title="t('workspace.screens.frameTitle', { id: screen.id, title: shown(screen.title) })"
              @goto="onGoto"
              @pin="onPin"
              @open="(id: string) => (active = id)"
            />
            <div v-if="draft" class="ws-screens__draft" data-testid="ws-pin-draft">
              <v-textarea v-model="draftText" :label="t('workspace.screens.pinText')" rows="2" auto-grow autofocus counter="1000" maxlength="1000" hide-details="auto" />
              <div class="d-flex ga-2 mt-2">
                <v-spacer />
                <v-btn variant="text" @click="draft = null">{{ t('common.cancel') }}</v-btn>
                <v-btn color="primary" variant="flat" :loading="busy" :disabled="!draftText.trim()" data-testid="ws-pin-save" @click="savePin">{{ t('workspace.screens.pinSave') }}</v-btn>
              </div>
            </div>
            <div v-if="row.ready.images.length" class="ws-screens__images text-caption">
              {{ t('workspace.screens.runnerImages') }}
              <v-btn v-for="img in row.ready.images" :key="img.attachmentId" size="x-small" variant="text" prepend-icon="mdi-image-outline" @click="emit('image', img.attachmentId, img.title)">{{ img.title }}</v-btn>
            </div>
            <p class="text-caption text-medium-emphasis mt-1 mb-0">{{ t('workspace.screens.madeBy', { who: row.ready.authorName ?? t('workspace.screens.someone'), when: dateTime(row.ready.createdAt) }) }}</p>
          </div>
          <div v-else class="ws-screens__blank text-body-2 text-medium-emphasis" data-testid="ws-screen-blank">
            <v-icon icon="mdi-image-off-outline" size="32" aria-hidden="true" />
            <span>{{ row.pending ? statusText(row.pending) : comingUp(row.id) ? t('workspace.screens.comingUp') : t('workspace.screens.notYet') }}</span>
          </div>

          <div v-if="canEdit && !plain && !editing" class="ws-screens__ask">
            <v-text-field
              v-model="request"
              hide-details
              :label="row.ready ? t('workspace.screens.reviseLabel') : t('workspace.screens.sketchLabel')"
              :disabled="!sketchesLeft || busy || comingUp(row.id)"
              data-testid="ws-sketch-request"
              @keydown.enter.prevent="sketch"
            />
            <v-btn color="ai" variant="flat" prepend-icon="mdi-creation-outline" :loading="busy" :disabled="!sketchesLeft || comingUp(row.id)" data-testid="ws-sketch" @click="sketch">{{ row.ready ? t('workspace.screens.revise') : t('workspace.screens.sketch') }}</v-btn>
          </div>
          <p v-if="canEdit && !plain && !editing" class="text-caption text-medium-emphasis mt-1 mb-0">{{ sketchesLeft ? t('workspace.screens.left', { n: sketchesLeft }) : t('workspace.screens.noneLeft') }}</p>
          <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="ws-screens-error">{{ error }}</v-alert>
        </div>

        <aside v-if="!editing && (pins.length || elementPins.length)" class="ws-screens__pins" :aria-label="t('workspace.screens.pins')">
          <h3 class="text-subtitle-2 mb-2">{{ t('workspace.screens.pins') }}</h3>
          <ol class="ws-pinlist">
            <li v-for="(p, i) in pins" :key="p.id" :class="{ 'ws-pinlist__on': active === p.id }" data-testid="ws-pin-item" @click="active = p.id">
              <span class="ws-pinlist__n" :class="{ 'ws-pinlist__n--requester': p.authorKind === 'requester' }">{{ i + 1 }}</span>
              <div class="ws-pinlist__body">
                <div class="text-body-2">{{ p.body }}</div>
                <div class="text-caption text-medium-emphasis">{{ p.authorName ?? '' }}<template v-if="p.state"> · {{ p.state }}</template> · {{ t(`workspace.pinStatus.${p.status}`) }}</div>
                <div v-if="canEdit && !plain" class="ws-pinlist__actions">
                  <v-btn v-if="p.status !== 'question'" size="x-small" variant="text" @click.stop="emit('pinAction', p.id, 'question')">{{ t('workspace.screens.toQuestion') }}</v-btn>
                  <v-btn size="x-small" variant="text" @click.stop="emit('pinAction', p.id, 'resolve')">{{ t('workspace.screens.resolve') }}</v-btn>
                </div>
              </div>
            </li>
          </ol>
          <template v-if="elementPins.length && !plain">
            <h3 class="text-subtitle-2 mt-3 mb-2">{{ t('workspace.screens.elementPins') }}</h3>
            <ul class="ws-pinlist">
              <li v-for="p in elementPins" :key="p.id">
                <span class="ws-pinlist__n ws-pinlist__n--el">{{ p.elementId }}</span>
                <div class="ws-pinlist__body">
                  <div class="text-body-2">{{ p.body }}</div>
                  <div class="text-caption text-medium-emphasis">{{ p.authorName ?? '' }} · {{ t(`workspace.pinStatus.${p.status}`) }}</div>
                  <div v-if="canEdit" class="ws-pinlist__actions">
                    <v-btn v-if="p.status !== 'question'" size="x-small" variant="text" @click="emit('pinAction', p.id, 'question')">{{ t('workspace.screens.toQuestion') }}</v-btn>
                    <v-btn size="x-small" variant="text" @click="emit('pinAction', p.id, 'resolve')">{{ t('workspace.screens.resolve') }}</v-btn>
                  </div>
                </div>
              </li>
            </ul>
          </template>
        </aside>
      </div>
    </div>

    <AppDialog v-model="polishOpen" :title="t('workspace.screens.polishTitle')" size="form" :busy="busy" data-testid="ws-polish-dialog">
      <p class="text-body-2 mb-3">{{ t('workspace.screens.polishHint') }}</p>
      <v-checkbox v-for="r in rows" :key="r.id" v-model="polishPick" :value="r.id" :label="`${r.id} ${r.title}`" density="compact" hide-details :disabled="!!r.pending && r.pending.status === 'pending'" />
      <v-textarea v-model="polishNote" class="mt-3" :label="t('workspace.screens.polishNote')" rows="2" auto-grow maxlength="2000" />
      <template #actions>
        <v-btn variant="text" @click="polishOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!polishPick.length" data-testid="ws-polish-send" @click="sendPolish">{{ t('workspace.screens.polishSend') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.ws-screens__safe { display: inline-flex; align-items: center; gap: 4px; color: rgb(var(--v-theme-success)); margin-left: 8px; }
.ws-screens { container-type: inline-size; }
/* The frame gets the room: the list beside it from 860px of card, the pins beside it only from 1500px (else below). */
.ws-screens__grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.ws-screens__list { display: grid; gap: 6px; }
.ws-screens__item { text-align: left; display: grid; gap: 2px; padding: 8px 10px; border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 8px; background: none; cursor: pointer; }
.ws-screens__item--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary), 0.06); }
.ws-screens__name { font-size: 14px; }
.ws-screens__stories { display: flex; flex-wrap: wrap; gap: 4px; }
.ws-screens__story { font-size: 11px; padding: 0 6px; border-radius: 999px; background: rgb(var(--v-theme-surface-light)); }
.ws-screens__story--long { margin-left: 4px; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; vertical-align: middle; }
.ws-screens__bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.ws-screens__states { display: flex; gap: 6px; flex-wrap: wrap; }
.ws-screens__blank { display: grid; place-items: center; gap: 8px; min-height: 240px; border: 1px dashed rgb(var(--v-theme-on-surface), 0.2); border-radius: 8px; }
.ws-screens__ask { display: flex; gap: 8px; align-items: center; margin-top: 12px; }
.ws-screens__draft { margin-top: 8px; padding: 10px; border: 1px solid rgb(var(--v-theme-warning), 0.5); border-radius: 8px; }
.ws-screens__images { margin-top: 6px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.ws-pinlist { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.ws-pinlist li { display: flex; gap: 8px; cursor: pointer; padding: 4px; border-radius: 6px; }
.ws-pinlist__on { background: rgb(var(--v-theme-primary), 0.06); }
.ws-pinlist__n { flex: none; min-width: 22px; height: 22px; border-radius: 11px; background: rgb(var(--v-theme-warning)); color: #fff; font-size: 12px; font-weight: 600; display: grid; place-items: center; padding: 0 4px; }
.ws-pinlist__n--requester { background: #6B4FA0; }
.ws-pinlist__n--el { background: rgb(var(--v-theme-surface-light)); color: rgb(var(--v-theme-on-surface)); font-weight: 500; }
.ws-pinlist__body { min-width: 0; }
.ws-pinlist__actions { display: flex; gap: 2px; margin-left: -8px; }
@container (max-width: 859px) {
  .ws-screens__list { grid-auto-flow: column; grid-auto-columns: minmax(180px, 1fr); overflow-x: auto; }
}
@container (min-width: 860px) {
  .ws-screens__grid { grid-template-columns: 210px minmax(0, 1fr); }
  .ws-screens__grid--editing { grid-template-columns: minmax(0, 1fr); }
  .ws-screens__pins { grid-column: 2; }
}
@container (min-width: 1500px) {
  .ws-screens__grid { grid-template-columns: 220px minmax(0, 1fr) 260px; }
  .ws-screens__grid--editing { grid-template-columns: minmax(0, 1fr); }
  .ws-screens__pins { grid-column: 3; grid-row: 1; }
}
</style>
