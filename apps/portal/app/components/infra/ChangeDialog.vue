<script setup lang="ts">
import { InfraChangeEnvironment, INFRA_CHANGE_MAX_ASSETS, type InfraAsset, type InfraChangeLevel, type InfraChangeView, type ProjectDetail, type Repo } from '@yoda/shared'
import { changeErrorText } from '~/utils/infraChanges'

/**
 * ขอเปลี่ยนแปลง (infra assets §6.1): a DEV or PM asks the AI to plan a change. They name the goal, the assets it may
 * touch (the scope) and how it is made: as code (an MR the pipeline applies after merge) or directly through
 * infra-control-panel (test-like environments only). Production (phase D) is as code only, with a written reason and,
 * when it cannot wait for the change window, marked urgent with why. Nothing is applied before people approve the plan.
 */
const props = defineProps<{ modelValue: boolean; projectId: string; assetIds?: string[]; environment?: string | null }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [InfraChangeView] }>()

const { t, te } = useI18n()
const api = useApi()
const goal = ref('')
const environment = ref<InfraChangeEnvironment>('test')
const level = ref<InfraChangeLevel>('panel')
const chosen = ref<string[]>([])
const repoId = ref<string | null>(null)
const assets = ref<InfraAsset[]>([])
const repos = ref<Repo[]>([])
const detail = ref<ProjectDetail | null>(null)
const busy = ref(false)
const error = ref('')
const tried = ref(false)
const reason = ref('')
const urgent = ref(false)
const urgentReason = ref('')
const prod = computed(() => environment.value === 'prod')
const { me } = useMe()
/** Urgency skips the change window: only a PM of the project or an admin marks it (D7). */
const canUrgent = computed(() => !!me.value?.isAdmin || !!detail.value?.members.some((m) => m.personId === me.value?.id && m.roles.includes('PM')))

async function prepare() {
  error.value = ''
  tried.value = false
  goal.value = ''
  reason.value = ''
  urgent.value = false
  urgentReason.value = ''
  chosen.value = [...(props.assetIds ?? [])]
  const env = InfraChangeEnvironment.safeParse(props.environment)
  environment.value = env.success ? env.data : 'test'
  try {
    const [as, rs, pd] = await Promise.all([
      api<InfraAsset[]>('/infra/assets', { query: { projectId: props.projectId } }),
      api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [] as Repo[]),
      api<ProjectDetail>(`/projects/${props.projectId}`).catch(() => null),
    ])
    assets.value = as
    repos.value = rs
    detail.value = pd
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  }
}
watch(() => props.modelValue, (open) => open && void prepare(), { immediate: true })

const envItems = computed(() => InfraChangeEnvironment.options.map((e) => ({ value: e, title: t(`infra.env.${e}`) })))
const assetItems = computed(() =>
  assets.value
    .filter((a) => a.environment === environment.value && !a.noAi && a.state === 'active')
    .map((a) => ({ value: a.id, title: a.name, subtitle: t(`infra.kind.${a.kind}`) + (a.holdsPatientData ? ` · ${t('infra.chip.patientData')}` : '') })),
)
// The scope follows the environment: assets of another environment drop out.
watch(environment, () => {
  const ok = new Set(assetItems.value.map((i) => i.value))
  chosen.value = chosen.value.filter((id) => ok.has(id))
  // Production is changed as code only (D5).
  if (prod.value) level.value = 'code'
})
const writableRepos = computed(() => repos.value.filter((r) => detail.value?.agentWriteRepoIds.includes(r.id)).map((r) => ({ value: r.id, title: r.pathWithNamespace })))
watch(writableRepos, (rs) => {
  if (!rs.some((r) => r.value === repoId.value)) repoId.value = rs.length === 1 ? rs[0]!.value : null
})
const patient = computed(() => assets.value.some((a) => chosen.value.includes(a.id) && a.holdsPatientData))
const problem = computed(() => {
  if (goal.value.trim().length < 3) return t('infra.changes.dialog.goalMissing')
  if (!chosen.value.length) return t('infra.changes.dialog.assetsMissing')
  if (chosen.value.length > INFRA_CHANGE_MAX_ASSETS) return t('infra.changes.dialog.tooMany', { n: INFRA_CHANGE_MAX_ASSETS })
  if (level.value === 'code' && !repoId.value) return t('infra.changes.dialog.repoMissing')
  if (level.value === 'panel' && patient.value) return t('infra.changes.reason.patient_data')
  if (prod.value && reason.value.trim().length < 10) return t('infra.changes.dialog.reasonMissing')
  if (urgent.value && urgentReason.value.trim().length < 10) return t('infra.changes.dialog.urgentReasonMissing')
  return ''
})

async function submit() {
  tried.value = true
  if (problem.value) return
  busy.value = true
  error.value = ''
  try {
    const view = await api<InfraChangeView>(`/projects/${props.projectId}/infra-changes`, {
      method: 'POST',
      body: {
        goal: goal.value.trim(),
        environment: environment.value,
        level: level.value,
        assetIds: chosen.value,
        ...(level.value === 'code' ? { repoId: repoId.value } : {}),
        ...(prod.value ? { reason: reason.value.trim() } : {}),
        ...(urgent.value ? { urgent: true, urgentReason: urgentReason.value.trim() } : {}),
      },
    })
    emit('created', view)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" size="form" :title="t('infra.changes.dialog.title')" :busy="busy" :dirty="goal.trim().length > 0" @update:model-value="emit('update:modelValue', $event)">
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('infra.changes.dialog.intro') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="infra-change-error">{{ error }}</v-alert>
    <v-textarea
      v-model="goal"
      :label="t('infra.changes.dialog.goal')"
      :placeholder="t('infra.changes.dialog.goalHint')"
      rows="3"
      auto-grow
      maxlength="4000"
      :error-messages="tried && goal.trim().length < 3 ? [t('infra.changes.dialog.goalMissing')] : []"
      data-testid="infra-change-goal"
    />
    <v-select v-model="environment" :items="envItems" :label="t('infra.changes.dialog.environment')" :hint="prod ? '' : t('infra.changes.dialog.envHint')" persistent-hint class="mb-2" data-testid="infra-change-env" />
    <v-alert v-if="prod" type="error" variant="tonal" density="compact" class="mb-3" data-testid="infra-change-prod">{{ t('infra.changes.dialog.prodIntro') }}</v-alert>
    <v-autocomplete
      v-model="chosen"
      :items="assetItems"
      :label="t('infra.changes.dialog.assets')"
      :hint="t('infra.changes.dialog.assetsHint')"
      persistent-hint
      multiple
      chips
      closable-chips
      class="mb-2"
      data-testid="infra-change-assets"
    />
    <v-radio-group v-model="level" :label="t('infra.changes.dialog.level')" data-testid="infra-change-level">
      <template v-if="!prod">
        <v-radio value="panel" :label="t('infra.changes.level.panel')" />
        <div class="text-caption text-medium-emphasis ml-10 mb-2">{{ t('infra.changes.dialog.panelHint') }}</div>
      </template>
      <v-radio value="code" :label="t('infra.changes.level.code')" />
      <div class="text-caption text-medium-emphasis ml-10">{{ t('infra.changes.dialog.codeHint') }}</div>
    </v-radio-group>
    <v-select
      v-if="level === 'code'"
      v-model="repoId"
      :items="writableRepos"
      :label="t('infra.changes.dialog.repo')"
      :no-data-text="t('infra.changes.dialog.noRepo')"
      :error-messages="tried && !repoId ? [t('infra.changes.dialog.repoMissing')] : []"
      data-testid="infra-change-repo"
    />
    <v-textarea
      v-if="prod"
      v-model="reason"
      :label="t('infra.changes.dialog.reason')"
      :hint="t('infra.changes.dialog.reasonHint')"
      persistent-hint
      rows="2"
      auto-grow
      maxlength="1000"
      :error-messages="tried && reason.trim().length < 10 ? [t('infra.changes.dialog.reasonMissing')] : []"
      class="mb-2"
      data-testid="infra-change-reason"
    />
    <template v-if="prod && canUrgent">
      <v-checkbox v-model="urgent" :label="t('infra.changes.dialog.urgent')" :hint="t('infra.changes.dialog.urgentHint')" persistent-hint density="compact" data-testid="infra-change-urgent" />
      <v-textarea
        v-if="urgent"
        v-model="urgentReason"
        :label="t('infra.changes.dialog.urgentReason')"
        rows="2"
        auto-grow
        maxlength="1000"
        :error-messages="tried && urgentReason.trim().length < 10 ? [t('infra.changes.dialog.urgentReasonMissing')] : []"
        data-testid="infra-change-urgent-reason"
      />
    </template>
    <v-alert v-if="patient" type="warning" variant="tonal" density="compact" class="mt-2">{{ t('infra.changes.dialog.patient') }}</v-alert>

    <template #actions>
      <span v-if="tried && problem" class="text-caption text-error mr-auto">{{ problem }}</span>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :loading="busy" data-testid="infra-change-submit" @click="submit">{{ t('infra.changes.dialog.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>
