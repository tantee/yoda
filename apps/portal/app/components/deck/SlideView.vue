<script setup lang="ts">
import { DECK_LABELS, deckLang, diagramGrid, type Deck, type Slide } from '@yoda/shared'

/**
 * One slide of a deck (1.58), drawn from its structured data: never from HTML. 16:9, sized by its container (text in
 * container units, so a thumbnail and the full-screen slide look the same). Enterprise look: dark blue, blue, grey.
 */
const props = defineProps<{
  deck: Pick<Deck, 'title' | 'slides' | 'sources'>
  slide: Slide
  /** 1-based number shown in the footer. */
  n: number
  /** Object URLs of the topic's image files, by attachment id. */
  images?: Record<string, string>
  /** Small: a thumbnail (no footer). */
  thumb?: boolean
}>()

const lang = computed(() => deckLang(props.deck))
const L = computed(() => DECK_LABELS[lang.value])
const srcTag = (id: string | null) => (id && props.deck.sources.some(s => s.id === id) ? id : null)

const grid = computed(() => (props.slide.diagram ? diagramGrid(props.slide.diagram) : null))
const NODE_W = 220
const NODE_H = 64
const GAP_X = 60
const GAP_Y = 36
const svgBox = computed(() => {
  const g = grid.value
  if (!g) return { w: 0, h: 0 }
  return { w: g.cols * NODE_W + (g.cols - 1) * GAP_X + 20, h: g.rows * NODE_H + (g.rows - 1) * GAP_Y + 20 }
})
const nodePos = computed(() => {
  const m = new Map<string, { x: number; y: number; label: string }>()
  for (const n of grid.value?.nodes ?? []) m.set(n.id, { x: 10 + n.col * (NODE_W + GAP_X), y: 10 + n.row * (NODE_H + GAP_Y), label: n.label })
  return m
})
const edges = computed(() =>
  (props.slide.diagram?.edges ?? []).flatMap((e) => {
    const a = nodePos.value.get(e.from)
    const b = nodePos.value.get(e.to)
    if (!a || !b) return []
    const same = a.x === b.x
    const x1 = same ? a.x + NODE_W / 2 : a.x + NODE_W
    const y1 = same ? (b.y > a.y ? a.y + NODE_H : a.y) : a.y + NODE_H / 2
    const x2 = same ? b.x + NODE_W / 2 : b.x
    const y2 = same ? (b.y > a.y ? b.y : b.y + NODE_H) : b.y + NODE_H / 2
    return [{ x1, y1, x2, y2, label: e.label ?? '' }]
  }),
)
const markerId = `arrow-${Math.random().toString(36).slice(2, 8)}`
</script>

<template>
  <div class="slide" :class="[`slide--${slide.layout}`, { 'slide--thumb': thumb }]" :lang="lang" data-testid="slide">
    <template v-if="slide.layout === 'title'">
      <div class="slide__cover">
        <h1 class="slide__cover-title">{{ slide.title }}</h1>
        <p v-if="slide.subtitle" class="slide__cover-sub">{{ slide.subtitle }}</p>
        <ul v-if="slide.bullets.length" class="slide__cover-list">
          <li v-for="(b, i) in slide.bullets" :key="i">{{ b.text }}</li>
        </ul>
      </div>
    </template>
    <template v-else>
      <header class="slide__head">
        <h2 class="slide__title">{{ slide.title }}</h2>
        <span v-if="slide.aiSuggested" class="slide__ai" data-testid="slide-ai">{{ L.aiSuggested }}</span>
      </header>
      <p v-if="slide.subtitle" class="slide__sub">{{ slide.subtitle }}</p>
      <div class="slide__body">
        <div v-if="slide.layout === 'options' && slide.options.length" class="slide__options">
          <div v-for="(o, i) in slide.options" :key="i" class="slide__option">
            <strong class="slide__option-title">{{ o.title }}</strong>
            <dl>
              <template v-for="[label, text] in [[L.pros, o.pros], [L.cons, o.cons], [L.cost, o.cost], [L.risk, o.risk]] as const" :key="label">
                <template v-if="text">
                  <dt>{{ label }}</dt>
                  <dd>{{ text }}</dd>
                </template>
              </template>
            </dl>
          </div>
        </div>
        <table v-else-if="slide.layout === 'table' && slide.table" class="slide__table">
          <thead><tr><th v-for="(c, i) in slide.table.columns" :key="i">{{ c }}</th></tr></thead>
          <tbody>
            <tr v-for="(r, i) in slide.table.rows" :key="i"><td v-for="(c, j) in r" :key="j">{{ c }}</td></tr>
          </tbody>
        </table>
        <div v-else-if="slide.layout === 'diagram' && slide.diagram" class="slide__diagram-wrap">
          <svg class="slide__diagram" :viewBox="`0 0 ${svgBox.w} ${svgBox.h}`" role="img" :aria-label="slide.title">
            <defs>
              <marker :id="markerId" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#4B5563" />
              </marker>
            </defs>
            <g v-for="(e, i) in edges" :key="`e${i}`">
              <line :x1="e.x1" :y1="e.y1" :x2="e.x2" :y2="e.y2" stroke="#4B5563" stroke-width="2" :marker-end="`url(#${markerId})`" />
              <text v-if="e.label" :x="(e.x1 + e.x2) / 2" :y="(e.y1 + e.y2) / 2 - 8" text-anchor="middle" class="slide__edge-label">{{ e.label }}</text>
            </g>
            <g v-for="[nid, p] in nodePos" :key="nid">
              <rect :x="p.x" :y="p.y" :width="NODE_W" :height="NODE_H" rx="10" fill="#E8F0FA" stroke="#1F5FA8" stroke-width="2" />
              <text :x="p.x + NODE_W / 2" :y="p.y + NODE_H / 2 + 6" text-anchor="middle" class="slide__node-label">{{ p.label.length > 26 ? `${p.label.slice(0, 25)}…` : p.label }}</text>
            </g>
          </svg>
          <ul v-if="slide.bullets.length" class="slide__bullets slide__bullets--side">
            <li v-for="(b, i) in slide.bullets" :key="i">{{ b.text }}<sup v-if="srcTag(b.source)" class="slide__src">{{ srcTag(b.source) }}</sup></li>
          </ul>
        </div>
        <figure v-else-if="slide.layout === 'image' && slide.image" class="slide__figure">
          <img v-if="images?.[slide.image.attachmentId]" :src="images[slide.image.attachmentId]" :alt="slide.image.caption || slide.title">
          <div v-else class="slide__img-missing"><v-icon icon="mdi-image-outline" /></div>
          <figcaption v-if="slide.image.caption">{{ slide.image.caption }}</figcaption>
        </figure>
        <div v-else-if="slide.layout === 'decision'" class="slide__decision">
          <div class="slide__decision-label">{{ L.decision }}</div>
          <ul class="slide__bullets slide__bullets--big">
            <li v-for="(b, i) in slide.bullets" :key="i">{{ b.text }}<sup v-if="srcTag(b.source)" class="slide__src">{{ srcTag(b.source) }}</sup></li>
          </ul>
        </div>
        <ul v-else class="slide__bullets">
          <li v-for="(b, i) in slide.bullets" :key="i">{{ b.text }}<sup v-if="srcTag(b.source)" class="slide__src">{{ srcTag(b.source) }}</sup></li>
        </ul>
      </div>
      <footer v-if="!thumb" class="slide__foot">
        <span class="slide__foot-title">{{ deck.title }}</span>
        <span class="tabular-nums">{{ n }}</span>
      </footer>
    </template>
  </div>
</template>

<style scoped>
/* Sized by its container: 1cqw = 1% of the slide's width. */
.slide {
  --navy: #0B2A4A; --blue: #1F5FA8; --sky: #E8F0FA; --gray: #4B5563; --light: #F3F5F8; --line: #C9D3E0;
  position: relative; aspect-ratio: 16 / 9; width: 100%; container-type: inline-size; overflow: hidden;
  background: #fff; color: var(--navy); border-radius: 6px; box-shadow: 0 1px 3px rgba(11, 42, 74, .18);
  font-family: 'IBM Plex Sans Thai', 'IBM Plex Sans', Tahoma, sans-serif; display: flex; flex-direction: column;
  padding: 3.2cqw 4.5cqw 2.4cqw; border-top: .9cqw solid var(--blue);
}
.slide--title { background: var(--navy); color: #fff; border-top: 0; border-bottom: 1.9cqw solid var(--blue); justify-content: center; }
.slide__cover-title { font-size: 4.2cqw; line-height: 1.25; font-weight: 700; margin: 0; }
.slide__cover-sub { font-size: 2cqw; color: #B9CDE6; margin: 1.2cqw 0 0; }
.slide__cover-list { margin: 2.4cqw 0 0; padding-left: 2.2cqw; font-size: 1.7cqw; line-height: 1.6; color: #E6EEF8; }
.slide__head { display: flex; align-items: flex-start; gap: 2cqw; border-bottom: .12cqw solid var(--line); padding-bottom: 1cqw; }
.slide__title { flex: 1; margin: 0; font-size: 2.9cqw; line-height: 1.3; font-weight: 700; color: var(--navy); }
.slide__ai { flex: none; font-size: 1.15cqw; font-weight: 600; color: var(--blue); background: var(--sky); border: .12cqw solid var(--blue); border-radius: .6cqw; padding: .35cqw 1cqw; margin-top: .4cqw; }
.slide__sub { margin: .8cqw 0 0; font-size: 1.5cqw; color: var(--gray); font-style: italic; }
.slide__body { flex: 1; min-height: 0; margin-top: 1.8cqw; overflow: hidden; }
.slide__bullets { margin: 0; padding-left: 2.4cqw; font-size: 1.95cqw; line-height: 1.55; list-style: square; }
.slide__bullets li { margin-bottom: .8cqw; }
.slide__bullets li::marker { color: var(--blue); }
.slide__bullets--big { font-size: 2.4cqw; }
.slide__bullets--side { font-size: 1.5cqw; flex: 0 0 32%; }
.slide__src { font-size: .55em; color: var(--blue); margin-left: .3em; font-weight: 600; }
.slide__options { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 1.5cqw; height: 100%; }
.slide__option { background: var(--light); border: .1cqw solid var(--line); border-top: .6cqw solid var(--blue); padding: 1.3cqw; font-size: 1.25cqw; overflow: hidden; }
.slide__option-title { display: block; font-size: 1.6cqw; margin-bottom: .8cqw; }
.slide__option dl { margin: 0; }
.slide__option dt { color: var(--blue); font-weight: 600; margin-top: .5cqw; }
.slide__option dd { margin: 0; color: var(--gray); line-height: 1.45; }
.slide__table { width: 100%; border-collapse: collapse; font-size: 1.35cqw; }
.slide__table th { background: var(--navy); color: #fff; text-align: left; padding: .7cqw 1cqw; font-weight: 600; }
.slide__table td { padding: .7cqw 1cqw; border-bottom: .1cqw solid var(--line); vertical-align: top; }
.slide__table tbody tr:nth-child(odd) td { background: var(--light); }
.slide__diagram-wrap { display: flex; gap: 2cqw; height: 100%; align-items: center; }
.slide__diagram { flex: 1; max-height: 100%; min-width: 0; }
.slide__node-label { font-size: 17px; fill: var(--navy); font-family: inherit; }
.slide__edge-label { font-size: 13px; fill: var(--gray); font-family: inherit; }
.slide__figure { margin: 0; height: 100%; display: flex; flex-direction: column; align-items: center; }
.slide__figure img { flex: 1; min-height: 0; max-width: 100%; object-fit: contain; }
.slide__figure figcaption { font-size: 1.3cqw; color: var(--gray); margin-top: .6cqw; }
.slide__img-missing { flex: 1; width: 100%; display: grid; place-items: center; background: var(--light); color: var(--gray); }
.slide__decision { height: 100%; background: var(--sky); border: .15cqw solid var(--blue); padding: 1.8cqw 2.4cqw; }
.slide__decision-label { font-size: 1.5cqw; font-weight: 700; color: var(--blue); margin-bottom: 1.2cqw; }
.slide__foot { display: flex; justify-content: space-between; gap: 2cqw; font-size: 1cqw; color: var(--gray); margin-top: 1cqw; }
.slide__foot-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.slide--thumb { box-shadow: none; }
</style>
