<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import { ConfiguredSourceKind, RUNNER_SOURCE_KINDS, findSecret, type InfraSource, type Project, type Runner } from '@yoda/shared'

/**
 * แหล่งข้อมูลโครงสร้างพื้นฐาน (admins): where asset facts come from. Compose files and code-host environments are read
 * by core; Proxmox, the infra-control-panel, DNS and TLS by an infra runner, which holds the credentials. A source
 * names a credential, never holds one.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.sources.title' }] })
const { t } = useI18n()
const { me } = useMe()
const { relative } = useDateFormat()
const api = useApi()
const sources = ref<InfraSource[] | null>(null)
const loadError = ref<unknown>(null)
const projects = ref<Project[]>([])
const runners = ref<Runner[]>([])
const dialogOpen = ref(false)
const editing = ref<InfraSource | null>(null)
const removing = ref<InfraSource | null>(null)
const busy = ref(false)
const error = ref('')

const kind = ref<ConfiguredSourceKind>('proxmox')
const label = ref('')
const projectId = ref<string | null>(null)
const runnerId = ref<string | null>(null)
const intervalHours = ref(24)
const enabled = ref(true)
const s = reactive<Record<string, string | boolean>>({})

const isRunnerKind = computed(() => (RUNNER_SOURCE_KINDS as readonly string[]).includes(kind.value))
const kindItems = computed(() => ConfiguredSourceKind.options.map((k) => ({ value: k, title: t(`infra.source.${k}`) })))
const projectItems = computed(() => projects.value.map((p) => ({ value: p.id, title: p.name })))
const runnerItems = computed(() => runners.value.filter((r) => r.kind === 'infra' && !r.revokedAt).map((r) => ({ value: r.id, title: r.name })))

/** The settings fields of each kind (all plain values; `credential` is a name on the runner). */
/** `off`: a switch that is off unless turned on (the others default to on). */
const FIELDS: Record<ConfiguredSourceKind, { key: string; type?: 'bool' | 'list'; off?: boolean }[]> = {
  compose: [{ key: 'repo' }, { key: 'path' }, { key: 'environment' }],
  'code-host-env': [],
  proxmox: [{ key: 'url' }, { key: 'credential' }, { key: 'verifyTls', type: 'bool' }],
  'infra-panel': [{ key: 'appctlUrl' }, { key: 'infractlUrl' }, { key: 'credential' }, { key: 'host' }, { key: 'ciCredential' }, { key: 'syntheticDataOnly', type: 'bool', off: true }],
  dns: [{ key: 'names', type: 'list' }, { key: 'fromInventory', type: 'bool', off: true }],
  tls: [{ key: 'endpoints', type: 'list' }, { key: 'fromInventory', type: 'bool', off: true }],
}

async function load() {
  try {
    sources.value = await api<InfraSource[]>('/infra/sources')
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(async () => {
  load()
  const [p, r] = await Promise.all([api<Project[]>('/projects').catch(() => []), api<Runner[]>('/runners', { query: { all: '1' } }).catch(() => [])])
  projects.value = p.filter((x) => x.status === 'active')
  runners.value = r
})

function open(src: InfraSource | null) {
  editing.value = src
  error.value = ''
  kind.value = src?.kind ?? 'proxmox'
  label.value = src?.label ?? ''
  projectId.value = src?.projectId ?? null
  runnerId.value = src?.runnerId ?? null
  intervalHours.value = src?.intervalHours ?? 24
  enabled.value = src?.enabled ?? true
  for (const k of Object.keys(s)) delete s[k]
  for (const [k, v] of Object.entries(src?.settings ?? {})) s[k] = Array.isArray(v) ? v.join('\n') : typeof v === 'boolean' ? v : v == null ? '' : String(v)
  dialogOpen.value = true
}

function settings(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of FIELDS[kind.value]) {
    const v = s[f.key]
    if (f.type === 'bool') out[f.key] = f.off ? v === true : v !== false
    else if (f.type === 'list') out[f.key] = String(v ?? '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean)
    else if (typeof v === 'string' && v.trim()) out[f.key] = v.trim()
    else if (f.key === 'appctlUrl' || f.key === 'infractlUrl' || f.key === 'host' || f.key === 'ciCredential') out[f.key] = null
  }
  return out
}
const secretProblem = computed(() => (findSecret(JSON.stringify(settings())) ? t('infra.sources.secretInSettings') : ''))

const missing = computed(() => [
  ...missingText(t, t('infra.sources.label'), label.value),
  ...(isRunnerKind.value && !runnerId.value ? [t('infra.sources.runnerLabel')] : []),
])

async function save() {
  if (!label.value.trim() || secretProblem.value || busy.value) return
  busy.value = true
  error.value = ''
  const body = { label: label.value.trim(), projectId: projectId.value, runnerId: isRunnerKind.value ? runnerId.value : null, settings: settings(), intervalHours: intervalHours.value, enabled: enabled.value }
  try {
    if (editing.value) await api(`/infra/sources/${editing.value.id}`, { method: 'PATCH', body })
    else await api('/infra/sources', { method: 'POST', body: { kind: kind.value, ...body } })
    dialogOpen.value = false
    await load()
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason === 'not_infra_runner' ? t('infra.sources.notInfraRunner') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function collect(src: InfraSource) {
  busy.value = true
  try {
    await api(`/infra/sources/${src.id}/collect`, { method: 'POST' })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function remove() {
  if (!removing.value) return
  busy.value = true
  try {
    await api(`/infra/sources/${removing.value.id}`, { method: 'DELETE' })
    removing.value = null
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div>
    <EmptyState v-if="me && !me.isAdmin" icon="mdi-lock-outline" :title="t('infra.sources.adminOnly')" data-testid="infra-sources-admin-only" />
    <template v-else>
      <PageHeader :title="t('infra.sources.title')">
        <template #actions>
          <v-btn color="primary" prepend-icon="mdi-plus" data-testid="infra-source-add" @click="open(null)">{{ t('infra.sources.add') }}</v-btn>
        </template>
        <template #meta>{{ t('infra.sources.intro') }}</template>
      </PageHeader>
      <v-alert v-if="error && !dialogOpen" type="error" variant="tonal" class="mb-4">{{ error }}</v-alert>
      <ErrorState v-if="loadError && !sources" :error="loadError" @retry="load" />
      <SkeletonList v-else-if="!sources" :rows="3" />
      <EmptyState v-else-if="!sources.length" icon="mdi-database-cog-outline" :title="t('infra.sources.empty')" :text="t('infra.sources.emptyHint')" data-testid="infra-sources-empty" />
      <v-card v-else>
        <ul class="source-list" data-testid="infra-source-list">
          <li v-for="src in sources" :key="src.id" class="source-row">
            <div class="source-row__main">
              <div class="font-weight-medium">{{ src.label }} <span v-if="!src.enabled" class="text-caption text-medium-emphasis">({{ t('infra.sources.disabled') }})</span></div>
              <div class="text-caption text-medium-emphasis">
                {{ t(`infra.source.${src.kind}`) }}
                <template v-if="src.projectName"> · {{ src.projectName }}</template>
                <template v-if="src.runnerName"> · {{ t('infra.sources.runner', { name: src.runnerName }) }}</template>
                · {{ t('infra.sources.every', { n: src.intervalHours }) }}
                · {{ src.lastRunAt ? t('infra.sources.lastRun', { when: relative(src.lastRunAt) }) : t('infra.sources.never') }}
                <template v-if="src.lastCounts"> · {{ t('infra.sources.counts', src.lastCounts) }}</template>
              </div>
              <div v-if="src.lastError" class="text-caption text-error">{{ src.lastError }}</div>
            </div>
            <StatusChip kind="infraSource" :value="src.lastStatus" size="x-small" />
            <div class="d-flex flex-wrap ga-1">
              <v-btn size="small" variant="text" prepend-icon="mdi-refresh" :disabled="busy || !!src.requestedAt" @click="collect(src)">{{ src.requestedAt ? t('infra.sources.requested') : t('infra.sources.collect') }}</v-btn>
              <v-btn size="small" variant="text" prepend-icon="mdi-pencil-outline" @click="open(src)">{{ t('infra.sources.edit') }}</v-btn>
              <v-btn size="small" variant="text" color="error" prepend-icon="mdi-delete-outline" @click="removing = src">{{ t('infra.sources.remove') }}</v-btn>
            </div>
          </li>
        </ul>
      </v-card>
    </template>

    <AppDialog v-model="dialogOpen" :title="editing ? t('infra.sources.editTitle') : t('infra.sources.add')" size="form" :busy="busy" :dirty="!!label.trim()" data-testid="infra-source-dialog">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
      <v-select v-model="kind" :items="kindItems" :label="t('infra.sources.kind')" :hint="t(`infra.sources.kindHint.${kind}`)" persistent-hint :disabled="!!editing" />
      <v-text-field v-model="label" :label="t('infra.sources.label')" maxlength="120" autofocus />
      <v-autocomplete v-model="projectId" :items="projectItems" :label="t('infra.sources.project')" :hint="t('infra.sources.projectHint')" persistent-hint clearable class="mb-2" />
      <v-select v-if="isRunnerKind" v-model="runnerId" :items="runnerItems" :label="t('infra.sources.runnerLabel')" :hint="runnerItems.length ? '' : t('infra.sources.noRunner')" persistent-hint class="mb-2" />
      <template v-for="f in FIELDS[kind]" :key="f.key">
        <v-switch
          v-if="f.type === 'bool'"
          :model-value="f.off ? s[f.key] === true : s[f.key] !== false"
          color="primary"
          inset
          :hide-details="f.key !== 'fromInventory' && f.key !== 'syntheticDataOnly'"
          :hint="f.key === 'fromInventory' ? t('infra.sources.fromInventoryHint') : f.key === 'syntheticDataOnly' ? t('infra.sources.syntheticHint') : ''"
          persistent-hint
          :label="t(`infra.sources.field.${f.key}`)"
          @update:model-value="(v) => (s[f.key] = !!v)"
        />
        <v-textarea v-else-if="f.type === 'list'" v-model="s[f.key] as string" :label="t(`infra.sources.field.${f.key}`)" :hint="t('infra.sources.listHint')" persistent-hint rows="3" auto-grow spellcheck="false" />
        <v-text-field v-else v-model="s[f.key] as string" :label="t(`infra.sources.field.${f.key}`)" :hint="f.key === 'credential' ? t('infra.sources.credentialHint') : f.key === 'ciCredential' ? t('infra.sources.ciCredentialHint') : f.key === 'environment' ? t('infra.sources.environmentHint') : ''" persistent-hint spellcheck="false" autocapitalize="off" />
      </template>
      <div class="d-flex flex-wrap ga-4 align-center">
        <v-text-field v-model.number="intervalHours" type="number" min="1" max="168" :label="t('infra.sources.interval')" :suffix="t('infra.sources.hours')" class="interval" />
        <v-switch v-model="enabled" color="primary" inset hide-details :label="t('infra.sources.enabled')" />
      </div>
      <template #start><MissingFields id="infra-source-missing" :items="missing" /></template>
      <template #actions>
        <span v-if="secretProblem" class="text-caption text-error mr-auto">{{ secretProblem }}</span>
        <v-btn variant="text" :disabled="busy" @click="dialogOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="missing.length ? 'infra-source-missing' : undefined" :disabled="!!missing.length || !!secretProblem" :loading="busy" data-testid="infra-source-save" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      :model-value="!!removing"
      :title="t('infra.sources.removeTitle', { name: removing?.label ?? '' })"
      :text="t('infra.sources.removeText')"
      :confirm-label="t('infra.sources.remove')"
      destructive
      :busy="busy"
      @update:model-value="(v) => { if (!v) removing = null }"
      @confirm="remove"
    />
  </div>
</template>

<style scoped>
.source-list { list-style: none; margin: 0; padding: 0; }
.source-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 16px; }
.source-row + .source-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.source-row__main { flex: 1 1 260px; min-width: 0; overflow-wrap: anywhere; }
.interval { max-width: 180px; }
</style>
