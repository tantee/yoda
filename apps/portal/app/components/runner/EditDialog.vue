<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import { RunnerMode, RunnerPatch, validInfraCapabilities, type Runner, type RunnerCapability, type RunnerChange } from '@yoda/shared'

/**
 * Edit a runner (1.41.1): name, capabilities (with what each needs), mode and max concurrent tasks. Its owner or an
 * admin (`PATCH /runners/:id`). Saves only what changed; core audits each change, listed under "history".
 * `highlight`: a capability to point at and tick (the runner queue's "turn it on" link); it is saved only on Save.
 */
const props = defineProps<{ runner: Runner | null; highlight?: string | null }>()
const emit = defineEmits<{ close: []; saved: [Runner] }>()

const { t, te } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()

const open = computed({
  get: () => !!props.runner,
  set: (v: boolean) => {
    if (!v) emit('close')
  },
})
const name = ref('')
const capabilities = ref<RunnerCapability[]>([])
const mode = ref<Runner['mode']>('on-demand')
const maxConcurrent = ref(1)
const error = ref('')
const busy = ref(false)
const history = ref<RunnerChange[] | null>(null)
const historyOpen = ref(false)

const modeItems = computed(() => RunnerMode.options.map((v) => ({ value: v, title: t(`runners.mode.${v}`) })))

watch(
  () => props.runner,
  (r) => {
    if (!r) return
    name.value = r.name
    const caps = [...r.capabilities]
    const h = props.highlight as RunnerCapability | null | undefined
    if (h && !caps.includes(h) && validInfraCapabilities(r.kind, [...caps, h])) caps.push(h)
    capabilities.value = caps
    mode.value = r.mode
    maxConcurrent.value = r.maxConcurrent
    error.value = ''
    history.value = null
    historyOpen.value = false
  },
  { immediate: true },
)

/** Only the changed fields, validated as core does (`RunnerPatch`, and the infra rule). */
const patch = computed<RunnerPatch>(() => {
  const r = props.runner
  if (!r) return {}
  const p: RunnerPatch = {}
  if (name.value.trim() !== r.name) p.name = name.value.trim()
  const sameCaps = capabilities.value.length === r.capabilities.length && capabilities.value.every((c) => r.capabilities.includes(c))
  if (!sameCaps) p.capabilities = capabilities.value
  if (mode.value !== r.mode) p.mode = mode.value
  if (maxConcurrent.value !== r.maxConcurrent) p.maxConcurrent = maxConcurrent.value
  return p
})
const invalid = computed(() => {
  if (!name.value.trim()) return 'name'
  if (!capabilities.value.length) return 'noCapability'
  if (props.runner && !validInfraCapabilities(props.runner.kind, capabilities.value)) return 'infra'
  return RunnerPatch.safeParse(patch.value).success ? null : 'invalid'
})
const missing = computed(() => missingText(t, t('runners.dialog.name'), name.value))
const dirty = computed(() => Object.keys(patch.value).length > 0)

async function save() {
  const r = props.runner
  if (!r || invalid.value || !dirty.value) return
  error.value = ''
  busy.value = true
  try {
    const saved = await api<Runner>(`/runners/${r.id}`, { method: 'PATCH', body: patch.value })
    emit('saved', saved)
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function toggleHistory() {
  historyOpen.value = !historyOpen.value
  if (!historyOpen.value || history.value || !props.runner) return
  try {
    history.value = await api<RunnerChange[]>(`/runners/${props.runner.id}/changes`)
  } catch {
    history.value = []
  }
}

/** One changed field in words: capabilities and mode by their names, the rest as they are. */
function valueText(field: string, v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (field === 'capabilities' && Array.isArray(v)) return v.map((c) => (te(`runners.capability.${c}`) ? t(`runners.capability.${c}`) : String(c))).join(', ') || '—'
  if (field === 'mode' && typeof v === 'string') return t(`runners.mode.${v}`)
  if (field === 'paused') return v ? t('runners.edit.yes') : t('runners.edit.no')
  if (field === 'workingHours' && typeof v === 'object') {
    const h = v as { days: number[]; start: string; end: string }
    return `${h.days.map((d) => t(`runners.days.${d}`)).join(' ')} ${h.start}–${h.end}`
  }
  return String(v)
}
const fieldText = (f: string) => (te(`runners.edit.field.${f}`) ? t(`runners.edit.field.${f}`) : f)
</script>

<template>
  <AppDialog
    v-model="open"
    :title="runner ? t('runners.edit.title', { name: runner.name }) : ''"
    :busy="busy"
    :dirty="dirty"
    scrollable
    data-testid="runner-edit-dialog"
  >
    <div v-if="runner" class="runner-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="runner-edit-error">{{ error }}</v-alert>
      <v-alert v-if="highlight && !runner.capabilities.includes(highlight as RunnerCapability)" type="info" variant="tonal" density="compact" data-testid="runner-edit-highlight">
        {{ t('runners.edit.highlight', { cap: t(`runners.capability.${highlight}`) }) }}
      </v-alert>
      <v-text-field v-model="name" :label="t('runners.dialog.nameRequired')" maxlength="80" data-testid="runner-edit-name" />
      <RunnerCapabilityPicker v-model="capabilities" :kind="runner.kind" :version="runner.version" :highlight="highlight" />
      <div v-if="invalid === 'noCapability' || invalid === 'infra'" class="text-caption text-error d-flex align-center ga-1" data-testid="runner-edit-invalid">
        <v-icon icon="mdi-alert-circle-outline" size="14" aria-hidden="true" />{{ t(`runners.edit.invalid.${invalid}`) }}
      </div>
      <div class="runner-form__pair">
        <v-select v-model="mode" :items="modeItems" :label="t('runners.col.mode')" :hint="t(`runners.edit.modeHint.${mode}`)" persistent-hint data-testid="runner-edit-mode" />
        <v-select v-model="maxConcurrent" :items="[1, 2, 3, 4]" :label="t('runners.dialog.maxConcurrent')" data-testid="runner-edit-max" />
      </div>
      <v-alert v-if="runner.accountType === 'personal-subscription' && mode === 'unattended'" type="info" variant="tonal" density="compact">
        {{ t('runners.dialog.personalHint') }}
      </v-alert>
      <p class="text-caption text-medium-emphasis mb-0">{{ t('runners.edit.audited') }}</p>
      <div>
        <v-btn variant="text" size="small" class="px-1" :append-icon="historyOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'" data-testid="runner-edit-history-toggle" @click="toggleHistory">
          {{ t('runners.edit.history') }}
        </v-btn>
        <div v-if="historyOpen" data-testid="runner-edit-history">
          <SkeletonList v-if="!history" :rows="2" quiet />
          <p v-else-if="!history.length" class="text-caption text-medium-emphasis">{{ t('runners.edit.noHistory') }}</p>
          <ul v-else class="history">
            <li v-for="c in history" :key="c.id" class="text-caption">
              <div>
                <span class="font-weight-medium">{{ t(`runners.edit.action.${c.action}`) }}</span>
                · {{ c.actorName ?? t('runners.edit.someone') }} · <span class="tabular-nums">{{ dateTime(c.createdAt) }}</span>
              </div>
              <div v-for="(v, f) in c.changes" :key="f" class="text-medium-emphasis">
                {{ fieldText(String(f)) }}:
                <template v-if="c.action === 'created'">{{ valueText(String(f), v.to) }}</template>
                <template v-else>{{ valueText(String(f), v.from) }} → {{ valueText(String(f), v.to) }}</template>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </div>
    <template #start><MissingFields id="runner-edit-missing" :items="missing" /></template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('close')">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :aria-describedby="missing.length ? 'runner-edit-missing' : undefined" :disabled="!!invalid || !dirty" :loading="busy" data-testid="runner-edit-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.runner-form { display: flex; flex-direction: column; gap: 16px; }
.runner-form__pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
@media (max-width: 599px) { .runner-form__pair { grid-template-columns: minmax(0, 1fr); } }
.history { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
</style>
