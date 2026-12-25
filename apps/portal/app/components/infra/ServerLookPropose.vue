<script setup lang="ts">
import type { LookSessionView } from '@yoda/shared'
import { computed, ref, useApi, useI18n } from '#imports'
import { errorKey } from '~/utils/errors'

/**
 * After an answer (1.128.0): a person asks the AI for a plan. It is only written and tried on the server here; what it
 * does, and who approves, is on the plan's own page.
 */
const props = defineProps<{ look: LookSessionView }>()
const emit = defineEmits<{ changed: [look: LookSessionView] }>()
const { t, te } = useI18n()
const api = useApi()
const wish = ref('')
const busy = ref(false)
const error = ref('')
const p = computed(() => props.look.proposal)
/** The words of a look's own reasons, then a plan's, then the reasons of server operations. */
const why = (reason: string) => [`infra.look.propose.why.${reason}`, `infra.look.problem.${reason}`, `infra.ops.reason.${reason}`].filter((k) => te(k)).map((k) => t(k))[0] ?? t('infra.look.propose.why.other')
async function ask() {
  busy.value = true
  error.value = ''
  try {
    emit('changed', await api<LookSessionView>(`/infra/looks/${props.look.id}/propose`, { method: 'POST', body: { wish: wish.value.trim() } }))
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? why(reason) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card class="pa-4 mb-4" data-testid="look-propose">
    <h2 class="text-h6 mb-2">{{ t('infra.look.propose.title') }}</h2>
    <div v-if="p?.status === 'running'" class="d-flex align-center ga-2" role="status" data-testid="look-propose-running"><v-progress-circular indeterminate size="18" width="2" /><span>{{ t('infra.look.propose.running') }}</span></div>
    <template v-else>
      <p v-if="p?.status === 'planned' && p.planId"><NuxtLink :to="`/infra/ops/plans/${p.planId}`" data-testid="look-propose-plan">{{ t('infra.look.propose.open') }}</NuxtLink></p>
      <template v-else-if="p?.status === 'none'">
        <p class="mb-1">{{ t('infra.look.propose.none') }}</p>
        <p class="plain" data-testid="look-propose-none">{{ p.reason }}</p>
      </template>
      <v-alert v-else-if="p?.status === 'failed'" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="look-propose-failed">{{ t('infra.look.propose.failed') }} {{ why(p.reason ?? '') }}</v-alert>
      <p v-if="look.proposeProblem" class="text-medium-emphasis mb-0" data-testid="look-propose-blocked">{{ why(look.proposeProblem) }}</p>
      <template v-else>
        <p>{{ t('infra.look.propose.what') }}</p>
        <v-textarea v-model="wish" :label="t('infra.look.propose.wish')" :hint="t('infra.look.propose.wishHint')" persistent-hint rows="2" auto-grow maxlength="1000" class="mb-3" data-testid="look-propose-wish" />
        <v-btn color="primary" :loading="busy" data-testid="look-propose-go" @click="ask">{{ t(p ? 'infra.look.propose.again' : 'infra.look.propose.go') }}</v-btn>
      </template>
    </template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="look-propose-error">{{ error }}</v-alert>
  </v-card>
</template>

<style scoped>
.plain { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
