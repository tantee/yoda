<script setup lang="ts">
import {
  AssetCriticality,
  AssetEnvironment,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_TTL_MINUTES,
  OPS_USER,
  type AddServerKey,
  type AddServerProgress,
  type AddServerStarted,
  type InfraSite,
  type InfraSshMe,
  type Project,
  type SealKey,
  type SshHost,
  type SshJobView,
  type WizardSudoMode,
} from '@yoda/shared'
import { SealKeyMismatch, bootstrapSeals, checkSealKeys, rememberRunnerKeys, rememberSiteKey, siteKeyChange, runnerKeyChanges, shortFingerprint } from '~/utils/infraSsh'

/**
 * Servers → Add server (1.115.0, design 2026-12-21 §4.4, E6–E9). Admins and infra operators only.
 *
 * 1. Where: site, address and port, the owning project, production or not, patient data.
 * 2. The host key a runner read: shown in full; the person clicks Trust. On production and patient-data hosts the
 *    "I compared it" tick is required (and recorded). A key pinned before is shown with who pinned it, and confirmed
 *    here too (review of #233, L1).
 * 3. Either an existing account's password, sealed here to the site's runners for this one host and its trusted key,
 *    used once and never stored; or a snippet the person runs as root on the server themselves.
 * 4. The runner makes `yoda-ops` (sudo none or full) and the first fact run follows.
 *
 * The site key is fetched before sealing: its fingerprint, the sudo mode and the `from=` list go inside the seal, so the
 * runner refuses a job core changed (review of #233, M2). A server with another login keeps it unless "Replace" is
 * ticked (M4).
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.addServer.title' }] })
const { t, te } = useI18n()
const api = useApi()

const access = ref<InfraSshMe | null>(null)
const sites = ref<InfraSite[]>([])
const sitesLoaded = ref(false)
const projects = ref<Project[]>([])
const step = ref<1 | 2 | 3 | 4>(1)
const busy = ref(false)
const error = ref('')

// --- 1. where ------------------------------------------------------------------------------------------------------
const form = reactive({ siteId: null as string | null, address: '', port: 22, name: '', projectId: null as string | null, environment: 'prod' as AssetEnvironment, criticality: 'normal' as AssetCriticality, holdsPatientData: false, noAi: false })
const started = ref<AddServerStarted | null>(null)
const site = computed(() => sites.value.find((s) => s.id === form.siteId) ?? null)
const siteItems = computed(() => sites.value.map((s) => ({ value: s.id, title: s.name })))
const projectItems = computed(() => projects.value.map((p) => ({ value: p.id, title: p.name })))
const envItems = computed(() => AssetEnvironment.options.map((v) => ({ value: v, title: t(`infra.env.${v}`) })))
const critItems = computed(() => AssetCriticality.options.map((v) => ({ value: v, title: t(`infra.addServer.criticality.${v}`) })))
/** A field the step cannot go on without says so in its label, like the other forms (1.117.39). */
const required = (label: string) => t('infra.addServer.required', { label })
const addressOk = computed(() => /^[A-Za-z0-9.:-]{1,253}$/.test(form.address.trim()))
const portOk = computed(() => Number.isInteger(form.port) && form.port >= 1 && form.port <= 65535)
/** What still keeps ต่อไป (Next) disabled, named beside it. */
const startMissing = computed(() => [
  ...(form.siteId ? [] : [t('infra.vault.site')]),
  ...(site.value && !site.value.fromAddresses.length ? [t('infra.addServer.missingFrom')] : []),
  ...(addressOk.value ? [] : [t('infra.addServer.address')]),
  ...(portOk.value ? [] : [t('infra.addServer.port')]),
  ...(form.projectId ? [] : [t('infra.addServer.project')]),
])
const canStart = computed(() => !startMissing.value.length)

onMounted(async () => {
  access.value = await api<InfraSshMe>('/infra/ssh/me').catch(() => null)
  if (!access.value?.canManage) return
  const [s, p] = await Promise.all([api<InfraSite[]>('/infra/sites').catch(() => []), api<Project[]>('/projects').catch(() => [])])
  sites.value = s
  sitesLoaded.value = true
  projects.value = p.filter((x) => x.status === 'active')
  if (s.length === 1) form.siteId = s[0]!.id
})

async function start() {
  await run(async () => {
    started.value = await api<AddServerStarted>('/infra/add-server/start', {
      method: 'POST',
      body: { siteId: form.siteId, address: form.address.trim(), port: form.port, ...(form.name.trim() ? { name: form.name.trim() } : {}), projectId: form.projectId, environment: form.environment, criticality: form.criticality, holdsPatientData: form.holdsPatientData, noAi: form.noAi },
    })
    step.value = 2
    await loadHost()
  })
}

// --- 2. the host key -----------------------------------------------------------------------------------------------
const host = ref<SshHost | null>(null)
const scanJob = ref<SshJobView | null>(null)
const compared = ref(false)
const chosenFp = ref<string | null>(null)
const pinned = computed(() => host.value?.hostKey.status === 'confirmed' && host.value.hostKey.confirmedByManager)
async function loadHost() {
  if (!started.value) return
  host.value = (await api<{ access: SshHost | null }>(`/infra/assets/${started.value.assetId}/ssh`)).access
  if (!chosenFp.value && host.value?.hostKey.scanned.length) chosenFp.value = host.value.hostKey.scanned[0]!.fingerprint
  scanJob.value = started.value.scanJobId ? await api<SshJobView>(`/infra/ssh-jobs/${started.value.scanJobId}`).catch(() => null) : null
}
const pinnedBy = computed(() => {
  const k = host.value?.hostKey
  if (!k?.confirmedAt) return null
  return { who: k.confirmedByName ?? '?', when: new Date(k.confirmedAt).toLocaleString() }
})
async function rescan() {
  await run(async () => {
    const { jobId } = await api<{ jobId: string }>(`/infra/assets/${started.value!.assetId}/host-key/scan`, { method: 'POST' })
    started.value = { ...started.value!, scanJobId: jobId }
    chosenFp.value = null
    await loadHost()
  })
}
async function trust() {
  await run(async () => {
    const fingerprint = pinned.value ? host.value!.hostKey.fingerprint : chosenFp.value
    await api(`/infra/add-server/${started.value!.assetId}/trust`, { method: 'POST', body: { fingerprint, compared: compared.value } })
    await loadHost()
    step.value = 3
  })
}

// --- 3. the login --------------------------------------------------------------------------------------------------
const way = ref<'password' | 'snippet'>('password')
const sudoMode = ref<WizardSudoMode>('full')
const loginUser = ref('')
const password = ref('')
const otherSudo = ref(false)
const sudoPassword = ref('')
const keys = ref<SealKey[]>([])
const keyMismatch = ref<string | null>(null)
const keyChanges = ref<{ known: boolean; changed: SealKey[] }>({ known: false, changed: [] })
const keysAck = ref(false)
// Re-review of #233, R2: the site key and from= come from core; this browser asks to compare them when they are new
// to it or changed (the runner that made the key logs its fingerprint).
const siteKeyAck = ref(false)
const siteKeyState = computed(() => (key.value?.fingerprint && form.siteId ? siteKeyChange(form.siteId, sudoMode.value, { fingerprint: key.value.fingerprint, from: key.value.fromAddresses }) : 'new'))
const key = ref<AddServerKey | null>(null)
const copied = ref(false)
const replace = ref(false)
watch(step, async (s) => {
  if (s !== 3 || !form.siteId) return
  keys.value = await api<SealKey[]>(`/infra/sites/${form.siteId}/seal-keys`).catch(() => [])
  keyMismatch.value = null
  try {
    await checkSealKeys(keys.value)
  } catch (e) {
    keyMismatch.value = e instanceof SealKeyMismatch ? e.runnerName : '?'
  }
  keyChanges.value = runnerKeyChanges(form.siteId, keys.value)
  if (!key.value) void loadKey()
})
const keyReady = computed(() => key.value?.status === 'active' && !!key.value.fingerprint)
/** The server's current login, when it is another one than the site key this would attach (review of #233, M4). */
const otherLogin = computed(() => (started.value?.credential && started.value.credential.id !== key.value?.credentialId ? started.value.credential : null))
/** Re-check of #233, N-B: never yoda-ops itself (the run would end its own login). */
const loginIsOps = computed(() => loginUser.value.trim() === OPS_USER)
const loginUserOk = computed(() => /^[a-z_][a-z0-9_.-]{0,31}$/i.test(loginUser.value.trim()) && !loginIsOps.value)
/** What still keeps the create button disabled, in the order of the form. A pending key and a runner problem have their own message above. */
const bootstrapMissing = computed(() => [
  ...(otherLogin.value && !replace.value ? [t('infra.addServer.missingReplace')] : []),
  ...(keyReady.value && siteKeyState.value !== 'same' && !siteKeyAck.value ? [t('infra.addServer.missingSiteKeyAck')] : []),
  ...(loginUserOk.value ? [] : [t('infra.addServer.loginUser')]),
  ...(password.value ? [] : [t('infra.addServer.password')]),
  ...(otherSudo.value && !sudoPassword.value ? [t('infra.vault.import.sudoPassword')] : []),
  ...(keyChanges.value.changed.length && !keysAck.value ? [t('infra.addServer.missingRunnerKeysAck')] : []),
])
const canBootstrap = computed(() => keyReady.value && !!keys.value.length && !keyMismatch.value && !bootstrapMissing.value.length)
async function bootstrap() {
  if (!canBootstrap.value || !host.value?.hostKey.fingerprint || !key.value?.fingerprint) return
  await run(async () => {
    const decision = { sudoMode: sudoMode.value, siteKey: key.value!.fingerprint!, from: key.value!.fromAddresses }
    const bootstrapId = crypto.randomUUID()
    const target = { address: host.value!.address, port: host.value!.port, user: loginUser.value.trim(), hostKey: host.value!.hostKey.fingerprint! }
    const expiresAt = new Date(Date.now() + BOOTSTRAP_TTL_MINUTES * 60_000).toISOString()
    const seals = await bootstrapSeals(keys.value, bootstrapId, 'password', password.value, target, expiresAt, decision)
    const sudoSeals = otherSudo.value ? await bootstrapSeals(keys.value, bootstrapId, 'sudo', sudoPassword.value, target, expiresAt, decision) : []
    // Only the sealed copies leave this page; the fields are cleared at once.
    password.value = ''
    sudoPassword.value = ''
    await api(`/infra/add-server/${started.value!.assetId}/bootstrap`, { method: 'POST', body: { bootstrapId, loginUser: target.user, sudoMode: sudoMode.value, seals, sudoSeals, replace: replace.value } })
    rememberRunnerKeys(form.siteId!, keys.value)
    rememberSiteKey(form.siteId!, decision.sudoMode, { fingerprint: decision.siteKey, from: decision.from })
    step.value = 4
  })
}
async function loadKey() {
  await run(async () => {
    key.value = await api<AddServerKey>(`/infra/add-server/${started.value!.assetId}/key`, { method: 'POST', body: { sudoMode: sudoMode.value } })
  })
}
watch([way, sudoMode], () => {
  key.value = null
  siteKeyAck.value = false
  if (step.value === 3) void loadKey()
})
async function copySnippet() {
  if (!key.value?.snippet) return
  await navigator.clipboard.writeText(key.value.snippet)
  copied.value = true
  setTimeout(() => (copied.value = false), 2000)
}
async function check() {
  await run(async () => {
    await api(`/infra/add-server/${started.value!.assetId}/check`, { method: 'POST', body: { sudoMode: sudoMode.value, replace: replace.value } })
    step.value = 4
  })
}

// --- 4. progress ---------------------------------------------------------------------------------------------------
const progress = ref<AddServerProgress | null>(null)
const facts = ref<SshJobView | null>(null)
async function loadProgress() {
  if (!started.value) return
  progress.value = await api<AddServerProgress>(`/infra/add-server/${started.value.assetId}/progress`).catch(() => progress.value)
  facts.value = progress.value?.factsJobId ? await api<SshJobView>(`/infra/ssh-jobs/${progress.value.factsJobId}`).catch(() => facts.value) : null
}
/** The script's own refusal, when it has a message of its own (`script:exists`: remove or rename the account first). */
const scriptCode = computed(() => {
  const code = /^script:([a-z_]+)$/.exec(progress.value?.bootstrap?.step ?? '')?.[1]
  return code && te(`infra.addServer.scriptCode.${code}`) ? t(`infra.addServer.scriptCode.${code}`) : null
})
const finished = computed(() => {
  const b = progress.value?.bootstrap
  if (b && (b.status === 'failed' || b.status === 'cancelled')) return true
  // Made but not used: the server's login changed while it waited (re-review R4).
  if (b?.status === 'done' && b.attached === false) return true
  return !!facts.value && (facts.value.status === 'done' || facts.value.status === 'failed' || facts.value.status === 'cancelled')
})

// One poll for whichever step waits on a runner.
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(() => {
    if (busy.value) return
    if (step.value === 2 && !pinned.value) void loadHost().catch(() => undefined)
    else if (step.value === 3 && key.value?.status === 'pending') void loadKey()
    else if (step.value === 4 && !finished.value) void loadProgress()
  }, 3000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
  password.value = ''
  sudoPassword.value = ''
})
watch(step, (s) => {
  if (s === 4) void loadProgress()
})

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    if (e instanceof SealKeyMismatch) {
      error.value = t('infra.vault.import.keyMismatch', { name: e.runnerName })
      return
    }
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`infra.addServer.reason.${reason}`, t(`infra.vault.reason.${reason}`, t(`infra.ssh.reason.${reason}`, t(errorKey(e))))) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('infra.addServer.title')">
      <template #meta>{{ t('infra.addServer.intro') }}</template>
    </PageHeader>

    <SkeletonList v-if="!access" :rows="3" />
    <EmptyState v-else-if="!access.canManage" icon="mdi-lock-outline" :title="t('infra.addServer.noAccess')" :text="t('infra.addServer.noAccessHint')" data-testid="add-server-no-access" />
    <div v-else class="wizard">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="add-server-error">{{ error }}</v-alert>
      <ol class="steps mb-4">
        <li v-for="n in 4" :key="n" :class="{ 'step-current': step === n, 'step-done': step > n }">{{ t(`infra.addServer.step.${n}`) }}</li>
      </ol>

      <!-- 1. where -->
      <v-card v-if="step === 1" class="pa-4 field-stack" data-testid="add-server-where">
        <v-select v-model="form.siteId" :items="siteItems" :label="required(t('infra.vault.site'))" :hint="sitesLoaded && !sites.length ? t('infra.ssh.access.noSite') : ''" persistent-hint data-testid="add-server-site" />
        <v-alert v-if="site && !site.fromAddresses.length" type="warning" variant="tonal" density="compact" class="mb-4">{{ t('infra.addServer.noFrom') }}</v-alert>
        <div class="row">
          <v-text-field v-model="form.address" :label="required(t('infra.addServer.address'))" :hint="t('infra.addServer.addressHint')" persistent-hint :error-messages="form.address.trim() && !addressOk ? [t('infra.addServer.addressBad')] : []" spellcheck="false" autocapitalize="off" data-testid="add-server-address" />
          <v-text-field v-model.number="form.port" type="number" :label="required(t('infra.addServer.port'))" :error-messages="portOk ? [] : [t('infra.addServer.portBad')]" class="port" />
        </div>
        <v-text-field v-model="form.name" :label="t('infra.addServer.name')" :hint="t('infra.addServer.nameHint')" persistent-hint maxlength="120" />
        <v-select v-model="form.projectId" :items="projectItems" :label="required(t('infra.addServer.project'))" :hint="t('infra.addServer.projectHint')" persistent-hint data-testid="add-server-project" />
        <div class="row2">
          <v-select v-model="form.environment" :items="envItems" :label="t('infra.field.environment')" />
          <v-select v-model="form.criticality" :items="critItems" :label="t('infra.addServer.criticalityLabel')" />
        </div>
        <v-checkbox v-model="form.holdsPatientData" :label="t('infra.addServer.patientData')" density="compact" hide-details />
        <v-checkbox v-model="form.noAi" :label="t('infra.addServer.noAi')" density="compact" hide-details />
        <div class="next-row mt-4">
          <p v-if="startMissing.length" id="add-server-missing" class="next-row__why" data-testid="add-server-missing">{{ t('infra.addServer.missing', { items: startMissing.join(', ') }) }}</p>
          <v-btn color="primary" :aria-describedby="startMissing.length ? 'add-server-missing' : undefined" :disabled="!canStart" :loading="busy" data-testid="add-server-start" @click="start">{{ t('infra.addServer.next') }}</v-btn>
        </div>
      </v-card>

      <!-- 2. the host key -->
      <v-card v-else-if="step === 2" class="pa-4" data-testid="add-server-trust">
        <v-alert v-if="started && !started.created" type="info" variant="tonal" density="compact" class="mb-4" data-testid="add-server-existing">
          {{ t('infra.addServer.existing', { name: started.stored.name, env: t(`infra.env.${started.stored.environment}`), pd: started.stored.holdsPatientData ? t('infra.addServer.existingPatientData') : '' }) }}
        </v-alert>
        <template v-if="pinned">
          <p class="mb-2">{{ pinnedBy ? t('infra.addServer.pinnedIntro', pinnedBy) : t('infra.addServer.pinnedIntroUnknown') }}</p>
          <p class="mb-2"><code class="fp" data-testid="add-server-pinned-fp">{{ host?.hostKey.algorithm }} {{ host?.hostKey.fingerprint }}</code></p>
          <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.compareHow') }}</p>
          <pre class="cmd mb-2">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</pre>
          <v-checkbox v-model="compared" density="compact" hide-details :label="t(started?.compareRequired ? 'infra.addServer.comparedRequired' : 'infra.addServer.compared')" data-testid="add-server-compared" />
          <div class="d-flex justify-end mt-4">
            <v-btn color="primary" :disabled="started?.compareRequired && !compared" :loading="busy" data-testid="add-server-trust-btn" @click="trust">{{ t('infra.addServer.confirmPinned') }}</v-btn>
          </div>
        </template>
        <template v-else-if="!host?.hostKey.scanned.length">
          <p v-if="scanJob?.status === 'failed'" class="text-error mb-2">{{ t('infra.addServer.scanFailed') }}</p>
          <p v-else class="text-medium-emphasis mb-2"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.scanning') }}</p>
          <v-btn v-if="scanJob?.status === 'failed'" variant="tonal" :loading="busy" @click="rescan">{{ t('infra.ssh.hostKey.scan') }}</v-btn>
        </template>
        <template v-else>
          <p class="mb-2">{{ t('infra.addServer.trustIntro') }}</p>
          <v-radio-group v-model="chosenFp" hide-details class="mb-2">
            <v-radio v-for="k in host.hostKey.scanned" :key="k.fingerprint" :value="k.fingerprint">
              <template #label><code class="fp">{{ k.algorithm }} {{ k.fingerprint }}</code></template>
            </v-radio>
          </v-radio-group>
          <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.compareHow') }}</p>
          <pre class="cmd mb-2">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</pre>
          <v-checkbox v-model="compared" density="compact" hide-details :label="t(started?.compareRequired ? 'infra.addServer.comparedRequired' : 'infra.addServer.compared')" data-testid="add-server-compared" />
          <div class="d-flex justify-end mt-4 ga-2">
            <v-btn variant="text" :disabled="busy" @click="rescan">{{ t('infra.addServer.readAgain') }}</v-btn>
            <v-btn color="primary" :disabled="!chosenFp || (started?.compareRequired && !compared)" :loading="busy" data-testid="add-server-trust-btn" @click="trust">{{ t('infra.addServer.trust') }}</v-btn>
          </div>
        </template>
      </v-card>

      <!-- 3. the login -->
      <v-card v-else-if="step === 3" class="pa-4 field-stack" data-testid="add-server-login">
        <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.trusted', { fp: host?.hostKey.fingerprint ?? '' }) }}</p>
        <v-select v-model="sudoMode" :items="(['full', 'none'] as const).map((v) => ({ value: v, title: t(`infra.addServer.sudo.${v}`) }))" :label="t('infra.addServer.sudoLabel')" :hint="t(`infra.addServer.sudoHint.${sudoMode}`)" persistent-hint class="mb-2" />
        <v-checkbox v-if="otherLogin" v-model="replace" density="compact" hide-details :label="t('infra.addServer.replace', { name: otherLogin.name })" class="mb-2" data-testid="add-server-replace" />
        <v-radio-group v-model="way" inline hide-details class="mb-2">
          <v-radio value="password" :label="t('infra.addServer.wayPassword')" />
          <v-radio value="snippet" :label="t('infra.addServer.waySnippet')" data-testid="add-server-way-snippet" />
        </v-radio-group>

        <template v-if="way === 'password'">
          <v-alert type="info" variant="tonal" density="compact" class="mb-4">{{ t('infra.addServer.passwordNote', { min: BOOTSTRAP_TTL_MINUTES }) }}</v-alert>
          <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.existsNote') }}</p>
          <p v-if="!keyReady" class="text-medium-emphasis mb-2"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.keyPending') }}</p>
          <template v-else>
            <p class="text-caption text-medium-emphasis mb-1">{{ t('infra.addServer.siteKey') }}</p>
            <p class="mb-1"><code class="fp" data-testid="add-server-site-key">{{ key?.fingerprint }}</code></p>
            <p class="text-caption mb-2" data-testid="add-server-from">{{ t('infra.addServer.fromList', { from: key?.fromAddresses.join(', ') }) }}</p>
            <v-checkbox
              v-if="siteKeyState !== 'same'"
              v-model="siteKeyAck"
              density="compact"
              hide-details
              class="mb-2"
              :label="t(siteKeyState === 'changed' ? 'infra.addServer.siteKeyChanged' : 'infra.addServer.siteKeyNew')"
              data-testid="add-server-site-key-ack"
            />
          </template>
          <v-text-field v-model="loginUser" :label="required(t('infra.addServer.loginUser'))" :hint="t('infra.addServer.loginUserHint')" persistent-hint :error-messages="loginIsOps ? [t('infra.addServer.loginIsOps')] : []" spellcheck="false" autocapitalize="off" class="mb-2" data-testid="add-server-login-user" />
          <v-text-field v-model="password" type="password" autocomplete="new-password" :label="required(t('infra.addServer.password'))" data-testid="add-server-password" />
          <v-checkbox v-model="otherSudo" density="compact" hide-details :label="t('infra.addServer.otherSudo')" />
          <v-text-field v-if="otherSudo" v-model="sudoPassword" type="password" autocomplete="new-password" :label="required(t('infra.vault.import.sudoPassword'))" />
          <v-alert v-if="!keys.length" type="warning" variant="tonal" density="compact" class="my-2">{{ t('infra.vault.import.noKeys') }}</v-alert>
          <template v-else>
            <v-alert v-if="keyMismatch" type="error" variant="tonal" density="compact" class="mb-2">{{ t('infra.vault.import.keyMismatch', { name: keyMismatch }) }}</v-alert>
            <p class="text-caption text-medium-emphasis mt-2 mb-1">{{ t('infra.vault.import.sealToKeys') }}</p>
            <ul class="text-caption mb-2 seal-keys">
              <li v-for="k in keys" :key="k.runnerId">{{ k.runnerName }} · <code>{{ k.fingerprint }}</code></li>
            </ul>
            <v-checkbox
              v-if="keyChanges.changed.length"
              v-model="keysAck"
              density="compact"
              hide-details
              :label="t(keyChanges.known ? 'infra.vault.import.keysAck' : 'infra.vault.import.firstSealAck', { fps: keyChanges.changed.map((k) => shortFingerprint(k.fingerprint)).join(', ') })"
              data-testid="add-server-keys-ack"
            />
          </template>
          <v-expansion-panels variant="accordion" class="mt-2">
            <v-expansion-panel :title="t('infra.addServer.showScript')">
              <v-expansion-panel-text><pre class="cmd snippet" data-testid="add-server-script">{{ BOOTSTRAP_SCRIPT }}</pre></v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
          <div class="next-row mt-4">
            <p v-if="bootstrapMissing.length" id="add-server-login-missing" class="next-row__why" data-testid="add-server-login-missing">{{ t('infra.addServer.missing', { items: bootstrapMissing.join(', ') }) }}</p>
            <v-btn color="primary" :aria-describedby="bootstrapMissing.length ? 'add-server-login-missing' : undefined" :disabled="!canBootstrap" :loading="busy" data-testid="add-server-bootstrap" @click="bootstrap">{{ t('infra.addServer.create') }}</v-btn>
          </div>
        </template>

        <template v-else>
          <p v-if="!key || key.status === 'pending'" class="text-medium-emphasis"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.keyPending') }}</p>
          <template v-else>
            <p class="mb-2">{{ t('infra.addServer.snippetIntro') }}</p>
            <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.existsNote') }}</p>
            <pre class="cmd snippet" data-testid="add-server-snippet">{{ key.snippet }}</pre>
            <v-btn size="small" variant="tonal" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" class="mt-2" @click="copySnippet">{{ t('infra.vault.copy') }}</v-btn>
            <p class="text-caption text-medium-emphasis mt-4 mb-1">{{ t('infra.addServer.keyLine') }}</p>
            <pre class="cmd">{{ key.authorizedKeysLine }}</pre>
            <div class="d-flex justify-end mt-4">
              <v-btn color="primary" :disabled="!!otherLogin && !replace" :loading="busy" data-testid="add-server-check" @click="check">{{ t('infra.addServer.check') }}</v-btn>
            </div>
          </template>
        </template>
      </v-card>

      <!-- 4. progress -->
      <v-card v-else class="pa-4" data-testid="add-server-progress">
        <div v-if="progress?.bootstrap" class="mb-2">
          {{ t('infra.addServer.bootstrapStatus') }}:
          <v-chip size="small" variant="tonal" :color="progress.bootstrap.status === 'done' ? 'success' : progress.bootstrap.status === 'failed' || progress.bootstrap.status === 'cancelled' ? 'error' : undefined">{{ t(`infra.ssh.jobStatus.${progress.bootstrap.status}`) }}</v-chip>
          <p v-if="progress.bootstrap.outcome && progress.bootstrap.outcome !== 'ok'" class="text-error mt-2" data-testid="add-server-outcome">{{ t(`infra.addServer.outcome.${progress.bootstrap.outcome}`, progress.bootstrap.outcome) }}</p>
          <v-alert v-if="progress.bootstrap.status === 'done' && progress.bootstrap.attached === false" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="add-server-not-attached">{{ t('infra.addServer.notAttached') }}</v-alert>
          <p v-if="scriptCode" class="mt-2" data-testid="add-server-script-code">{{ scriptCode }}</p>
          <p v-if="progress.bootstrap.reused" class="text-caption text-medium-emphasis mt-2" data-testid="add-server-reused">{{ t('infra.addServer.wasReused') }}</p>
          <v-alert v-if="progress.bootstrap.maker && !progress.bootstrap.maker.online" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="add-server-maker-offline">{{ progress.bootstrap.maker.removed || !progress.bootstrap.maker.name ? t('infra.addServer.makerRemoved') : t('infra.addServer.makerOffline', { name: progress.bootstrap.maker.name }) }}</v-alert>
        </div>
        <div v-if="facts" class="mb-2">
          {{ t('infra.addServer.factsStatus') }}:
          <v-chip size="small" variant="tonal" :color="facts.status === 'done' ? 'success' : facts.status === 'failed' ? 'error' : undefined">{{ t(`infra.ssh.jobStatus.${facts.status}`) }}</v-chip>
          <span v-if="facts.hosts[0]?.outcome" class="ml-2 text-caption">{{ t(`infra.ssh.outcome.${facts.hosts[0].outcome}`) }}</span>
        </div>
        <p v-if="!finished" class="text-medium-emphasis"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.waiting') }}</p>
        <div class="d-flex justify-end mt-4 ga-2">
          <v-btn v-if="progress?.bootstrap && (progress.bootstrap.status === 'failed' || progress.bootstrap.status === 'cancelled')" variant="text" @click="step = 3">{{ t('infra.addServer.tryAgain') }}</v-btn>
          <v-btn color="primary" variant="tonal" :to="`/infra/assets/${started?.assetId}`" data-testid="add-server-open">{{ t('infra.addServer.openServer') }}</v-btn>
        </div>
      </v-card>
    </div>
  </div>
</template>

<style scoped>
.wizard { max-width: 760px; }
.steps { display: flex; flex-wrap: wrap; gap: 8px 20px; padding: 0; list-style: none; counter-reset: s; }
.steps li { counter-increment: s; color: rgba(var(--v-theme-on-surface), .6); }
.steps li::before { content: counter(s) '. '; }
.steps li.step-current { color: rgb(var(--v-theme-primary)); font-weight: 600; }
.steps li.step-done { color: rgb(var(--v-theme-success)); }
.row { display: grid; grid-template-columns: minmax(0, 1fr) 160px; gap: var(--field-gap) 12px; }
.row2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 12px; }
@media (max-width: 599px) { .row { grid-template-columns: minmax(0, 1fr); } }
.next-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px 16px; }
.next-row__why { flex: 1 1 240px; margin: 0; font-size: .8125rem; color: rgb(var(--v-theme-warning)); }
.fp { word-break: break-all; }
.cmd { background: rgba(var(--v-theme-on-surface), .05); padding: 8px 12px; border-radius: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.snippet { max-height: 280px; overflow: auto; }
.seal-keys { padding-left: 1.2em; }
.seal-keys code { word-break: break-all; }
</style>
