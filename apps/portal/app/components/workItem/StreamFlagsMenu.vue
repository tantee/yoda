<script setup lang="ts">
import { FEATURE_FLAG, type Stream } from '@yoda/shared'

/**
 * Large projects D1/D3/D7: the item's stream (สายงาน), the feature flag its change hides behind, and whether it breaks
 * compatibility (a major version). The PM or a lead moves an item between streams; the owner, a DEV, the PM or the lead
 * sets the flag and "breaking". Only what changed is sent.
 */
const props = defineProps<{
  streamId: string | null
  featureFlag: string | null
  breaking: boolean
  streams: Stream[]
  canStream: boolean
  canFlags: boolean
  busy?: boolean
}>()
const emit = defineEmits<{ save: [patch: { streamId?: string | null; featureFlag?: string | null; breaking?: boolean }] }>()

const { t, locale } = useI18n()
const open = ref(false)
const stream = ref<string | null>(null)
const flag = ref('')
const isBreaking = ref(false)
watch(open, (v) => {
  if (!v) return
  stream.value = props.streamId
  flag.value = props.featureFlag ?? ''
  isBreaking.value = props.breaking
})
const streamItems = computed(() => [
  { value: null, title: t('streams.general') },
  ...props.streams.map(s => ({ value: s.id, title: locale.value === 'en' && s.nameEn ? s.nameEn : s.nameTh, props: { subtitle: s.key } })),
])
const flagRule = (v: string) => !v || FEATURE_FLAG.test(v) || t('streams.flagInvalid')
const valid = computed(() => flagRule(flag.value.trim()) === true)

function save() {
  const patch: { streamId?: string | null; featureFlag?: string | null; breaking?: boolean } = {}
  if (props.canStream && stream.value !== props.streamId) patch.streamId = stream.value
  const f = flag.value.trim() || null
  if (props.canFlags && f !== props.featureFlag) patch.featureFlag = f
  if (props.canFlags && isBreaking.value !== props.breaking) patch.breaking = isBreaking.value
  if (Object.keys(patch).length) emit('save', patch)
  open.value = false
}
</script>

<template>
  <v-menu v-model="open" :close-on-content-click="false" location="bottom end">
    <template #activator="{ props: act }">
      <v-btn
        v-bind="act"
        icon="mdi-pencil-outline"
        size="small"
        variant="text"
        color="primary"
        density="comfortable"
        :aria-label="t('streams.editItem')"
        :title="t('streams.editItem')"
        data-testid="stream-flags-edit"
      />
    </template>
    <v-card min-width="300" max-width="360" class="pa-3">
      <v-select
        v-if="canStream"
        v-model="stream"
        :items="streamItems"
        :label="t('streams.stream')"
        density="compact"
        class="mb-2"
        hide-details
        data-testid="item-stream-select"
      />
      <template v-if="canFlags">
        <v-text-field
          v-model="flag"
          :label="t('streams.featureFlag')"
          :hint="t('streams.featureFlagHint')"
          persistent-hint
          :rules="[flagRule]"
          density="compact"
          class="mb-2"
          maxlength="80"
          data-testid="item-flag"
        />
        <v-switch v-model="isBreaking" :label="t('streams.breaking')" color="warning" density="compact" inset hide-details data-testid="item-breaking" />
      </template>
      <div class="d-flex justify-end ga-2 mt-2">
        <v-btn variant="text" size="small" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" size="small" :disabled="!valid" :loading="busy" data-testid="stream-flags-save" @click="save">{{ t('common.save') }}</v-btn>
      </div>
    </v-card>
  </v-menu>
</template>
