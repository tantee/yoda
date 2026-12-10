<script setup lang="ts">
import type { MeetingPrefs } from '@yoda/shared'

/**
 * My meeting digest (1.68.0, §4.5): a morning list of today's meetings, off by default. Each meeting's own
 * reminders are set on the meeting; both arrive on the channels chosen for "การประชุม" in the grid above.
 */
const { t } = useI18n()
const api = useApi()
const prefs = ref<MeetingPrefs | null>(null)
const busy = ref(false)
const saved = ref(false)
const error = ref('')
onMounted(() => {
  api<MeetingPrefs>('/me/meeting-prefs').then((p) => { prefs.value = p }).catch(() => { prefs.value = null })
})

async function save() {
  if (!prefs.value) return
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    prefs.value = await api<MeetingPrefs>('/me/meeting-prefs', { method: 'PUT', body: prefs.value })
    saved.value = true
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card v-if="prefs" id="meetings" class="mt-6" data-testid="prefs-meetings">
    <div class="card-head">
      <h2>{{ t('meetings.prefs.title') }}</h2>
      <span v-if="saved" class="text-caption text-medium-emphasis d-flex align-center ga-1"><v-icon icon="mdi-check" size="14" color="success" aria-hidden="true" />{{ t('notifications.settings.saved') }}</span>
    </div>
    <div class="card-body">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-2">{{ t('meetings.prefs.hint') }}</p>
      <v-switch v-model="prefs.digest" color="primary" inset hide-details :label="t('meetings.prefs.digest')" data-testid="prefs-meetings-digest" />
      <v-btn color="primary" variant="tonal" class="mt-3" :loading="busy" data-testid="prefs-meetings-save" @click="save">{{ t('meetings.save') }}</v-btn>
    </div>
  </v-card>
</template>
