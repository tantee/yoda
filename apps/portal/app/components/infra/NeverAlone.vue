<script setup lang="ts">
import { PATIENT_MARK_WAIT_DAYS, type NeverAlone } from '@yoda/shared'
import { computed, useDateFormat, useI18n } from '#imports'

/**
 * Why two people always approve this plan (1.126.0), with the asset behind it and the links that lead from it to the
 * server, so a wrong mark or link can be corrected (security review of #294, S1).
 */
const props = defineProps<{ never: NeverAlone }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const text = computed(() => t(`infra.ops.tooFew.never.${props.never.reason}`, { name: props.never.asset?.name ?? '', path: props.never.path.join(' → '), days: PATIENT_MARK_WAIT_DAYS, until: props.never.until ? dateTime(props.never.until) : '' }))
</script>

<template>
  <div>
    {{ text }}
    <NuxtLink v-if="never.asset?.id" :to="`/infra/assets/${never.asset.id}`">{{ t('infra.ops.tooFew.openAsset', { name: never.asset.name }) }}</NuxtLink>
  </div>
</template>
