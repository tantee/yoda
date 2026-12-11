<script setup lang="ts">
import type { EvidenceItem, EvidenceOwnerRole, YodaWorkOption } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'

/**
 * แฟ้มผลงาน (phase 4, §6.4): add my own Yoda work as evidence: work items I own that are done, merged merge requests of
 * them, knowledge and decisions I created and that were confirmed, in projects I can still see. The evidence is a link,
 * not a copy; an item of a "do not send to AI" project is linked but never sent to the AI.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ portfolioId: string }>()
const emit = defineEmits<{ saved: [EvidenceItem] }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const options = ref<YodaWorkOption[] | null>(null)
const picked = ref<YodaWorkOption | null>(null)
const ownerRole = ref<EvidenceOwnerRole>('member')
const explanation = ref('')
const search = ref('')
const busy = ref(false)
const error = ref('')
watch(open, async (v) => {
  if (!v) return
  options.value = null
  picked.value = null
  explanation.value = ''
  error.value = ''
  try {
    options.value = await api<YodaWorkOption[]>(`/hr/portfolios/${props.portfolioId}/yoda-work`)
  } catch (e) {
    options.value = []
    error.value = t(hrErrorKey(e))
  }
}, { immediate: true })
const shown = computed(() => {
  const q = search.value.trim().toLowerCase()
  return (options.value ?? []).filter((o) => !q || o.title.toLowerCase().includes(q) || o.projectName.toLowerCase().includes(q))
})
const roles = computed(() => (['lead', 'member', 'reviewer', 'other'] as const).map((r) => ({ value: r, title: t(`staff.portfolio.role.${r}`) })))

async function add() {
  if (!picked.value) return
  busy.value = true
  error.value = ''
  try {
    const e = await api<EvidenceItem>(`/hr/portfolios/${props.portfolioId}/evidence/yoda`, { method: 'POST', body: { kind: picked.value.kind, refId: picked.value.id, ownerRole: ownerRole.value, explanation: explanation.value } })
    emit('saved', e)
    open.value = false
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" data-testid="yoda-work-dialog">
    <template #title>{{ t('staff.portfolio.addYoda') }}</template>
    <p class="text-body-2 text-medium-emphasis mb-2">{{ t('staff.portfolio.yodaHint') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <SkeletonList v-if="!options" :rows="3" quiet />
    <template v-else>
      <v-text-field v-model="search" :label="t('staff.portfolio.search')" prepend-inner-icon="mdi-magnify" density="compact" hide-details class="mb-2" />
      <p v-if="!shown.length" class="text-body-2 text-medium-emphasis" data-testid="yoda-work-empty">{{ t('staff.portfolio.yodaEmpty') }}</p>
      <v-list v-else density="compact" max-height="320" class="overflow-y-auto" data-testid="yoda-work-list">
        <v-list-item
          v-for="o in shown"
          :key="o.id"
          :active="picked?.id === o.id"
          :disabled="o.added"
          :title="o.title"
          :subtitle="`${t(`staff.portfolio.yodaKind.${o.kind}`)} · ${o.projectName} · ${date(o.date)}${o.author ? ` · ${t('staff.portfolio.byAuthor', { author: o.author })}` : ''}`"
          data-testid="yoda-work-option"
          @click="picked = o"
        >
          <template #append>
            <v-chip v-if="o.added" size="x-small">{{ t('staff.portfolio.added') }}</v-chip>
            <v-chip v-else-if="o.noAi" size="x-small" prepend-icon="mdi-robot-off-outline">{{ t('staff.portfolio.noAiShort') }}</v-chip>
          </template>
        </v-list-item>
      </v-list>
      <template v-if="picked">
        <v-select v-model="ownerRole" :items="roles" :label="t('staff.portfolio.ownerRole')" class="mt-3" />
        <v-textarea v-model="explanation" :label="t('staff.portfolio.explanation')" rows="2" auto-grow counter="2000" />
      </template>
    </template>
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!picked" data-testid="yoda-work-add" @click="add">{{ t('staff.portfolio.add') }}</v-btn>
    </template>
  </AppDialog>
</template>
