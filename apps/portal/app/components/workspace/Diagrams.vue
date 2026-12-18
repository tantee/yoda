<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, useI18n, watch } from '#imports'
import { erMermaid, flowMermaid, shown, stateMermaid, useCaseMermaid, type WorkspaceModel, type WsChange, type WsOp } from '@yoda/shared'

/**
 * The diagrams (§8.3, D3): each flow as a swimlane flowchart and the use cases as one picture, drawn from the model by
 * code (Mermaid text) so they never disagree with it. New and changed parts of the version looked at are coloured.
 * 1.93.0 adds the data (ER) diagram and each lifecycle (state diagram). 1.96.0: each is drawn on a canvas people edit
 * by hand (DiagramCanvas: boxes moved, added, renamed and deleted, arrows drawn by dragging), its layout kept; the
 * Mermaid picture is still one click away, and the form editor stays behind "edit".
 */
const props = defineProps<{
  model: WorkspaceModel
  changes: Map<string, WsChange> | null
  canEdit: boolean
  systemName: string
  initial?: string
  /** A hand edit on the canvas is saving, and why the last one failed. */
  busy?: boolean
  error?: string
  /** Start on the Mermaid picture (the mockup's "before" screenshots). */
  initialView?: 'canvas' | 'picture'
}>()
const emit = defineEmits<{ open: [id: string]; add: [kind: 'flow' | 'useCase' | 'entity' | 'stateMachine']; edit: [ops: WsOp[], done: (ok: boolean) => void] }>()
const { t } = useI18n()
/** The canvas (Vue Flow) is loaded only when a diagram is shown, in the browser. */
const DiagramCanvas = defineAsyncComponent(() => import('./DiagramCanvas.vue'))
const mounted = ref(false)
onMounted(() => (mounted.value = true))
const view = ref<'canvas' | 'picture'>(props.initialView ?? 'canvas')
const pick = ref<string>(props.initial ?? 'usecases')
const items = computed(() => [
  // An editor may start the use cases or the data on an empty canvas.
  ...(props.model.useCases.length || props.canEdit ? [{ value: 'usecases', title: t('workspace.diagram.useCases', { n: props.model.useCases.length }) }] : []),
  ...props.model.flows.map((f) => ({ value: f.id, title: `${f.id} ${shown(f.title)}` })),
  ...(props.model.entities.length || props.canEdit ? [{ value: 'er', title: t('workspace.diagram.er', { n: props.model.entities.length }) }] : []),
  ...props.model.stateMachines.map((m) => ({ value: m.id, title: `${m.id} ${shown(m.title)}` })),
])
watch(
  items,
  (list) => {
    if (!list.some((x) => x.value === pick.value)) pick.value = list[0]?.value ?? 'usecases'
  },
  { immediate: true },
)
const changes = computed(() => props.changes ?? undefined)
const flow = computed(() => props.model.flows.find((f) => f.id === pick.value) ?? null)
const machine = computed(() => props.model.stateMachines.find((m) => m.id === pick.value) ?? null)
/** The element the picked picture is (opened by "edit"): a flow or a lifecycle. */
const element = computed(() => flow.value ?? machine.value)
const code = computed(() => {
  if (pick.value === 'usecases') return props.model.useCases.length ? useCaseMermaid(props.model, changes.value, props.systemName) : ''
  if (pick.value === 'er') return props.model.entities.length ? erMermaid(props.model, changes.value) : ''
  if (machine.value) return machine.value.states.length ? stateMermaid(props.model, machine.value.id, changes.value) : ''
  return flow.value ? flowMermaid(props.model, flow.value.id, changes.value) : ''
})
const label = computed(() =>
  flow.value
    ? t('workspace.diagram.flowLabel', { title: shown(flow.value.title) })
    : machine.value
      ? t('workspace.diagram.stateLabel', { title: shown(machine.value.title) })
      : pick.value === 'er'
        ? t('workspace.data.erLabel')
        : t('workspace.diagram.useCaseLabel'),
)
</script>

<template>
  <section class="ws-card" data-testid="ws-diagrams">
    <header class="ws-card__head">
      <v-icon icon="mdi-sitemap-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.diagram.title') }}</h2>
      <div class="ws-legend text-caption">
        <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
        <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
      </div>
      <v-menu v-if="canEdit">
        <template #activator="{ props: p }"><v-btn v-bind="p" size="small" variant="text" color="primary" prepend-icon="mdi-plus">{{ t('workspace.diagram.add') }}</v-btn></template>
        <v-list density="compact">
          <v-list-item prepend-icon="mdi-sitemap-outline" :title="t('workspace.kind.flow')" @click="emit('add', 'flow')" />
          <v-list-item prepend-icon="mdi-ellipse-outline" :title="t('workspace.kind.useCase')" @click="emit('add', 'useCase')" />
          <v-list-item prepend-icon="mdi-database-outline" :title="t('workspace.kind.entity')" data-testid="ws-add-entity-diagram" @click="emit('add', 'entity')" />
          <v-list-item prepend-icon="mdi-state-machine" :title="t('workspace.kind.stateMachine')" data-testid="ws-add-lifecycle" @click="emit('add', 'stateMachine')" />
        </v-list>
      </v-menu>
    </header>
    <div class="ws-card__body">
      <p v-if="!items.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="ws-diagrams-empty">{{ t('workspace.diagram.empty') }}</p>
      <template v-else>
        <div class="ws-diagram-bar">
          <v-select v-model="pick" :items="items" density="compact" hide-details :label="t('workspace.diagram.pick')" class="ws-diagram-pick" data-testid="ws-diagram-pick" />
          <v-btn v-if="element" size="small" variant="text" prepend-icon="mdi-form-select" @click="emit('open', element.id)">{{ canEdit ? t(machine ? 'workspace.diagram.editLifecycle' : 'workspace.diagram.editFlow') : t('workspace.diagram.viewFlow') }}</v-btn>
          <v-btn-toggle v-model="view" mandatory density="compact" variant="outlined" color="primary" class="ws-diagram-view" :aria-label="t('workspace.canvas.view')">
            <v-btn value="canvas" size="small" prepend-icon="mdi-vector-polyline" data-testid="ws-diagram-canvas">{{ t('workspace.canvas.canvas') }}</v-btn>
            <v-btn value="picture" size="small" prepend-icon="mdi-image-outline" data-testid="ws-diagram-picture">{{ t('workspace.canvas.picture') }}</v-btn>
          </v-btn-toggle>
        </div>
        <p v-if="element && shown(element.detail)" class="text-body-2 text-medium-emphasis">{{ shown(element.detail) }}</p>
        <template v-if="view === 'canvas'">
          <component
            :is="DiagramCanvas"
            v-if="mounted"
            :key="pick"
            :model="model"
            :diagram="pick"
            :changes="$props.changes"
            :can-edit="canEdit"
            :busy="!!busy"
            :error="error ?? ''"
            :label="label"
            @edit="(ops: WsOp[], done: (ok: boolean) => void) => emit('edit', ops, done)"
            @open="(id: string) => emit('open', id)"
          />
          <v-skeleton-loader v-else type="image" height="320" />
        </template>
        <template v-else>
          <p v-if="(flow && !flow.nodes.length) || (machine && !machine.states.length) || !code" class="text-body-2 text-medium-emphasis">{{ t('workspace.diagram.noNodes') }}</p>
          <WorkspaceMermaid v-else :code="code" :label="label" />
        </template>
        <div v-if="pick === 'usecases'" class="ws-uc-list">
          <button v-for="u in model.useCases" :key="u.id" type="button" class="ws-chip-btn text-body-2" @click="emit('open', u.id)">{{ u.id }} {{ shown(u.title) }}</button>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ws-diagram-bar { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.ws-diagram-pick { max-width: 420px; min-width: 220px; }
.ws-diagram-view { margin-left: auto; height: 32px; }
.ws-uc-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.ws-chip-btn { border: 1px solid rgb(var(--v-theme-on-surface), 0.15); border-radius: 999px; padding: 2px 10px; background: none; cursor: pointer; }
</style>
