<script setup lang="ts">
import { importRows, mergeCheckEnv, parseEnvText, type CheckEnvImport, type CheckEnvImportRow, type EnvEntry } from '@yoda/shared'

/**
 * 1.87.0: Import for the environment for checks: a preview from the repository's committed example files (read by
 * core through the code host; secret-looking values arrive blank) or from a pasted .env text (read here, never sent).
 * The person ticks rows and adds them to the list; nothing is stored until the dev profile is saved.
 */
const props = defineProps<{ projectId: string; repoId: string; existing: EnvEntry[] }>()
const emit = defineEmits<{ apply: [entries: EnvEntry[]]; close: [] }>()
const { t } = useI18n()
const api = useApi()

const mode = ref<'none' | 'paste'>('none')
const pasted = ref('')
const rows = ref<CheckEnvImportRow[] | null>(null)
const files = ref<string[]>([])
const realFiles = ref<string[]>([])
const busy = ref(false)
const error = ref('')

async function fromRepo() {
  error.value = ''
  busy.value = true
  try {
    const out = await api<CheckEnvImport>(`/projects/${props.projectId}/repos/${props.repoId}/check-env-import`)
    if (out.problem) error.value = t(`devProfile.import.problem.${out.problem}`)
    rows.value = out.rows
    files.value = out.files
    realFiles.value = out.realFiles
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

function readPasted() {
  rows.value = importRows([{ source: 'pasted', real: false, entries: parseEnvText(pasted.value) }], props.existing)
  files.value = []
  realFiles.value = []
  pasted.value = ''
  mode.value = 'none'
}

function apply() {
  const ticked = (rows.value ?? []).filter(r => r.checked).map(r => ({ name: r.name, value: r.value }))
  emit('apply', mergeCheckEnv(props.existing, ticked))
  rows.value = null
}
</script>

<template>
  <div class="check-env-import" data-testid="check-env-import">
    <div class="d-flex flex-wrap ga-2 mb-2">
      <v-btn size="small" variant="tonal" prepend-icon="mdi-source-repository" :loading="busy" data-testid="check-env-import-repo" @click="fromRepo">{{ t('devProfile.import.fromRepo') }}</v-btn>
      <v-btn size="small" variant="tonal" prepend-icon="mdi-content-paste" data-testid="check-env-import-paste" @click="mode = mode === 'paste' ? 'none' : 'paste'">{{ t('devProfile.import.paste') }}</v-btn>
      <v-btn size="small" variant="text" @click="emit('close')">{{ t('common.cancel') }}</v-btn>
    </div>
    <div v-if="mode === 'paste'" class="mb-2">
      <v-textarea v-model="pasted" :label="t('devProfile.import.pasteLabel')" :hint="t('devProfile.import.pasteHint')" persistent-hint rows="4" class="dev-profile__cmd" data-testid="check-env-import-pasted" />
      <v-btn size="small" color="primary" variant="flat" class="mt-1" :disabled="!pasted.trim()" data-testid="check-env-import-read" @click="readPasted">{{ t('devProfile.import.read') }}</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <v-alert v-if="realFiles.length" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="check-env-import-real">
      {{ t('devProfile.import.realFiles', { files: realFiles.join(', ') }) }}
    </v-alert>
    <template v-if="rows">
      <p v-if="files.length" class="text-caption text-medium-emphasis mb-1">{{ t('devProfile.import.files', { files: files.join(', ') }) }}</p>
      <p v-if="!rows.length" class="text-body-2 mb-2" data-testid="check-env-import-none">{{ t('devProfile.import.none') }}</p>
      <div v-for="r in rows" :key="r.name" class="check-env-import__row" :data-testid="`check-env-row-${r.name}`">
        <v-checkbox-btn v-model="r.checked" density="compact" class="check-env-import__tick" :data-testid="`check-env-tick-${r.name}`" />
        <code class="check-env-import__name">{{ r.name }}</code>
        <v-text-field v-model="r.value" density="compact" hide-details variant="outlined" class="dev-profile__cmd check-env-import__value" :placeholder="r.secret ? t('devProfile.import.secretPlaceholder') : ''" :data-testid="`check-env-value-${r.name}`" />
        <v-chip size="x-small" :color="r.status === 'new' ? 'primary' : r.status === 'changed' ? 'warning' : undefined" variant="tonal" :data-testid="`check-env-status-${r.name}`">
          {{ r.status === 'changed' ? t('devProfile.import.status.changed', { current: r.current ?? '' }) : t(`devProfile.import.status.${r.status}`) }}
        </v-chip>
        <div v-if="r.secret || r.fromReal" class="check-env-import__note text-caption">
          <span v-if="r.secret" :data-testid="`check-env-secret-${r.name}`">{{ t('devProfile.import.secretNote') }}</span>
          <span v-if="r.fromReal"> {{ t('devProfile.import.fromReal') }}</span>
        </div>
      </div>
      <v-btn v-if="rows.length" size="small" color="primary" variant="flat" class="mt-2" data-testid="check-env-import-apply" @click="apply">{{ t('devProfile.import.apply') }}</v-btn>
    </template>
  </div>
</template>

<style scoped>
.check-env-import { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; }
.check-env-import__row { display: grid; grid-template-columns: auto minmax(8rem, 12rem) 1fr auto; align-items: center; gap: 8px; padding: 2px 0; }
.check-env-import__tick { flex: none; }
.check-env-import__name { font-size: .8125rem; overflow-wrap: anywhere; }
.check-env-import__note { grid-column: 2 / -1; color: rgb(var(--v-theme-warning)); }
</style>
