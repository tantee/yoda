<script setup lang="ts">
import { AssetState } from '@yoda/shared'
import { computed, useI18n } from '#imports'

/** Which assets a list shows (1.122.1): those in use, or only the retired ones. The infrastructure page and a project's tab share it. */
const model = defineModel<AssetState>({ required: true })
const { t } = useI18n()
const items = computed(() => AssetState.options.map((v) => ({ value: v, title: t(`infra.state.${v}`) })))
</script>

<template>
  <v-select v-model="model" :items="items" :label="t('infra.field.state')" hide-details data-testid="infra-state-filter" />
</template>
