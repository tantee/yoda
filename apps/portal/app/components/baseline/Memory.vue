<script setup lang="ts">
/**
 * 1.83.0: the shared memory of a scope (design section 4): notes runner agents proposed (write_knowledge, type memory)
 * or that were imported, as drafts; a person confirms, edits or removes each before every runner's agent gets it.
 * The filter's hits are shown: secrets and personal data were refused on the way in, wording that steers the agent
 * is flagged here.
 */
type Hit = { kind: 'secret' | 'personal' | 'injection'; label: string; line: number }
type MemoryRow = { id: string; title: string; body: string; status: 'draft' | 'confirmed'; sourceKind: string; sourceRef: string | null; supersedesId: string | null; version: number; createdAt: string; flags: Hit[] }

const props = defineProps<{ projectId: string | null; canEdit: boolean }>()
const { t } = useI18n()
const api = useApi()
const status = ref<'draft' | 'confirmed'>('draft')
const rows = ref<MemoryRow[] | null>(null)
const loadFailure = ref<unknown>(null)
const busy = ref<string | null>(null)
const error = ref('')
const editing = ref<{ row: MemoryRow; title: string; body: string } | null>(null)

async function load() {
  const qs = new URLSearchParams({ status: status.value, ...(props.projectId ? { projectId: props.projectId } : {}) })
  try {
    rows.value = await api<MemoryRow[]>(`/agent-baseline/memory?${qs}`)
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}
watch(status, load)
onMounted(load)

async function act(id: string, fn: () => Promise<unknown>) {
  busy.value = id
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = null
  }
}
const confirm = (r: MemoryRow) => act(r.id, () => api(`/knowledge/${r.id}/confirm`, { method: 'POST' }))
const remove = (r: MemoryRow) => act(r.id, () => api(`/agent-baseline/memory/${r.id}/remove`, { method: 'POST' }))
const save = () => {
  const e = editing.value
  if (!e) return
  return act(e.row.id, async () => {
    await api(`/knowledge/${e.row.id}`, { method: 'PATCH', body: { title: e.title, body: e.body } })
    editing.value = null
  })
}
const from = (r: MemoryRow) => (r.sourceKind === 'upload' ? t('baseline.memory.fromImport') : r.sourceKind === 'ai' ? t('baseline.memory.fromRun') : t('baseline.memory.fromPerson'))
</script>

<template>
  <div data-testid="baseline-memory">
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t('baseline.memory.intro') }}</p>
    <v-btn-toggle v-model="status" mandatory density="compact" variant="outlined" class="mb-3">
      <v-btn value="draft" data-testid="baseline-memory-drafts">{{ t('baseline.memory.drafts') }}</v-btn>
      <v-btn value="confirmed" data-testid="baseline-memory-confirmed">{{ t('baseline.memory.confirmed') }}</v-btn>
    </v-btn-toggle>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" closable class="mb-3" @click:close="error = ''">{{ error }}</v-alert>
    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <SkeletonList v-else-if="!rows" quiet />
    <EmptyState v-else-if="!rows.length" :title="t(status === 'draft' ? 'baseline.memory.noDrafts' : 'baseline.memory.none')" icon="mdi-brain" />
    <v-card v-for="r in rows ?? []" :key="r.id" class="mb-2" :data-testid="`baseline-memory-${r.id}`">
      <v-card-item :title="r.title" :subtitle="`${from(r)} · ${new Date(r.createdAt).toLocaleString()}${r.supersedesId ? ` · ${t('baseline.memory.proposal')}` : ''}`">
        <template #append>
          <template v-if="canEdit">
            <v-btn v-if="r.status === 'draft'" color="primary" variant="tonal" size="small" class="mr-1" :loading="busy === r.id" data-testid="baseline-memory-confirm" @click="confirm(r)">{{ t('baseline.memory.confirm') }}</v-btn>
            <v-btn icon="mdi-pencil-outline" variant="text" size="small" :aria-label="t('common.edit')" @click="editing = { row: r, title: r.title, body: r.body }" />
            <v-btn icon="mdi-delete-outline" variant="text" size="small" :aria-label="t('baseline.memory.remove')" :loading="busy === r.id" data-testid="baseline-memory-remove" @click="remove(r)" />
          </template>
        </template>
      </v-card-item>
      <v-card-text class="pt-0">
        <div v-if="r.flags.length" class="mb-2">
          <v-chip v-for="(f, n) in r.flags" :key="n" size="x-small" :color="f.kind === 'injection' ? 'warning' : 'error'" variant="tonal" class="mr-1">{{ t(`baseline.flag.${f.kind}`) }}: {{ f.label }} ({{ t('baseline.line', { n: f.line }) }})</v-chip>
        </div>
        <MarkdownView :source="r.body" />
      </v-card-text>
    </v-card>

    <AppDialog :model-value="!!editing" :title="t('common.edit')" size="editor" @update:model-value="(v) => !v && (editing = null)">
      <template v-if="editing">
        <v-text-field v-model="editing.title" :label="t('baseline.memory.title')" class="mb-2" />
        <v-textarea v-model="editing.body" :label="t('baseline.memory.body')" rows="10" auto-grow />
      </template>
      <template #actions>
        <v-btn variant="text" @click="editing = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :loading="!!busy" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>
