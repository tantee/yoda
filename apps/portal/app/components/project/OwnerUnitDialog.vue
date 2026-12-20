<script setup lang="ts">
import type { ProjectDetail } from '@yoda/shared'
import { unitOptions } from '~/utils/ownerUnits'

/**
 * 1.108.0: a PM of the project or an admin picks the unit that owns it (open units; the current one stays listed
 * even when it has been closed since). The change is recorded on the project's timeline.
 */
const open = defineModel<boolean>({ default: false })
const props = defineProps<{ project: Pick<ProjectDetail, 'id' | 'ownerUnitId'> }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()
const { units, mine, load } = useOrgUnits()
const chosen = ref<string | null>(null)
const busy = ref(false)
const error = ref('')
watch(open, async (v) => {
  if (!v) return
  error.value = ''
  await load()
  chosen.value = props.project.ownerUnitId ?? mine.value
}, { immediate: true })
const items = computed(() => unitOptions(units.value, locale.value, { openOnly: true, keep: props.project.ownerUnitId }))
const dirty = computed(() => chosen.value !== (props.project.ownerUnitId ?? null))

async function save() {
  busy.value = true
  error.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { ownerUnitId: chosen.value } })
    open.value = false
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="t('units.dialogTitle')" :busy="busy" :dirty="dirty" data-testid="owner-unit-dialog">
    <p class="text-body-2 mb-3">{{ t('units.dialogText') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <v-alert v-if="!units.length" type="info" variant="tonal" density="compact">{{ t('units.noneKept') }}</v-alert>
    <v-select
      v-else
      v-model="chosen"
      :items="items"
      item-title="title"
      item-value="value"
      :label="t('units.owner')"
      :placeholder="t('units.none')"
      persistent-placeholder
      clearable
      autofocus
      data-testid="owner-unit-select"
    >
      <template #item="{ props: itemProps, item }">
        <v-list-item v-bind="itemProps" :title="undefined" :style="{ paddingInlineStart: `${16 + item.raw.depth * 16}px` }">
          <span>{{ item.raw.title }}</span>
          <span class="text-caption text-medium-emphasis"> · {{ item.raw.code }}<template v-if="item.raw.closed"> · {{ t('units.closed') }}</template></span>
        </v-list-item>
      </template>
    </v-select>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!dirty || !units.length" data-testid="owner-unit-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
