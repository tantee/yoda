<script setup lang="ts">
import { InfraChangeEnvironment, InfraChangeWindow, RoutineInfraAction, type InfraPolicy, type ProjectDetail, type Repo } from '@yoda/shared'
import { changeErrorText } from '~/utils/infraChanges'

/**
 * นโยบายการเปลี่ยนแปลง (infra assets §6.5, D8): how far the AI may go per environment (the PM lowers it: read only, as
 * code, or direct on test-like environments; production is never direct), and the routine actions auto-approved on
 * dev and preview, and the files a change as code may touch per repository and environment (both admins only; a
 * change as code whose MR touches any other file is refused), and the change windows per environment (production needs
 * one, D7): all admins only.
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

watch(() => props.modelValue, async (open) => {
  if (!open) return
  error.value = ''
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
        </template>
      </template>
      <h3 class="text-subtitle-2 mt-4 mb-1">{{ t('infra.changes.policy.windows') }}</h3>
      <p class="text-caption text-medium-emphasis mb-2">{{ isAdmin ? t('infra.changes.policy.windowsHint') : t('infra.changes.policy.adminOnly') }}</p>
      <div v-for="(w, i) in policy.changeWindows" :key="i" class="window-row" data-testid="infra-policy-window">
        <v-select v-model="w.environment" :items="envItems" :label="t('infra.changes.dialog.environment')" :disabled="!isAdmin" density="compact" />
        <v-select v-model="w.days" :items="dayItems" :label="t('infra.changes.policy.days')" :disabled="!isAdmin" multiple chips density="compact" />
        <v-text-field v-model="w.start" type="time" :label="t('infra.changes.policy.start')" :disabled="!isAdmin" density="compact" />
        <v-text-field v-model="w.end" type="time" :label="t('infra.changes.policy.end')" :disabled="!isAdmin" density="compact" />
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
.window-row { display: grid; grid-template-columns: 1fr 2fr 1fr 1fr auto; gap: 8px; align-items: center; }
@media (max-width: 599px) {
  .window-row { grid-template-columns: 1fr 1fr; }
}
</style>
