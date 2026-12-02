<script setup lang="ts">
import { TestEnvironmentUrl, type ProjectTestEnvironment } from '@yoda/shared'

/**
 * The project's shared test environment (test environments phase 1): the URL testers open. Members read; the PM or
 * an admin sets or removes it. The project's CI deploys there and reports a GitLab environment or GitHub
 * deployment with this URL, so Yoda can tell which work items are on it.
 */
const props = defineProps<{ projectId: string; canManage: boolean }>()

const { t } = useI18n()
const api = useApi()
const env = ref<ProjectTestEnvironment | null>(null)
const loaded = ref(false)
const loadError = ref<unknown>(null)
const editing = ref(false)
const url = ref('')
const error = ref('')
const busy = ref(false)

const path = () => `/projects/${props.projectId}/test-environment`
const urlError = computed(() => (url.value.trim() && !TestEnvironmentUrl.safeParse(url.value).success ? t('testEnv.settings.invalid') : ''))

async function load() {
  try {
    env.value = (await api<{ environment: ProjectTestEnvironment | null }>(path())).environment
    loadError.value = null
  } catch (e) {
    loadError.value = e
  } finally {
    loaded.value = true
  }
}

function edit() {
  url.value = env.value?.url ?? ''
  error.value = ''
  editing.value = true
}

async function save(value: string | null) {
  if (busy.value || (value !== null && (!value.trim() || urlError.value))) return
  busy.value = true
  error.value = ''
  try {
    env.value = (await api<{ environment: ProjectTestEnvironment | null }>(path(), { method: 'PUT', body: { url: value === null ? null : value.trim() } })).environment
    editing.value = false
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <v-card class="mb-4" data-testid="test-env-card">
    <div class="card-head">
      <h2>{{ t('testEnv.settings.title') }}</h2>
      <v-btn v-if="canManage && loaded && !loadError && !editing" color="primary" variant="tonal" size="small" :prepend-icon="env ? 'mdi-pencil-outline' : 'mdi-plus'" data-testid="test-env-edit" @click="edit">
        {{ env ? t('testEnv.settings.change') : t('testEnv.settings.set') }}
      </v-btn>
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis">{{ t('testEnv.settings.intro') }}</p>
      <ErrorState v-if="loadError" :error="loadError" @retry="load" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="test-env-settings-error">{{ error }}</v-alert>
      <template v-if="editing">
        <v-text-field
          v-model="url"
          :label="t('testEnv.settings.url')"
          :hint="t('testEnv.settings.urlHint')"
          :error-messages="urlError"
          persistent-hint
          autofocus
          placeholder="https://app.test.example.org"
          data-testid="test-env-url-input"
          @keyup.enter="save(url)"
        />
        <div class="d-flex justify-end ga-2 mt-3">
          <v-btn v-if="env" variant="text" color="error" :disabled="busy" data-testid="test-env-remove" @click="save(null)">{{ t('testEnv.settings.remove') }}</v-btn>
          <v-btn variant="text" :disabled="busy" @click="editing = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!url.trim() || !!urlError" data-testid="test-env-save" @click="save(url)">{{ t('common.save') }}</v-btn>
        </div>
      </template>
      <template v-else-if="loaded && !loadError">
        <div v-if="env" class="d-flex align-center ga-2" data-testid="test-env-current">
          <v-icon icon="mdi-flask-outline" size="20" class="text-medium-emphasis" aria-hidden="true" />
          <a :href="env.url" target="_blank" rel="noopener noreferrer" class="te-url">{{ env.url }}</a>
        </div>
        <p v-else class="text-medium-emphasis mb-0" data-testid="test-env-empty">{{ t('testEnv.settings.empty') }}</p>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.te-url { overflow-wrap: anywhere; }
</style>
