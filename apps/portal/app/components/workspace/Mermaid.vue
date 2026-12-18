<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useI18n, watch } from '#imports'
import { cleanDiagramSvg, mermaidCodeSafe, readableMermaid } from '~/utils/diagramSafety'
import { MERMAID_LIMITS, oneDiagramAtATime } from '~/utils/mermaidQueue'

/**
 * A Mermaid diagram (requirements workspace D3): the text is made by code from the model (labels escaped there), and
 * drawn here with Mermaid in strict mode (no HTML labels, no click handlers), loaded only when a diagram is shown.
 * Code with shape data, a directive or a link is not drawn, and the SVG is cleaned of anything that could fetch (an
 * image, a foreign object, a link or CSS url outside the SVG) before it is shown.
 * The text stays readable below for screen readers and when drawing fails.
 *
 * `lazy` (a document, security review of #189 L3): the diagram is drawn only when it comes near the screen, so a long
 * document does not lay out all its diagrams at once. Every diagram is drawn one at a time (mermaidQueue), and
 * Mermaid refuses a text or a graph over MERMAID_LIMITS.
 */
const props = withDefaults(defineProps<{ code: string; label: string; lazy?: boolean }>(), { lazy: false })
/** 1.94.3: entity codes of a document made before then, written as characters (see readableMermaid). */
const source = computed(() => readableMermaid(props.code))
const { t } = useI18n()
const svg = ref('')
const failed = ref(false)
let seq = 0
let alive = true
const root = ref<HTMLElement | null>(null)
const shown = ref(!props.lazy)
let watcher: IntersectionObserver | null = null
onMounted(() => {
  if (shown.value) return
  // No observer (an old browser): draw it now, as before.
  if (typeof IntersectionObserver === 'undefined' || !root.value) {
    shown.value = true
    return
  }
  watcher = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      shown.value = true
      watcher?.disconnect()
      watcher = null
    },
    { rootMargin: '400px 0px' },
  )
  watcher.observe(root.value)
})
onBeforeUnmount(() => {
  alive = false
  watcher?.disconnect()
})

type MermaidApi = { initialize: (c: object) => void; render: (id: string, code: string) => Promise<{ svg: string }> }
let loading: Promise<MermaidApi> | null = null
function mermaid(): Promise<MermaidApi> {
  loading ??= import('mermaid').then((m) => {
    const api = m.default as unknown as MermaidApi
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      ...MERMAID_LIMITS,
      // Mermaid 12 reads htmlLabels at the root (the flowchart's own setting is ignored): SVG text, no foreignObject.
      htmlLabels: false,
      theme: 'base',
      fontFamily: '"IBM Plex Sans Thai", "IBM Plex Sans", sans-serif',
      flowchart: { htmlLabels: false, curve: 'basis' },
      // Blue / gray tokens only (1.94.1): the base theme derives the secondary and tertiary colours (edge labels,
      // ER relation labels) by turning the hue, which gave pale green; they are named here instead, dark text on each.
      themeVariables: {
        primaryColor: '#E8F0FB',
        primaryBorderColor: '#1F5FBF',
        primaryTextColor: '#1A2433',
        secondaryColor: '#EEF1F5',
        secondaryBorderColor: '#5B6B82',
        secondaryTextColor: '#1A2433',
        tertiaryColor: '#F4F6F9',
        tertiaryBorderColor: '#8A95A5',
        tertiaryTextColor: '#1A2433',
        edgeLabelBackground: '#FFFFFF',
        lineColor: '#5B6B82',
        fontSize: '14px',
      },
    })
    return api
  })
  return loading
}

watch(
  [source, shown],
  async ([code, show]) => {
    if (!show) return
    const mine = ++seq
    failed.value = false
    try {
      if (!mermaidCodeSafe(code)) throw new Error('unsafe diagram')
      const r = await oneDiagramAtATime(async () => {
        // Gone or redrawn while waiting its turn: nothing to draw.
        if (!alive || mine !== seq) return null
        const api = await mermaid()
        return api.render(`ws-mermaid-${Math.random().toString(36).slice(2)}`, code)
      })
      if (r && alive && mine === seq) svg.value = cleanDiagramSvg(r.svg)
    } catch {
      if (alive && mine === seq) {
        svg.value = ''
        failed.value = true
      }
    }
  },
  { immediate: true },
)
</script>

<template>
  <figure ref="root" class="ws-mermaid" :aria-label="label" data-testid="ws-mermaid">
    <!-- Mermaid's SVG (strict mode, labels escaped by code, cleaned by cleanDiagramSvg): the one place v-html is allowed here. -->
    <!-- eslint-disable-next-line vue/no-v-html -->
    <div v-if="svg" class="ws-mermaid__svg" role="img" :aria-label="label" v-html="svg" />
    <v-alert v-else-if="failed" type="warning" variant="tonal" density="compact">{{ t('workspace.diagram.failed') }}</v-alert>
    <v-skeleton-loader v-else type="image" height="160" />
    <details class="ws-mermaid__text text-caption">
      <summary>{{ t('workspace.diagram.asText') }}</summary>
      <pre>{{ source }}</pre>
    </details>
  </figure>
</template>

<style scoped>
.ws-mermaid { margin: 0; }
.ws-mermaid__svg { overflow-x: auto; }
.ws-mermaid__svg :deep(svg) { max-width: 100%; height: auto; }
.ws-mermaid__text { margin-top: 8px; color: rgb(var(--v-theme-on-surface), 0.7); }
.ws-mermaid__text pre { white-space: pre-wrap; font-size: 12px; background: rgb(var(--v-theme-surface-light)); padding: 8px; border-radius: 6px; }
</style>
