<script setup lang="ts">
import type { RequestApprovers, RequestWindow } from '@yoda/shared'
import { needTexts } from '~/utils/infraChanges'
import { waitingKey } from '~/utils/infraOps'

/**
 * What a request will need before anything changes (1.125.0): who approves, who can do so now, and the next time it may
 * run, or what is missing and where it is set. Everything here is core's answer; this only words it.
 */
const props = defineProps<{
  kind: 'server' | 'code'
  approvers: RequestApprovers
  window: RequestWindow
  rule: 'two' | 'risk'
  why?: string[]
  canSetWindow?: boolean
  /** 1.126.0: the person asking may approve this alone (the "one admin" setting). */
  alone?: boolean
  /** 1.126.0, admins only: that setting is off and would help. */
  aloneOff?: boolean
  projectId?: string | null
}>()
const { t, te } = useI18n()
const { dateTime } = useDateFormat()

const missing = computed(() =>
  props.kind === 'code'
    ? needTexts(t, te, props.approvers.missing)
    : props.approvers.missing.map((w) => {
        const { key, values } = waitingKey(w)
        return t(key, values)
      }),
)
const ruleText = computed(() => {
  if (props.kind === 'code') return t('infra.request.rule.code')
  if (props.rule === 'risk') return t('infra.request.rule.risk')
  return t('infra.request.rule.two', { why: (props.why ?? []).map((w) => t(`infra.request.two.${w}`)).join(', ') })
})
const windowText = computed(() => {
  const w = props.window
  if (!w.set) return t(`infra.request.window.none.${props.kind}`)
  if (w.open) return t('infra.request.window.open')
  return w.nextOpen ? t('infra.request.window.next', { when: dateTime(w.nextOpen) }) : t('infra.request.window.noneAhead')
})
</script>

<template>
  <div class="needs text-body-2" data-testid="infra-request-needs">
    <div class="font-weight-medium mb-1">{{ t('infra.request.needsTitle') }}</div>
    <p class="mb-1">{{ ruleText }}</p>
    <p class="mb-1" data-testid="infra-request-approvers">{{ approvers.names.length ? t('infra.request.approvers', { names: approvers.names.join(', ') }) : t('infra.request.noApprovers') }}</p>
    <p v-if="approvers.cooling.length" class="mb-1">{{ t('infra.request.cooling', { names: approvers.cooling.join(', ') }) }}</p>
    <p v-if="alone" class="mb-1" data-testid="infra-request-alone">{{ t('infra.request.alone') }}</p>
    <v-alert v-else-if="missing.length" type="warning" variant="tonal" density="compact" class="my-2 text-body-2" data-testid="infra-request-missing">
      {{ t(props.rule === 'risk' ? 'infra.request.missingRisk' : 'infra.request.missing', { needs: missing.join(', ') }) }}
      <div>{{ t('infra.request.missingFix') }}</div>
      <div v-if="aloneOff" data-testid="infra-request-alone-off">
        {{ t('infra.ops.tooFew.oneAdmin') }} <NuxtLink to="/admin/settings/security#one-admin">{{ t('infra.ops.tooFew.oneAdminLink') }}</NuxtLink>
      </div>
    </v-alert>
    <template v-if="window.needed">
      <v-alert v-if="!window.set" type="warning" variant="tonal" density="compact" class="my-2 text-body-2" data-testid="infra-request-no-window">
        {{ windowText }}
        <template v-if="kind === 'server'">
          <NuxtLink v-if="canSetWindow" to="/infra/ops">{{ t('infra.request.window.setServer') }}</NuxtLink>
          <template v-else>{{ t('infra.request.window.askServer') }}</template>
        </template>
        <NuxtLink v-else-if="projectId" :to="`/projects/${projectId}?tab=infra`">{{ t('infra.request.window.setCode') }}</NuxtLink>
      </v-alert>
      <template v-else>
        <p class="mb-1" data-testid="infra-request-window">{{ windowText }}</p>
        <v-alert v-if="window.late" type="warning" variant="tonal" density="compact" class="my-2 text-body-2" data-testid="infra-request-late">{{ t(`infra.request.window.late.${kind}`) }}</v-alert>
      </template>
    </template>
  </div>
</template>

<style scoped>
.needs { overflow-wrap: anywhere; }
</style>
