<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { BriefingDiagram } from '@yoda/shared'
import { diagramLayout } from '~/utils/taskView'

/**
 * The briefing's small diagram (task views D8): the AI gives nodes and edges as data, this draws them as SVG, left
 * to right. Labels are text nodes (never markup); a long one is cut and shown whole on hover. The edges are also
 * listed as text for screen readers.
 */
const props = defineProps<{ diagram: BriefingDiagram }>()
const { t } = useI18n()
const W = 150
const H = 44
const GX = 44
const GY = 16
const layout = computed(() => diagramLayout(props.diagram))
const at = computed(() => new Map(layout.value.nodes.map(n => [n.id, { x: n.col * (W + GX), y: n.row * (H + GY) }])))
const width = computed(() => layout.value.cols * (W + GX) - GX)
const height = computed(() => layout.value.rows * (H + GY) - GY)
const labelOf = (id: string) => props.diagram.nodes.find(n => n.id === id)?.label ?? id
const short = (s: string) => (s.length > 20 ? `${s.slice(0, 19)}…` : s)
/** Room above the nodes for edges that skip a column (drawn as an arc over the nodes between). */
const TOP = 28
const lines = computed(() =>
  props.diagram.edges.map((e) => {
    const a = at.value.get(e.from)!
    const b = at.value.get(e.to)!
    // From the right edge of `from` to the left edge of `to` (or bottom to top within one column).
    const same = a.x === b.x
    const x1 = same ? a.x + W / 2 : a.x + W
    const y1 = same ? (b.y > a.y ? a.y + H : a.y) : a.y + H / 2
    const x2 = same ? b.x + W / 2 : b.x
    const y2 = same ? (b.y > a.y ? b.y : b.y + H) : b.y + H / 2
    const skips = Math.abs(b.x - a.x) > W + GX
    const top = Math.min(a.y, b.y) - TOP
    const d = skips ? `M${x1 - W / 2} ${a.y} C${x1 - W / 2} ${top} ${x2 + W / 2} ${top} ${x2 + W / 2} ${b.y}` : `M${x1} ${y1} L${x2} ${y2}`
    const lx = (x1 + x2) / 2
    const ly = skips ? top + 2 : (y1 + y2) / 2 - 4
    return { ...e, d, lx, ly }
  }),
)
</script>

<template>
  <figure class="bd" data-testid="briefing-diagram">
    <svg :viewBox="`-4 ${-4 - TOP} ${width + 8} ${height + 8 + TOP}`" :width="width + 8" role="img" :aria-label="t('taskView.ai.diagram')" class="bd__svg">
      <defs>
        <marker id="bd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" class="bd__head" />
        </marker>
      </defs>
      <g v-for="(l, i) in lines" :key="`e${i}`">
        <path :d="l.d" class="bd__edge" fill="none" marker-end="url(#bd-arrow)" />
        <text v-if="l.label" :x="l.lx" :y="l.ly" text-anchor="middle" class="bd__edge-label">{{ short(l.label) }}</text>
      </g>
      <g v-for="n in layout.nodes" :key="n.id" :transform="`translate(${at.get(n.id)!.x} ${at.get(n.id)!.y})`">
        <title>{{ n.label }}</title>
        <rect :width="W" :height="H" rx="8" class="bd__node" />
        <text :x="W / 2" :y="H / 2 + 4" text-anchor="middle" class="bd__label">{{ short(n.label) }}</text>
      </g>
    </svg>
    <ul class="sr-only">
      <li v-for="(e, i) in diagram.edges" :key="i">{{ labelOf(e.from) }} → {{ labelOf(e.to) }}<template v-if="e.label"> ({{ e.label }})</template></li>
    </ul>
  </figure>
</template>

<style scoped>
.bd { margin: 0; overflow-x: auto; padding: 8px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.bd__svg { display: block; height: auto; }
.bd__node { fill: rgb(var(--v-theme-surface)); stroke: rgb(var(--v-theme-ai)); stroke-width: 1.5; }
.bd__label { font-size: 12px; fill: rgb(var(--v-theme-on-surface)); }
.bd__edge { stroke: rgba(var(--v-theme-on-surface), .45); stroke-width: 1.5; }
.bd__head { fill: rgba(var(--v-theme-on-surface), .45); }
.bd__edge-label { font-size: 10px; fill: rgba(var(--v-theme-on-surface), .7); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0; }
</style>
