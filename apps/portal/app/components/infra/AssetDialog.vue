<script setup lang="ts">
import { AssetCriticality, AssetEnvironment, AssetKind, KIND_ATTRIBUTES, SecretWhere, PATIENT_MARK_REASON_MIN, PATIENT_MARK_WAIT_DAYS, SOURCE_EDITABLE_FIELDS, findSecret, type InfraAsset, type Person, type SecretRef } from '@yoda/shared'
import { recentSignIn } from '~/utils/accounts'

/**
 * Add or change an asset (ขอเปลี่ยนแปลง). Facts are key/value rows; secrets are references only (where the secret
 * lives, never its value) and a value that looks like a secret is refused before it is sent. An imported asset takes
 * only the Yoda-only fields (D2): its facts change at the source.
 */
const props = defineProps<{ modelValue: boolean; projectId: string | null; asset?: InfraAsset | null; people?: Person[] }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [id: string] }>()

const { t } = useI18n()
const api = useApi()

type Row = { key: string; value: string }
const kind = ref<AssetKind>('vm')
const name = ref('')
const title = ref('')
const environment = ref<AssetEnvironment>('test')
const criticality = ref<AssetCriticality>('normal')
const holdsPatientData = ref(false)
const noAi = ref(false)
const ownerIds = ref<string[]>([])
const facts = ref<Row[]>([])
const secrets = ref<SecretRef[]>([])
const notes = ref('')
const error = ref('')
const busy = ref(false)

const editing = computed(() => !!props.asset)
const imported = computed(() => !!props.asset && props.asset.sourceKind !== 'manual')
/** Taking the patient-data mark off: a reason and a sign-in just now, asked before the reason is typed (1.126.0). */
const unmarkReason = ref('')
const reauthOpen = ref(false)
const unmarking = computed(() => !!props.asset?.holdsPatientData && !holdsPatientData.value)
watch(unmarking, (now) => {
  const { $keycloak } = useNuxtApp()
  if (now && !recentSignIn(($keycloak?.tokenParsed as { auth_time?: number } | undefined)?.auth_time)) reauthOpen.value = true
})
const locked = (field: string) => imported.value && !(SOURCE_EDITABLE_FIELDS as readonly string[]).includes(field)

const opts = <T extends string>(values: readonly T[], prefix: string) => values.map((v) => ({ value: v, title: t(`${prefix}.${v}`) }))
const kindItems = computed(() => opts(AssetKind.options, 'infra.kind'))
const envItems = computed(() => opts(AssetEnvironment.options, 'infra.env'))
const whereItems = computed(() => opts(SecretWhere.options, 'infra.secretWhere'))
const peopleItems = computed(() => (props.people ?? []).filter((p) => p.isStaff).map((p) => ({ value: p.id, title: p.displayName })))
const suggested = computed(() => KIND_ATTRIBUTES[kind.value].filter((k) => !facts.value.some((f) => f.key === k)))

watch(() => props.modelValue, (open) => {
  if (!open) return
  const a = props.asset
  error.value = ''
  kind.value = a?.kind ?? 'vm'
  name.value = a?.name ?? ''
  title.value = a?.title ?? ''
  environment.value = a?.environment ?? 'test'
  criticality.value = a?.criticality ?? 'normal'
  holdsPatientData.value = a?.holdsPatientData ?? false
  noAi.value = a?.noAi ?? false
  unmarkReason.value = ''
  ownerIds.value = a?.owners.map((o) => o.personId).filter((x): x is string => !!x) ?? []
  facts.value = a ? Object.entries(a.attributes).map(([key, value]) => ({ key, value: String(value) })) : []
  secrets.value = a ? a.secretRefs.map((s) => ({ ...s })) : []
  notes.value = a?.notes ?? ''
}, { immediate: true })

const toValue = (v: string): string | number | boolean => (/^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : v.trim() === 'true' ? true : v.trim() === 'false' ? false : v.trim())

/** The first problem with the form, as an i18n message, or ''. */
const problem = computed(() => {
  if (!name.value.trim()) return t('infra.dialog.nameRequired')
  const keys = new Set<string>()
  for (const f of facts.value) {
    if (!f.key.trim() && !f.value.trim()) continue
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(f.key.trim())) return t('infra.dialog.badKey', { key: f.key || '…' })
    if (keys.has(f.key.trim())) return t('infra.dialog.dupKey', { key: f.key })
    keys.add(f.key.trim())
    if (findSecret(f.value, f.key)) return t('infra.dialog.secretValue', { field: f.key })
  }
  for (const s of secrets.value) if (s.ref && findSecret(s.ref)) return t('infra.dialog.secretValue', { field: s.name || t('infra.secrets.ref') })
  if (unmarking.value && unmarkReason.value.trim().length < PATIENT_MARK_REASON_MIN) return t('infra.dialog.unmark.missing', { n: PATIENT_MARK_REASON_MIN })
  if (findSecret(unmarkReason.value)) return t('infra.dialog.secretValue', { field: t('infra.dialog.unmark.reason') })
  if (findSecret(notes.value)) return t('infra.dialog.secretValue', { field: t('infra.field.notes') })
  return ''
})

function body() {
  const attributes = Object.fromEntries(facts.value.filter((f) => f.key.trim()).map((f) => [f.key.trim(), toValue(f.value)]))
  const all = {
    kind: kind.value,
    name: name.value.trim(),
    title: title.value.trim() || null,
    environment: environment.value,
    criticality: criticality.value,
    holdsPatientData: holdsPatientData.value,
    noAi: noAi.value,
    owners: ownerIds.value.map((personId) => ({ personId, team: null })),
    attributes,
    secretRefs: secrets.value.filter((s) => s.name.trim() && s.ref.trim()).map((s) => ({ ...s, name: s.name.trim(), ref: s.ref.trim(), rotatedAt: s.rotatedAt || null })),
    notes: notes.value,
  }
  if (!editing.value) return { ...all, projects: [{ projectId: props.projectId, relation: 'owns' }] }
  const { kind: _k, ...patch } = all
  const own = imported.value ? Object.fromEntries(Object.entries(patch).filter(([k]) => (SOURCE_EDITABLE_FIELDS as readonly string[]).includes(k))) : patch
  return unmarking.value ? { ...own, patientDataReason: unmarkReason.value.trim() } : own
}

async function save() {
  if (problem.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const a = editing.value
      ? await api<InfraAsset>(`/infra/assets/${props.asset!.id}`, { method: 'PATCH', body: body() })
      : await api<InfraAsset>('/infra/assets', { method: 'POST', body: body() })
    emit('saved', a.id)
    emit('update:modelValue', false)
  } catch (e) {
    const code = (e as { data?: { error?: string } }).data?.error
    if (code === 'reauth_required') reauthOpen.value = true
    else error.value = code === 'name_taken' ? t('infra.dialog.nameTaken') : code === 'secret_value' ? t('infra.dialog.secretRefused') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const addFact = (key = '') => facts.value.push({ key, value: '' })
const addSecret = () => secrets.value.push({ name: '', where: 'vault', ref: '', rotatedAt: null })
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="editing ? t('infra.dialog.editTitle', { name: asset?.name }) : t('infra.dialog.addTitle')"
    size="editor"
    :busy="busy"
    :dirty="!!name.trim()"
    scrollable
    data-testid="infra-asset-dialog"
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="infra-dialog-error">{{ error }}</v-alert>
    <v-alert v-if="imported" type="info" variant="tonal" density="compact" class="mb-4" data-testid="infra-dialog-imported">{{ t('infra.dialog.imported', { source: t(`infra.source.${asset!.sourceKind}`) }) }}</v-alert>

    <div class="form-grid">
      <v-select v-model="kind" :items="kindItems" :label="t('infra.field.kind')" :disabled="editing" data-testid="infra-kind" />
      <v-select v-model="environment" :items="envItems" :label="t('infra.field.environment')" :disabled="locked('environment')" data-testid="infra-environment" />
      <v-text-field v-model="name" :label="t('infra.field.name')" :hint="t('infra.field.nameHint')" persistent-hint :disabled="locked('name')" autofocus spellcheck="false" autocapitalize="off" maxlength="200" data-testid="infra-name" />
      <v-text-field v-model="title" :label="t('infra.field.title')" maxlength="200" data-testid="infra-title" />
    </div>

    <div class="d-flex flex-wrap ga-4 mt-2">
      <v-switch v-model="criticality" true-value="high" false-value="normal" color="error" inset hide-details :label="t('infra.field.critical')" data-testid="infra-critical" />
      <v-switch v-model="holdsPatientData" color="info" inset hide-details :label="t('infra.field.patientData')" data-testid="infra-patient" />
      <v-switch v-model="noAi" color="warning" inset hide-details :label="t('infra.field.noAi')" data-testid="infra-no-ai" />
    </div>
    <p class="text-caption text-medium-emphasis mt-1 mb-4">{{ t('infra.field.aiHint') }}</p>
    <v-alert v-if="unmarking" type="warning" variant="tonal" density="compact" class="mb-4 text-body-2" data-testid="infra-unmark">
      <p class="mb-3">{{ t('infra.dialog.unmark.text', { days: PATIENT_MARK_WAIT_DAYS }) }}</p>
      <v-textarea v-model="unmarkReason" :label="t('infra.dialog.unmark.reason')" :hint="t('infra.ops.alone.reasonHint', { n: PATIENT_MARK_REASON_MIN })" persistent-hint rows="2" auto-grow maxlength="1000" data-testid="infra-unmark-reason" />
    </v-alert>

    <v-autocomplete v-if="peopleItems.length" v-model="ownerIds" :items="peopleItems" :label="t('infra.field.owners')" multiple chips closable-chips data-testid="infra-owners" />

    <section class="mb-4">
      <div class="section-head">
        <h3 class="text-subtitle-2">{{ t('infra.field.facts') }}</h3>
        <v-btn v-if="!locked('attributes')" size="small" variant="text" prepend-icon="mdi-plus" data-testid="infra-fact-add" @click="addFact()">{{ t('infra.dialog.addFact') }}</v-btn>
      </div>
      <p v-if="locked('attributes')" class="text-caption text-medium-emphasis">{{ t('infra.dialog.factsLocked') }}</p>
      <div v-for="(f, i) in facts" :key="i" class="fact-row" data-testid="infra-fact-row">
        <v-text-field v-model="f.key" :label="t('infra.dialog.factKey')" hide-details spellcheck="false" autocapitalize="off" :disabled="locked('attributes')" />
        <v-text-field v-model="f.value" :label="t('infra.dialog.factValue')" hide-details spellcheck="false" :disabled="locked('attributes')" />
        <v-btn v-if="!locked('attributes')" icon="mdi-close" variant="text" size="small" :aria-label="t('infra.dialog.removeRow')" @click="facts.splice(i, 1)" />
      </div>
      <div v-if="!locked('attributes') && suggested.length" class="d-flex flex-wrap ga-1 mt-2">
        <span class="text-caption text-medium-emphasis mr-1">{{ t('infra.dialog.suggested') }}</span>
        <v-chip v-for="k in suggested" :key="k" size="x-small" variant="outlined" @click="addFact(k)">{{ k }}</v-chip>
      </div>
    </section>

    <section class="mb-4">
      <div class="section-head">
        <h3 class="text-subtitle-2">{{ t('infra.secrets.title') }}</h3>
        <v-btn size="small" variant="text" prepend-icon="mdi-plus" data-testid="infra-secret-add" @click="addSecret">{{ t('infra.secrets.add') }}</v-btn>
      </div>
      <p class="text-caption text-medium-emphasis mb-4">{{ t('infra.secrets.hint') }}</p>
      <div v-for="(s, i) in secrets" :key="i" class="secret-row" data-testid="infra-secret-row">
        <v-text-field v-model="s.name" :label="t('infra.secrets.name')" hide-details maxlength="80" />
        <v-select v-model="s.where" :items="whereItems" :label="t('infra.secrets.where')" hide-details />
        <v-text-field v-model="s.ref" :label="t('infra.secrets.ref')" hide-details spellcheck="false" autocapitalize="off" maxlength="300" />
        <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('infra.dialog.removeRow')" @click="secrets.splice(i, 1)" />
      </div>
    </section>

    <v-textarea v-model="notes" :label="t('infra.field.notes')" rows="3" auto-grow maxlength="4000" data-testid="infra-notes" />

    <template #actions>
      <span v-if="problem" class="text-caption text-error mr-auto" data-testid="infra-dialog-problem">{{ problem }}</span>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :disabled="!!problem" :loading="busy" data-testid="infra-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
  <SettingsReauthDialog v-model="reauthOpen" :stash="null" :text="t('infra.dialog.unmark.reauth')" />
</template>

<style scoped>
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 16px; }
@media (max-width: 599px) { .form-grid { grid-template-columns: minmax(0, 1fr); } }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
.fact-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) auto; gap: var(--field-gap) 8px; align-items: center; margin-bottom: var(--field-gap); }
.secret-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 2fr) minmax(0, 3fr) auto; gap: var(--field-gap) 8px; align-items: center; margin-bottom: var(--field-gap); }
@media (max-width: 599px) {
  .fact-row { grid-template-columns: minmax(0, 1fr) auto; }
  .fact-row > :nth-child(2) { grid-column: 1; }
  .secret-row { grid-template-columns: minmax(0, 1fr) auto; }
  .secret-row > :nth-child(2), .secret-row > :nth-child(3) { grid-column: 1; }
}
</style>
