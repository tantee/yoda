<script setup lang="ts">
import { InfraChangeEnvironment, INFRA_CHANGE_MAX_ASSETS, type InfraAsset, type InfraChangeLevel, type InfraChangeView, type InfraRequestWays, type ProjectDetail, type ProjectListItem, type Repo } from '@yoda/shared'
import MissingFields from '~/components/MissingFields.vue'
import { changeErrorText, REQUEST_WAYS, reasonLink, wayReason, type RequestWay } from '~/utils/infraChanges'

/**
 * ขอเปลี่ยนแปลง (infra assets §6.1, 1.125.0): someone says in plain words what they want of some assets and picks how.
 * Core says which ways these assets have (`GET /infra/request-ways`) and what each needs: on the servers themselves
 * (the words go to the person's own chat, which plans typed steps over SSH), directly through a control panel, or as
 * code (an MR the pipeline applies after merge). A way that cannot work is shown disabled with its reason, never found
 * out after sending. Nothing changes before people approve the plan.
 */
const props = defineProps<{ modelValue: boolean; projectId: string | null; asset?: InfraAsset | null }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [InfraChangeView]; sent: [conversationId: string]; linked: [] }>()

type Env = InfraChangeEnvironment | 'shared'
const { t, te } = useI18n()
const api = useApi()
const { me } = useMe()
const goal = ref('')
const environment = ref<Env>('test')
const project = ref<string | null>(null)
const way = ref<RequestWay | null>(null)
const chosen = ref<string[]>([])
const repoId = ref<string | null>(null)
const assets = ref<InfraAsset[]>([])
const repos = ref<Repo[]>([])
const detail = ref<ProjectDetail | null>(null)
const ways = ref<InfraRequestWays | null>(null)
const waysError = ref('')
const busy = ref(false)
const error = ref('')
const tried = ref(false)
const reason = ref('')
const urgent = ref(false)
const urgentReason = ref('')
const codeProd = computed(() => environment.value === 'prod' && way.value === 'code')
/** Urgency skips the change window: only a PM of the project or an admin marks it (D7). */
const canUrgent = computed(() => !!me.value?.isAdmin || !!detail.value?.members.some((m) => m.personId === me.value?.id && m.roles.includes('PM')))

let seq = 0
/** The project's assets and repositories; the asset the dialog was opened on is there even without a project. */
async function loadProject() {
  const mine = ++seq
  const pid = project.value
  const own = props.asset ? [props.asset] : []
  assets.value = own
  repos.value = []
  detail.value = null
  if (!pid) return
  try {
    const [as, rs, pd] = await Promise.all([
      api<InfraAsset[]>('/infra/assets', { query: { projectId: pid } }),
      api<Repo[]>(`/projects/${pid}/repos`).catch(() => [] as Repo[]),
      api<ProjectDetail>(`/projects/${pid}`).catch(() => null),
    ])
    if (mine !== seq) return
    assets.value = [...own.filter((a) => !as.some((x) => x.id === a.id)), ...as]
    repos.value = rs
    detail.value = pd
  } catch (e) {
    if (mine === seq) error.value = changeErrorText(t, te, e)
  }
}

const isServer = (a: InfraAsset) => a.kind === 'host' || a.kind === 'vm'
const usable = computed(() => assets.value.filter((a) => a.state === 'active' && !a.noAi && (a.environment !== 'shared' || isServer(a))))
const envs = computed<Env[]>(() => [...InfraChangeEnvironment.options, ...(usable.value.some((a) => a.environment === 'shared') ? (['shared'] as const) : [])])
const envItems = computed(() => envs.value.map((e) => ({ value: e, title: t(`infra.env.${e}`) })))
const assetItems = computed(() =>
  usable.value
    .filter((a) => a.environment === environment.value)
    .map((a) => ({ value: a.id, title: a.name, subtitle: t(`infra.kind.${a.kind}`) + (a.holdsPatientData ? ` · ${t('infra.changes.card.patient')}` : '') })),
)

async function prepare() {
  error.value = ''
  tried.value = false
  goal.value = ''
  reason.value = ''
  urgent.value = false
  urgentReason.value = ''
  way.value = null
  ways.value = null
  project.value = props.projectId
  chosen.value = props.asset ? [props.asset.id] : []
  environment.value = (props.asset?.environment as Env) ?? 'test'
  await loadProject()
  // From a project's tab: start where the project has something.
  if (!props.asset) environment.value = envs.value.find((e) => usable.value.some((a) => a.environment === e)) ?? 'test'
}
watch(() => props.modelValue, (open) => open && void prepare(), { immediate: true })
// Linked to a project meanwhile: what was typed stays.
watch(() => props.projectId, (pid) => {
  if (!props.modelValue || project.value) return
  project.value = pid
  void loadProject()
})
function pickEnv(e: Env) {
  environment.value = e
  // The scope follows the environment: assets of another environment drop out.
  const ok = new Set(assetItems.value.map((i) => i.value))
  chosen.value = chosen.value.filter((id) => ok.has(id))
}
function pickProject(pid: string) {
  project.value = pid
  void loadProject()
}

let waySeq = 0
async function loadWays() {
  const mine = ++waySeq
  ways.value = null
  waysError.value = ''
  if (!props.modelValue || !chosen.value.length || chosen.value.length > INFRA_CHANGE_MAX_ASSETS) return
  try {
    const w = await api<InfraRequestWays>('/infra/request-ways', { query: { assetIds: chosen.value.join(','), ...(project.value ? { projectId: project.value } : {}) } })
    if (mine !== waySeq) return
    ways.value = w
    if (!way.value || !w[way.value]?.ok) way.value = REQUEST_WAYS.find((x) => w[x]?.ok) ?? null
  } catch (e) {
    if (mine === waySeq) waysError.value = changeErrorText(t, te, e)
  }
}
watch([() => props.modelValue, () => chosen.value.join(), project], loadWays, { immediate: true })

const offered = computed(() => REQUEST_WAYS.filter((w) => ways.value?.[w]))
const noneFits = computed(() => !!ways.value && !offered.value.some((w) => ways.value![w]!.ok))
type Problem = { key: string; text: string; to: string | null; link: string }
/** Why a way is off, each with the page that puts it right when there is one. */
function problemsOf(w: RequestWay): Problem[] {
  const all = w === 'server' ? (ways.value?.server?.problems ?? []) : ways.value?.[w]?.reason ? [{ assetId: null, name: '', reason: ways.value[w]!.reason! }] : []
  const list = all.map((p) => {
    const link = reasonLink(p.reason, { assetId: p.assetId, projectId: project.value })
    const text = wayReason(t, te, p.reason)
    return { key: `${p.assetId}:${p.reason}`, text: p.name && p.reason !== 'several_sites' ? `${p.name}: ${text}` : text, to: link?.to ?? null, link: link ? t(`infra.request.link.${link.key}`) : '' }
  })
  // One link per page, after the last reason it puts right.
  return list.map((p, i) => (list.slice(i + 1).some((x) => x.to === p.to) ? { ...p, to: null } : p))
}

const repoItems = computed(() => repos.value.filter((r) => ways.value?.code?.repoIds.includes(r.id)).map((r) => ({ value: r.id, title: r.pathWithNamespace })))
watch(repoItems, (rs) => {
  if (!rs.some((r) => r.value === repoId.value)) repoId.value = rs.length === 1 ? rs[0]!.value : null
})
const patient = computed(() => way.value !== 'server' && assets.value.some((a) => chosen.value.includes(a.id) && a.holdsPatientData))
const problem = computed(() => {
  if (goal.value.trim().length < 3) return t('infra.changes.dialog.goalMissing')
  if (!chosen.value.length) return t('infra.changes.dialog.assetsMissing')
  if (chosen.value.length > INFRA_CHANGE_MAX_ASSETS) return t('infra.changes.dialog.tooMany', { n: INFRA_CHANGE_MAX_ASSETS })
  if (way.value === 'code' && !repoId.value) return t('infra.changes.dialog.repoMissing')
  if (codeProd.value && reason.value.trim().length < 10) return t('infra.changes.dialog.reasonMissing')
  if (codeProd.value && urgent.value && urgentReason.value.trim().length < 10) return t('infra.changes.dialog.urgentReasonMissing')
  return ''
})
/** No way to send it: said in the dialog, and the button is off. */
const cannotSend = computed(() => !!chosen.value.length && (!ways.value || !way.value))
const missing = computed(() => (noneFits.value ? [t('infra.request.usableWay')] : []))

async function submit() {
  tried.value = true
  if (problem.value || !way.value) return
  busy.value = true
  error.value = ''
  try {
    if (way.value === 'server') {
      const { conversationId } = await api<{ conversationId: string }>('/infra/server-requests', { method: 'POST', body: { assetIds: chosen.value, goal: goal.value.trim() } })
      emit('sent', conversationId)
    } else {
      const level: InfraChangeLevel = way.value
      const view = await api<InfraChangeView>(`/projects/${project.value}/infra-changes`, {
        method: 'POST',
        body: {
          goal: goal.value.trim(),
          environment: environment.value,
          level,
          assetIds: chosen.value,
          ...(level === 'code' ? { repoId: repoId.value } : {}),
          ...(codeProd.value ? { reason: reason.value.trim() } : {}),
          ...(codeProd.value && urgent.value ? { urgent: true, urgentReason: urgentReason.value.trim() } : {}),
        },
      })
      emit('created', view)
    }
    emit('update:modelValue', false)
  } catch (e) {
    const why = (e as { data?: { reason?: string } })?.data?.reason
    error.value = way.value === 'server' && why ? wayReason(t, te, why) : changeErrorText(t, te, e)
    // Something changed since the ways were read: show them as they are now.
    void loadWays()
  } finally {
    busy.value = false
  }
}

// An asset of no project: the ways through a project need one, so it is linked from here.
const linkProjects = ref<ProjectListItem[] | null>(null)
const linkTo = ref<string | null>(null)
const linkRelation = ref<'owns' | 'uses'>('owns')
const linking = ref(false)
const linkError = ref('')
async function openLink() {
  linkError.value = ''
  linkProjects.value = await api<ProjectListItem[]>('/projects').catch(() => [])
}
async function link() {
  if (!props.asset || !linkTo.value) return
  linking.value = true
  linkError.value = ''
  try {
    await api(`/infra/assets/${props.asset.id}`, { method: 'PATCH', body: { projects: [{ projectId: linkTo.value, relation: linkRelation.value }] } })
    emit('linked')
  } catch (e) {
    const status = (e as { statusCode?: number }).statusCode
    linkError.value = status === 403 ? t('infra.request.linkProject.refused') : t(errorKey(e))
  } finally {
    linking.value = false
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
    <v-select
      v-if="asset && asset.projects.length > 1"
      :model-value="project"
      :items="asset.projects.map((p) => ({ value: p.projectId, title: p.projectName }))"
      :label="t('infra.request.project')"
      class="mb-2"
      data-testid="infra-change-project"
      @update:model-value="pickProject"
    />
    <v-alert v-if="!project && asset" type="info" variant="tonal" density="compact" class="mb-4 text-body-2" data-testid="infra-change-no-project">
      {{ t(ways?.server ? 'infra.request.linkProject.server' : 'infra.request.linkProject.text') }}
      <div v-if="!linkProjects" class="mt-2">
        <v-btn size="small" variant="tonal" prepend-icon="mdi-link-plus" data-testid="infra-change-link-open" @click="openLink">{{ t('infra.request.linkProject.open') }}</v-btn>
      </div>
      <div v-else class="mt-3">
        <v-autocomplete v-model="linkTo" :items="linkProjects.map((p) => ({ value: p.id, title: p.name }))" :label="t('infra.request.project')" :hint="t('infra.request.linkProject.hint')" persistent-hint class="mb-2" data-testid="infra-change-link-project" />
        <v-select v-model="linkRelation" :items="(['owns', 'uses'] as const).map((r) => ({ value: r, title: t(`infra.request.linkProject.${r}`) }))" :label="t('infra.request.linkProject.relation')" />
        <p v-if="linkError" class="text-error text-body-2 mb-2" role="alert">{{ linkError }}</p>
        <v-btn size="small" color="primary" variant="flat" :disabled="!linkTo" :loading="linking" data-testid="infra-change-link-save" @click="link">{{ t('infra.request.linkProject.save') }}</v-btn>
      </div>
    </v-alert>
    <template v-if="project">
      <v-select :model-value="environment" :items="envItems" :label="t('infra.changes.dialog.environment')" class="mb-2" data-testid="infra-change-env" @update:model-value="pickEnv" />
      <v-autocomplete
        v-model="chosen"
        :items="assetItems"
        :label="t('infra.changes.dialog.assets')"
        :hint="way && way !== 'server' ? t('infra.changes.dialog.assetsHint') : ''"
        persistent-hint
        multiple
        chips
        closable-chips
        :no-data-text="t('infra.request.noAssets')"
        :error-messages="tried && !chosen.length ? [t('infra.changes.dialog.assetsMissing')] : []"
        class="mb-2"
        data-testid="infra-change-assets"
      />
    </template>

    <p v-if="!chosen.length" class="text-body-2 text-medium-emphasis" data-testid="infra-change-pick">{{ t('infra.request.pickFirst') }}</p>
    <v-alert v-else-if="waysError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="infra-change-ways-error">
      {{ waysError }} <a href="#" role="button" @click.prevent="loadWays">{{ t('stateView.retry') }}</a>
    </v-alert>
    <div v-else-if="!ways" class="d-flex align-center ga-2 text-body-2 text-medium-emphasis" role="status"><v-progress-circular indeterminate size="16" width="2" />{{ t('infra.request.checking') }}</div>
    <template v-else>
      <v-alert v-if="noneFits" type="warning" variant="tonal" density="compact" class="mb-3 text-body-2" data-testid="infra-change-none">{{ t(offered.length ? 'infra.request.noneFits' : 'infra.request.noneThere') }}</v-alert>
      <v-radio-group v-if="offered.length" v-model="way" :label="t('infra.changes.dialog.level')" hide-details class="mb-3" data-testid="infra-change-level">
        <div v-for="w in offered" :key="w" class="way" :data-testid="`infra-way-${w}`">
          <v-radio :value="w" :label="t(`infra.request.way.${w}.label`)" :disabled="!ways[w]!.ok" />
          <div class="way__text text-caption text-medium-emphasis">{{ t(`infra.request.way.${w}.text`) }}</div>
          <ul v-if="!ways[w]!.ok" class="way__text way__why text-body-2" :data-testid="`infra-way-${w}-why`">
            <li v-for="p in problemsOf(w)" :key="p.key">{{ p.text }} <NuxtLink v-if="p.to" :to="p.to" @click="emit('update:modelValue', false)">{{ p.link }}</NuxtLink></li>
          </ul>
        </div>
      </v-radio-group>

      <template v-if="way === 'server' && ways.server">
        <InfraRequestNeeds kind="server" :approvers="ways.server.approvers" :window="ways.server.window" :rule="ways.server.rule" :why="ways.server.why" :can-set-window="ways.server.canSetWindow" :alone="ways.server.alone" :alone-off="ways.server.aloneOff" />
        <p class="text-body-2 mt-2 mb-1" data-testid="infra-request-reads">{{ t('infra.request.reads') }}</p>
        <p v-for="n in ways.server.notes" :key="n" class="text-body-2 mb-1">{{ t(`infra.request.note.${n}`) }}</p>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ t('infra.request.toChat') }}</p>
      </template>
      <template v-if="way === 'code' && ways.code">
        <v-select
          v-model="repoId"
          :items="repoItems"
          :label="t('infra.changes.dialog.repo')"
          :no-data-text="t('infra.changes.dialog.noRepo')"
          :error-messages="tried && !repoId ? [t('infra.changes.dialog.repoMissing')] : []"
          data-testid="infra-change-repo"
        />
        <InfraRequestNeeds v-if="ways.code.approvers && ways.code.window" kind="code" :approvers="ways.code.approvers" :window="ways.code.window" rule="two" :project-id="project" class="mt-3 mb-4" />
      </template>
      <template v-if="codeProd">
        <v-textarea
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
        <template v-if="canUrgent">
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
      </template>
      <v-alert v-if="patient && way" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2">{{ t('infra.changes.dialog.patient') }}</v-alert>
    </template>

    <template #start><MissingFields id="infra-change-missing" :items="missing" /></template>
    <template #actions>
      <span v-if="tried && problem" class="text-caption text-error mr-auto">{{ problem }}</span>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :loading="busy" :disabled="cannotSend" :aria-describedby="missing.length ? 'infra-change-missing' : undefined" data-testid="infra-change-submit" @click="submit">{{ t(way === 'server' ? 'infra.request.send' : 'infra.changes.dialog.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.way + .way { margin-top: 8px; }
.way__text { margin-left: 40px; overflow-wrap: anywhere; }
.way__why { padding-left: 16px; margin-top: 4px; }
</style>
