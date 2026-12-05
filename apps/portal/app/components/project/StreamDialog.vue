<script setup lang="ts">
import { STREAM_KEY, type BranchMode, type ProjectMember, type Stream, type StreamStatus } from '@yoda/shared'

/** Adds a stream (the PM) or edits one (the PM; its lead: names, description and status only). */
const props = defineProps<{ projectId: string; stream: Stream | null; members: ProjectMember[]; canManage: boolean }>()
const emit = defineEmits<{ saved: [] }>()
const open = defineModel<boolean>({ default: false })

const { t } = useI18n()
const api = useApi()
const key = ref('')
const nameTh = ref('')
const nameEn = ref('')
const description = ref('')
const leadId = ref<string | null>(null)
const status = ref<StreamStatus>('planning')
const branchMode = ref<BranchMode>('trunk')
const error = ref('')
const busy = ref(false)

watch(open, (v) => {
  if (!v) return
  const s = props.stream
  key.value = s?.key ?? ''
  nameTh.value = s?.nameTh ?? ''
  nameEn.value = s?.nameEn ?? ''
  description.value = s?.description ?? ''
  leadId.value = s?.leadId ?? null
  status.value = s?.status ?? 'planning'
  branchMode.value = s?.branchMode ?? 'trunk'
  error.value = ''
})

const isNew = computed(() => !props.stream)
const leads = computed(() => [{ value: null, title: t('streams.noLead') }, ...props.members.map(m => ({ value: m.personId, title: m.displayName }))])
const STATUSES: StreamStatus[] = ['planning', 'active', 'awaiting_release', 'released', 'paused']
const statusItems = computed(() => STATUSES.map(s => ({ value: s, title: t(`streams.status.${s}`) })))
const keyRule = (v: string) => STREAM_KEY.test(v) || t('streams.keyInvalid')
const valid = computed(() => !!nameTh.value.trim() && (!isNew.value || keyRule(key.value) === true))
const branchLocked = computed(() => !!props.stream?.branchCreatedAt)

async function save() {
  error.value = ''
  busy.value = true
  try {
    if (isNew.value) {
      await api(`/projects/${props.projectId}/streams`, {
        method: 'POST',
        body: { key: key.value, nameTh: nameTh.value.trim(), nameEn: nameEn.value.trim(), description: description.value, leadId: leadId.value, branchMode: branchMode.value },
      })
    } else {
      const s = props.stream!
      const body: Record<string, unknown> = {}
      if (nameTh.value.trim() !== s.nameTh) body.nameTh = nameTh.value.trim()
      if (nameEn.value.trim() !== s.nameEn) body.nameEn = nameEn.value.trim()
      if (description.value !== s.description) body.description = description.value
      if (status.value !== s.status) body.status = status.value
      if (props.canManage && leadId.value !== s.leadId) body.leadId = leadId.value
      if (props.canManage && branchMode.value !== s.branchMode) body.branchMode = branchMode.value
      if (Object.keys(body).length) await api(`/streams/${s.id}`, { method: 'PATCH', body })
    }
    open.value = false
    emit('saved')
  } catch (e) {
    const code = (e as { data?: { error?: string } })?.data?.error
    error.value = code === 'name_taken' ? t('streams.keyTaken') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-dialog v-model="open" max-width="560" scrollable>
    <v-card data-testid="stream-dialog">
      <v-card-title>{{ isNew ? t('streams.new') : t('streams.edit') }}</v-card-title>
      <v-card-text class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="stream-dialog-error">{{ error }}</v-alert>
        <v-text-field v-model="nameTh" :label="t('streams.nameTh')" density="compact" maxlength="120" data-testid="stream-name-th" />
        <v-text-field v-model="nameEn" :label="t('streams.nameEn')" density="compact" maxlength="120" data-testid="stream-name-en" />
        <v-text-field
          v-if="isNew"
          v-model="key"
          :label="t('streams.key')"
          :hint="t('streams.keyHint')"
          persistent-hint
          :rules="[keyRule]"
          density="compact"
          maxlength="40"
          data-testid="stream-key"
        />
        <v-textarea v-model="description" :label="t('streams.description')" rows="2" auto-grow density="compact" maxlength="4000" data-testid="stream-description" />
        <v-select v-if="canManage" v-model="leadId" :items="leads" :label="t('streams.lead')" :hint="t('streams.leadHint')" persistent-hint density="compact" data-testid="stream-lead" />
        <v-select v-if="!isNew" v-model="status" :items="statusItems" :label="t('streams.statusLabel')" density="compact" data-testid="stream-status-select" />
        <v-radio-group v-if="canManage" v-model="branchMode" :label="t('streams.branchMode')" :disabled="branchLocked" density="compact" hide-details data-testid="stream-branch-mode">
          <v-radio value="trunk" :label="t('streams.trunkLong')" />
          <v-radio value="stream" :label="t('streams.streamLong', { branch: `stream/${key || stream?.key || '…'}` })" />
        </v-radio-group>
        <p v-if="canManage" class="text-caption text-medium-emphasis mb-0">{{ branchLocked ? t('streams.branchLocked') : t('streams.branchModeHint') }}</p>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!valid" :loading="busy" data-testid="stream-save" @click="save">{{ t('common.save') }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
