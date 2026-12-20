<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useI18n, useUpload, watch } from '#imports'
import { DESIGN_SECTIONS, DESIGN_VERDICTS, type Attachment, type DesignData, type DesignSection, type DesignSectionKey, type DesignVerdict, type ViewDiagram } from '@yoda/shared'
import { designSections, drawable, drawnDiagram } from '~/utils/taskView'

/**
 * การออกแบบ (task views §4.4, phase C): the design read part by part (ภาพรวม, หน้าจอ, ข้อมูล, API, ความเสี่ยง) with a
 * verdict and a comment for each, the screen mockups (image files of the inputs, such as a runner's UI mockup of 1.52)
 * as a gallery, and a small boxes-and-arrows diagram a person draws (our own SVG, D8). The design text is shown as
 * markdown by the page's own renderer; pictures open from their files, never from a URL in the text.
 */
const props = defineProps<{ modelValue: DesignData; designText?: string; /** 1.95.1: the text is a design document handed in from the workspace: its Mermaid blocks are drawn. */ designDiagrams?: boolean; images?: Attachment[]; disabled?: boolean; /** Dev mockups only: picture addresses by file id. */ previews?: Record<string, string> }>()
const emit = defineEmits<{ 'update:modelValue': [DesignData] }>()
const { t } = useI18n()
const { fetchBlob } = useUpload()

const set = (patch: Partial<DesignData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const parts = computed(() => designSections(props.designText ?? '', { own: props.designDiagrams }))
const sectionOf = (k: DesignSectionKey): DesignSection => props.modelValue.sections.find(s => s.key === k) ?? { key: k, verdict: null, comment: '' }
function setSection(k: DesignSectionKey, patch: Partial<DesignSection>) {
  const next = DESIGN_SECTIONS.map(key => (key === k ? { ...sectionOf(key), ...patch } : sectionOf(key)))
  set({ sections: next })
}
const current = ref<DesignSectionKey>('overview')
const verdictIcon: Record<DesignVerdict, string> = { ok: 'mdi-check-circle', comments: 'mdi-comment-alert-outline', no: 'mdi-close-circle' }
const verdictColor: Record<DesignVerdict, string> = { ok: 'success', comments: 'warning', no: 'error' }

// The gallery: each picture's file fetched once, as an object URL (an <img> never runs a script, even in an SVG).
const urls = ref<Record<string, string>>({ ...(props.previews ?? {}) })
const viewing = ref<Attachment | null>(null)
async function loadImages() {
  for (const a of props.images ?? []) {
    if (urls.value[a.id]) continue
    try {
      const blob = await fetchBlob(a.id)
      urls.value = { ...urls.value, [a.id]: URL.createObjectURL(new Blob([blob], { type: a.contentType })) }
    } catch {
      // The tile shows its file name only.
    }
  }
}
watch(() => (props.images ?? []).map(a => a.id).join(','), () => void loadImages(), { immediate: true })
onBeforeUnmount(() => Object.values(urls.value).forEach(u => u.startsWith('blob:') && URL.revokeObjectURL(u)))

// The diagram editor: boxes (B1, B2…) and arrows between them.
const diagram = computed<ViewDiagram>(() => props.modelValue.diagram ?? { nodes: [], edges: [] })
const setDiagram = (d: ViewDiagram) => set({ diagram: d.nodes.length || d.edges.length ? d : null })
function addNode() {
  const nums = diagram.value.nodes.map(n => Number(/^B(\d+)$/.exec(n.id)?.[1] ?? 0))
  setDiagram({ ...diagram.value, nodes: [...diagram.value.nodes, { id: `B${Math.max(0, ...nums) + 1}`, label: '' }] })
}
const setNode = (i: number, label: string) => setDiagram({ ...diagram.value, nodes: diagram.value.nodes.map((n, j) => (j === i ? { ...n, label: label.slice(0, 60) } : n)) })
function removeNode(i: number) {
  const id = diagram.value.nodes[i]!.id
  setDiagram({ nodes: diagram.value.nodes.filter((_, j) => j !== i), edges: diagram.value.edges.filter(e => e.from !== id && e.to !== id) })
}
const nodeItems = computed(() => diagram.value.nodes.map(n => ({ value: n.id, title: n.label.trim() || n.id })))
function addEdge() {
  const [a, b] = diagram.value.nodes
  if (!a || !b) return
  setDiagram({ ...diagram.value, edges: [...diagram.value.edges, { from: a.id, to: b.id, label: null }] })
}
const setEdge = (i: number, patch: Partial<ViewDiagram['edges'][number]>) => setDiagram({ ...diagram.value, edges: diagram.value.edges.map((e, j) => (j === i ? { ...e, ...patch } : e)) })
const removeEdge = (i: number) => setDiagram({ ...diagram.value, edges: diagram.value.edges.filter((_, j) => j !== i) })
</script>

<template>
  <div class="vf" data-testid="design-form">
    <div class="ds">
      <nav class="ds__nav" :aria-label="t('taskView.design.sections')">
        <button
          v-for="k in DESIGN_SECTIONS"
          :key="k"
          type="button"
          class="ds__tab"
          :class="{ 'ds__tab--on': current === k }"
          :aria-current="current === k ? 'true' : undefined"
          :data-testid="`design-tab-${k}`"
          @click="current = k"
        >
          <span>{{ t(`taskView.design.section.${k}`) }}</span>
          <v-icon v-if="sectionOf(k).verdict" :icon="verdictIcon[sectionOf(k).verdict!]" :color="verdictColor[sectionOf(k).verdict!]" size="18" :aria-label="t(`taskView.design.verdict.${sectionOf(k).verdict}`)" />
          <v-icon v-else icon="mdi-circle-outline" size="18" class="text-medium-emphasis" :aria-label="t('taskView.design.noVerdict')" />
        </button>
      </nav>

      <section class="ds__body" :aria-label="t(`taskView.design.section.${current}`)" data-testid="design-section">
        <h3 class="vf__h">{{ t(`taskView.design.section.${current}`) }}</h3>
        <template v-if="current === 'screens'">
          <div v-if="images?.length" class="ds__gallery" data-testid="design-gallery">
            <button v-for="a in images" :key="a.id" type="button" class="ds__shot" :aria-label="t('taskView.design.openImage', { name: a.fileName })" data-testid="design-shot" @click="viewing = a">
              <img v-if="urls[a.id]" :src="urls[a.id]" :alt="a.fileName" loading="lazy">
              <v-icon v-else icon="mdi-image-outline" size="32" aria-hidden="true" />
              <span class="ds__shot-name">{{ a.fileName }}</span>
            </button>
          </div>
          <p v-else class="vf__hint">{{ t('taskView.design.noImages') }}</p>
        </template>
        <div v-if="parts[current]" class="ds__text"><MarkdownView :source="parts[current]" :diagrams="designDiagrams" :links="!designDiagrams" /></div>
        <p v-else-if="current !== 'screens'" class="vf__hint">{{ t('taskView.design.noText') }}</p>

        <div class="ds__verdict">
          <v-btn-toggle
            :model-value="sectionOf(current).verdict"
            density="comfortable"
            divided
            variant="outlined"
            :disabled="disabled"
            :aria-label="t('taskView.design.verdictOf', { part: t(`taskView.design.section.${current}`) })"
            @update:model-value="(v: DesignVerdict | null) => setSection(current, { verdict: v ?? null })"
          >
            <v-btn v-for="v in DESIGN_VERDICTS" :key="v" :value="v" :color="verdictColor[v]" :prepend-icon="verdictIcon[v]" :data-testid="`design-verdict-${v}`">{{ t(`taskView.design.verdict.${v}`) }}</v-btn>
          </v-btn-toggle>
          <v-textarea
            :model-value="sectionOf(current).comment"
            :label="t('taskView.design.comment')"
            rows="2"
            auto-grow
            maxlength="2000"
            :disabled="disabled"
            hide-details
            class="mt-2"
            data-testid="design-comment"
            @update:model-value="(v: string) => setSection(current, { comment: v })"
          />
        </div>
      </section>
    </div>

    <section class="mt-6" data-testid="design-diagram">
      <h3 class="vf__h">{{ t('taskView.design.diagram') }}</h3>
      <p class="vf__hint">{{ t('taskView.design.diagramHint') }}</p>
      <TaskBriefingDiagram v-if="drawable(modelValue.diagram)" :diagram="drawnDiagram(modelValue.diagram!)" class="mb-3" />
      <div class="ds__grid">
        <div>
          <div class="ds__sub">{{ t('taskView.design.boxes') }}</div>
          <div v-for="(n, i) in diagram.nodes" :key="n.id" class="vf__line">
            <span class="ds__id">{{ n.id }}</span>
            <v-text-field :model-value="n.label" :aria-label="t('taskView.design.boxLabel', { id: n.id })" maxlength="60" :disabled="disabled" hide-details data-testid="design-node" @update:model-value="(v: string) => setNode(i, v)" />
            <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeNode(i)" />
          </div>
          <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || diagram.nodes.length >= 10" data-testid="design-node-add" @click="addNode">{{ t('taskView.design.addBox') }}</v-btn>
        </div>
        <div>
          <div class="ds__sub">{{ t('taskView.design.arrows') }}</div>
          <div v-for="(e, i) in diagram.edges" :key="i" class="ds__edge">
            <v-select :model-value="e.from" :items="nodeItems" :label="t('taskView.design.from')" :disabled="disabled" hide-details density="compact" @update:model-value="(v: string) => setEdge(i, { from: v })" />
            <v-icon icon="mdi-arrow-right" size="18" aria-hidden="true" />
            <v-select :model-value="e.to" :items="nodeItems" :label="t('taskView.design.to')" :disabled="disabled" hide-details density="compact" @update:model-value="(v: string) => setEdge(i, { to: v })" />
            <v-text-field :model-value="e.label ?? ''" :label="t('taskView.design.arrowLabel')" maxlength="40" :disabled="disabled" hide-details density="compact" @update:model-value="(v: string) => setEdge(i, { label: v.trim() ? v : null })" />
            <v-btn icon="mdi-close" size="small" variant="text" :disabled="disabled" :aria-label="t('taskView.remove')" @click="removeEdge(i)" />
          </div>
          <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="disabled || diagram.nodes.length < 2 || diagram.edges.length >= 12" data-testid="design-edge-add" @click="addEdge">{{ t('taskView.design.addArrow') }}</v-btn>
        </div>
      </div>
    </section>

    <v-dialog :model-value="!!viewing" max-width="1100" @update:model-value="(v: boolean) => { if (!v) viewing = null }">
      <v-card v-if="viewing">
        <div class="d-flex align-center pa-2 ps-4">
          <span class="text-subtitle-2 me-auto" style="overflow-wrap: anywhere">{{ viewing.fileName }}</span>
          <v-btn icon="mdi-close" variant="text" :aria-label="t('common.close')" @click="viewing = null" />
        </div>
        <img v-if="urls[viewing.id]" :src="urls[viewing.id]" :alt="viewing.fileName" class="ds__large">
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.ds { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 16px; }
.ds__nav { display: flex; flex-direction: column; gap: 4px; }
.ds__tab { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 40px; padding: 6px 10px; border-radius: 8px; text-align: start; font-size: .875rem; }
.ds__tab:hover { background: rgb(var(--v-theme-surface-light)); }
.ds__tab--on { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-weight: 600; }
.ds__tab:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.ds__body { min-width: 0; }
.ds__text { max-height: 360px; overflow-y: auto; padding: 8px 12px; margin-bottom: 12px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.ds__verdict :deep(.v-btn-group) { flex-wrap: wrap; height: auto; }
.ds__gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; margin-bottom: 12px; }
.ds__shot { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; min-height: 120px; padding: 6px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); }
.ds__shot img { width: 100%; height: 110px; object-fit: contain; }
.ds__shot-name { font-size: .6875rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds__large { display: block; width: 100%; height: auto; }
.ds__grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr); gap: 16px; }
.ds__sub { font-size: .8125rem; font-weight: 600; margin-bottom: 6px; }
.ds__id { flex: none; min-width: 32px; font-size: .75rem; font-weight: 600; text-align: center; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
.ds__edge { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) minmax(0, 1fr) auto; align-items: center; gap: var(--field-gap) 6px; margin-bottom: var(--field-gap); }
@media (max-width: 767px) {
  .ds { grid-template-columns: minmax(0, 1fr); }
  .ds__nav { flex-direction: row; overflow-x: auto; }
  .ds__tab { flex: none; }
  .ds__grid { grid-template-columns: minmax(0, 1fr); }
  .ds__edge { grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto; }
  .ds__edge > :nth-child(4) { grid-column: 1 / -2; }
}
</style>
