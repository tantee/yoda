<script setup lang="ts">
import { devCommandProblem, type DevProfile, type Repo } from '@yoda/shared'

/**
 * A repository's dev profile (โปรไฟล์การพัฒนา, D11): the commands a runner uses to install, test and check the code.
 * A `.yoda/dev.yml` on the repository's default branch wins over this.
 */
const props = defineProps<{ projectId: string; repo: Repo | null }>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ saved: [] }>()
const { t } = useI18n()
const api = useApi()

const FIELDS = ['install', 'test', 'testChanged', 'lint', 'typecheck', 'codegen', 'coverage', 'start', 'url', 'seed'] as const
type Field = (typeof FIELDS)[number]
const form = ref<Record<Field, string>>(blank())
const ui = ref('')
/** 1.87.0: environment for checks, `NAME=value` per line (visible to the agent: never a secret). */
const checkEnv = ref('')
/** The Import preview is open (nothing is stored until Save). */
const importing = ref(false)
/** What the list holds now (lines that are not `NAME=value` left out), for the Import's merge. */
const currentEntries = computed(() => checkEnv.value.split('\n').flatMap((l) => {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l)
  return m ? [{ name: m[1]!, value: m[2]!.trim() }] : []
}))
function applyImport(entries: { name: string; value: string }[]) {
  checkEnv.value = entries.map(e => `${e.name}=${e.value}`).join('\n')
  importing.value = false
}
const busy = ref(false)
const error = ref('')

function blank(): Record<Field, string> {
  return Object.fromEntries(FIELDS.map(f => [f, ''])) as Record<Field, string>
}
watch(open, (v) => {
  if (!v) return
  const p = props.repo?.devProfile ?? {}
  form.value = Object.fromEntries(FIELDS.map(f => [f, p[f] ?? ''])) as Record<Field, string>
  ui.value = (p.ui ?? []).join('\n')
  checkEnv.value = (p.checkEnv ?? []).map(v => `${v.name}=${v.value}`).join('\n')
  importing.value = false
  error.value = ''
})

/** A command the 1.85.0 rule refuses (stored before it, or typed now): said beside the field (security re-review 3, F1). */
function problemOf(f: Field): string[] {
  const v = form.value[f].trim()
  if (f === 'url' || !v) return []
  const problem = devCommandProblem(v)
  return problem ? [t(`devProfile.problem.${problem}`)] : []
}
const needsFix = computed(() => props.repo?.devProfileNeedsFix ?? [])

/** The environment for checks from its lines, or the 1-based number of the first line that is not `NAME=value`. */
function checkValues(): { name: string; value: string }[] | number {
  const out: { name: string; value: string }[] = []
  const lines = checkEnv.value.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!m) return i + 1
    out.push({ name: m[1]!, value: m[2]! })
  }
  return out
}

function profile(): DevProfile | null {
  const out: DevProfile = {}
  for (const f of FIELDS) {
    const v = form.value[f].trim()
    if (v) out[f] = v
  }
  const folders = ui.value.split('\n').map(x => x.trim()).filter(Boolean)
  if (folders.length) out.ui = folders
  const values = checkValues()
  if (typeof values !== 'number' && values.length) out.checkEnv = values
  return Object.keys(out).length ? out : null
}

async function save(clear = false) {
  if (!props.repo) return
  error.value = ''
  const bad = clear ? [] : checkValues()
  if (typeof bad === 'number') {
    error.value = t('devProfile.checkEnvInvalid', { line: bad })
    return
  }
  busy.value = true
  try {
    await api(`/projects/${props.projectId}/repos/${props.repo.id}/dev-profile`, { method: 'PUT', body: { devProfile: clear ? null : profile() } })
    open.value = false
    emit('saved')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="t('devProfile.title')" size="editor" :busy="busy" data-testid="dev-profile-dialog">
    <p class="text-body-2 mb-1">{{ t('devProfile.hint') }}</p>
    <p class="text-caption text-medium-emphasis mb-4">{{ t('devProfile.placeholders', { files: '{files}', port: '{port}' }) }}</p>
    <v-alert v-if="needsFix.length" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="dev-profile-needs-fix">
      {{ t('devProfile.needsFix', { commands: needsFix.map(x => t(`devProfile.${x.command}`)).join(', ') }) }}
    </v-alert>
    <v-text-field
      v-for="f in FIELDS"
      :key="f"
      v-model="form[f]"
      :label="t(`devProfile.${f}`)"
      maxlength="500"
      :error-messages="problemOf(f)"
      class="dev-profile__cmd"
      :data-testid="`dev-profile-${f}`"
    />
    <v-textarea v-model="ui" :label="t('devProfile.ui')" rows="2" auto-grow class="dev-profile__cmd" data-testid="dev-profile-ui" />
    <p class="text-body-2 mt-2 mb-2">{{ t('devProfile.checkEnvHint') }}</p>
    <v-alert type="warning" variant="tonal" density="compact" class="mb-3" data-testid="dev-profile-check-env-notice">{{ t('devProfile.checkEnvNotice') }}</v-alert>
    <v-btn v-if="!importing && repo" size="small" variant="text" prepend-icon="mdi-import" class="mb-2" data-testid="dev-profile-check-env-import" @click="importing = true">{{ t('devProfile.import.open') }}</v-btn>
    <ProjectCheckEnvImport v-if="importing && repo" :project-id="projectId" :repo-id="repo.id" :existing="currentEntries" @apply="applyImport" @close="importing = false" />
    <v-textarea v-model="checkEnv" :label="t('devProfile.checkEnv')" rows="2" auto-grow class="dev-profile__cmd" data-testid="dev-profile-check-env" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    <template #actions>
      <v-btn v-if="repo?.devProfile" variant="text" color="error" :disabled="busy" data-testid="dev-profile-clear" @click="save(true)">{{ t('devProfile.clear') }}</v-btn>
      <v-spacer />
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="dev-profile-save" @click="save()">{{ t('devProfile.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.dev-profile__cmd :deep(input), .dev-profile__cmd :deep(textarea) { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; }
</style>
