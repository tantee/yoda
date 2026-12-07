<script setup lang="ts">
import type { Deck } from '@yoda/shared'

/**
 * A deck shown full screen (1.58): ← → (and PageUp / PageDown, space) move, Home / End jump, N shows the speaker notes,
 * F goes full screen, Esc leaves. The notes panel lists the sources the slide cites.
 */
const props = defineProps<{ deck: Deck | null; exitTo: string; loading?: boolean; error?: string }>()

const { t } = useI18n()
const router = useRouter()
const index = ref(0)
const showNotes = ref(false)
const stage = ref<HTMLElement | null>(null)
const images = useDeckImages(computed(() => props.deck))

const slides = computed(() => props.deck?.slides ?? [])
const current = computed(() => slides.value[index.value] ?? null)
const cited = computed(() => {
  const ids = new Set(current.value?.bullets.map(b => b.source).filter((x): x is string => !!x) ?? [])
  return props.deck?.sources.filter(s => ids.has(s.id)) ?? []
})
watch(slides, (s) => {
  index.value = Math.min(index.value, Math.max(s.length - 1, 0))
})

function go(to: number) {
  index.value = Math.min(Math.max(to, 0), Math.max(slides.value.length - 1, 0))
}
async function fullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await stage.value?.requestFullscreen()
  } catch {
    // Not allowed here (an iframe, a browser setting): the page stays as it is.
  }
}
function onKey(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  switch (e.key) {
    case 'ArrowRight': case 'PageDown': case ' ': go(index.value + 1); break
    case 'ArrowLeft': case 'PageUp': go(index.value - 1); break
    case 'Home': go(0); break
    case 'End': go(slides.value.length - 1); break
    case 'n': case 'N': showNotes.value = !showNotes.value; break
    case 'f': case 'F': void fullscreen(); break
    case 'Escape': if (!document.fullscreenElement) void router.push(props.exitTo); return
    default: return
  }
  e.preventDefault()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
defineExpose({ go })
</script>

<template>
  <div ref="stage" class="deck-present" data-testid="deck-present">
    <header class="deck-present__bar">
      <v-btn variant="text" prepend-icon="mdi-close" :to="exitTo" data-testid="deck-exit">{{ t('deck.exit') }}</v-btn>
      <span class="deck-present__title">{{ deck?.title }}</span>
      <span v-if="slides.length" class="tabular-nums deck-present__pos" data-testid="deck-position">{{ index + 1 }} / {{ slides.length }}</span>
      <v-btn variant="text" :prepend-icon="showNotes ? 'mdi-note-off-outline' : 'mdi-note-text-outline'" data-testid="deck-notes-toggle" @click="showNotes = !showNotes">{{ t('deck.notes') }}</v-btn>
      <v-btn variant="text" icon="mdi-fullscreen" :aria-label="t('deck.fullscreen')" :title="t('deck.fullscreen')" @click="fullscreen" />
    </header>
    <v-alert v-if="error" type="error" variant="tonal" class="ma-4">{{ error }}</v-alert>
    <div v-else-if="loading && !deck" class="deck-present__loading"><v-progress-circular indeterminate /></div>
    <div v-else-if="current && deck" class="deck-present__main" :class="{ 'deck-present__main--notes': showNotes }">
      <div class="deck-present__stage">
        <DeckSlideView :deck="deck" :slide="current" :n="index + 1" :images="images" />
      </div>
      <aside v-if="showNotes" class="deck-present__notes" data-testid="deck-notes">
        <h3>{{ t('deck.notes') }}</h3>
        <p class="pre">{{ current.notes || t('deck.noNotes') }}</p>
        <template v-if="cited.length">
          <h3>{{ t('deck.sources') }}</h3>
          <ul>
            <li v-for="s in cited" :key="s.id"><strong>{{ s.id }}</strong> {{ s.title }}</li>
          </ul>
        </template>
      </aside>
    </div>
    <footer class="deck-present__nav">
      <v-btn variant="outlined" :disabled="index === 0" prepend-icon="mdi-arrow-left" data-testid="deck-prev" @click="go(index - 1)">{{ t('deck.prev') }}</v-btn>
      <span class="deck-present__hint">{{ t('deck.keys') }}</span>
      <v-btn color="primary" :disabled="index >= slides.length - 1" append-icon="mdi-arrow-right" data-testid="deck-next" @click="go(index + 1)">{{ t('deck.next') }}</v-btn>
    </footer>
  </div>
</template>

<style scoped>
.deck-present { display: flex; flex-direction: column; min-height: 100vh; background: #1b2430; color: #E6EEF8; }
.deck-present__bar { display: flex; align-items: center; gap: 8px 12px; padding: 8px 16px; }
.deck-present__bar :deep(.v-btn) { color: #E6EEF8; }
.deck-present__title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.deck-present__pos { font-size: 1.125rem; font-weight: 600; white-space: nowrap; }
.deck-present__loading { flex: 1; display: grid; place-items: center; }
.deck-present__main { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; padding: 8px 24px; align-items: center; }
.deck-present__main--notes { grid-template-columns: minmax(0, 1fr) 340px; }
.deck-present__stage { width: 100%; max-width: calc((100vh - 140px) * 16 / 9); margin: 0 auto; }
.deck-present__notes { align-self: stretch; overflow: auto; background: #243142; border-radius: 8px; padding: 16px; font-size: 1rem; line-height: 1.6; }
.deck-present__notes h3 { font-size: .875rem; text-transform: uppercase; letter-spacing: .04em; color: #9FB3CC; margin: 0 0 8px; }
.deck-present__notes ul { padding-left: 18px; margin: 0; }
.deck-present__nav { display: flex; align-items: center; gap: 16px; padding: 8px 16px 12px; }
.deck-present__nav :deep(.v-btn--variant-outlined) { color: #E6EEF8; }
.deck-present__hint { flex: 1; text-align: center; font-size: .8125rem; color: #9FB3CC; }
.pre { white-space: pre-wrap; margin: 0 0 16px; }
@media (max-width: 899px) {
  .deck-present__main--notes { grid-template-columns: minmax(0, 1fr); }
  .deck-present__hint { display: none; }
  .deck-present__main { padding: 8px 12px; }
  .deck-present__bar { padding: 4px 8px; gap: 4px; }
  .deck-present__title { display: none; }
  .deck-present__pos { flex: 1; text-align: center; font-size: 1rem; }
  .deck-present__bar :deep(.v-btn:not(.v-btn--icon)) { padding: 0 8px; min-width: 0; }
}
</style>
