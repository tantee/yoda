<script setup lang="ts">
import type { DeckResponse } from '@yoda/shared'

definePageMeta({ layout: false })

const { t } = useI18n()
const route = useRoute()
const api = useApi()
const id = route.params.id as string
const res = ref<DeckResponse | null>(null)
const error = ref('')
const loading = ref(true)

async function load() {
  try {
    res.value = await api<DeckResponse>(`/agenda-items/${id}/deck`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    loading.value = false
  }
}
onMounted(load)
useLiveEvents((e) => {
  if (e.type === 'discussion.agenda_item') void load()
}, load)
</script>

<template>
  <v-main>
    <DeckPresenter :deck="res?.deck ?? null" :exit-to="`/agenda-items/${id}/deck`" :loading="loading" :error="error" />
  </v-main>
</template>
