<script setup lang="ts">
import type { MeetingDeckResponse } from '@yoda/shared'

definePageMeta({ layout: false })

/** The whole meeting's deck (1.58): a cover with the agenda, the follow-up from earlier meetings, then every item's deck. */
const { t } = useI18n()
const route = useRoute()
const api = useApi()
const id = route.params.id as string
const res = ref<MeetingDeckResponse | null>(null)
const error = ref('')
const loading = ref(true)

async function load() {
  try {
    res.value = await api<MeetingDeckResponse>(`/agendas/${id}/deck`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<template>
  <v-main>
    <DeckPresenter :deck="res?.deck ?? null" :exit-to="`/agendas/${id}`" :loading="loading" :error="error" />
  </v-main>
</template>
