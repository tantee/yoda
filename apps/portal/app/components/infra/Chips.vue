<script setup lang="ts">
import type { InfraAsset } from '@yoda/shared'
import { computed, useI18n } from '#imports'
import { assetChips } from '~/utils/infra'
import StatusChip from '../StatusChip.vue'

/** An asset's status chips (infra assets §10): drift, due, certificate expiry, patient data, no AI. */
const props = defineProps<{ asset: Pick<InfraAsset, 'kind' | 'attributes' | 'drift' | 'due' | 'holdsPatientData' | 'noAi' | 'state'>; size?: 'small' | 'x-small' }>()
const { t } = useI18n()
const chips = computed(() => assetChips(props.asset))
</script>

<template>
  <span v-if="chips.length" class="infra-chips" data-testid="infra-chips">
    <StatusChip
      v-for="c in chips"
      :key="c.value"
      kind="infra"
      :value="c.value"
      :label="c.days !== undefined ? t('infra.chip.certExpires', { n: c.days }) : undefined"
      :size="size ?? 'x-small'"
    />
  </span>
</template>

<style scoped>
.infra-chips { display: inline-flex; flex-wrap: wrap; gap: 4px; }
</style>
