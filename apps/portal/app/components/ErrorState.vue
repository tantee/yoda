<script setup lang="ts">
import { computed, useI18n, useMe } from '#imports'
import { errorKind, errorRequestId } from '~/utils/stateView'

/**
 * A failed section (proposal §7.1): what failed, network vs server, and a retry. The rest of the page keeps working.
 * Admins also see the request id of a server error, linked to its entry in the error log (ผู้ดูแล → AI → บันทึกข้อผิดพลาด).
 */
const props = defineProps<{ error?: unknown; title?: string; compact?: boolean }>()
const emit = defineEmits<{ retry: [] }>()
const { t } = useI18n()
const { me } = useMe()
const detail = computed(() => {
  const k = errorKind(props.error)
  if (k.kind === 'network') return t('stateView.errorNetwork')
  if (k.kind === 'server') return t('stateView.errorServer', { status: k.status })
  return t('stateView.errorGeneric')
})
const requestId = computed(() => (me.value?.isAdmin ? errorRequestId(props.error) : null))
</script>

<template>
  <v-card class="error-state" :class="compact ? 'pa-4' : 'pa-6'" role="alert" data-testid="error-state">
    <v-icon icon="mdi-alert-circle-outline" color="error" :size="compact ? 24 : 32" aria-hidden="true" />
    <div class="text-subtitle-2 mt-2">{{ title ?? t('stateView.errorTitle') }}</div>
    <div class="text-body-2 text-medium-emphasis">{{ detail }}</div>
    <div v-if="requestId" class="text-caption text-medium-emphasis mt-1 error-state__id" data-testid="error-request-id">
      {{ t('stateView.requestId') }}: <code>{{ requestId }}</code>
      · <NuxtLink :to="{ path: '/admin/ai-errors', query: { id: requestId } }" data-testid="error-log-link">{{ t('stateView.openLog') }}</NuxtLink>
    </div>
    <v-btn :class="compact ? 'mt-2' : 'mt-4'" variant="outlined" :size="compact ? 'small' : undefined" prepend-icon="mdi-refresh" data-testid="error-retry" @click="emit('retry')">{{ t('stateView.retry') }}</v-btn>
  </v-card>
</template>

<style scoped>
.error-state { display: flex; flex-direction: column; align-items: center; text-align: center; }
.error-state__id { overflow-wrap: anywhere; }
</style>
