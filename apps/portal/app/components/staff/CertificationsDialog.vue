<script setup lang="ts">
import type { CareerTrackOption, Certification, LegacyResult } from '@yoda/shared'
import CertificationTable from '~/components/staff/CertificationTable.vue'
import { levelsUpTo } from '~/utils/planning'
import { hrErrorKey } from '~/utils/staff'

/**
 * A person's certifications for HR readers (the read is recorded in their access history). HR admins add one (an
 * exam result or a maintained level; it starts unverified) and verify the unverified ones. Facts never change.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ staffId: string; name: string; manage: boolean; tracks: CareerTrackOption[] }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()

const certs = ref<Certification[]>([])
const legacy = ref<LegacyResult[]>([])
const loading = ref(false)
const error = ref('')
async function load() {
  loading.value = true
  error.value = ''
  try {
    const r = await api<{ certifications: Certification[]; legacyResults: LegacyResult[] }>(`/hr/staff/${props.staffId}/certifications`)
    certs.value = r.certifications
    legacy.value = r.legacyResults
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    loading.value = false
  }
}
watch(open, (v) => {
  if (v) {
    adding.value = false
    void load()
  }
}, { immediate: true })

const verifying = ref<string | null>(null)
// Four eyes (1.75.0 review, M1): another HR admin verifies; the only HR admin verifying their own entry gives a reason.
const verifyReason = ref('')
async function verify(c: Certification) {
  verifying.value = c.id
  error.value = ''
  try {
    // A verified one shown as needing re-verification gets a second look (G1); otherwise the first verification.
    await api(`/hr/certifications/${c.id}/${c.verified ? 'reverify' : 'verify'}`, { method: 'POST', body: { reason: verifyReason.value } })
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    verifying.value = null
  }
}

const adding = ref(false)
const form = reactive({ trackId: '', level: 1, effectiveFrom: '', basis: 'exam' as 'exam' | 'maintained', conditional: false, reason: '' })
const busy = ref(false)
let commandId = ''
const maxLevel = computed(() => props.tracks.find((x) => x.id === form.trackId)?.maxLevel ?? 4)
function startAdd() {
  Object.assign(form, { trackId: props.tracks[0]?.id ?? '', level: 1, effectiveFrom: '', basis: 'exam', conditional: false, reason: '' })
  commandId = crypto.randomUUID()
  adding.value = true
}
async function add() {
  busy.value = true
  error.value = ''
  try {
    await api('/hr/certifications', { method: 'POST', body: { staffId: props.staffId, ...form, commandId } })
    adding.value = false
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" :dirty="adding" data-testid="cert-dialog">
    <template #title>{{ t('staff.cert.titleFor', { name }) }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <SkeletonList v-if="loading && !certs.length" :rows="2" quiet />
    <CertificationTable v-else :certifications="certs" :legacy-results="legacy" :can-verify="manage" :busy-id="verifying" @verify="verify" />
    <v-text-field v-if="manage && certs.some((c) => !c.verified || c.status === 'needs_reverification')" v-model="verifyReason" :label="t('staff.cert.verifyReason')" density="compact" class="mt-3" data-testid="cert-verify-reason" />
    <v-card v-if="adding" variant="outlined" class="mt-4 pa-4 field-stack" data-testid="cert-add-form">
      <v-select v-model="form.trackId" :items="tracks" item-value="id" :item-title="(x: CareerTrackOption) => `${x.code} ${x.nameTh}`" :label="t('staff.plan.track')" />
      <v-select v-model="form.level" :items="levelsUpTo(maxLevel)" :label="t('staff.cert.level')" />
      <v-text-field v-model="form.effectiveFrom" type="date" :label="t('staff.cert.effectiveFrom')" :hint="t('staff.cert.expiryHint')" persistent-hint />
      <v-radio-group v-model="form.basis" inline class="mt-2">
        <v-radio value="exam" :label="t('staff.cert.basis.exam')" />
        <v-radio value="maintained" :label="t('staff.cert.basis.maintained')" />
      </v-radio-group>
      <v-checkbox v-model="form.conditional" :label="t('staff.cert.conditional')" density="compact" />
      <v-textarea v-model="form.reason" :label="t('staff.plan.reason')" rows="2" auto-grow />
    </v-card>
    <template #actions>
      <v-btn v-if="manage && !adding" variant="text" prepend-icon="mdi-plus" class="me-auto" data-testid="cert-add" @click="startAdd">{{ t('staff.cert.add') }}</v-btn>
      <v-btn variant="text" :disabled="busy" @click="adding ? (adding = false) : (open = false)">{{ t(adding ? 'common.cancel' : 'common.close') }}</v-btn>
      <v-btn v-if="adding" color="primary" variant="flat" :loading="busy" :disabled="!form.trackId || !form.effectiveFrom || !form.reason.trim()" data-testid="cert-add-save" @click="add">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
