<script setup lang="ts">
import AddServerKeyCommand from '~/components/infra/AddServerKeyCommand.vue'
import CopyBox from '~/components/infra/CopyBox.vue'
import MissingFields from '~/components/MissingFields.vue'
import {
  AssetCriticality,
  AssetEnvironment,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_TTL_MINUTES,
  KEY_WAIT_MINUTES,
  OPS_USER,
  type AddServerKey,
  type AddServerKeyWaitStarted,
  type AddServerStarted,
  type AddServerState,
  type InfraSite,
  type InfraSshMe,
  type Project,
  type SealKey,
  type WizardSudoMode,
  refusedServerAddress,
  setupScriptBase,
} from '@yoda/shared'
import { formatTime } from '~/utils/dates'
import { SealKeyMismatch, addServerFailKey, addServerKeyGate, bootstrapSeals, checkSealKeys, rememberRunnerKeys, rememberSiteKey, shortFingerprint, siteKeyChange } from '~/utils/infraSsh'

/**
 * Servers → Add server on one page (1.120.0). Admins and infra operators only.
 *
 * One short form (site, address and port, account, password, owner project; the rest under "More options"), one
 * button, then Yoda does the rest and shows it in plain words:
 *
 * 1. the site's runner reads the host key and the login methods the server offers the account (nothing secret sent);
 * 2. the key is trusted as it first answered and pinned before any password is used (a patient-data server needs one
 *    click, "trust this server", with the key shown; a key that differs from a pinned one always stops);
 * 3. the password is sealed here, in the browser, to the site's runners, for this server, its pinned key and this one
 *    run; a runner uses it once to create `yoda-ops` and it is discarded. A server that takes keys only gets one
 *    command instead, and Yoda notices the new login by itself;
 * 4. Yoda checks its own work and shows a short result list.
 *
 * A failure gives a plain reason and a retry here, keeping everything but the password. `?asset=<id>` opens a
 * half-added server where it stands.
 */
definePageMeta({ crumbs: [{ key: 'nav.infra', to: '/infra' }, { key: 'infra.addServer.title' }] })
const { t, te, locale } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { config: publicConfig } = usePublicConfig()

const access = ref<InfraSshMe | null>(null)
const sites = ref<InfraSite[]>([])
const sitesLoaded = ref(false)
const projects = ref<Project[]>([])
const busy = ref(false)
const error = ref('')

/** Height the app bar covers at the top of the window, and the menu of a phone at its bottom (px). */
const BAR = 64

// --- the form ------------------------------------------------------------------------------------------------------
const form = reactive({
  siteId: null as string | null,
  address: '',
  port: 22,
  loginUser: '',
  projectId: null as string | null,
  // More options
  sudoMode: 'full' as WizardSudoMode,
  name: '',
  environment: 'prod' as AssetEnvironment,
  criticality: 'normal' as AssetCriticality,
  holdsPatientData: false,
  noAi: false,
  keysOnly: false,
  otherSudo: false,
  replace: false,
})
/** The password lives in this page only until it is sealed; then it is cleared. */
const password = ref('')
const sudoPassword = ref('')
const moreOpen = ref<number[]>([])

const site = computed(() => sites.value.find((s) => s.id === form.siteId) ?? null)
const siteItems = computed(() => sites.value.map((s) => ({ value: s.id, title: s.name })))
const projectItems = computed(() => projects.value.map((p) => ({ value: p.id, title: p.name })))
const envItems = computed(() => AssetEnvironment.options.map((v) => ({ value: v, title: t(`infra.env.${v}`) })))
const critItems = computed(() => AssetCriticality.options.map((v) => ({ value: v, title: t(`infra.addServer.criticality.${v}`) })))
const sudoItems = computed(() => (['full', 'none'] as const).map((v) => ({ value: v, title: t(`infra.addServer.sudo.${v}`) })))
const required = (label: string) => t('infra.addServer.required', { label })
const addressShape = computed(() => /^[A-Za-z0-9.:-]{1,253}$/.test(form.address.trim()))
/** Never the runner itself or its link-local network (security review of #280, N1); private addresses are fine. */
const addressRefused = computed(() => addressShape.value && refusedServerAddress(form.address.trim()))
const addressOk = computed(() => addressShape.value && !addressRefused.value)
const portOk = computed(() => Number.isInteger(form.port) && form.port >= 1 && form.port <= 65535)
const loginOk = computed(() => /^[a-z_][a-z0-9_.-]{0,31}$/i.test(form.loginUser.trim()) && form.loginUser.trim() !== OPS_USER)
const needPassword = computed(() => !form.keysOnly)
/** What still keeps the button disabled, named beside it. */
const missing = computed(() => [
  ...(form.siteId ? [] : [t('infra.vault.site')]),
  ...(site.value && !site.value.fromAddresses.length ? [t('infra.addServer.missingFrom')] : []),
  ...(addressOk.value ? [] : [t('infra.addServer.address')]),
  ...(portOk.value ? [] : [t('infra.addServer.port')]),
  ...(loginOk.value || form.keysOnly ? [] : [t('infra.addServer.loginUser')]),
  ...(!needPassword.value || password.value ? [] : [t('infra.addServer.password')]),
  ...(form.otherSudo && !form.keysOnly && !sudoPassword.value ? [t('infra.vault.import.sudoPassword')] : []),
  ...(form.projectId || assetId.value ? [] : [t('infra.addServer.project')]),
  ...(state.value?.credential && !form.replace ? [t('infra.addServer.missingReplace')] : []),
  ...(keyGate.value.toCompare.length && !keysAck.value && !form.keysOnly ? [t('infra.addServer.missingRunnerKeysAck')] : []),
  ...(siteKeyMoved.value && !siteKeyAck.value && !form.keysOnly ? [t('infra.addServer.missingSiteKeyAck')] : []),
])

// --- the server being added ----------------------------------------------------------------------------------------
const assetId = ref<string | null>(null)
const state = ref<AddServerState | null>(null)
const started = ref<AddServerStarted | null>(null)
/** The address belongs to a retired server: restore it or start again. */
const retiredHit = ref<{ assetId: string; name: string; canOpen: boolean } | null>(null)
/** The browser does the next step once per stage (trust, seal, key wait). */
const acting = ref(false)

const keys = ref<SealKey[]>([])
const keyGate = computed(() => (form.siteId ? addServerKeyGate(form.siteId, keys.value) : { changed: [], toCompare: [], first: false }))
const keysAck = ref(false)
// N4: a tick for one site's keys never counts for another site or another list of keys.
watch([() => form.siteId, () => keys.value.map((k) => `${k.runnerId}:${k.fingerprint}`).join(',')], () => (keysAck.value = false))
/**
 * N3: the site key or its from= list differs from what this browser sealed before for this site and rights: say so,
 * and seal only after a tick (the runner still installs only a key it made itself).
 */
const siteKeyMoved = ref(false)
const siteKeyAck = ref(false)
watch([() => form.siteId, () => form.sudoMode], () => {
  siteKeyMoved.value = false
  siteKeyAck.value = false
  siteKey.value = null
})
/**
 * M1: the password goes out only after the button was pressed for it. Any edit of the address, port, account or
 * password takes the press back, so a half-typed password, or one meant for another server, is never sent by itself.
 */
const armed = ref(false)
watch([() => form.address, () => form.port, () => form.loginUser, password, sudoPassword], () => (armed.value = false))
const keyMismatch = ref<string | null>(null)
const siteKey = ref<AddServerKey | null>(null)
const commands = ref<AddServerKeyWaitStarted | null>(null)
/** A runner is still making the site key the command installs. */
const keyPending = ref(false)

const stage = computed(() => state.value?.stage ?? null)
const editing = computed(() => !assetId.value || stage.value === 'failed' || stage.value === 'login')
const keysOnlyServer = computed(() => !!state.value?.authMethods && !state.value.authMethods.includes('password') && !state.value.authMethods.includes('keyboard-interactive'))

onMounted(async () => {
  access.value = await api<InfraSshMe>('/infra/ssh/me').catch(() => null)
  if (!access.value?.canManage) return
  const [s, p] = await Promise.all([api<InfraSite[]>('/infra/sites').catch(() => []), api<Project[]>('/projects').catch(() => [])])
  sites.value = s
  sitesLoaded.value = true
  projects.value = p.filter((x) => x.status === 'active')
  if (s.length === 1) form.siteId = s[0]!.id
  const resume = typeof route.query.asset === 'string' ? route.query.asset : null
  if (resume) {
    assetId.value = resume
    await refresh()
    if (state.value) {
      form.siteId = state.value.siteId
      form.address = state.value.address
      form.port = state.value.port
      form.loginUser = state.value.probeUser ?? ''
      form.holdsPatientData = state.value.holdsPatientData
      form.environment = state.value.environment
      if (state.value.keyWait) {
        form.keysOnly = true
        form.sudoMode = state.value.keyWait.sudoMode
      }
    }
  }
})

watch(
  () => form.siteId,
  async (id) => {
    keys.value = id ? await api<SealKey[]>(`/infra/sites/${id}/seal-keys`).catch(() => []) : []
    keyMismatch.value = null
    try {
      await checkSealKeys(keys.value)
    } catch (e) {
      keyMismatch.value = e instanceof SealKeyMismatch ? e.runnerName : '?'
    }
  },
)

async function refresh() {
  if (!assetId.value) return
  // Waiting for a runner: is one online now?
  if (state.value && waitsForRunner.value) sites.value = await api<InfraSite[]>('/infra/sites').catch(() => sites.value)
  state.value = await api<AddServerState>(`/infra/add-server/${assetId.value}/state`).catch(() => state.value)
}

/** The one button: start, or retry on the same page (safe to repeat). */
async function go() {
  armed.value = !form.keysOnly && !!password.value
  await run(async () => {
    retiredHit.value = null
    const s = state.value
    if (!assetId.value) await startServer()
    else if (s && (s.address !== form.address.trim() || s.port !== form.port || s.failure?.step === 'scan')) {
      // Another address or port (or the same one read again): the old pin goes with the old address.
      await api(`/infra/add-server/${assetId.value}/retarget`, { method: 'POST', body: { address: form.address.trim(), port: form.port, ...(loginOk.value ? { loginUser: form.loginUser.trim() } : {}) } })
      commands.value = null
    }
    if (!assetId.value) return
    retry.value = true
    await refresh()
    void router.replace({ query: { ...route.query, asset: assetId.value } })
  })
  // What happens next, or why it did not start, is said at the top of the page.
  await reveal(top.value)
  // A retry keeps the stage as it was ("failed"), so the stage watcher does not fire: act now, not at the next poll.
  await step()
}
const retry = ref(false)

async function startServer(retired?: 'restore' | 'fresh') {
  try {
    started.value = await api<AddServerStarted>('/infra/add-server/start', {
      method: 'POST',
      body: {
        siteId: form.siteId,
        address: form.address.trim(),
        port: form.port,
        ...(form.name.trim() ? { name: form.name.trim() } : {}),
        projectId: form.projectId,
        environment: form.environment,
        criticality: form.criticality,
        holdsPatientData: form.holdsPatientData,
        noAi: form.noAi,
        ...(loginOk.value ? { loginUser: form.loginUser.trim() } : {}),
        ...(retired ? { retired } : {}),
      },
    })
    assetId.value = started.value.assetId
  } catch (e) {
    const body = (e as { data?: { reason?: string; assetId?: string; name?: string; canOpen?: boolean } }).data
    if (body?.reason === 'retired' && body.assetId) {
      retiredHit.value = { assetId: body.assetId, name: body.name ?? '', canOpen: !!body.canOpen }
      return
    }
    throw e
  }
}
async function answerRetired(how: 'restore' | 'fresh') {
  await run(async () => {
    await startServer(how)
    retiredHit.value = null
    await refresh()
    void router.replace({ query: { ...route.query, asset: assetId.value! } })
  })
}

// --- what the page does by itself ----------------------------------------------------------------------------------
/** A server that is not patient data: trust the key as it first answered (pinned before any password). */
async function autoTrust() {
  const s = state.value
  if (!s || s.stage !== 'trust' || s.holdsPatientData || !s.hostKey.scanned.length) return
  await trust(false)
}
async function trust(clicked: boolean) {
  const s = state.value
  if (!s?.hostKey.scanned.length) return
  await run(async () => {
    await api(`/infra/add-server/${s.assetId}/trust`, { method: 'POST', body: { fingerprint: s.hostKey.scanned[0]!.fingerprint, compared: false, acknowledged: clicked } })
    await refresh()
  })
}

/** The site key for the chosen rights (a runner makes it on first use). */
async function ensureSiteKey(): Promise<AddServerKey | null> {
  if (siteKey.value?.status === 'active' && siteKey.value.fingerprint) return siteKey.value
  siteKey.value = await api<AddServerKey>(`/infra/add-server/${assetId.value}/key`, { method: 'POST', body: { sudoMode: form.sudoMode } })
  return siteKey.value.status === 'active' ? siteKey.value : null
}

/** Login stage with a password in hand: seal it and hand it to the runner (once). */
async function sendPassword() {
  const s = state.value
  if (!armed.value || !s?.hostKey.fingerprint || !password.value || !loginOk.value) return
  if (keyMismatch.value || keyGate.value.changed.length || (keyGate.value.toCompare.length && !keysAck.value) || (s.credential && !form.replace)) return
  // M3: sealed for the server typed here, never for an address core answers with.
  const address = form.address.trim()
  if (s.address.toLowerCase() !== address.toLowerCase() || s.port !== form.port) {
    armed.value = false
    error.value = t('infra.addServer.addressMoved', { typed: `${address}:${form.port}`, shown: `${s.address}:${s.port}` })
    return
  }
  const key = await ensureSiteKey()
  // An edit while the key was fetched takes the press back (M1).
  if (!key?.fingerprint || !armed.value || form.address.trim() !== address) return
  if (siteKeyChange(form.siteId!, form.sudoMode, { fingerprint: key.fingerprint, from: key.fromAddresses }) === 'changed' && !siteKeyAck.value) {
    siteKeyMoved.value = true
    armed.value = false
    return
  }
  const methods = s.authMethods
  const authMethod = methods && !methods.includes('password') && methods.includes('keyboard-interactive') ? 'keyboard-interactive' : 'password'
  const decision = { sudoMode: form.sudoMode, siteKey: key.fingerprint, from: key.fromAddresses }
  const bootstrapId = crypto.randomUUID()
  const target = { address, port: form.port, user: form.loginUser.trim(), hostKey: s.hostKey.fingerprint }
  const expiresAt = new Date(Date.now() + BOOTSTRAP_TTL_MINUTES * 60_000).toISOString()
  const seals = await bootstrapSeals(keys.value, bootstrapId, 'password', password.value, target, expiresAt, decision)
  const sudoSeals = form.otherSudo ? await bootstrapSeals(keys.value, bootstrapId, 'sudo', sudoPassword.value, target, expiresAt, decision) : []
  // Only the sealed copies leave this page; the fields are cleared at once.
  password.value = ''
  sudoPassword.value = ''
  armed.value = false
  await api(`/infra/add-server/${s.assetId}/bootstrap`, { method: 'POST', body: { bootstrapId, loginUser: target.user, sudoMode: form.sudoMode, seals, sudoSeals, replace: form.replace, authMethod } })
  rememberRunnerKeys(form.siteId!, keys.value)
  rememberSiteKey(form.siteId!, decision.sudoMode, { fingerprint: decision.siteKey, from: decision.from })
  siteKeyMoved.value = false
  siteKeyAck.value = false
  keysAck.value = false
  retry.value = false
  await refresh()
}

/** Key-only: the command, and Yoda tries the login by itself. */
async function startKeyWait() {
  const s = state.value
  if (!s) return
  await run(async () => {
    const r = await api<AddServerKeyWaitStarted>(`/infra/add-server/${s.assetId}/key-wait`, { method: 'POST', body: { sudoMode: form.sudoMode, replace: form.replace, ...(loginOk.value ? { loginUser: form.loginUser.trim() } : {}) } })
    keyPending.value = r.status !== 'active'
    if (r.status === 'active') commands.value = r
    retry.value = false
    await refresh()
  })
}
/** S3: "I ran it, check now" (one check at once; at most 4 in any 10 minutes, so a ban tool on the server is not tripped). */
async function checkNow() {
  const s = state.value
  if (!s) return
  await run(async () => {
    state.value = await api<AddServerState>(`/infra/add-server/${s.assetId}/key-wait/check`, { method: 'POST' })
  })
}
const nextCheck = computed(() => (state.value?.keyWait?.nextAt ? formatTime(state.value.keyWait.nextAt, locale.value) : ''))
/** S4: 5 wrong passwords in an hour for this account: core refuses until `retryAt`. */
const retryLocked = computed(() => !form.keysOnly && !!state.value?.retryAt && Date.parse(state.value.retryAt) > Date.now())
const retryAtText = computed(() => (state.value?.retryAt ? formatTime(state.value.retryAt, locale.value) : ''))

function useKeysOnly() {
  form.keysOnly = true
  password.value = ''
  sudoPassword.value = ''
  retry.value = true
}

async function step() {
  const s = state.value
  if (!s || acting.value || busy.value) return
  acting.value = true
  try {
    if (s.stage === 'trust') await autoTrust()
    else if (s.stage === 'login' || (s.stage === 'failed' && retry.value)) {
      // The server takes keys only: the password is not used (and not kept).
      if (keysOnlyServer.value && !form.keysOnly) {
        form.keysOnly = true
        password.value = ''
        sudoPassword.value = ''
      }
      if (form.keysOnly) {
        // The host key could not be read: no command until the button reads it again.
        if (scanFailed.value) return
        if (!commands.value || s.stage === 'failed') await startKeyWait()
      } else if (password.value && armed.value) await run(sendPassword)
    } else if (s.stage === 'key_wait') {
      state.value = await api<AddServerState>(`/infra/add-server/${s.assetId}/key-wait/tick`, { method: 'POST' }).catch(() => state.value)
      if (!commands.value) await startKeyWait()
    }
  } finally {
    acting.value = false
  }
  // The stage moved on while this step ran (its watcher found the page busy): take the next step now.
  if (state.value && state.value.stage !== s.stage && !busy.value) await step()
}
watch(stage, () => void step())
watch(() => siteKey.value?.status, () => void step())

// One poll while a runner works.
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(async () => {
    if (busy.value || !assetId.value) return
    if (stage.value === 'done' || stage.value === 'host_key_changed') return
    if (stage.value === 'failed' && !retry.value) return
    await refresh()
    await step()
  }, 3000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
  password.value = ''
  sudoPassword.value = ''
})

// --- what is shown -------------------------------------------------------------------------------------------------
/** The live progress, in plain words. */
const progressLines = computed(() => {
  const s = state.value
  if (!s) return []
  const scanned = s.hostKey.status !== 'none' || (s.stage !== 'scanning' && !scanFailed.value)
  const pinned = s.hostKey.status === 'pinned'
  const made = s.checks.find((c) => c.key === 'newLogin')?.state === 'ok'
  const done = s.stage === 'done'
  const line = (key: string, state: 'done' | 'now' | 'todo' | 'failed') => ({ key, state })
  const lines = [
    line('read', scanned ? 'done' : 'now'),
    line('trust', pinned ? 'done' : scanned ? 'now' : 'todo'),
    line(s.keyWait ? 'waitKey' : 'make', made ? 'done' : pinned && (s.stage === 'working' || s.stage === 'key_wait') ? 'now' : 'todo'),
    line('check', done ? 'done' : made ? 'now' : 'todo'),
  ]
  // A failure stops at the first step that is not done: mark that one, not a later one.
  const stopped = s.stage === 'failed' ? lines.find((l) => l.state !== 'done') : undefined
  if (stopped) stopped.state = 'failed'
  return lines
})
const failText = computed(() => {
  const f = state.value?.failure
  if (!f) return ''
  if (f.reason === 'script_failed') {
    const code = /^script:([a-z_]+)$/.exec(f.step ?? '')?.[1]
    if (code && te(`infra.addServer.scriptCode.${code}`)) return t(`infra.addServer.scriptCode.${code}`)
  }
  return t(`infra.addServer.fail.${addServerFailKey(f.reason)}`, { prompt: f.prompt ?? '', min: KEY_WAIT_MINUTES })
})
const passwordsOff = computed(() => state.value?.failure?.reason === 'passwords_off' || (keysOnlyServer.value && !form.keysOnly))
const keyWaitLeft = computed(() => {
  const until = state.value?.keyWait?.until
  return until ? Math.max(0, Math.ceil((new Date(until).getTime() - Date.now()) / 60_000)) : 0
})
const usedPassword = computed(() => !!state.value?.bootstrap)

// --- key-only: where the command is (1.124.1) -----------------------------------------------------------------------
/** A command that can be run now; the one of a wait that ended is not. */
const hasCommand = computed(() => !!commands.value && stage.value !== 'failed')
/** The public address when the short command cannot use it (not https); null when it can, or when it is not known here. */
const badPublicUrl = computed(() => {
  const url = publicConfig.value?.extension?.publicUrl
  return url && setupScriptBase(url) === null ? url : null
})
const goLabel = computed(() => t(`infra.addServer.${assetId.value ? 'tryAgain' : 'add'}${form.keysOnly ? 'Keys' : ''}`))
/** The site has infra runners, and none is online: nothing can be read from the server until one is back. */
const runnersOffline = computed(() => !!site.value?.runners.length && site.value.runners.every((r) => !r.online))
const scanFailed = computed(() => stage.value === 'failed' && state.value?.failure?.step === 'scan')
/** The next step is a runner's: reading the host key, or making the site key for the command. */
const waitsForRunner = computed(() => stage.value === 'scanning' || scanFailed.value || (stage.value === 'login' && keyPending.value))
/** What happens before the command appears, in words. */
const commandWait = computed(() => {
  if (!form.keysOnly || commands.value || error.value) return null
  if (stage.value === 'scanning') return 'read'
  if (stage.value === 'trust') return state.value?.holdsPatientData ? 'trust' : 'read'
  return stage.value === 'login' && keyPending.value ? 'key' : null
})
/** No runner is online: a read that ended needs the button again, else Yoda goes on by itself. */
const offlineText = computed(() => {
  if (!waitsForRunner.value || !runnersOffline.value) return ''
  const site = state.value?.siteName ?? ''
  if (scanFailed.value) return form.keysOnly ? t('infra.addServer.keysNextOffline', { site }) : ''
  return t(form.keysOnly ? 'infra.addServer.commandWait.offline' : 'infra.addServer.runnerOffline', { site })
})

const top = ref<HTMLElement | null>(null)
const commandBox = ref<HTMLElement | null>(null)
/** Scrolls to a part of the page when its start is off screen (`whole`: or when `whole` inside it is not all in view). */
async function reveal(el: HTMLElement | null, whole?: string) {
  await nextTick()
  if (!el) return
  const start = el.getBoundingClientRect().top
  const end = (whole ? el.querySelector(whole) : null)?.getBoundingClientRect().bottom ?? start
  if (start >= BAR && end <= window.innerHeight - BAR) return
  el.scrollIntoView({ block: 'start', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
}
watch(commands, async (c) => {
  if (!c) return
  await nextTick()
  await reveal(commandBox.value, '[data-testid="add-server-command"]')
}, { flush: 'post' })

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
    const data = (e as { data?: { reason?: string; retryAt?: string } }).data
    const reason = data?.reason
    if (reason === 'too_many_wrong_passwords') {
      error.value = t('infra.addServer.reason.too_many_wrong_passwords', { at: data?.retryAt ? formatTime(data.retryAt, locale.value) : '' })
      await refresh()
      return
    }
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
    <div v-else ref="top" class="wizard">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="add-server-error">{{ error }}</v-alert>

      <!-- A retired server has this address: restore it or start again. -->
      <v-alert v-if="retiredHit" type="info" variant="tonal" class="mb-4" data-testid="add-server-retired">
        <p class="mb-2">{{ t('infra.addServer.retiredHit', { name: retiredHit.name }) }}</p>
        <div class="btn-row">
          <v-btn color="primary" variant="flat" :loading="busy" data-testid="add-server-restore" @click="answerRetired('restore')">{{ t('infra.addServer.restore') }}</v-btn>
          <v-btn variant="tonal" :disabled="busy" data-testid="add-server-fresh" @click="answerRetired('fresh')">{{ t('infra.addServer.fresh') }}</v-btn>
          <v-btn v-if="retiredHit.canOpen" variant="text" :to="`/infra/assets/${retiredHit.assetId}`" data-testid="add-server-retired-page">{{ t('infra.addServer.retiredPage') }}</v-btn>
        </div>
        <p class="text-caption mt-2 mb-0">{{ t('infra.addServer.freshHint') }}</p>
      </v-alert>

      <!-- Progress, result, failure -->
      <v-card v-if="state" class="pa-4 mb-4" data-testid="add-server-progress">
        <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-2">
          <h2 class="text-subtitle-1 font-weight-medium ma-0">{{ state.name }} · <span class="text-medium-emphasis">{{ state.address }}:{{ state.port }}</span></h2>
          <span class="text-caption text-medium-emphasis">{{ state.siteName }}</span>
        </div>

        <ol v-if="state.stage !== 'done'" class="progress" data-testid="add-server-steps">
          <li v-for="l in progressLines" :key="l.key" :class="`p-${l.state}`">
            <v-icon size="18" :icon="l.state === 'done' ? 'mdi-check-circle' : l.state === 'now' ? 'mdi-progress-clock' : l.state === 'failed' ? 'mdi-close-circle' : 'mdi-circle-outline'" />
            <span>{{ t(`infra.addServer.progress.${l.key}`) }}</span>
          </li>
        </ol>

        <!-- Key-only: no command yet, and what it waits for. -->
        <v-alert v-if="offlineText" type="warning" variant="tonal" density="compact" class="mt-3" role="status" data-testid="add-server-runner-offline">{{ offlineText }}</v-alert>
        <p v-else-if="commandWait" class="mt-3 mb-0" role="status" data-testid="add-server-command-wait">
          <v-progress-circular v-if="commandWait !== 'trust'" indeterminate size="16" width="2" class="mr-2" />{{ t(`infra.addServer.commandWait.${commandWait}`) }}
        </p>

        <!-- Patient data: one click, with the key shown. -->
        <div v-if="state.stage === 'trust' && state.holdsPatientData" class="mt-3" data-testid="add-server-trust">
          <p class="mb-2">{{ t('infra.addServer.trustPatient') }}</p>
          <p class="mb-2"><code class="fp" data-testid="add-server-scanned-fp">{{ state.hostKey.scanned[0]?.algorithm }} {{ state.hostKey.scanned[0]?.fingerprint }}</code></p>
          <v-expansion-panels variant="accordion" class="mb-3">
            <v-expansion-panel :title="t('infra.addServer.compareOptional')">
              <v-expansion-panel-text>
                <p class="text-caption mb-2">{{ t('infra.addServer.compareHow') }}</p>
                <CopyBox text="ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub" testid="add-server-keygen" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
          <v-btn color="primary" :loading="busy" data-testid="add-server-trust-btn" @click="trust(true)">{{ t('infra.addServer.trustServer') }}</v-btn>
        </div>

        <v-alert v-if="state.stage === 'host_key_changed'" type="error" variant="tonal" class="mt-3" data-testid="add-server-key-changed">
          {{ t('infra.addServer.keyChanged', { pinned: state.hostKey.fingerprint ?? '-', seen: state.hostKey.seen ?? '-' }) }}
          <div class="mt-2"><v-btn variant="tonal" :to="`/infra/assets/${state.assetId}`">{{ t('infra.addServer.openServer') }}</v-btn></div>
        </v-alert>

        <!-- Key-only: one command, Yoda tries the login itself. -->
        <div v-if="state.stage === 'key_wait' || (commands && state.stage !== 'done' && state.stage !== 'working')" ref="commandBox" class="mt-3 command-box" data-testid="add-server-key-only">
          <v-alert v-if="keysOnlyServer" type="info" variant="tonal" density="compact" class="mb-2" data-testid="add-server-keys-server">{{ t('infra.addServer.keysServer', { user: state.probeUser ?? form.loginUser }) }}</v-alert>
          <p class="mb-2">{{ t('infra.addServer.keyOnlyIntro') }}</p>
          <AddServerKeyCommand :commands="commands" :link="state.keyWait?.link ?? null" :waiting="state.stage === 'key_wait'" :busy="busy" @again="startKeyWait" />
          <p v-if="state.stage === 'key_wait'" class="mt-3 mb-0" data-testid="add-server-key-wait">
            <v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.keyWaiting', { min: KEY_WAIT_MINUTES, left: keyWaitLeft, tries: state.keyWait?.tries ?? 0 }) }}
          </p>
          <div v-if="state.stage === 'key_wait'" class="btn-row mt-2">
            <v-btn size="small" color="primary" variant="tonal" :loading="busy" data-testid="add-server-check-now" @click="checkNow">{{ t('infra.addServer.checkNow') }}</v-btn>
            <span v-if="nextCheck" class="text-caption text-medium-emphasis" data-testid="add-server-next-check">{{ t('infra.addServer.nextCheck', { at: nextCheck }) }}</span>
          </div>
        </div>

        <!-- The result -->
        <template v-if="state.stage === 'done' || state.stage === 'failed' || state.stage === 'working'">
          <ul v-if="state.stage !== 'failed' || state.checks.some((c) => c.state === 'ok' && c.key !== 'hostKey')" class="checks mt-3" data-testid="add-server-checks">
            <li v-for="c in state.checks.filter((x) => x.state !== 'skipped')" :key="c.key" :class="`c-${c.state}`">
              <v-icon size="18" :icon="c.state === 'ok' ? 'mdi-check' : c.state === 'failed' ? 'mdi-close' : 'mdi-progress-clock'" />
              <span>{{ t(`infra.addServer.checks.${c.key}`, { user: OPS_USER, mode: t(`infra.addServer.sudo.${form.sudoMode}`) }) }}</span>
            </li>
          </ul>
          <v-alert v-if="state.stage === 'done'" :type="state.checks.some((c) => c.state === 'failed') ? 'warning' : 'success'" variant="tonal" class="mt-3" data-testid="add-server-outcome">
            <strong>{{ t(state.checks.some((c) => c.state === 'failed') ? 'infra.addServer.doneWarn' : 'infra.addServer.done') }}</strong>
            <p v-if="usedPassword" class="mb-0 mt-1">{{ t('infra.addServer.tempAccount', { user: state.probeUser ?? form.loginUser }) }}</p>
          </v-alert>
          <p v-if="state.hostKey.fingerprint && state.stage !== 'failed'" class="text-caption text-medium-emphasis mt-2 mb-0" data-testid="add-server-pinned">
            {{ t(state.hostKey.firstContact ? 'infra.addServer.pinnedFirst' : 'infra.addServer.pinnedBefore', { fp: `${state.hostKey.algorithm} ${state.hostKey.fingerprint}` }) }}
          </p>
          <p v-if="state.sealedTo.length && state.stage !== 'failed'" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="add-server-sealed-to">
            {{ t('infra.addServer.sealedTo', { list: state.sealedTo.map((x) => `${x.runnerName ?? '?'} (${shortFingerprint(x.fingerprint)})`).join(', ') }) }}
          </p>
          <v-alert v-if="state.bootstrap?.maker && !state.bootstrap.maker.online" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="add-server-maker-offline">{{ state.bootstrap.maker.removed || !state.bootstrap.maker.name ? t('infra.addServer.makerRemoved') : t('infra.addServer.makerOffline', { name: state.bootstrap.maker.name }) }}</v-alert>
        </template>

        <v-alert v-if="state.stage === 'failed'" type="error" variant="tonal" class="mt-3" data-testid="add-server-failed">
          <strong>{{ failText }}</strong>
          <p v-if="form.keysOnly && scanFailed" class="mb-0 mt-1" data-testid="add-server-no-command">{{ t('infra.addServer.commandWait.failed', { button: goLabel }) }}</p>
          <p v-else class="mb-0 mt-1">{{ t('infra.addServer.retryBelow') }}</p>
          <p v-if="retryLocked" class="mb-0 mt-1" data-testid="add-server-retry-at">{{ t('infra.addServer.retryAt', { n: state.failedAttempts, at: retryAtText }) }}</p>
          <p v-else-if="state.lockWarning" class="mb-0 mt-1" data-testid="add-server-lock-warning">{{ t('infra.addServer.lockWarning', { n: state.failedAttempts }) }}</p>
          <div v-if="passwordsOff || state.failure?.reason === 'key_wait_expired'" class="btn-row mt-2">
            <v-btn v-if="passwordsOff" color="primary" variant="flat" data-testid="add-server-use-keys" @click="useKeysOnly">{{ t('infra.addServer.useKeys') }}</v-btn>
            <v-btn v-else color="primary" variant="flat" data-testid="add-server-key-again" @click="startKeyWait">{{ t('infra.addServer.keyAgain') }}</v-btn>
          </div>
        </v-alert>
        <v-alert v-else-if="state.runnerOld && state.stage !== 'done'" type="info" variant="tonal" density="compact" class="mt-3">{{ t('infra.addServer.runnerOld') }}</v-alert>

        <div v-if="state.stage === 'done'" class="btn-row justify-end mt-4">
          <v-btn color="primary" :to="`/infra/assets/${state.assetId}`" data-testid="add-server-open">{{ t('infra.addServer.openServer') }}</v-btn>
        </div>
      </v-card>

      <!-- The one form (also the retry form) -->
      <v-card v-if="editing" class="pa-4 field-stack" data-testid="add-server-form">
        <p v-if="state && state.stage === 'login' && !password && !form.keysOnly" class="mb-3" data-testid="add-server-resume">{{ t('infra.addServer.resume') }}</p>
        <v-select v-model="form.siteId" :items="siteItems" :label="required(t('infra.vault.site'))" :disabled="!!assetId" :hint="sitesLoaded && !sites.length ? t('infra.ssh.access.noSite') : ''" persistent-hint data-testid="add-server-site" />
        <v-alert v-if="site && !site.fromAddresses.length" type="warning" variant="tonal" density="compact" class="mt-3">{{ t('infra.addServer.noFrom') }}</v-alert>
        <div class="row">
          <v-text-field v-model="form.address" :label="required(t('infra.addServer.address'))" :hint="t('infra.addServer.addressHint')" persistent-hint :error-messages="addressRefused ? [t('infra.addServer.addressRefused')] : form.address.trim() && !addressOk ? [t('infra.addServer.addressBad')] : []" spellcheck="false" autocapitalize="off" data-testid="add-server-address" />
          <v-text-field v-model.number="form.port" type="number" :label="required(t('infra.addServer.port'))" :error-messages="portOk ? [] : [t('infra.addServer.portBad')]" data-testid="add-server-port" />
        </div>
        <div class="row2">
          <v-text-field v-model="form.loginUser" :label="form.keysOnly ? t('infra.addServer.loginUserKeys') : required(t('infra.addServer.loginUser'))" :error-messages="form.loginUser.trim() === OPS_USER ? [t('infra.addServer.loginIsOps')] : []" spellcheck="false" autocapitalize="off" autocomplete="off" data-testid="add-server-login-user" />
          <v-text-field v-if="!form.keysOnly" v-model="password" type="password" autocomplete="new-password" :label="required(t('infra.addServer.password'))" data-testid="add-server-password" />
        </div>
        <v-select v-if="!assetId" v-model="form.projectId" :items="projectItems" :label="required(t('infra.addServer.project'))" data-testid="add-server-project" />
        <v-checkbox v-if="state?.credential" v-model="form.replace" density="compact" hide-details :label="t('infra.addServer.replace', { name: state.credential.name })" data-testid="add-server-replace" />

        <!-- Runner keys: only what really needs a person. -->
        <v-alert v-if="keyMismatch" type="error" variant="tonal" density="compact" class="mt-3">{{ t('infra.vault.import.keyMismatch', { name: keyMismatch }) }}</v-alert>
        <v-alert v-if="!keys.length && form.siteId && sitesLoaded" type="warning" variant="tonal" density="compact" class="mt-3">{{ t('infra.vault.import.noKeys') }}</v-alert>
        <v-alert v-if="keyGate.changed.length && !form.keysOnly" type="error" variant="tonal" class="mt-3" data-testid="add-server-runner-changed">
          {{ t('infra.addServer.runnerKeyChanged', { names: keyGate.changed.map((k) => k.runnerName).join(', ') }) }}
          <div class="mt-2"><v-btn variant="tonal" to="/infra/vault">{{ t('infra.addServer.pairAgain') }}</v-btn></div>
        </v-alert>
        <v-checkbox
          v-if="keyGate.toCompare.length && !form.keysOnly"
          v-model="keysAck"
          class="mt-3"
          density="compact"
          hide-details
          :label="t(keyGate.first ? 'infra.addServer.runnerKeysFirst' : 'infra.addServer.runnerKeysNew', { list: keyGate.toCompare.map((k) => `${k.runnerName} ${shortFingerprint(k.fingerprint)}`).join(', ') })"
          data-testid="add-server-keys-ack"
        />
        <template v-if="siteKeyMoved && !form.keysOnly">
          <v-alert type="warning" variant="tonal" density="compact" class="mt-3" data-testid="add-server-site-key-moved">{{ t('infra.addServer.siteKeyMoved', { fp: siteKey?.fingerprint ?? '-', from: (siteKey?.fromAddresses ?? []).join(', ') }) }}</v-alert>
          <v-checkbox v-model="siteKeyAck" class="mt-2" density="compact" hide-details :label="t('infra.addServer.siteKeyMovedAck')" data-testid="add-server-site-key-ack" />
        </template>

        <v-expansion-panels v-model="moreOpen" variant="accordion" multiple class="mt-4" data-testid="add-server-more">
          <v-expansion-panel :title="t('infra.addServer.more')">
            <v-expansion-panel-text>
              <div class="field-stack">
                <v-select v-model="form.sudoMode" :items="sudoItems" :label="t('infra.addServer.sudoLabel')" :hint="t(`infra.addServer.sudoHint.${form.sudoMode}`)" persistent-hint data-testid="add-server-sudo" />
                <template v-if="!assetId">
                  <v-text-field v-model="form.name" :label="t('infra.addServer.name')" :hint="t('infra.addServer.nameHint')" persistent-hint maxlength="120" />
                  <div class="row2">
                    <v-select v-model="form.environment" :items="envItems" :label="t('infra.field.environment')" />
                    <v-select v-model="form.criticality" :items="critItems" :label="t('infra.addServer.criticalityLabel')" />
                  </div>
                  <v-checkbox v-model="form.holdsPatientData" :label="t('infra.addServer.patientData')" density="compact" hide-details />
                  <v-checkbox v-model="form.noAi" :label="t('infra.addServer.noAi')" density="compact" hide-details />
                </template>
                <v-checkbox v-model="form.keysOnly" :label="t('infra.addServer.keysOnly')" density="compact" hide-details data-testid="add-server-keys-only" />
                <v-alert v-if="form.keysOnly && !hasCommand" type="info" variant="tonal" density="compact" class="mt-1" data-testid="add-server-keys-next">
                  <template v-if="badPublicUrl">{{ t('infra.addServer.keysNextNoHttps', { button: goLabel, url: badPublicUrl }) }}</template>
                  <template v-else>{{ t('infra.addServer.keysNext', { button: goLabel }) }}</template>
                  <p v-if="runnersOffline" class="mt-1 mb-0" data-testid="add-server-keys-offline">{{ t('infra.addServer.keysNextOffline', { site: site?.name ?? '' }) }}</p>
                </v-alert>
                <template v-if="!form.keysOnly">
                  <v-checkbox v-model="form.otherSudo" density="compact" hide-details :label="t('infra.addServer.otherSudo')" />
                  <v-text-field v-if="form.otherSudo" v-model="sudoPassword" type="password" autocomplete="new-password" :label="required(t('infra.vault.import.sudoPassword'))" />
                </template>
                <v-expansion-panels variant="accordion" class="mt-3">
                  <v-expansion-panel :title="t(!form.keysOnly ? 'infra.addServer.showScript' : hasCommand ? 'infra.addServer.showScriptKeys' : 'infra.addServer.showScriptBefore')">
                    <v-expansion-panel-text>
                      <!-- The script needs the arguments the command gives it: pasted as it is, it sets up nothing. -->
                      <p v-if="form.keysOnly" class="text-body-2 mb-2" data-testid="add-server-script-reading">{{ hasCommand ? t('infra.addServer.scriptReadingAbove') : t('infra.addServer.scriptReading', { button: goLabel }) }}</p>
                      <CopyBox :text="BOOTSTRAP_SCRIPT" :read-only="!hasCommand" testid="add-server-script" />
                    </v-expansion-panel-text>
                  </v-expansion-panel>
                </v-expansion-panels>
              </div>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>

        <p class="text-caption text-medium-emphasis mt-4 mb-0">{{ t(form.keysOnly ? 'infra.addServer.keysNote' : 'infra.addServer.passwordNote', { min: BOOTSTRAP_TTL_MINUTES }) }}</p>
        <div class="next-row mt-4">
          <MissingFields id="add-server-missing" :items="missing" />
          <v-btn color="primary" size="large" :aria-describedby="missing.length ? 'add-server-missing' : undefined" :disabled="!!missing.length || (!!keyGate.changed.length && !form.keysOnly) || !!keyMismatch || retryLocked" :loading="busy || acting" data-testid="add-server-go" @click="go">
            {{ goLabel }}
          </v-btn>
        </div>
      </v-card>
    </div>
  </div>
</template>

<style scoped>
.wizard { max-width: 760px; }
/* Scrolled to: clear of the app bar. */
.wizard, .command-box { scroll-margin-top: 80px; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) 160px; gap: var(--field-gap) 12px; align-items: start; }
.row2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 12px; align-items: start; }
@media (max-width: 599px) {
  .row, .row2 { grid-template-columns: minmax(0, 1fr); }
}
.next-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px 16px; }
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.progress, .checks { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
.progress li, .checks li { display: flex; align-items: center; gap: 8px; }
.p-done, .c-ok { color: rgb(var(--v-theme-success)); }
.p-now { color: rgb(var(--v-theme-primary)); font-weight: 600; }
.p-todo { color: rgba(var(--v-theme-on-surface), .5); }
.p-failed { color: rgb(var(--v-theme-error)); font-weight: 600; }
.c-failed { color: rgb(var(--v-theme-error)); }
.c-pending { color: rgba(var(--v-theme-on-surface), .7); }
.fp { word-break: break-all; }
</style>
