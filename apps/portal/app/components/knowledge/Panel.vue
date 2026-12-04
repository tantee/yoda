<script setup lang="ts">
import type { KnowledgeEntry, Repo } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { isNavKey, knowledgeHref, neighbours } from '~/utils/knowledgeView'

/**
 * The knowledge reader in a wide side panel over the list (≈ 75–85% of the window, the full width on a phone).
 * Escape closes it (asking first when something typed would be lost); ← / → move to the previous / next entry of
 * the list as it is shown. `entryId` null opens the editor for a new entry.
 */
const props = defineProps<{
  modelValue: boolean
  projectId: string
  entryId: string | null
  isMember: boolean
  /** The list in the order it is shown: ← / → follow it. */
  order: { id: string }[]
  entries: KnowledgeEntry[]
  repos: Repo[]
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; 'update:entryId': [string | null]; changed: [] }>()

const { t } = useI18n()
const { width } = useDisplay()
const reader = ref<{ cancelEdit: (then?: () => void) => void } | null>(null)
const editing = ref(false)

const panelWidth = computed(() => {
  const w = width.value || 1280
  if (w < 600) return w
  return Math.round(w * (w < 1280 ? 0.88 : 0.78))
})
const near = computed(() => (props.entryId ? neighbours(props.order, props.entryId) : { prev: null, next: null }))
const position = computed(() => {
  const i = props.entryId ? props.order.findIndex(e => e.id === props.entryId) : -1
  return i < 0 ? null : { n: i + 1, total: props.order.length }
})

/** Leaves the editor first (asking when something is typed), then runs `then`. */
function guarded(then: () => void) {
  if (editing.value && reader.value) reader.value.cancelEdit(then)
  else then()
}
const close = () => guarded(() => emit('update:modelValue', false))
const go = (id: string | null | undefined) => {
  if (id) guarded(() => emit('update:entryId', id))
}

function onKey(e: KeyboardEvent) {
  if (!props.modelValue) return
  if (e.key === 'Escape' && !e.defaultPrevented) {
    // A menu, select or dialog inside handles its own Escape.
    const t = e.target as HTMLElement | null
    if (t?.closest?.('[role="listbox"], [role="menu"]') || document.querySelectorAll('.v-overlay--active').length > 1) return
    e.preventDefault()
    close()
    return
  }
  if (editing.value) return
  const dir = isNavKey(e)
  if (!dir) return
  const to = dir === 'prev' ? near.value.prev : near.value.next
  if (!to) return
  e.preventDefault()
  go(to.id)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <!-- A dialog docked to the right (not a navigation drawer: a temporary drawer closes on every route change, and
       the panel keeps its entry in the address). Persistent: Escape and a click outside go through close(). -->
  <v-dialog
    :model-value="modelValue"
    persistent
    :close-on-back="false"
    :width="panelWidth"
    :max-width="panelWidth"
    :fullscreen="(width || 1280) < 600"
    transition="slide-x-reverse-transition"
    content-class="kp"
    :aria-label="t('knowledge.reader.panel')"
    @click:outside="close"
  >
    <div class="kp__sheet" data-testid="knowledge-panel">
    <div class="kp__bar">
      <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('common.close')" data-testid="panel-close" @click="close" />
      <template v-if="entryId">
        <v-btn icon="mdi-chevron-left" variant="text" size="small" :disabled="!near.prev" :aria-label="t('knowledge.reader.prev')" :title="`${t('knowledge.reader.prev')} (←)`" data-testid="panel-prev" @click="go(near.prev?.id)" />
        <v-btn icon="mdi-chevron-right" variant="text" size="small" :disabled="!near.next" :aria-label="t('knowledge.reader.next')" :title="`${t('knowledge.reader.next')} (→)`" data-testid="panel-next" @click="go(near.next?.id)" />
        <span v-if="position" class="kp__pos" data-testid="panel-position">{{ t('knowledge.reader.position', position) }}</span>
      </template>
      <v-spacer />
      <span class="kp__keys d-none d-md-inline">{{ t('knowledge.reader.keys') }}</span>
      <v-btn v-if="entryId" variant="text" size="small" prepend-icon="mdi-arrow-expand" :to="knowledgeHref(projectId, entryId)" data-testid="panel-open-page">{{ t('knowledge.reader.openPage') }}</v-btn>
    </div>
    <div class="kp__body">
      <KnowledgeReader
        v-if="modelValue"
        ref="reader"
        :project-id="projectId"
        :entry-id="entryId"
        :is-member="isMember"
        :entries="entries"
        :repos="repos"
        mode="panel"
        @changed="emit('changed')"
        @moved="(id: string) => emit('update:entryId', id)"
        @editing="(e: boolean) => (editing = e)"
        @cancel-new="emit('update:modelValue', false)"
      />
    </div>
    </div>
  </v-dialog>
</template>

<style scoped>
:global(.v-overlay__content.kp) { position: absolute; top: 0; right: 0; bottom: 0; height: 100%; max-height: 100%; margin: 0; max-width: 100%; }
.kp__sheet { display: flex; flex-direction: column; height: 100%; background: rgb(var(--v-theme-surface)); box-shadow: -8px 0 24px rgba(11, 37, 69, .12); }
.kp__bar { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 4px; padding: 6px 12px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); }
.kp__pos { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-left: 4px; }
.kp__keys { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-right: 8px; }
.kp__body { flex: 1 1 auto; overflow-y: auto; padding: 20px 28px 40px; }
@media (max-width: 599px) {
  .kp__body { padding: 16px; }
}
</style>
