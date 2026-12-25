<script setup lang="ts">
import { PATIENT_MARK_WAIT_DAYS, type OneAdminApproval } from '@yoda/shared'
import { nextTick, ref, useApi, useI18n, useRoute } from '#imports'
import { errorKey } from '~/utils/errors'
import ConfirmDialog from '../ConfirmDialog.vue'
import ErrorState from '../ErrorState.vue'
import SkeletonList from '../SkeletonList.vue'

/**
 * The "one admin" setting (1.126.0): an admin may approve a server plan they asked for, alone. Off by default. Turning
 * it on says what is lost first, and needs a recent sign-in (core's answer: `reauth`); turning it off does not.
 */
const emit = defineEmits<{ saved: []; reauth: [] }>()
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const on = ref<boolean | null>(null)
const failure = ref<unknown>(null)
const card = ref<{ $el?: HTMLElement } | null>(null)
const asking = ref(false)
const busy = ref(false)
const error = ref('')

async function load() {
  try {
    on.value = (await api<OneAdminApproval>('/infra/ops/one-admin')).on
    failure.value = null
    // The link from a waiting plan lands here.
    if (route.hash === '#one-admin') void nextTick(() => card.value?.$el?.scrollIntoView?.({ block: 'center' }))
  } catch (e) {
    failure.value = e
  }
}
void load()

function ask() {
  error.value = ''
  asking.value = true
}
async function save(next: boolean) {
  busy.value = true
  error.value = ''
  try {
    on.value = (await api<OneAdminApproval>('/infra/ops/one-admin', { method: 'PUT', body: { on: next } })).on
    asking.value = false
    emit('saved')
  } catch (e) {
    if ((e as { data?: { error?: string } }).data?.error === 'reauth_required') {
      asking.value = false
      emit('reauth')
    } else error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card id="one-admin" ref="card" data-testid="one-admin-card">
    <div class="card-head">
      <h2>{{ t('settings.oneAdmin.title') }}</h2>
      <v-chip v-if="on !== null" size="small" variant="tonal" :color="on ? 'warning' : 'default'" data-testid="one-admin-state">{{ t(on ? 'settings.oneAdmin.on' : 'settings.oneAdmin.off') }}</v-chip>
    </div>
    <ErrorState v-if="failure && on === null" :error="failure" @retry="load" />
    <SkeletonList v-else-if="on === null" :rows="2" quiet />
    <div v-else class="card-body text-body-2">
      <p class="mb-3">{{ t('settings.oneAdmin.what') }}</p>
      <div class="font-weight-medium">{{ t('settings.oneAdmin.lostTitle') }}</div>
      <ul class="one-admin-list mb-3">
        <li>{{ t('settings.oneAdmin.lostCheck') }}</li>
        <li>{{ t('settings.oneAdmin.lostAccount') }}</li>
      </ul>
      <div class="font-weight-medium">{{ t('settings.oneAdmin.keepsTitle') }}</div>
      <ul class="one-admin-list mb-3">
        <li>{{ t('settings.oneAdmin.keepsTwo', { days: PATIENT_MARK_WAIT_DAYS }) }}</li>
        <li>{{ t('settings.oneAdmin.keepsCode') }}</li>
        <li>{{ t('settings.oneAdmin.keepsMarks') }}</li>
      </ul>
      <v-alert v-if="error && !asking" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <v-btn v-if="on" color="primary" :loading="busy" data-testid="one-admin-turn-off" @click="save(false)">{{ t('settings.oneAdmin.turnOff') }}</v-btn>
      <v-btn v-else variant="outlined" data-testid="one-admin-turn-on" @click="ask">{{ t('settings.oneAdmin.turnOn') }}</v-btn>
    </div>

    <ConfirmDialog
      v-model="asking"
      :title="t('settings.oneAdmin.confirmTitle')"
      :text="t('settings.oneAdmin.confirmText')"
      :confirm-label="t('settings.oneAdmin.turnOn')"
      destructive
      :busy="busy"
      :error="error"
      confirm-testid="one-admin-confirm"
      @confirm="save(true)"
    />
  </v-card>
</template>

<style scoped>
.one-admin-list { padding-left: 20px; margin-top: 4px; }
.one-admin-list li + li { margin-top: 4px; }
</style>
