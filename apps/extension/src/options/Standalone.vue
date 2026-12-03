<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { gitlabSettings, saveGitlabSettings } from '../local/gitlab'
import { parseGitlabProject } from '../local/package'
import { listReports } from '../local/reports'

/**
 * ใช้งานแบบไม่เชื่อม Yoda: what standalone mode does, the saved reports, and where GitLab exports go. The project
 * URL and the optional token stay in this browser (storage.local, never synced).
 */
const { t } = useI18n()
const projectUrl = ref('')
const token = ref('')
const useToken = ref(false)
const showToken = ref(false)
const saved = ref(false)
const count = ref(0)
const project = computed(() => parseGitlabProject(projectUrl.value))
const urlError = computed(() => (projectUrl.value.trim() && !project.value ? t('local.options.urlInvalid') : ''))

async function load() {
  const s = await gitlabSettings()
  projectUrl.value = s.projectUrl
  token.value = s.token
  useToken.value = !!s.token
  count.value = (await listReports().catch(() => [])).length
}

async function save() {
  if (urlError.value) return
  await saveGitlabSettings({ projectUrl: project.value?.webUrl ?? '', token: useToken.value ? token.value : '' })
  if (!useToken.value) token.value = ''
  saved.value = true
  setTimeout(() => (saved.value = false), 2000)
}

function openSaved() {
  void chrome.tabs.create({ url: chrome.runtime.getURL('src/reports/index.html') })
}

onMounted(load)
</script>

<template>
  <div class="standalone" data-testid="options-standalone">
    <h1 class="text-h6 mb-1">{{ t('local.options.title') }}</h1>
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('local.options.intro') }}</p>
    <div class="standalone__grid">
      <v-card variant="outlined" class="pa-4">
        <div class="font-weight-bold mb-1">{{ t('local.listTitle') }}</div>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('local.options.savedHint', { n: count }) }}</p>
        <v-btn color="primary" prepend-icon="mdi-folder-outline" data-testid="options-open-saved" @click="openSaved">{{ t('local.options.openSaved') }}</v-btn>
        <v-divider class="my-4" />
        <div class="font-weight-bold mb-1">LINE</div>
        <p class="text-body-2 text-medium-emphasis">{{ t('local.options.lineHint') }}</p>
      </v-card>
      <v-card variant="outlined" class="pa-4">
        <div class="font-weight-bold mb-1">GitLab</div>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('local.options.gitlabHint') }}</p>
        <v-text-field
          v-model="projectUrl"
          :label="t('local.options.projectUrl')"
          placeholder="https://gitlab.example.org/group/project"
          :error-messages="urlError"
          :hint="t('local.options.projectUrlHint')"
          persistent-hint
          class="mb-3"
          data-testid="options-gitlab-url"
        />
        <v-switch v-model="useToken" :label="t('local.options.useToken')" color="primary" hide-details density="compact" data-testid="options-gitlab-use-token" />
        <template v-if="useToken">
          <v-alert type="warning" variant="tonal" density="compact" class="my-2" data-testid="options-gitlab-token-warning">{{ t('local.options.tokenWarning') }}</v-alert>
          <v-text-field
            v-model="token"
            :label="t('local.options.token')"
            :type="showToken ? 'text' : 'password'"
            :append-inner-icon="showToken ? 'mdi-eye-off-outline' : 'mdi-eye-outline'"
            autocomplete="off"
            :hint="t('local.options.tokenHint')"
            persistent-hint
            data-testid="options-gitlab-token"
            @click:append-inner="showToken = !showToken"
          />
        </template>
        <div class="d-flex align-center mt-4 ga-2">
          <v-btn color="primary" :disabled="!!urlError" data-testid="options-gitlab-save" @click="save">{{ t('common.save') }}</v-btn>
          <span v-if="saved" class="text-caption text-success" data-testid="options-gitlab-saved">{{ t('local.options.saved') }}</span>
        </div>
      </v-card>
    </div>
  </div>
</template>

<style scoped>
.standalone__grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
@media (max-width: 900px) {
  .standalone__grid { grid-template-columns: 1fr; }
}
</style>
