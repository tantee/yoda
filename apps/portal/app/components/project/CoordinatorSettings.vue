<script setup lang="ts">
import { onMounted, ref, useApi, useI18n } from '#imports'
import { errorKey } from '~/utils/errors'
import type { DepartmentCoordinator, ProjectCoordinator, ProjectCoordinatorView } from '@yoda/shared'

/** A project's phase coordinator settings (project → AI tab): staff who see the project read, its PM or an admin edits. */
const props = defineProps<{ projectId: string }>()
const { t } = useI18n()
const api = useApi()
const view = ref<ProjectCoordinatorView | null>(null)
const busy = ref(false)
const saved = ref(false)
const error = ref('')

async function load() {
  try {
    view.value = await api<ProjectCoordinatorView>(`/projects/${props.projectId}/coordinator`)
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
async function save(value: ProjectCoordinator | DepartmentCoordinator) {
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    view.value = await api<ProjectCoordinatorView>(`/projects/${props.projectId}/coordinator`, { method: 'PUT', body: value })
    saved.value = true
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
onMounted(load)
</script>

<template>
  <SettingsCoordinatorCard
    v-if="view"
    mode="project"
    :value="view.project"
    :department="view.department"
    :editable="view.canManage"
    :busy="busy"
    :saved="saved"
    :error="error"
    @save="save"
  />
  <v-alert v-else-if="error" type="error" variant="tonal" density="compact" class="mt-4">{{ error }}</v-alert>
</template>
