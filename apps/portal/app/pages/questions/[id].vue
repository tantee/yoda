<script setup lang="ts">
import type { RequesterAsk } from '@yoda/shared'

/**
 * 1.94.0: the requester answers the questions the BA sent from the requirements workspace (`/questions/<ask id>`, from
 * the notification and "Things I need to answer"). Only those questions and what they hold up; nothing else of the
 * workspace (core never sends it). Works for anyone signed in it was sent to, staff or not.
 */
const { t } = useI18n()
const route = useRoute()
const api = useApi()
const id = computed(() => String(route.params.id))
const ask = ref<RequesterAsk | null>(null)
const loadFailure = ref<unknown>(null)
const sending = ref(false)
const sendError = ref('')

async function load() {
  try {
    ask.value = await api<RequesterAsk>(`/me/asks/${id.value}`)
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)

async function submit(answers: { id: string; answer: string; teamDecides: boolean }[]) {
  sending.value = true
  sendError.value = ''
  try {
    ask.value = await api<RequesterAsk>(`/me/asks/${id.value}/answers`, { method: 'POST', body: { answers } })
  } catch (e) {
    sendError.value = t(errorKey(e))
    await load()
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('askPage.title')">
      <template v-if="ask" #meta>
        <span>{{ ask.workItemTitle }}</span>
        <span class="text-medium-emphasis">· {{ ask.projectName }}</span>
      </template>
    </PageHeader>

    <ErrorState v-if="loadFailure && !ask" :error="loadFailure" data-testid="load-error" @retry="load" />
    <SkeletonList v-else-if="!ask" :rows="3" />
    <template v-else>
      <QuestionsAskForm :ask="ask" :sending="sending" :send-error="sendError" @submit="submit" />
      <div class="mt-4">
        <v-btn variant="text" to="/answers" prepend-icon="mdi-arrow-left">{{ t('answers.back') }}</v-btn>
      </div>
    </template>
  </div>
</template>
