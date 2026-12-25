<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import type { DiskFacts, InfraCredential, InfraSite, InfraSshMe, ServerProfile, SshJobView } from '@yoda/shared'
import { jobDone, outcomeColor, shortFingerprint } from '~/utils/infraSsh'
import type { HostPlan } from '~/utils/infraOps'

/**
 * การเข้าถึงเซิร์ฟเวอร์ (server operations over SSH, 1.101.0) on an asset: how Yoda reaches the host (site, address,
 * port, credential), its pinned host key (scan, confirm, stop on change), the facts the last read-only runs found,
 * notes (the AI's drafts kept by a person) and the run history. Never a credential value: there is none to show.
 *
 * Security review of #205 (B1): the host's OPS members set its address; attaching a credential and its scope tags is
 * for vault managers (admins and infra operators), and moving the host drops its credential until a manager re-attaches.
 */
const props = defineProps<{ assetId: string; assetName: string; canEdit: boolean; start?: 'overview' | 'runs' }>()
const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const profile = ref<ServerProfile | null>(null)
const loadError = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
const sub = ref<'overview' | 'look' | 'software' | 'services' | 'storage' | 'web' | 'notes' | 'runs'>(props.start ?? 'overview')

async function load() {
  try {
    profile.value = await api<ServerProfile>(`/infra/assets/${props.assetId}/profile`)
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
watch(() => props.assetId, load, { immediate: true })

const access = computed(() => profile.value?.access ?? null)
/** "Read again" is named only to someone who can press it. */
const noFacts = computed(() => t(access.value?.ready && access.value.canOperate ? 'infra.ssh.facts.none' : 'infra.noFacts'))
const factsOf = <T,>(set: string) => (profile.value?.facts.find((f) => f.set === set)?.facts ?? null) as T | null
const observedAt = (set: string) => profile.value?.facts.find((f) => f.set === set)?.observedAt ?? null
type Sys = { hostname: string; os: { prettyName: string }; kernel: string; arch: string; uptimeSeconds: number | null; cpus: number | null; memoryMb: number | null; timeSynced: boolean | null; virtualization: string | null }
type Pkg = { upgradable: number; security: number; list: { name: string; from: string; to: string; security: boolean }[]; held: string[]; rebootRequired: boolean; rebootPackages: string[]; lastAptAt: string | null }
type Svc = { failed: string[]; running: number; enabled: number; listening: { proto: string; address: string; port: number; process: string | null }[] }
type Ctr = { docker: string | null; compose: { project: string; configFiles: string; services: { service: string; image: string; state: string; health: string | null }[] }[]; other: { name: string; image: string; state: string }[] }
type Sto = { filesystems: { source: string; target: string; fstype: string; sizeMb: number; usedMb: number; usePercent: number }[]; fstab: { spec: string; file: string; type: string; options: string }[]; networkMounts: number }
type Web = { server: string | null; version: string | null; configTest: string; sites: { serverNames: string[]; listen: string[]; tls: boolean }[]; settings: Record<string, string[]>; hiddenLines: number }
const sys = computed(() => factsOf<Sys>('system'))
const pkg = computed(() => factsOf<Pkg>('packages'))
const svc = computed(() => factsOf<Svc>('services'))
const ctr = computed(() => factsOf<Ctr>('containers'))
const sto = computed(() => factsOf<Sto>('storage'))
const web = computed(() => factsOf<Web>('web'))
const disk = computed(() => factsOf<DiskFacts>('disk'))
const days = (s: number | null) => (s == null ? '—' : t('infra.ssh.facts.days', { n: Math.floor(s / 86400) }))

// --- access settings -------------------------------------------------------------------------------------------------
const accessOpen = ref(false)
const sites = ref<InfraSite[]>([])
const credentials = ref<InfraCredential[]>([])
const form = reactive({ siteId: null as string | null, address: '', port: 22, credentialId: null as string | null, tags: '' })
const manager = ref(false)
async function openAccess() {
  error.value = ''
  form.siteId = access.value?.siteId ?? null
  form.address = access.value?.address ?? ''
  form.port = access.value?.port ?? 22
  form.credentialId = access.value?.credentialId ?? null
  form.tags = access.value?.tags.join(', ') ?? ''
  accessOpen.value = true
  const [s, c, me] = await Promise.all([
    api<InfraSite[]>('/infra/sites').catch(() => []),
    api<InfraCredential[]>('/infra/credentials').catch(() => []),
    api<InfraSshMe>('/infra/ssh/me').catch(() => null),
  ])
  sites.value = s
  credentials.value = c
  manager.value = !!me?.canManage
  if (!form.siteId && s.length === 1) form.siteId = s[0]!.id
}
/** Someone without vault rights changes where the host is: its credential stays behind. */
const dropsCredential = computed(
  () => !manager.value && !!access.value?.credentialId && (form.siteId !== access.value.siteId || form.address.trim() !== access.value.address || Number(form.port) !== access.value.port),
)
const siteItems = computed(() => sites.value.map((s) => ({ value: s.id, title: s.name })))
const credentialItems = computed(() =>
  credentials.value.filter((c) => c.siteId === form.siteId && c.kind !== 'sudo' && c.status !== 'revoked').map((c) => ({ value: c.id, title: c.name, subtitle: `${c.loginUser ?? ''} · ${t(`infra.vault.kind.${c.kind}`)}` })),
)
async function saveAccess() {
  if (!form.siteId || !form.address.trim()) return
  await run(async () => {
    const body = {
      siteId: form.siteId,
      address: form.address.trim(),
      port: Number(form.port) || 22,
      credentialId: manager.value ? form.credentialId : (access.value?.credentialId ?? null),
      ...(manager.value ? { tags: form.tags.split(/[\s,]+/).filter(Boolean) } : {}),
    }
    await api(`/infra/assets/${props.assetId}/ssh`, { method: 'PUT', body })
    accessOpen.value = false
  })
}
const removeOpen = ref(false)
async function removeAccess() {
  await run(async () => {
    await api(`/infra/assets/${props.assetId}/ssh`, { method: 'DELETE' })
    removeOpen.value = false
  })
}

// --- host key ----------------------------------------------------------------------------------------------------------
const pasteOpen = ref(false)
const knownHostsLine = ref('')
const accessMissing = computed(() => [...(form.siteId ? [] : [t('infra.ssh.access.site')]), ...missingText(t, t('infra.ssh.access.address'), form.address)])
const pasteMissing = computed(() => missingText(t, t('infra.ssh.hostKey.line'), knownHostsLine.value, 20))
const watching = ref<string[]>([])
async function scan() {
  await run(async () => {
    const { jobId } = await api<{ jobId: string }>(`/infra/assets/${props.assetId}/host-key/scan`, { method: 'POST' })
    watching.value = [jobId]
  })
}
async function confirmKey(body: { fingerprint: string } | { knownHostsLine: string }) {
  await run(async () => {
    await api(`/infra/assets/${props.assetId}/host-key/confirm`, { method: 'POST', body })
    pasteOpen.value = false
    knownHostsLine.value = ''
  })
}

// --- runs --------------------------------------------------------------------------------------------------------------
// Plans that touched this host (server operations phase 2, 1.103.0), loaded when the run history opens.
const plans = ref<HostPlan[] | null>(null)
watch([sub, () => props.assetId], async ([v]) => {
  if (v !== 'runs') return
  try {
    plans.value = await api<HostPlan[]>(`/infra/assets/${props.assetId}/plans`)
  } catch {
    plans.value = []
  }
}, { immediate: true })
async function factRun() {
  await run(async () => {
    const { jobIds } = await api<{ jobIds: string[] }>('/infra/fact-runs', { method: 'POST', body: { assetIds: [props.assetId], sets: ['system', 'packages', 'services', 'containers', 'storage', 'web'] } })
    watching.value = jobIds
  })
}
/** What fills the disks (1.127.0): its own button, because it can take minutes. */
const diskJobs = ref<string[]>([])
/** A refusal of that button is said next to it: the page's own alert is off the screen on a phone. */
const diskError = ref('')
async function diskRun() {
  diskError.value = ''
  await run(async () => {
    const { jobIds } = await api<{ jobIds: string[] }>('/infra/fact-runs', { method: 'POST', body: { assetIds: [props.assetId], sets: ['storage', 'disk'] } })
    diskJobs.value = jobIds
    watching.value = jobIds
  })
  diskError.value = error.value
  error.value = ''
}
async function loginTest() {
  await run(async () => {
    const { jobIds } = await api<{ jobIds: string[] }>('/infra/login-tests', { method: 'POST', body: { assetIds: [props.assetId] } })
    watching.value = jobIds
  })
}
// While a job runs, reload when it ends (the card polls the job itself).
let timer: ReturnType<typeof setInterval> | null = null
watch(watching, (ids) => {
  if (timer) clearInterval(timer)
  if (!ids.length) return
  timer = setInterval(async () => {
    const jobs = await Promise.all(ids.map((id) => api<SshJobView>(`/infra/ssh-jobs/${id}`).catch(() => null)))
    if (jobs.every((j) => !j || jobDone(j))) {
      if (timer) clearInterval(timer)
      await load()
    }
  }, 3000)
})
onBeforeUnmount(() => timer && clearInterval(timer))

// --- notes -------------------------------------------------------------------------------------------------------------
const noteText = ref('')
async function addNote() {
  if (!noteText.value.trim()) return
  await run(async () => {
    await api(`/infra/assets/${props.assetId}/notes`, { method: 'POST', body: { text: noteText.value.trim() } })
    noteText.value = ''
  })
}
const keepNote = (id: string) => run(() => api(`/infra/assets/${props.assetId}/notes/${id}/keep`, { method: 'POST' }))
const dropNote = (id: string) => run(() => api(`/infra/assets/${props.assetId}/notes/${id}`, { method: 'DELETE' }))

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason && te(`infra.ssh.reason.${reason}`) ? t(`infra.ssh.reason.${reason}`) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="infra-server-tab">
    <ErrorState v-if="loadError && !profile" :error="loadError" @retry="load" />
    <SkeletonDetail v-else-if="!profile" quiet />
    <template v-else>
      <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable @click:close="error = ''">{{ error }}</v-alert>
      <v-alert v-if="access?.hostKey.status === 'changed'" type="error" variant="tonal" class="mb-4" data-testid="infra-host-key-changed">
        <div class="font-weight-medium mb-1">{{ t('infra.ssh.hostKey.changedTitle') }}</div>
        <div class="text-body-2">{{ t('infra.ssh.hostKey.changedText', { pinned: access.hostKey.fingerprint ?? '—', seen: access.hostKey.changedFingerprint ?? '—' }) }}</div>
      </v-alert>
      <v-alert v-if="profile.holdsPatientData" type="info" variant="tonal" density="compact" class="mb-4">{{ t('infra.ssh.patientData') }}</v-alert>

      <div class="server-grid">
        <v-card>
          <div class="card-head">
            <h2>{{ t('infra.ssh.access.title') }}</h2>
            <div class="d-flex ga-1">
              <v-btn v-if="canEdit" size="small" variant="tonal" prepend-icon="mdi-pencil-outline" data-testid="infra-ssh-edit" @click="openAccess">{{ access ? t('infra.ssh.access.edit') : t('infra.ssh.access.setUp') }}</v-btn>
              <v-btn v-if="canEdit && access" size="small" variant="text" color="error" :aria-label="t('infra.ssh.access.remove')" icon="mdi-link-off" @click="removeOpen = true" />
            </div>
          </div>
          <div class="card-body text-body-2">
            <p v-if="!access" class="text-medium-emphasis mb-0">{{ t('infra.ssh.access.none') }}</p>
            <dl v-else class="facts">
              <dt>{{ t('infra.ssh.access.site') }}</dt><dd>{{ access.siteName }}</dd>
              <dt>{{ t('infra.ssh.access.address') }}</dt><dd><code>{{ access.address }}:{{ access.port }}</code></dd>
              <dt>{{ t('infra.ssh.access.credential') }}</dt>
              <dd>
                <NuxtLink v-if="access.credentialName" :to="`/infra/vault?credential=${access.credentialId}`">{{ access.credentialName }}</NuxtLink>
                <span v-else class="text-medium-emphasis">{{ t('infra.ssh.access.noCredential') }}</span>
                <span v-if="access.credentialName && !access.inScope" class="text-error"> · {{ t('infra.ssh.blocker.out_of_scope') }}</span>
              </dd>
              <template v-if="access.tags.length"><dt>{{ t('infra.ssh.access.tags') }}</dt><dd>{{ access.tags.join(', ') }}</dd></template>
              <dt>{{ t('infra.ssh.access.state') }}</dt>
              <dd>
                <v-chip v-if="access.ready" size="x-small" color="success" variant="tonal">{{ t('infra.ssh.ready') }}</v-chip>
                <v-chip v-for="b in access.blockers" :key="b" size="x-small" color="warning" variant="tonal" class="mr-1">{{ t(`infra.ssh.blocker.${b}`, b) }}</v-chip>
              </dd>
            </dl>
            <div v-if="access" class="d-flex flex-wrap ga-2 mt-3">
              <v-btn color="primary" variant="flat" size="small" prepend-icon="mdi-refresh" :disabled="busy || !access.ready || !access.canOperate" data-testid="infra-fact-run" @click="factRun">{{ t('infra.ssh.actions.factRun') }}</v-btn>
              <v-btn variant="tonal" size="small" prepend-icon="mdi-login-variant" :disabled="busy || !access.ready || !access.canOperate" data-testid="infra-login-test" @click="loginTest">{{ t('infra.ssh.actions.loginTest') }}</v-btn>
            </div>
            <p v-if="access && !access.canOperate" class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('infra.ssh.notOperator') }}</p>
          </div>
        </v-card>

        <v-card v-if="access" data-testid="infra-host-key">
          <div class="card-head">
            <h2>{{ t('infra.ssh.hostKey.title') }}</h2>
            <v-btn size="small" variant="tonal" prepend-icon="mdi-radar" :disabled="busy" data-testid="infra-host-key-scan" @click="scan">{{ t('infra.ssh.hostKey.scan') }}</v-btn>
          </div>
          <div class="card-body text-body-2">
            <div class="mb-2">
              <v-chip size="x-small" :color="access.hostKey.status === 'confirmed' ? 'success' : access.hostKey.status === 'changed' ? 'error' : 'warning'" variant="tonal">{{ t(`infra.ssh.hostKey.status.${access.hostKey.status}`) }}</v-chip>
              <template v-if="access.hostKey.status === 'confirmed'">
                <code class="ml-1" :title="access.hostKey.fingerprint ?? ''">{{ access.hostKey.algorithm }} {{ shortFingerprint(access.hostKey.fingerprint) }}</code>
                <div class="text-caption text-medium-emphasis">{{ t('infra.ssh.hostKey.confirmedBy', { name: access.hostKey.confirmedByName ?? '—', when: access.hostKey.confirmedAt ? relative(access.hostKey.confirmedAt) : '' }) }}</div>
                <div v-if="!access.hostKey.confirmedByManager" class="text-caption text-warning" data-testid="infra-host-key-not-manager">{{ t('infra.ssh.hostKey.notByManager') }}</div>
              </template>
            </div>
            <p v-if="access.hostKey.status === 'changed' && !access.canConfirmKey" class="text-caption text-medium-emphasis">{{ t('infra.ssh.hostKey.changedManagerOnly') }}</p>
            <template v-if="access.canConfirmKey && access.hostKey.scanned.length && (access.hostKey.status !== 'confirmed' || (access.canManage && !access.hostKey.confirmedByManager))">
              <p class="text-caption text-medium-emphasis mb-1">{{ t('infra.ssh.hostKey.compare') }}</p>
              <ul class="plain-list">
                <li v-for="k in access.hostKey.scanned" :key="k.key" class="d-flex align-center flex-wrap ga-2">
                  <code class="fp">{{ k.algorithm }} {{ k.fingerprint }}</code>
                  <v-btn size="x-small" color="primary" variant="tonal" :disabled="busy" data-testid="infra-host-key-confirm" @click="confirmKey({ fingerprint: k.fingerprint })">{{ t('infra.ssh.hostKey.confirm') }}</v-btn>
                </li>
              </ul>
            </template>
            <v-btn v-if="access.canConfirmKey" size="small" variant="text" prepend-icon="mdi-content-paste" class="mt-2 px-0" @click="pasteOpen = true">{{ t('infra.ssh.hostKey.paste') }}</v-btn>
          </div>
        </v-card>
      </div>

      <v-card v-if="watching.length" class="mt-4 pa-3"><InfraServerFactsCard :key="watching.join()" :job-ids="watching" /></v-card>
      <InfraServerSetAside :asset-id="assetId" />

      <v-card class="mt-4">
        <v-tabs v-model="sub" density="compact" color="primary" show-arrows>
          <v-tab value="overview">{{ t('infra.ssh.tabs.overview') }}</v-tab>
          <v-tab value="look" data-testid="infra-look-tab">{{ t('infra.look.tab') }}</v-tab>
          <v-tab value="software">{{ t('infra.ssh.tabs.software') }}</v-tab>
          <v-tab value="services">{{ t('infra.ssh.tabs.services') }}</v-tab>
          <v-tab value="storage">{{ t('infra.ssh.tabs.storage') }}</v-tab>
          <v-tab value="web">{{ t('infra.ssh.tabs.web') }}</v-tab>
          <v-tab value="notes">{{ t('infra.ssh.tabs.notes') }}</v-tab>
          <v-tab value="runs">{{ t('infra.ssh.tabs.runs') }}</v-tab>
        </v-tabs>
        <div class="card-body text-body-2">
          <template v-if="sub === 'overview'">
            <p v-if="!sys" class="text-medium-emphasis mb-0">{{ noFacts }}</p>
            <dl v-else class="facts">
              <dt>{{ t('infra.ssh.facts.os') }}</dt><dd>{{ sys.os.prettyName || '—' }}</dd>
              <dt>{{ t('infra.ssh.facts.kernel') }}</dt><dd>{{ sys.kernel }} ({{ sys.arch }})</dd>
              <dt>{{ t('infra.ssh.facts.hardware') }}</dt><dd>{{ t('infra.ssh.facts.cpuMem', { cpus: sys.cpus ?? '—', mem: sys.memoryMb ? Math.round(sys.memoryMb / 1024) : '—' }) }}<template v-if="sys.virtualization"> · {{ sys.virtualization }}</template></dd>
              <dt>{{ t('infra.ssh.facts.uptime') }}</dt><dd>{{ days(sys.uptimeSeconds) }}</dd>
              <dt>{{ t('infra.ssh.facts.timeSync') }}</dt><dd>{{ sys.timeSynced == null ? '—' : sys.timeSynced ? t('infra.ssh.facts.yes') : t('infra.ssh.facts.no') }}</dd>
              <dt>{{ t('infra.ssh.facts.updates') }}</dt><dd>{{ profile.summary.updates ?? '—' }}<template v-if="profile.summary.securityUpdates"> ({{ t('infra.ssh.facts.security', { n: profile.summary.securityUpdates }) }})</template></dd>
              <dt>{{ t('infra.ssh.facts.reboot') }}</dt><dd>{{ profile.summary.rebootRequired == null ? '—' : profile.summary.rebootRequired ? t('infra.ssh.facts.yes') : t('infra.ssh.facts.no') }}</dd>
              <dt>{{ t('infra.ssh.facts.failedServices') }}</dt><dd>{{ profile.summary.failedServices ?? '—' }}</dd>
              <dt>{{ t('infra.ssh.facts.fullest') }}</dt><dd>{{ profile.summary.fullestMount ? `${profile.summary.fullestMount.target} ${profile.summary.fullestMount.usePercent}%` : '—' }}</dd>
            </dl>
            <p v-if="profile.summary.observedAt" class="text-caption text-medium-emphasis mt-2 mb-0" :title="dateTime(profile.summary.observedAt)">{{ t('infra.ssh.facts.observed', { when: relative(profile.summary.observedAt) }) }}</p>
          </template>

          <InfraServerLookPanel v-else-if="sub === 'look'" :asset-id="assetId" />

          <template v-else-if="sub === 'software'">
            <p v-if="!pkg" class="text-medium-emphasis mb-0">{{ noFacts }}</p>
            <template v-else>
              <p>{{ t('infra.ssh.facts.updatesLine', { n: pkg.upgradable, s: pkg.security }) }}<template v-if="pkg.lastAptAt"> · {{ t('infra.ssh.facts.lastApt', { when: pkg.lastAptAt }) }}</template></p>
              <v-table v-if="pkg.list.length" density="compact">
                <thead><tr><th>{{ t('infra.ssh.facts.package') }}</th><th>{{ t('infra.ssh.facts.from') }}</th><th>{{ t('infra.ssh.facts.to') }}</th></tr></thead>
                <tbody>
                  <tr v-for="p in pkg.list" :key="p.name"><td>{{ p.name }} <v-chip v-if="p.security" size="x-small" color="error" variant="tonal">{{ t('infra.ssh.facts.securityChip') }}</v-chip></td><td>{{ p.from }}</td><td>{{ p.to }}</td></tr>
                </tbody>
              </v-table>
              <p v-if="pkg.held.length" class="mt-2 mb-0">{{ t('infra.ssh.facts.held') }}: {{ pkg.held.join(', ') }}</p>
              <p v-if="pkg.rebootRequired" class="mt-2 mb-0 text-warning">{{ t('infra.ssh.facts.rebootFor', { pkgs: pkg.rebootPackages.join(', ') || '—' }) }}</p>
            </template>
          </template>

          <template v-else-if="sub === 'services'">
            <p v-if="!svc && !ctr" class="text-medium-emphasis mb-0">{{ noFacts }}</p>
            <template v-if="svc">
              <p>{{ t('infra.ssh.facts.servicesLine', { running: svc.running, enabled: svc.enabled }) }}</p>
              <p v-if="svc.failed.length" class="text-error">{{ t('infra.ssh.facts.failed') }}: {{ svc.failed.join(', ') }}</p>
              <p v-if="svc.listening.length" class="mb-1">{{ t('infra.ssh.facts.listening') }}: <code v-for="l in svc.listening" :key="`${l.proto}${l.address}${l.port}`" class="mr-2">{{ l.port }}/{{ l.proto }}<template v-if="l.process"> {{ l.process }}</template></code></p>
            </template>
            <template v-if="ctr">
              <h3 class="text-subtitle-2 mt-3">{{ t('infra.ssh.facts.containers') }} <span v-if="ctr.docker" class="text-medium-emphasis">(Docker {{ ctr.docker }})</span></h3>
              <div v-for="c in ctr.compose" :key="c.project" class="mb-2">
                <strong>{{ c.project }}</strong> <code v-if="c.configFiles" class="text-caption">{{ c.configFiles }}</code>
                <ul class="plain-list"><li v-for="s in c.services" :key="s.service">{{ s.service }} · {{ s.image }} · {{ s.state }}<template v-if="s.health"> ({{ s.health }})</template></li></ul>
              </div>
              <ul v-if="ctr.other.length" class="plain-list"><li v-for="o in ctr.other" :key="o.name">{{ o.name }} · {{ o.image }} · {{ o.state }}</li></ul>
            </template>
          </template>

          <template v-else-if="sub === 'storage'">
            <p v-if="!sto" class="text-medium-emphasis mb-0">{{ noFacts }}</p>
            <v-table v-else density="compact">
              <thead><tr><th>{{ t('infra.ssh.facts.mount') }}</th><th>{{ t('infra.ssh.facts.fstype') }}</th><th>{{ t('infra.ssh.facts.size') }}</th><th>{{ t('infra.ssh.facts.used') }}</th></tr></thead>
              <tbody>
                <tr v-for="f in sto.filesystems" :key="f.target"><td>{{ f.target }}</td><td>{{ f.fstype }}</td><td>{{ Math.round(f.sizeMb / 1024) }} GB</td><td :class="{ 'text-error': f.usePercent >= 90 }">{{ f.usePercent }}%</td></tr>
              </tbody>
            </v-table>
            <p v-if="observedAt('storage')" class="text-caption text-medium-emphasis mt-2 mb-4">{{ t('infra.ssh.facts.observed', { when: relative(observedAt('storage')!) }) }}</p>
            <InfraServerDiskUse :facts="disk" :observed-at="observedAt('disk')" :can-run="!!access?.ready && !!access.canOperate" :busy="busy" :job-ids="diskJobs" :refused="diskError" @run="diskRun" />
          </template>

          <template v-else-if="sub === 'web'">
            <p v-if="!web || !web.server" class="text-medium-emphasis mb-0">{{ t('infra.ssh.facts.noWeb') }}</p>
            <template v-else>
              <p>{{ web.server }} {{ web.version }} · {{ t(`infra.ssh.facts.configTest.${web.configTest}`) }}<template v-if="web.hiddenLines"> · {{ t('infra.ssh.facts.hiddenLines', { n: web.hiddenLines }) }}</template></p>
              <ul class="plain-list"><li v-for="(s, i) in web.sites" :key="i">{{ s.serverNames.join(' ') || '_' }} · {{ s.listen.join(', ') }}<v-icon v-if="s.tls" icon="mdi-lock-outline" size="14" class="ml-1" aria-hidden="true" /></li></ul>
              <dl v-if="Object.keys(web.settings).length" class="facts mt-2"><template v-for="(v, k) in web.settings" :key="k"><dt><code>{{ k }}</code></dt><dd>{{ v.join(' | ') }}</dd></template></dl>
            </template>
          </template>

          <template v-else-if="sub === 'notes'">
            <ul v-if="profile.notes.length" class="plain-list mb-3" data-testid="infra-notes">
              <li v-for="n in profile.notes" :key="n.id" class="d-flex align-start ga-2">
                <div class="flex-grow-1">
                  <div class="note-text">{{ n.text }}</div>
                  <div class="text-caption text-medium-emphasis">
                    <v-chip v-if="n.status === 'draft'" size="x-small" color="warning" variant="tonal" class="mr-1">{{ t('infra.ssh.notes.draft') }}</v-chip>
                    {{ n.byAi ? t('infra.ssh.notes.byAi') : n.createdByName }} · {{ relative(n.createdAt) }}<template v-if="n.source"> · {{ n.source }}</template>
                  </div>
                </div>
                <v-btn v-if="n.status === 'draft'" size="x-small" variant="tonal" color="primary" :disabled="busy" @click="keepNote(n.id)">{{ t('infra.ssh.notes.keep') }}</v-btn>
                <v-btn size="x-small" variant="text" color="error" :disabled="busy" @click="dropNote(n.id)">{{ t('infra.ssh.notes.drop') }}</v-btn>
              </li>
            </ul>
            <p v-else class="text-medium-emphasis">{{ t('infra.ssh.notes.none') }}</p>
            <div class="d-flex ga-2 align-start">
              <v-textarea v-model="noteText" :label="t('infra.ssh.notes.add')" rows="2" auto-grow maxlength="1000" hide-details class="flex-grow-1" />
              <v-btn color="primary" :disabled="busy || !noteText.trim()" @click="addNote">{{ t('common.save') }}</v-btn>
            </div>
          </template>

          <template v-else-if="sub === 'runs'">
            <div class="text-subtitle-2 mb-1">{{ t('infra.ops.host.plans') }}</div>
            <p v-if="plans && !plans.length" class="text-medium-emphasis">{{ t('infra.ops.host.noPlans') }}</p>
            <ul v-else-if="plans" class="plain-list mb-3" data-testid="infra-host-plans">
              <li v-for="pl in plans" :key="pl.id"><InfraServerPlanRow :plan="pl" :asset-id="assetId" /></li>
            </ul>
            <div class="text-subtitle-2 mb-1">{{ t('infra.ops.host.readRuns') }}</div>
            <p v-if="!profile.runs.length" class="text-medium-emphasis mb-0">{{ t('infra.ssh.runs.none') }}</p>
            <ul v-else class="plain-list">
              <li v-for="r in profile.runs" :key="r.id">
                <span class="text-caption text-medium-emphasis tabular-nums" :title="dateTime(r.createdAt)">{{ relative(r.createdAt) }}</span>
                · {{ t(`infra.ssh.jobKind.${r.kind}`) }} · {{ r.requestedByName ?? t('infra.actor.system') }}
                <v-chip v-for="h in r.hosts.filter((x) => x.assetId === assetId)" :key="h.assetId" size="x-small" :color="outcomeColor(h.outcome)" variant="tonal" class="ml-1">{{ h.outcome ? t(`infra.ssh.outcome.${h.outcome}`) : t(`infra.ssh.jobStatus.${r.status}`) }}</v-chip>
              </li>
            </ul>
          </template>
          <p v-if="['software', 'services', 'web'].includes(sub)" class="text-caption text-medium-emphasis mt-2 mb-0">
            <template v-if="observedAt(sub === 'software' ? 'packages' : sub === 'services' ? 'services' : sub)">{{ t('infra.ssh.facts.observed', { when: relative(observedAt(sub === 'software' ? 'packages' : sub === 'services' ? 'services' : sub)!) }) }}</template>
          </p>
        </div>
      </v-card>
    </template>

    <AppDialog v-model="accessOpen" :title="t('infra.ssh.access.title')" size="form" :busy="busy" data-testid="infra-ssh-dialog">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis">{{ t('infra.ssh.access.intro', { name: assetName }) }}</p>
      <v-select v-model="form.siteId" :items="siteItems" :label="t('infra.ssh.access.site')" :hint="siteItems.length ? '' : t('infra.ssh.access.noSite')" persistent-hint />
      <div class="d-flex ga-2">
        <v-text-field v-model="form.address" :label="t('infra.ssh.access.address')" spellcheck="false" autocapitalize="off" class="flex-grow-1" />
        <v-text-field v-model.number="form.port" type="number" min="1" max="65535" :label="t('infra.ssh.access.port')" class="port" />
      </div>
      <template v-if="manager">
        <v-autocomplete v-model="form.credentialId" :items="credentialItems" :label="t('infra.ssh.access.credential')" :hint="t('infra.ssh.access.credentialHint')" persistent-hint clearable class="mb-2" />
        <v-text-field v-model="form.tags" :label="t('infra.ssh.access.tags')" :hint="t('infra.ssh.access.tagsHint')" persistent-hint spellcheck="false" autocapitalize="off" />
      </template>
      <p v-else class="text-caption text-medium-emphasis mb-0" data-testid="infra-ssh-credential-manager-only">{{ t('infra.ssh.access.credentialManagerOnly') }}</p>
      <p v-if="dropsCredential" class="text-caption text-error mt-3 mb-0" data-testid="infra-ssh-drops-credential">{{ t('infra.ssh.access.dropsCredential') }}</p>
      <p v-if="access" class="text-caption text-warning mt-3 mb-0">{{ t('infra.ssh.access.unpinWarning') }}</p>
      <template #start><MissingFields id="infra-ssh-missing" :items="accessMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="accessOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="accessMissing.length ? 'infra-ssh-missing' : undefined" :disabled="!!accessMissing.length" :loading="busy" data-testid="infra-ssh-save" @click="saveAccess">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="pasteOpen" :title="t('infra.ssh.hostKey.paste')" size="form" :busy="busy">
      <p class="text-body-2 text-medium-emphasis">{{ t('infra.ssh.hostKey.pasteHint') }}</p>
      <v-textarea v-model="knownHostsLine" rows="3" auto-grow spellcheck="false" :label="t('infra.ssh.hostKey.line')" />
      <template #start><MissingFields id="infra-host-key-missing" :items="pasteMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="pasteOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="pasteMissing.length ? 'infra-host-key-missing' : undefined" :disabled="!!pasteMissing.length" data-testid="infra-host-key-save" :loading="busy" @click="confirmKey({ knownHostsLine: knownHostsLine.trim() })">{{ t('infra.ssh.hostKey.confirm') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog v-model="removeOpen" :title="t('infra.ssh.access.removeTitle', { name: assetName })" :text="t('infra.ssh.access.removeText')" :confirm-label="t('infra.ssh.access.remove')" destructive :busy="busy" @confirm="removeAccess" />
  </div>
</template>

<style scoped>
.server-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 959px) { .server-grid { grid-template-columns: minmax(0, 1fr); } }
.facts { display: grid; grid-template-columns: minmax(100px, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
.facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.plain-list { list-style: none; margin: 0; padding: 0; }
.plain-list li + li { margin-top: 6px; }
.fp { overflow-wrap: anywhere; }
.note-text { white-space: pre-wrap; }
.port { max-width: 120px; }
</style>
