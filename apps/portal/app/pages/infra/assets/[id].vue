<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { AssetLinkKind, type InfraAsset, type InfraAssetDetail, type Person } from '@yoda/shared'
import { KIND_ICONS } from '~/utils/infra'
import { changeBlock } from '~/utils/infraChanges'
import { removalView, removalWhy, type RemoveView } from '~/utils/infraSsh'

/**
 * One infrastructure asset (infra assets §10): facts, owners, links, secret references, source and times, drift,
 * history, ความเชื่อมโยง and ประวัติการเปลี่ยนแปลง. Buttons: ข้อมูลยังถูกต้อง (the recorded details are
 * still right; nothing on the server is tested), ขอเปลี่ยนแปลง (an AI-planned change,
 * phase C), แก้ไขข้อมูล, สำรวจใหม่, ปลดระวาง.
 */
const { t } = useI18n()
const { date, dateTime, relative } = useDateFormat()
const route = useRoute()
const api = useApi()
const id = computed(() => route.params.id as string)
const asset = ref<InfraAssetDetail | null>(null)
const loadError = ref<unknown>(null)
const people = ref<Person[]>([])
const editOpen = ref(false)
const retireOpen = ref(false)
const linkOpen = ref(false)
const busy = ref(false)
const actionError = ref('')
/** What the last action did, in words (1.122.1, owner report: confirming seemed to do nothing). */
const done = ref('')
const tab = ref<'facts' | 'graph' | 'history' | 'changes' | 'server'>(route.query.tab === 'server' ? 'server' : 'facts')
// การเข้าถึงเซิร์ฟเวอร์ (1.101.0): hosts and VMs only.
const isServer = computed(() => asset.value?.kind === 'host' || asset.value?.kind === 'vm')
const router = useRouter()
const changeOpen = ref(false)
// ขอเปลี่ยนแปลง: every environment (1.125.0); which ways fit, and what each needs, is the dialog's to say.
const changeProject = computed(() => asset.value?.projects.find((p) => p.relation === 'owns')?.projectId ?? asset.value?.projects[0]?.projectId ?? null)
/** A check is due, or a found asset waits for an owner: then confirming is the page's main action. */
const needsCheck = computed(() => !!asset.value && (asset.value.due || asset.value.drift === 'unmanaged'))
const canRequestChange = computed(() => !!asset.value && !changeBlock(asset.value))
/** The buttons the state alerts name (confirm, adopt, retire) are there. */
const canAct = computed(() => !!asset.value?.canEdit && asset.value.state === 'active')
const serverSub = ref<'overview' | 'runs'>('overview')
function openServer(sub: 'overview' | 'runs') {
  serverSub.value = sub
  tab.value = 'server'
}
watch(tab, (now, was) => was === 'server' && (serverSub.value = 'overview'))
// A link of the request dialog to this same page's server access tab.
watch(() => route.query.tab, (v) => {
  if (v !== 'server') return
  changeOpen.value = false
  tab.value = 'server'
})
useBreadcrumb(() => (asset.value ? [{ label: asset.value.name }] : []))

async function load() {
  try {
    asset.value = await api<InfraAssetDetail>(`/infra/assets/${id.value}`)
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
watch(id, () => {
  done.value = ''
  void load()
}, { immediate: true })
onMounted(async () => {
  try {
    people.value = await api<Person[]>('/people')
  } catch {
    people.value = []
  }
})

const facts = computed(() => Object.entries(asset.value?.attributes ?? {}))
const observedOnly = computed(() => (asset.value?.observed ? Object.entries(asset.value.observed).filter(([k]) => !(k in (asset.value?.attributes ?? {}))) : []))
const sourceLabel = computed(() => (asset.value ? t(`infra.source.${asset.value.sourceKind}`) : ''))

async function act(path: string, after?: () => void) {
  busy.value = true
  actionError.value = ''
  done.value = ''
  try {
    asset.value = { ...(asset.value as InfraAssetDetail), ...(await api<InfraAsset>(`/infra/assets/${id.value}/${path}`, { method: 'POST' })) }
    after?.()
    await load()
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
// The answer holds who and when, so the message says what was stored.
const confirm = () => {
  const adopt = asset.value?.drift === 'unmanaged'
  return act('confirm', () => {
    const a = asset.value!
    done.value = t(adopt ? 'infra.check.adopted' : 'infra.check.confirmed', { name: a.checkedByName ?? '-', when: dateTime(a.checkedAt) })
      + (a.checkDueAt ? ` ${t('infra.check.next', { date: date(a.checkDueAt) })}` : '')
  })
}

// Retire, restore and delete for good (1.120.0). A server Yoda logs in to as yoda-ops can have it taken off too.
const removeOps = ref(true)
const restoreOpen = ref(false)
const deleteOpen = ref(false)
const deleteName = ref('')
type RemoveAnswer = { removeJobId: string | null; removeReason: string | null; removeBy?: string[] }
const removal = ref<{ jobId: string | null; reason: string | null; removeBy: string[]; view: RemoveView | null } | null>(null)
let removalTimer: ReturnType<typeof setInterval> | null = null
function watchRemoval(jobId: string | null, reason: string | null, removeBy: string[] = []) {
  removal.value = { jobId, reason, removeBy, view: null }
  if (!jobId) return
  if (removalTimer) clearInterval(removalTimer)
  removalTimer = setInterval(async () => {
    const v = await api<RemoveView>(`/infra/remove-ops/${jobId}`).catch(() => null)
    if (removal.value) removal.value.view = v
    if (v && v.status !== 'queued' && v.status !== 'running' && removalTimer) clearInterval(removalTimer)
  }, 3000)
}
onBeforeUnmount(() => removalTimer && clearInterval(removalTimer))
const removalText = computed(() => removalView(removal.value))
const removalOutcome = removalWhy
async function retire() {
  busy.value = true
  done.value = ''
  actionError.value = ''
  try {
    const r = await api<InfraAsset & RemoveAnswer>(`/infra/assets/${id.value}/retire`, { method: 'POST', body: { removeOps: isServer.value && removeOps.value } })
    retireOpen.value = false
    if (isServer.value && removeOps.value) watchRemoval(r.removeJobId, r.removeReason, r.removeBy)
    await load()
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const restore = () => act('restore', () => {
  restoreOpen.value = false
  removal.value = null
  done.value = t('infra.done.restored')
})
/** Try the removal again (the last one ran out of time or could not reach the server). */
async function retryRemoval() {
  busy.value = true
  actionError.value = ''
  try {
    const r = await api<RemoveAnswer>(`/infra/assets/${id.value}/remove-ops`, { method: 'POST' })
    watchRemoval(r.removeJobId, r.removeReason, r.removeBy)
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
async function deleteForever() {
  busy.value = true
  actionError.value = ''
  try {
    const r = await api<RemoveAnswer>(`/infra/assets/${id.value}/delete`, { method: 'POST', body: { removeOps: isServer.value && removeOps.value } })
    deleteOpen.value = false
    if (isServer.value && removeOps.value && (r.removeJobId || (r.removeReason && r.removeReason !== 'no_ops'))) {
      watchRemoval(r.removeJobId, r.removeReason, r.removeBy)
      deleted.value = true
    } else {
      deletedName.value = asset.value?.name ?? null
      await router.push('/infra')
    }
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const deleted = ref(false)
/** The list says what was deleted: this page is gone by then. */
const deletedName = useState<string | null>('infraDeletedName', () => null)

async function recollect() {
  if (!asset.value?.sourceId) return
  busy.value = true
  actionError.value = ''
  done.value = ''
  try {
    await api(`/infra/sources/${asset.value.sourceId}/collect`, { method: 'POST' })
    recollectAsked.value = true
    done.value = t('infra.done.recollect')
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const recollectAsked = ref(false)

// Linking to another asset (manual links only; a collector keeps its own).
const linkKind = ref<AssetLinkKind>('runs_on')
const linkTarget = ref<string | null>(null)
const linkMissing = computed(() => (linkTarget.value ? [] : [t('infra.links.target')]))
const linkDirection = ref<'out' | 'in'>('out')
const candidates = ref<InfraAsset[]>([])
const linkError = ref('')
async function openLink() {
  linkError.value = ''
  linkTarget.value = null
  linkOpen.value = true
  try {
    const pid = asset.value?.projects[0]?.projectId
    candidates.value = (await api<InfraAsset[]>('/infra/assets', { query: pid ? { projectId: pid } : {} })).filter((a) => a.id !== id.value)
  } catch {
    candidates.value = []
  }
}
async function addLink() {
  if (!linkTarget.value) return
  busy.value = true
  linkError.value = ''
  try {
    const [fromId, toId] = linkDirection.value === 'out' ? [id.value, linkTarget.value] : [linkTarget.value, id.value]
    await api('/infra/links', { method: 'POST', body: { fromId, toId, kind: linkKind.value } })
    linkOpen.value = false
    actionError.value = ''
    done.value = t('infra.done.linked')
    await load()
  } catch (e) {
    linkError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
async function removeLink(linkId: string) {
  busy.value = true
  actionError.value = ''
  done.value = ''
  try {
    await api(`/infra/links/${linkId}`, { method: 'DELETE' })
    done.value = t('infra.done.unlinked')
    await load()
  } catch (e) {
    actionError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
function onSaved() {
  actionError.value = ''
  done.value = t('infra.done.saved')
  void load()
}
const linkItems = computed(() => AssetLinkKind.options.map((k) => ({ value: k, title: t(`infra.link.${k}`) })))
const candidateItems = computed(() => candidates.value.map((a) => ({ value: a.id, title: a.name, subtitle: `${t(`infra.kind.${a.kind}`)} · ${t(`infra.env.${a.environment}`)}` })))
</script>

<template>
  <div>
    <ErrorState v-if="loadError && !asset" :error="loadError" data-testid="infra-asset-error" @retry="load" />
    <SkeletonDetail v-else-if="!asset" />
    <template v-else>
      <PageHeader :title="asset.name">
        <template #context>
          <span class="d-inline-flex align-center ga-1"><v-icon :icon="KIND_ICONS[asset.kind]" size="16" aria-hidden="true" />{{ t(`infra.kind.${asset.kind}`) }}</span>
          <span>{{ t(`infra.env.${asset.environment}`) }}</span>
          <span v-if="asset.title">{{ asset.title }}</span>
        </template>
        <template #actions>
          <v-btn v-if="asset.canEdit && asset.state === 'active' && (asset.sourceKind === 'manual' || asset.drift === 'unmanaged')" :color="needsCheck ? 'primary' : undefined" :variant="needsCheck ? 'flat' : 'text'" prepend-icon="mdi-check" :loading="busy" aria-describedby="infra-confirm-help" data-testid="infra-confirm" @click="confirm">
            {{ asset.drift === 'unmanaged' ? t('infra.actions.adopt') : t('infra.actions.confirm') }}
            <!-- Always in the page (eager), so a screen reader has it as the button's description. -->
            <v-tooltip id="infra-confirm-help" activator="parent" location="top" max-width="320" eager open-on-focus :text="t(asset.drift === 'unmanaged' ? 'infra.check.adoptHelp' : 'infra.check.confirmHelp')" />
          </v-btn>
          <v-btn v-if="canRequestChange" variant="tonal" prepend-icon="mdi-robot-outline" data-testid="infra-request-change" @click="changeOpen = true">{{ t('infra.actions.change') }}</v-btn>
          <v-btn v-if="asset.canEdit && asset.state === 'active'" variant="text" prepend-icon="mdi-pencil-outline" data-testid="infra-edit" @click="editOpen = true">{{ t('infra.actions.edit') }}</v-btn>
          <v-btn v-if="asset.sourceId && asset.sourceKind !== 'manual'" variant="text" prepend-icon="mdi-refresh" :disabled="busy || recollectAsked" data-testid="infra-recollect" @click="recollect">
            {{ recollectAsked ? t('infra.sources.requested') : t('infra.actions.recollect') }}
          </v-btn>
          <v-btn v-if="asset.canEdit && asset.state === 'active'" variant="text" color="error" prepend-icon="mdi-archive-outline" data-testid="infra-retire" @click="retireOpen = true">{{ t('infra.actions.retire') }}</v-btn>
          <v-btn v-if="asset.canEdit && asset.state === 'retired' && !deleted" color="primary" variant="flat" prepend-icon="mdi-archive-arrow-up-outline" data-testid="infra-restore" @click="restoreOpen = true">{{ t('infra.actions.restore') }}</v-btn>
          <v-btn v-if="asset.canEdit && asset.state === 'retired' && !deleted" variant="text" color="error" prepend-icon="mdi-delete-forever-outline" data-testid="infra-delete" @click="deleteOpen = true">{{ t('infra.actions.delete') }}</v-btn>
        </template>
        <template #meta>
          <InfraChips :asset="asset" size="small" />
          <span>{{ t('infra.meta.source', { source: sourceLabel }) }}</span>
          <span v-if="asset.observedAt">{{ t('infra.meta.observed', { when: relative(asset.observedAt) }) }}</span>
          <span v-if="asset.checkedAt" :title="dateTime(asset.checkedAt)" data-testid="infra-checked">{{ asset.checkedByName ? t('infra.check.last', { name: asset.checkedByName, date: date(asset.checkedAt) }) : t('infra.check.lastNoName', { date: date(asset.checkedAt) }) }}</span>
          <span v-if="asset.checkDueAt && !asset.due" data-testid="infra-check-due">{{ t('infra.check.next', { date: date(asset.checkDueAt) }) }}</span>
        </template>
        <template #tabs>
          <v-tabs v-model="tab" density="compact" color="primary" show-arrows>
            <v-tab value="facts">{{ t('infra.tabs.facts') }}</v-tab>
            <v-tab value="graph" data-testid="infra-tab-graph">{{ t('infra.tabs.graph') }}</v-tab>
            <v-tab value="history">{{ t('infra.tabs.history') }}</v-tab>
            <v-tab value="changes" data-testid="infra-tab-changes">{{ t('infra.changes.history.title') }}</v-tab>
            <v-tab v-if="isServer" value="server" data-testid="infra-tab-server">{{ t('infra.ssh.tab') }}</v-tab>
          </v-tabs>
        </template>
      </PageHeader>
      <v-alert v-if="removalText" :type="removalText.type as 'info' | 'success' | 'warning' | 'error'" :icon="removalText.key === 'waiting' ? false : undefined" variant="tonal" class="mb-4" data-testid="infra-removal">
        <v-progress-circular v-if="removalText.key === 'waiting'" indeterminate size="16" width="2" class="mr-2" />{{ t(`infra.removeOps.${removalText.key}`, { why: t(`infra.removeOps.why.${removalOutcome(removalText.outcome)}`), names: removal?.removeBy.join(', ') || t('infra.removeOps.anyManager') }) }}
        <div v-if="(removalText.retry && !deleted) || (deleted && removalText.key !== 'waiting')" class="d-flex flex-wrap ga-2 mt-2">
          <v-btn v-if="removalText.retry && !deleted" variant="tonal" :loading="busy" data-testid="infra-removal-retry" @click="retryRemoval">{{ t('infra.removeOps.tryAgain') }}</v-btn>
          <v-btn v-if="deleted" variant="tonal" to="/infra">{{ t('nav.infra') }}</v-btn>
        </div>
      </v-alert>

      <!-- 1.122.1: a retired asset is in no other list, so its page says where to find it again. -->
      <v-alert v-if="asset.state === 'retired' && !deleted" type="info" icon="mdi-archive-outline" variant="tonal" class="mb-4" data-testid="infra-retired-note">
        <span v-if="asset.retiredAt" :title="dateTime(asset.retiredAt)">{{ t('infra.retired.when', { when: relative(asset.retiredAt) }) }} · </span>{{ t('infra.retired.where') }}
        <NuxtLink to="/infra?state=retired" data-testid="infra-retired-link">{{ t('infra.retired.open') }}</NuxtLink>
      </v-alert>
      <v-alert v-if="done" type="success" variant="tonal" class="mb-4" role="status" closable :close-label="t('common.close')" data-testid="infra-done" @click:close="done = ''">{{ done }}</v-alert>
      <v-alert v-if="actionError" type="error" variant="tonal" class="mb-4" data-testid="infra-action-error">{{ actionError }}</v-alert>
      <v-alert v-if="asset.drift === 'drifted'" type="error" variant="tonal" class="mb-4" data-testid="infra-drift">
        <div class="font-weight-medium mb-1">{{ t('infra.drift.title') }}</div>
        <div class="text-body-2 mb-2">{{ t('infra.drift.text') }}</div>
        <table class="drift-table text-body-2">
          <thead><tr><th>{{ t('infra.drift.fact') }}</th><th>{{ t('infra.drift.recorded') }}</th><th>{{ t('infra.drift.observed') }}</th></tr></thead>
          <tbody><tr v-for="d in asset.driftDiff" :key="d.key"><td><code>{{ d.key }}</code></td><td>{{ d.recorded ?? '—' }}</td><td>{{ d.observed ?? '—' }}</td></tr></tbody>
        </table>
      </v-alert>
      <v-alert v-else-if="asset.drift === 'missing'" type="error" variant="tonal" class="mb-4">{{ t(canAct ? 'infra.drift.missing' : 'infra.drift.missingReader') }}</v-alert>
      <v-alert v-else-if="asset.drift === 'unmanaged'" type="warning" variant="tonal" class="mb-4">{{ t(canAct ? 'infra.drift.unmanaged' : 'infra.drift.unmanagedReader') }}</v-alert>
      <v-alert v-else-if="asset.due" type="warning" variant="tonal" class="mb-4">{{ t(canAct ? 'infra.drift.due' : 'infra.drift.dueReader') }}</v-alert>

      <v-window v-model="tab" :touch="false">
        <v-window-item value="facts">
          <div class="detail-grid">
            <v-card>
              <div class="card-head"><h2>{{ t('infra.field.facts') }}</h2></div>
              <dl class="facts card-body">
                <template v-for="[k, v] in facts" :key="k"><dt><code>{{ k }}</code></dt><dd>{{ v }}</dd></template>
                <template v-for="[k, v] in observedOnly" :key="`o-${k}`"><dt><code>{{ k }}</code></dt><dd>{{ v }} <span class="text-caption text-medium-emphasis">({{ t('infra.drift.observed') }})</span></dd></template>
              </dl>
              <p v-if="!facts.length && !observedOnly.length" class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.noFacts') }}</p>
            </v-card>

            <div class="d-flex flex-column ga-4">
              <v-card>
                <div class="card-head"><h2>{{ t('infra.field.ownership') }}</h2></div>
                <div class="card-body text-body-2">
                  <div class="mb-2"><span class="text-medium-emphasis">{{ t('infra.field.owners') }}:</span> {{ asset.owners.map((o) => o.displayName ?? o.team).filter(Boolean).join(', ') || t('infra.noOwner') }}</div>
                  <div class="mb-2"><span class="text-medium-emphasis">{{ t('infra.field.projects') }}:</span>
                    <NuxtLink v-for="(p, i) in asset.projects" :key="p.projectId" :to="`/projects/${p.projectId}?tab=infra`">{{ i ? ', ' : ' ' }}{{ p.projectName }} ({{ t(`infra.relation.${p.relation}`) }})</NuxtLink>
                  </div>
                  <div v-if="asset.criticality === 'high'" class="text-error">{{ t('infra.field.critical') }}</div>
                </div>
              </v-card>

              <v-card data-testid="infra-secrets">
                <div class="card-head"><h2>{{ t('infra.secrets.title') }}</h2></div>
                <ul v-if="asset.secretRefs.length" class="plain-list card-body">
                  <li v-for="s in asset.secretRefs" :key="s.name">
                    <v-icon icon="mdi-key-outline" size="16" class="mr-1" aria-hidden="true" /><strong>{{ s.name }}</strong>
                    <span class="text-medium-emphasis"> · {{ t(`infra.secretWhere.${s.where}`) }} · </span><code>{{ s.ref }}</code>
                    <span v-if="s.rotatedAt" class="text-caption text-medium-emphasis"> · {{ t('infra.secrets.rotated', { date: s.rotatedAt }) }}</span>
                  </li>
                </ul>
                <p v-else class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.secrets.none') }}</p>
              </v-card>

              <v-card>
                <div class="card-head">
                  <h2>{{ t('infra.links.title') }}</h2>
                  <v-btn v-if="asset.canEdit" size="small" variant="tonal" prepend-icon="mdi-link-plus" data-testid="infra-link-add" @click="openLink">{{ t('infra.links.add') }}</v-btn>
                </div>
                <ul v-if="asset.links.length" class="plain-list card-body">
                  <li v-for="l in asset.links" :key="l.id" class="d-flex align-center flex-wrap ga-1">
                    <template v-if="l.fromId === asset.id">
                      <span class="text-medium-emphasis">{{ t(`infra.link.${l.kind}`) }}</span>
                      <NuxtLink v-if="l.to" :to="`/infra/assets/${l.to.id}`">{{ l.to.name }}</NuxtLink><span v-else class="text-medium-emphasis">{{ t('infra.links.hidden') }}</span>
                    </template>
                    <template v-else>
                      <NuxtLink v-if="l.from" :to="`/infra/assets/${l.from.id}`">{{ l.from.name }}</NuxtLink><span v-else class="text-medium-emphasis">{{ t('infra.links.hidden') }}</span>
                      <span class="text-medium-emphasis">{{ t(`infra.link.${l.kind}`) }} {{ t('infra.links.this') }}</span>
                    </template>
                    <v-btn v-if="asset.canEdit && l.sourceKind === 'manual'" icon="mdi-close" size="x-small" variant="text" :aria-label="t('infra.links.remove')" @click="removeLink(l.id)" />
                  </li>
                </ul>
                <p v-else class="card-body text-medium-emphasis text-body-2 mb-0">{{ t('infra.links.none') }}</p>
              </v-card>

              <v-card v-if="asset.notes">
                <div class="card-head"><h2>{{ t('infra.field.notes') }}</h2></div>
                <p class="card-body text-body-2 mb-0 notes">{{ asset.notes }}</p>
              </v-card>
            </div>
          </div>
        </v-window-item>

        <v-window-item value="graph">
          <v-card><div class="card-body"><InfraGraph v-if="tab === 'graph'" :asset-id="asset.id" /></div></v-card>
        </v-window-item>

        <v-window-item value="changes">
          <InfraAssetChanges v-if="tab === 'changes'" :asset="asset" :can-request="canRequestChange" @request="changeOpen = true" @server="openServer" />
        </v-window-item>

        <v-window-item v-if="isServer" value="server">
          <InfraServerTab v-if="tab === 'server'" :asset-id="asset.id" :asset-name="asset.name" :can-edit="asset.canEdit" :start="serverSub" />
        </v-window-item>

        <v-window-item value="history">
          <v-card>
            <ul class="plain-list card-body" data-testid="infra-history">
              <li v-for="h in asset.history" :key="h.id" class="history-row">
                <span class="text-caption text-medium-emphasis tabular-nums" :title="dateTime(h.at)">{{ relative(h.at) }}</span>
                <span><strong>{{ h.actorName ?? t(`infra.actor.${h.actorKind}`) }}</strong> · {{ t(`infra.action.${h.action}`, h.action) }}</span>
                <span class="text-body-2 text-medium-emphasis">{{ h.summary }}</span>
              </li>
            </ul>
          </v-card>
        </v-window-item>
      </v-window>

      <InfraChangeDialog v-if="canRequestChange" v-model="changeOpen" :project-id="changeProject" :asset="asset" @created="(v) => router.push(`/infra/changes/${v.id}`)" @sent="(c) => router.push(`/chat?c=${c}`)" @linked="load" />
      <InfraAssetDialog v-model="editOpen" :project-id="asset.projects[0]?.projectId ?? null" :asset="asset" :people="people" @saved="onSaved" />
      <ConfirmDialog v-model="retireOpen" :title="t('infra.retire.title', { name: asset.name })" :text="t('infra.retire.text')" :confirm-label="t('infra.actions.retire')" destructive :busy="busy" :error="actionError" @confirm="retire">
        <v-checkbox v-if="isServer" v-model="removeOps" density="compact" hide-details :label="t('infra.removeOps.ask')" data-testid="infra-remove-ops" />
      </ConfirmDialog>
      <ConfirmDialog v-model="restoreOpen" :title="t('infra.restore.title', { name: asset.name })" :text="t('infra.restore.text')" :confirm-label="t('infra.actions.restore')" :busy="busy" :error="actionError" confirm-testid="infra-restore-ok" @confirm="restore" />
      <ConfirmDialog v-model="deleteOpen" :title="t('infra.delete.title', { name: asset.name })" :text="t('infra.delete.text')" :confirm-label="t('infra.actions.delete')" destructive :disabled="deleteName.trim() !== asset.name" :busy="busy" :error="actionError" confirm-testid="infra-delete-ok" @confirm="deleteForever">
        <v-text-field v-model="deleteName" :label="t('infra.delete.confirmName')" :placeholder="asset.name" autocomplete="off" data-testid="infra-delete-name" />
        <v-checkbox v-if="isServer" v-model="removeOps" density="compact" hide-details :label="t('infra.removeOps.ask')" data-testid="infra-delete-remove-ops" />
      </ConfirmDialog>
      <AppDialog v-model="linkOpen" :title="t('infra.links.add')" size="form" :busy="busy">
        <v-alert v-if="linkError" type="error" variant="tonal" density="compact" class="mb-4">{{ linkError }}</v-alert>
        <v-btn-toggle v-model="linkDirection" mandatory density="compact" variant="outlined" divided class="mb-4">
          <v-btn value="out" size="small">{{ t('infra.links.out', { name: asset.name }) }}</v-btn>
          <v-btn value="in" size="small">{{ t('infra.links.in', { name: asset.name }) }}</v-btn>
        </v-btn-toggle>
        <v-select v-model="linkKind" :items="linkItems" :label="t('infra.links.kind')" />
        <v-autocomplete v-model="linkTarget" :items="candidateItems" :label="t('infra.links.target')" data-testid="infra-link-target" />
        <template #start><MissingFields id="infra-link-missing" :items="linkMissing" /></template>
        <template #actions>
          <v-btn variant="text" :disabled="busy" @click="linkOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" :aria-describedby="linkMissing.length ? 'infra-link-missing' : undefined" :disabled="!!linkMissing.length" data-testid="infra-link-save" :loading="busy" @click="addLink">{{ t('infra.links.add') }}</v-btn>
        </template>
      </AppDialog>
    </template>
  </div>
</template>

<style scoped>
.detail-grid { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 16px; align-items: start; }
@media (max-width: 959px) { .detail-grid { grid-template-columns: minmax(0, 1fr); } }
.facts { display: grid; grid-template-columns: minmax(100px, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
.facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.plain-list { list-style: none; margin: 0; padding-left: 16px; }
.plain-list li + li { margin-top: 8px; }
.history-row { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.drift-table { border-collapse: collapse; width: 100%; }
.drift-table th, .drift-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); overflow-wrap: anywhere; }
.notes { white-space: pre-wrap; }
</style>
