<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import { API_CHANGES, API_METHODS, API_PARAM_IN, API_STYLE_KINDS, API_STYLES, apiKindsOf, ATTRIBUTE_TYPES, CARDINALITIES, COLUMN_KEYS, COLUMN_MARKS, COMPONENT_TYPES, DECISION_STATUSES, FLOW_NODE_TYPES, findElement, IMPACT_AREAS, IMPACT_CHANGES, MESSAGE_KINDS, NFR_CATEGORIES, PRIORITIES, RISK_LEVELS, shown, type ApiStyle, type WorkspaceModel, type WsKind, type WsOp } from '@yoda/shared'
import { apiFieldShown, blankRow, EDIT_FIELDS, editOps, formOf, ROWS, type ElementForm } from '~/utils/workspace'

/**
 * The visual editor (§8.4, the way to work when AI is off): one element's fields as a form. Saving sends operations,
 * as the AI does, so every change is a version. Read-only for people who may not edit.
 */
const props = defineProps<{
  modelValue: boolean
  model: WorkspaceModel
  target: { kind: WsKind; id: string | null } | null
  canEdit: boolean
  busy: boolean
  error: string
  /** 1.100.0: the style a new API starts in (the one the design uses most). */
  newApiStyle?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; save: [ops: WsOp[]] }>()
const { t } = useI18n()

type Node = { id: string; type: (typeof FLOW_NODE_TYPES)[number]; label: string; lane: string | null }
type Edge = { from: string; to: string; label: string }
const form = ref<ElementForm>({})
const before = ref<ElementForm>({})
const nodes = ref<Node[]>([])
const edges = ref<Edge[]>([])
let nodesBefore = '[]'
let edgesBefore = '[]'

const found = computed(() => (props.target?.id ? findElement(props.model, props.target.id) : null))
const kind = computed(() => props.target?.kind ?? 'story')
const fields = computed(() => EDIT_FIELDS[kind.value].filter((k) => kind.value !== 'api' || apiFieldShown(k, form.value)))
watch(
  () => [props.modelValue, props.target] as const,
  ([open]) => {
    if (!open) return
    const el = found.value?.el as Record<string, unknown> | undefined
    const f = el ? formOf(el) : { title: '' }
    if (kind.value === 'story' && !el) Object.assign(f, { role: '', want: '', so: '', ac: [], priority: 'should' })
    if (kind.value === 'activity' && !el) f.steps = []
    if (!el) for (const k of EDIT_FIELDS[kind.value]) if (ROWS[k] || k === 'finals' || k === 'stories') f[k] ??= []
    // The design kinds (1.92.0): their row lists start empty, their choices at the schema's defaults.
    if (!el && DESIGN_DEFAULTS[kind.value]) Object.assign(f, JSON.parse(JSON.stringify(DESIGN_DEFAULTS[kind.value])))
    if (!el && kind.value === 'api' && props.newApiStyle && (API_STYLES as readonly string[]).includes(props.newApiStyle)) {
      f.style = props.newApiStyle
      f.apiKind = apiKindsOf(props.newApiStyle as ApiStyle)[0] ?? null
    }
    before.value = JSON.parse(JSON.stringify(f))
    form.value = f
    if (kind.value === 'flow') {
      const fl = el as unknown as { nodes?: { id: string; type: Node['type']; label: { team: string; en: string | null }; lane: string | null }[]; edges?: { from: string; to: string; label: { team: string; en: string | null } | null }[] } | undefined
      nodes.value = (fl?.nodes ?? []).map((n) => ({ id: n.id, type: n.type, label: shown(n.label), lane: n.lane }))
      edges.value = (fl?.edges ?? []).map((e) => ({ from: e.from, to: e.to, label: shown(e.label) }))
      nodesBefore = JSON.stringify(nodes.value)
      edgesBefore = JSON.stringify(edges.value)
    }
  },
  { immediate: true },
)

const DESIGN_DEFAULTS: Partial<Record<WsKind, ElementForm>> = {
  component: { type: 'service', tech: '', uses: [], stories: [] },
  sequence: { participants: [], messages: [], stories: [] },
  table: { existing: false, columns: [], stories: [] },
  api: { style: 'rest', apiKind: null, method: 'GET', path: '/', change: 'new', args: [], members: [], statuses: [], consumers: [], stories: [] },
  decision: { status: 'proposed', options: [] },
  risk: { level: 'medium' },
  impact: { area: 'file', change: 'changed' },
}
/** The design kinds' choices: the value list and where its labels are under `workspace.design` (the HTTP methods are shown as they are). */
const DESIGN_ENUMS: Record<string, { values: readonly string[]; key: string | null }> = {
  type: { values: COMPONENT_TYPES, key: 'componentType' },
  method: { values: API_METHODS, key: null },
  style: { values: API_STYLES, key: 'api.style' },
  status: { values: DECISION_STATUSES, key: 'status' },
  level: { values: RISK_LEVELS, key: 'level' },
  area: { values: IMPACT_AREAS, key: 'area' },
  change: { values: IMPACT_CHANGES, key: 'change' },
}
const designEnum = (k: string, values?: readonly string[], key?: string | null) => {
  // An API's kinds follow its style, shown as the badge says them; its change is new, changed or reused (1.100.0).
  if (kind.value === 'api' && k === 'apiKind') return (API_STYLE_KINDS[(form.value.style as ApiStyle) ?? 'rest'] ?? []).map((v) => ({ value: v, title: v.toUpperCase() }))
  if (kind.value === 'api' && k === 'change') return API_CHANGES.map((v) => ({ value: v, title: t(`workspace.design.apiChange.${v}`) }))
  const vs = values ?? DESIGN_ENUMS[k]!.values
  const kk = key !== undefined ? key : DESIGN_ENUMS[k]!.key
  return vs.map((v) => ({ value: v, title: kk ? t(`workspace.design.${kk}.${v}`) : v }))
}
const isDesignEnum = (k: string) => k in DESIGN_ENUMS || (kind.value === 'api' && k === 'apiKind')
// A style changed by hand: the kind falls back to the style's first (as core does).
watch(
  () => form.value.style,
  (style) => {
    if (kind.value !== 'api' || typeof style !== 'string') return
    const allowed = API_STYLE_KINDS[style as ApiStyle] ?? []
    if (!allowed.includes(form.value.apiKind as never)) form.value.apiKind = allowed[0] ?? null
  },
)
/** A row list's columns: a REST parameter has its place (`in`), other styles' arguments do not. */
function rowDef(k: string) {
  const def = ROWS[k]!
  if (k !== 'args' || form.value.style === 'rest') return def
  return { ...def, cols: def.cols.filter((c) => c.k !== 'in'), grid: '1fr 1.3fr 44px 1.4fr auto' }
}
const messageKinds = computed(() => designEnum('', MESSAGE_KINDS, 'message'))
const columnKeys = computed(() => designEnum('', COLUMN_KEYS, null))
const columnMarks = computed(() => designEnum('', COLUMN_MARKS, 'mark'))
type Row = Record<string, unknown>
const rows = (k: string) => (form.value[k] as Row[] | undefined) ?? []
function addRow(k: string) {
  ;((form.value[k] ??= []) as Row[]).push(NEW_ROW[k]!())
}
const NEW_ROW: Record<string, () => Row> = {
  uses: () => ({ to: '', label: '' }),
  messages: () => ({ from: '', to: '', label: '', kind: 'call', group: '' }),
  columns: () => ({ name: '', type: '', key: null, nullable: true, mark: 'new', note: '' }),
  options: () => ({ title: '', why: '' }),
}

const opt = (list: { id: string; title: { team: string; en: string | null } }[]) => list.map((x) => ({ value: x.id, title: `${x.id} ${shown(x.title)}` }))
const refItems = computed(() => ({
  feature: opt(props.model.features),
  activity: opt(props.model.activities),
  slice: opt(props.model.slices),
  goal: opt(props.model.goals),
  stories: props.model.stories.map((s) => ({ value: s.id, title: `${s.id} ${shown(s.title) || shown(s.want)}` })),
  actors: opt(props.model.actors),
  owner: opt(props.model.actors),
  entity: opt(props.model.entities),
  blocks: [...opt(props.model.stories), ...opt(props.model.rules), ...opt(props.model.flows), ...opt(props.model.useCases)],
  component: opt((props.model.components ?? []).filter((c) => c.id !== props.target?.id)),
  participants: [...opt(props.model.components ?? []), ...opt(props.model.actors)],
  consumers: opt(props.model.components ?? []),
}))
const participantItems = computed(() => {
  const chosen = new Set((form.value.participants as string[] | undefined) ?? [])
  return refItems.value.participants.filter((x) => chosen.has(x.value))
})
const stepItems = computed(() => {
  const a = props.model.activities.find((x) => x.id === form.value.activity)
  return (a?.steps ?? []).map((s) => ({ value: s.id, title: shown(s.title) }))
})
/** The choices of a select in a row (an attribute's type, a relation's entity, a transition's states and rule). */
function rowItems(field: string, col: string) {
  if (col === 'in') return API_PARAM_IN.map((v) => ({ value: v, title: v }))
  if (col === 'mark') return COLUMN_MARKS.map((v) => ({ value: v, title: t(`workspace.design.mark.${v}`) }))
  if (col === 'type') return ATTRIBUTE_TYPES.map((v) => ({ value: v, title: t(`workspace.attrType.${v}`) }))
  if (col === 'card') return CARDINALITIES.map((v) => ({ value: v, title: t(`workspace.card.${v}`) }))
  if (field === 'relations') return opt(props.model.entities).filter((x) => x.value !== props.target?.id)
  if (col === 'rule') return opt(props.model.rules)
  return stateItems.value
}
const stateItems = computed(() => ((form.value.states ?? []) as { id: string; label: string }[]).filter((s) => s.id?.trim()).map((s) => ({ value: s.id.trim(), title: `${s.id} ${s.label ?? ''}` })))
const lanes = computed(() => props.model.actors.map((a) => ({ value: a.id, title: shown(a.title) })))
const nodeIds = computed(() => nodes.value.map((n) => ({ value: n.id, title: `${n.id} ${n.label}` })))
const enumItems = (k: string) =>
  (k === 'priority' ? PRIORITIES : k === 'category' ? NFR_CATEGORIES : ['requester', 'team']).map((v) => ({ value: v, title: t(`workspace.${k === 'to' ? 'questions.to' : k}.${v}`) }))

function addNode() {
  let i = nodes.value.length + 1
  while (nodes.value.some((n) => n.id === `n${i}`)) i++
  nodes.value.push({ id: `n${i}`, type: nodes.value.length ? 'step' : 'start', label: '', lane: null })
}
const ops = computed<WsOp[]>(() => {
  if (!props.target) return []
  const after = { ...form.value }
  if (kind.value === 'flow') {
    if (JSON.stringify(nodes.value) !== nodesBefore || !props.target.id) after.nodes = nodes.value.filter((n) => n.label.trim()).map((n) => ({ ...n, label: n.label.trim() }))
    if (JSON.stringify(edges.value) !== edgesBefore || !props.target.id) after.edges = edges.value.filter((e) => e.from && e.to).map((e) => ({ from: e.from, to: e.to, label: e.label.trim() || null }))
  }
  const out = editOps(kind.value, props.target.id, before.value, after)
  // The flow's nodes and edges are sent whole when changed (the comparison above).
  if (kind.value === 'flow' && out[0]?.op === 'update') {
    for (const k of ['nodes', 'edges'] as const) if (after[k] !== undefined) out[0].fields[k] = after[k]
  }
  return out
})
const dirty = computed(() => ops.value.length > 0)
const title = computed(() => (props.target?.id ? `${props.target.id} · ${t(`workspace.kind.${kind.value}`)}` : t('workspace.edit.new', { kind: t(`workspace.kind.${kind.value}`) })))
const textArea = (k: string) => ['detail', 'want', 'so', 'answer', 'request', 'response', 'errors', 'context', 'consequences', 'mitigation', 'example'].includes(k)
/** Code names (a table, an API path, an operation's name, a type) are written as they are, in a monospace field. */
const codeField = (k: string) => ['path', 'name', 'returns', 'extends', 'example'].includes(k) || (k === 'title' && kind.value === 'table')
/** The field's label: an API's title is its purpose (1.100.0). */
const fieldLabel = (k: string) => t(`workspace.field.${k === 'title' && kind.value === 'table' ? 'tableName' : k === 'title' && kind.value === 'api' ? 'apiPurpose' : k}`)
</script>

<template>
  <AppDialog :model-value="modelValue" :title="title" size="editor" :busy="busy" :dirty="dirty" scrollable data-testid="ws-edit" @update:model-value="(v: boolean) => emit('update:modelValue', v)">
    <div v-if="target" class="ws-edit">
      <template v-for="k in fields" :key="k">
        <template v-if="k === 'ac'">
          <div class="ws-edit__label text-body-2 font-weight-medium">{{ t('workspace.field.ac') }}</div>
          <div v-for="(c, i) in (form.ac as { id?: string; text: string }[])" :key="i" class="ws-edit__row">
            <span class="ws-edit__id">{{ c.id ?? t('workspace.edit.newId') }}</span>
            <v-text-field v-model="c.text" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.field.ac')" />
            <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="(form.ac as unknown[]).splice(i, 1)" />
          </div>
          <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" class="mb-3" @click="(form.ac as unknown[]).push({ text: '' })">{{ t('workspace.edit.addAc') }}</v-btn>
        </template>
        <template v-else-if="k === 'steps'">
          <div class="ws-edit__label text-body-2 font-weight-medium">{{ t('workspace.field.steps') }}</div>
          <div v-for="(c, i) in (form.steps as { id?: string; title: string }[])" :key="i" class="ws-edit__row">
            <v-text-field v-model="c.title" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.field.steps')" />
            <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="(form.steps as unknown[]).splice(i, 1)" />
          </div>
          <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" class="mb-3" @click="((form.steps ??= []) as unknown[]).push({ title: '' })">{{ t('workspace.edit.addStep') }}</v-btn>
        </template>
        <template v-else-if="ROWS[k]">
          <div class="ws-edit__label text-body-2 font-weight-medium">{{ t(`workspace.field.${k}`) }}</div>
          <div v-for="(r, i) in (form[k] as Record<string, unknown>[])" :key="`${k}${i}`" class="ws-edit__row ws-edit__row--grid" :style="{ gridTemplateColumns: rowDef(k).grid }" :data-testid="`ws-edit-${k}-${i}`">
            <div v-for="c in rowDef(k).cols" :key="c.k" class="ws-edit__cell" :class="{ 'ws-edit__code': c.k === 'name' && k !== 'attributes' || c.k === 'type' && c.type === 'text' }">
              <v-checkbox-btn v-if="c.type === 'check'" v-model="r[c.k]" class="flex-grow-0" :readonly="!canEdit" :aria-label="t(`workspace.rowCol.${c.k}`)" :title="t(`workspace.rowCol.${c.k}`)" />
              <v-select v-else-if="c.type === 'select'" v-model="r[c.k]" :items="rowItems(k, c.k)" density="compact" hide-details :clearable="c.k === 'rule' || c.k === 'in'" :readonly="!canEdit" :aria-label="t(`workspace.rowCol.${c.k}`)" :placeholder="t(`workspace.rowCol.${c.k}`)" />
              <v-text-field v-else v-model="r[c.k]" density="compact" hide-details :readonly="!canEdit" :aria-label="t(`workspace.rowCol.${c.k}`)" :placeholder="t(`workspace.rowCol.${c.k}`)" />
            </div>
            <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="(form[k] as unknown[]).splice(i, 1)" />
          </div>
          <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" class="mb-3" :data-testid="`ws-edit-add-${k}`" @click="((form[k] ??= []) as unknown[]).push(blankRow(k))">{{ t('workspace.edit.addRow') }}</v-btn>
        </template>
        <v-select v-else-if="k === 'initial'" v-model="form.initial" :items="stateItems" :label="t('workspace.field.initial')" clearable :readonly="!canEdit" class="mb-2" />
        <v-select v-else-if="k === 'finals'" :model-value="(form.finals ?? []) as string[]" @update:model-value="(v: string[]) => (form.finals = v)" :items="stateItems" :label="t('workspace.field.finals')" multiple chips :readonly="!canEdit" class="mb-2" />
        <v-select v-else-if="k === 'owner' || k === 'entity'" v-model="form[k]" :items="refItems[k]" :label="t(`workspace.field.${k}`)" clearable :readonly="!canEdit" class="mb-2" />
        <template v-else-if="k === 'uses' || k === 'messages' || k === 'columns' || k === 'options'">
          <div class="ws-edit__label text-body-2 font-weight-medium">{{ t(`workspace.field.${k}`) }}</div>
          <div v-for="(r, i) in rows(k)" :key="`${k}${i}`" class="ws-edit__row" :class="`ws-edit__row--${k}`" :data-testid="`ws-edit-${k}-row`">
            <template v-if="k === 'uses'">
              <v-select v-model="r.to" :items="refItems.component" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.to')" :placeholder="t('workspace.edit.to')" />
              <v-text-field v-model="r.label" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.edgeLabel')" :placeholder="t('workspace.design.useLabel')" />
            </template>
            <template v-else-if="k === 'messages'">
              <v-select v-model="r.from" :items="participantItems" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.from')" :placeholder="t('workspace.edit.from')" />
              <v-select v-model="r.to" :items="participantItems" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.to')" :placeholder="t('workspace.edit.to')" />
              <v-text-field v-model="r.label" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.messageLabel')" :placeholder="t('workspace.design.messageLabel')" />
              <v-select v-model="r.kind" :items="messageKinds" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.messageKind')" />
              <v-text-field v-model="r.group" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.group')" :placeholder="t('workspace.design.group')" />
            </template>
            <template v-else-if="k === 'columns'">
              <v-text-field v-model="r.name" density="compact" hide-details class="ws-edit__code" :readonly="!canEdit" :aria-label="t('workspace.design.column')" :placeholder="t('workspace.design.column')" />
              <v-text-field v-model="r.type" density="compact" hide-details class="ws-edit__code" :readonly="!canEdit" :aria-label="t('workspace.design.columnType')" :placeholder="t('workspace.design.columnType')" />
              <v-select v-model="r.key" :items="columnKeys" density="compact" hide-details clearable :readonly="!canEdit" :aria-label="t('workspace.design.key')" :placeholder="t('workspace.design.key')" />
              <v-select v-model="r.mark" :items="columnMarks" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.markLabel')" />
              <v-text-field v-model="r.note" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.note')" :placeholder="t('workspace.design.note')" />
            </template>
            <template v-else>
              <v-text-field v-model="r.title" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.option')" :placeholder="t('workspace.design.option')" />
              <v-text-field v-model="r.why" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.design.why')" :placeholder="t('workspace.design.why')" />
            </template>
            <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="rows(k).splice(i, 1)" />
          </div>
          <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" class="mb-3" :disabled="k === 'messages' && participantItems.length < 1" @click="addRow(k)">{{ t(`workspace.design.add.${k}`) }}</v-btn>
        </template>
        <v-select v-else-if="isDesignEnum(k)" v-model="form[k]" :items="designEnum(k)" :label="t(`workspace.field.${k}`)" :readonly="!canEdit" class="mb-2" :data-testid="`ws-edit-${k}`" />
        <v-select v-else-if="k === 'component'" v-model="form.component" :items="refItems.component" :label="t('workspace.field.component')" clearable :readonly="!canEdit" class="mb-2" />
        <v-switch v-else-if="k === 'existing'" v-model="form.existing" :label="t('workspace.field.existing')" color="primary" inset density="compact" :readonly="!canEdit" />
        <v-select v-else-if="k === 'priority' || k === 'category' || k === 'to'" v-model="form[k]" :items="enumItems(k)" :label="t(`workspace.field.${k}`)" :readonly="!canEdit" class="mb-2" />
        <v-select v-else-if="k === 'step'" v-model="form.step" :items="stepItems" :label="t('workspace.field.step')" clearable :disabled="!stepItems.length" :readonly="!canEdit" class="mb-2" />
        <v-select
          v-else-if="k === 'feature' || k === 'activity' || k === 'slice' || k === 'goal'"
          v-model="form[k]"
          :items="refItems[k]"
          :label="t(`workspace.field.${k}`)"
          clearable
          :readonly="!canEdit"
          class="mb-2"
        />
        <v-autocomplete
          v-else-if="k === 'stories' || k === 'actors' || k === 'blocks' || k === 'participants' || k === 'consumers'"
          :model-value="(form[k] ?? []) as string[]"
          @update:model-value="(v: string[]) => (form[k] = v)"
          :items="refItems[k]"
          :label="t(`workspace.field.${k}`)"
          multiple
          chips
          closable-chips
          :readonly="!canEdit"
          class="mb-2"
        />
        <v-switch v-else-if="k === 'system'" v-model="form.system" :label="t('workspace.field.system')" color="primary" inset density="compact" :readonly="!canEdit" />
        <v-textarea v-else-if="textArea(k)" v-model="form[k]" :label="t(`workspace.field.${k}`)" rows="2" auto-grow :readonly="!canEdit" :class="['mb-2', { 'ws-edit__code': codeField(k) }]" />
        <v-text-field v-else v-model="form[k]" :label="fieldLabel(k)" :readonly="!canEdit" :autofocus="k === 'title'" :class="['mb-2', { 'ws-edit__code': codeField(k) }]" :data-testid="`ws-edit-${k}`" />
      </template>

      <template v-if="kind === 'flow'">
        <div class="ws-edit__label text-body-2 font-weight-medium mt-2">{{ t('workspace.edit.nodes') }}</div>
        <div v-for="(n, i) in nodes" :key="i" class="ws-edit__row ws-edit__row--node">
          <span class="ws-edit__id">{{ n.id }}</span>
          <v-select v-model="n.type" :items="FLOW_NODE_TYPES.map((x) => ({ value: x, title: t(`workspace.node.${x}`) }))" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.nodeType')" />
          <v-text-field v-model="n.label" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.nodeLabel')" :placeholder="t('workspace.edit.nodeLabel')" />
          <v-select v-model="n.lane" :items="lanes" density="compact" hide-details clearable :readonly="!canEdit" :aria-label="t('workspace.edit.lane')" :placeholder="t('workspace.edit.lane')" />
          <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="nodes.splice(i, 1)" />
        </div>
        <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" class="mb-3" @click="addNode">{{ t('workspace.edit.addNode') }}</v-btn>
        <div class="ws-edit__label text-body-2 font-weight-medium">{{ t('workspace.edit.edges') }}</div>
        <div v-for="(e, i) in edges" :key="`e${i}`" class="ws-edit__row ws-edit__row--edge">
          <v-select v-model="e.from" :items="nodeIds" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.from')" :placeholder="t('workspace.edit.from')" />
          <v-icon icon="mdi-arrow-right" size="16" aria-hidden="true" />
          <v-select v-model="e.to" :items="nodeIds" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.to')" :placeholder="t('workspace.edit.to')" />
          <v-text-field v-model="e.label" density="compact" hide-details :readonly="!canEdit" :aria-label="t('workspace.edit.edgeLabel')" :placeholder="t('workspace.edit.edgeLabel')" />
          <v-btn v-if="canEdit" icon="mdi-close" size="small" variant="text" :aria-label="t('workspace.edit.removeRow')" @click="edges.splice(i, 1)" />
        </div>
        <v-btn v-if="canEdit" size="small" variant="text" prepend-icon="mdi-plus" :disabled="nodes.length < 2" @click="edges.push({ from: '', to: '', label: '' })">{{ t('workspace.edit.addEdge') }}</v-btn>
      </template>
      <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-3" data-testid="ws-edit-error">{{ error }}</v-alert>
    </div>
    <template #start>
      <v-btn v-if="canEdit && target?.id" color="error" variant="text" prepend-icon="mdi-delete-outline" :disabled="busy" data-testid="ws-remove" @click="emit('save', [{ op: 'remove', id: target.id }])">{{ t('workspace.edit.remove') }}</v-btn>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ canEdit ? t('common.cancel') : t('common.close') }}</v-btn>
      <v-btn v-if="canEdit" color="primary" variant="flat" :loading="busy" :disabled="!dirty || !String(form.title ?? '').trim()" data-testid="ws-save" @click="emit('save', ops)">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.ws-edit__label { margin-bottom: 6px; }
.ws-edit__row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.ws-edit__row--node { display: grid; grid-template-columns: 40px 130px 1fr 150px auto; }
.ws-edit__row--grid { display: grid; }
.ws-edit__cell { min-width: 0; display: flex; align-items: center; }
.ws-edit__cell > * { flex: 1 1 auto; min-width: 0; }
.ws-edit__row--edge { display: grid; grid-template-columns: 1fr auto 1fr 1fr auto; }
.ws-edit__row--uses { display: grid; grid-template-columns: 1fr 1fr auto; }
.ws-edit__row--messages { display: grid; grid-template-columns: 1fr 1fr 2fr 110px 1fr auto; }
.ws-edit__row--columns { display: grid; grid-template-columns: 1.2fr 1fr 90px 120px 1.5fr auto; }
.ws-edit__row--options { display: grid; grid-template-columns: 1fr 1fr auto; }
.ws-edit__code :deep(input), .ws-edit__code :deep(textarea) { font-family: 'IBM Plex Mono', ui-monospace, monospace; }
@media (max-width: 599px) {
  .ws-edit__row--node, .ws-edit__row--edge, .ws-edit__row--uses, .ws-edit__row--messages, .ws-edit__row--columns, .ws-edit__row--options { grid-template-columns: 1fr 1fr; }
  .ws-edit__row--grid { grid-template-columns: 1fr 1fr !important; }
}
.ws-edit__id { font-family: ui-monospace, monospace; font-size: 12px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); min-width: 48px; }
</style>
