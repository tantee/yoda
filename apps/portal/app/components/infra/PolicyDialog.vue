<script setup lang="ts">
import { InfraChangeEnvironment, InfraChangeWindow, RoutineInfraAction, type InfraPolicy, type InfraProdReadiness, type ProjectDetail, type Repo } from '@yoda/shared'
import { changeErrorText, pathOverlapLines } from '~/utils/infraChanges'

/**
 * นโยบายการเปลี่ยนแปลง (infra assets §6.5, D8): how far the AI may go per environment (the PM lowers it: read only, as
 * code, or direct on test-like environments; production is never direct), and the routine actions auto-approved on
 * dev and preview, and the files a change as code may touch per repository and environment (both admins only; a
 * change as code whose MR touches any other file is refused), and the change windows per environment (production needs
 * one, D7): all admins only. Test-like globs that overlap production's are flagged (core refuses them). Production
 * paths need the repository's readiness check (its deploy branch and production environment protected in
 * GitLab/GitHub), which an admin runs here, and the production deploy job may ask Yoda's gate with a per-repository
 * token (shown once).
 */
const props = defineProps<{ modelValue: boolean; projectId: string; isAdmin: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [InfraPolicy] }>()
const { t, te } = useI18n()
const api = useApi()
const policy = ref<InfraPolicy | null>(null)
const busy = ref(false)
const error = ref('')
const repos = ref<{ id: string; path: string }[]>([])
/** Globs per `${repoId}:${environment}`, one per line. */
const paths = ref<Record<string, string>>({})
const readiness = ref<InfraProdReadiness[]>([])
const checking = ref<string | null>(null)
const gateToken = ref<{ repo: string; token: string } | null>(null)
const overlaps = computed(() => pathOverlapLines(paths.value))
const readinessOf = (repoId: string) => readiness.value.find((r) => r.repoId === repoId) ?? null

async function loadReadiness() {
  readiness.value = await api<InfraProdReadiness[]>(`/projects/${props.projectId}/infra-prod-readiness`).catch(() => [])
}
async function checkReadiness(repoId: string) {
  checking.value = repoId
  error.value = ''
  try {
    await api<InfraProdReadiness>(`/projects/${props.projectId}/infra-prod-readiness/${repoId}`, { method: 'POST', body: {} })
    await loadReadiness()
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    checking.value = null
  }
}
async function newGateToken(repoId: string, path: string) {
  checking.value = repoId
  error.value = ''
  try {
    const r = await api<{ token: string }>(`/projects/${props.projectId}/infra-gate-token/${repoId}`, { method: 'POST', body: {} })
    gateToken.value = { repo: path, token: r.token }
    await loadReadiness()
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    checking.value = null
  }
}

watch(() => props.modelValue, async (open) => {
  if (!open) return
  error.value = ''
  gateToken.value = null
  void loadReadiness()
  try {
    const [p, rs, pd] = await Promise.all([
      api<InfraPolicy>(`/projects/${props.projectId}/infra-policy`),
      api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [] as Repo[]),
      api<ProjectDetail>(`/projects/${props.projectId}`).catch(() => null),
    ])
    policy.value = p
    repos.value = rs.filter((r) => pd?.agentWriteRepoIds.includes(r.id)).map((r) => ({ id: r.id, path: r.pathWithNamespace }))
    paths.value = Object.fromEntries(p.codePaths.map((c) => [`${c.repoId}:${c.environment}`, c.paths.join('\n')]))
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  }
}, { immediate: true })

const testLike = ['test', 'preview', 'dev'] as const
const pathEnvs = InfraChangeEnvironment.options
const envItems = computed(() => pathEnvs.map((e) => ({ value: e, title: t(`infra.env.${e}`) })))
const dayItems = computed(() => [1, 2, 3, 4, 5, 6, 7].map((d) => ({ value: d, title: t(`infra.changes.policy.day.${d}`) })))
const addWindow = () => policy.value?.changeWindows.push({ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' })
const badWindow = computed(() => !!policy.value?.changeWindows.some((w) => !InfraChangeWindow.safeParse(w).success))
const levelItems = computed(() => (['read', 'code', 'panel'] as const).map((v) => ({ value: v, title: t(`infra.changes.policy.level.${v}`) })))
const prodItems = computed(() => (['read', 'code'] as const).map((v) => ({ value: v, title: t(`infra.changes.policy.level.${v}`) })))
const routineItems = computed(() => RoutineInfraAction.options.map((v) => ({ value: v, title: t(`infra.changes.routine.${v}`) })))

async function save() {
  if (!policy.value) return
  busy.value = true
  error.value = ''
  try {
    const codePaths = Object.entries(paths.value).flatMap(([k, v]) => {
      const [repoId, environment] = k.split(':') as [string, (typeof pathEnvs)[number]]
      const globs = v.split('\n').map((x) => x.trim()).filter(Boolean)
      return globs.length ? [{ repoId, environment, paths: globs }] : []
    })
    const saved = await api<InfraPolicy>(`/projects/${props.projectId}/infra-policy`, { method: 'PUT', body: { ...policy.value, codePaths } })
    emit('saved', saved)
    emit('update:modelValue', false)
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" size="form" :title="t('infra.changes.policy.title')" :busy="busy" @update:model-value="emit('update:modelValue', $event)">
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('infra.changes.policy.intro') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <template v-if="policy">
      <v-select v-for="e in testLike" :key="e" v-model="policy.levels[e]" :items="levelItems" :label="t(`infra.env.${e}`)" :data-testid="`infra-policy-${e}`" />
      <v-select v-model="policy.levels.prod" :items="prodItems" :label="t('infra.env.prod')" :hint="t('infra.changes.policy.prodHint')" persistent-hint class="mb-2" />
      <v-select
        v-model="policy.autoApprove"
        :items="routineItems"
        :label="t('infra.changes.policy.autoApprove')"
        :hint="isAdmin ? t('infra.changes.policy.autoApproveHint') : t('infra.changes.policy.adminOnly')"
        persistent-hint
        :disabled="!isAdmin"
        multiple
        chips
        data-testid="infra-policy-auto"
      />
      <template v-if="repos.length">
        <h3 class="text-subtitle-2 mt-4 mb-1">{{ t('infra.changes.policy.codePaths') }}</h3>
        <p class="text-caption text-medium-emphasis mb-2">{{ isAdmin ? t('infra.changes.policy.codePathsHint') : t('infra.changes.policy.adminOnly') }}</p>
        <template v-for="r in repos" :key="r.id">
          <v-textarea
            v-for="e in pathEnvs"
            :key="`${r.id}:${e}`"
            v-model="paths[`${r.id}:${e}`]"
            :label="`${r.path} · ${t(`infra.env.${e}`)}`"
            :placeholder="`envs/${e}/**`"
            :disabled="!isAdmin"
            rows="1"
            auto-grow
            :data-testid="`infra-policy-paths-${e}`"
          />
          <div class="readiness d-flex align-center flex-wrap ga-2 mt-2 mb-3" :data-testid="`infra-policy-readiness-${r.id}`">
            <span class="text-caption">{{ t('infra.changes.policy.readiness') }}:</span>
            <v-chip v-if="readinessOf(r.id)" size="small" :color="readinessOf(r.id)!.ok ? 'success' : 'error'" variant="tonal">
              {{ readinessOf(r.id)!.ok ? t('infra.changes.policy.ready') : t('infra.changes.policy.notReady') }}
            </v-chip>
            <span v-else class="text-caption text-medium-emphasis">{{ t('infra.changes.policy.notChecked') }}</span>
            <span v-if="readinessOf(r.id) && !readinessOf(r.id)!.ok" class="text-caption text-error">
              {{ readinessOf(r.id)!.detail.filter((d) => te(`infra.changes.policy.check.${d}`)).map((d) => t(`infra.changes.policy.check.${d}`)).join(' · ') }}
            </span>
            <template v-if="isAdmin">
              <v-btn size="x-small" variant="tonal" :loading="checking === r.id" data-testid="infra-policy-readiness-check" @click="checkReadiness(r.id)">{{ t('infra.changes.policy.check.run') }}</v-btn>
              <v-btn size="x-small" variant="text" :disabled="checking === r.id" data-testid="infra-policy-gate-token" @click="newGateToken(r.id, r.path)">
                {{ readinessOf(r.id)?.gateTokenPrefix ? t('infra.changes.policy.gate.replace') : t('infra.changes.policy.gate.create') }}
              </v-btn>
            </template>
          </div>
        </template>
        <v-alert v-if="overlaps.length" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="infra-policy-overlap">
          {{ t('infra.changes.policy.overlap') }}
          <ul class="mt-1"><li v-for="o in overlaps" :key="o"><code>{{ o }}</code></li></ul>
        </v-alert>
        <v-alert v-if="gateToken" type="info" variant="tonal" density="compact" class="mb-2" data-testid="infra-policy-gate-token-shown">
          {{ t('infra.changes.policy.gate.once', { repo: gateToken.repo }) }}
          <pre class="token">{{ gateToken.token }}</pre>
        </v-alert>
      </template>
      <h3 class="text-subtitle-2 mt-4 mb-1">{{ t('infra.changes.policy.windows') }}</h3>
      <p class="text-caption text-medium-emphasis mb-2">{{ isAdmin ? t('infra.changes.policy.windowsHint') : t('infra.changes.policy.adminOnly') }}</p>
      <div v-for="(w, i) in policy.changeWindows" :key="i" class="window-row" data-testid="infra-policy-window">
        <v-select v-model="w.environment" :items="envItems" :label="t('infra.changes.dialog.environment')" :disabled="!isAdmin" />
        <v-select v-model="w.days" :items="dayItems" :label="t('infra.changes.policy.days')" :disabled="!isAdmin" multiple chips />
        <v-text-field v-model="w.start" type="time" :label="t('infra.changes.policy.start')" :disabled="!isAdmin" />
        <v-text-field v-model="w.end" type="time" :label="t('infra.changes.policy.end')" :disabled="!isAdmin" />
        <v-btn v-if="isAdmin" icon="mdi-close" variant="text" size="small" :aria-label="t('infra.changes.policy.removeWindow')" @click="policy.changeWindows.splice(i, 1)" />
      </div>
      <v-btn v-if="isAdmin" size="small" variant="text" prepend-icon="mdi-plus" data-testid="infra-policy-add-window" @click="addWindow">{{ t('infra.changes.policy.addWindow') }}</v-btn>
      <p v-if="badWindow" class="text-caption text-error mb-0">{{ t('infra.changes.policy.badWindow') }}</p>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :disabled="!policy || badWindow" :loading="busy" data-testid="infra-policy-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.token { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0 0; }
/* The days (chips on one or two lines) have their own line, so the fields beside each other are one height (1.117.39). */
.window-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) auto; grid-template-areas: 'env start end remove' 'days days days days'; gap: var(--field-gap) 8px; align-items: center; margin-bottom: var(--field-gap); }
.window-row > :nth-child(1) { grid-area: env; }
.window-row > :nth-child(2) { grid-area: days; }
.window-row > :nth-child(3) { grid-area: start; }
.window-row > :nth-child(4) { grid-area: end; }
.window-row > :nth-child(5) { grid-area: remove; }
@media (max-width: 599px) {
  .window-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; grid-template-areas: 'env env remove' 'days days days' 'start end end'; }
}
</style>
