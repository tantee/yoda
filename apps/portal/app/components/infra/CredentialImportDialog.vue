<script setup lang="ts">
import type { CredentialScope, InfraCredential, InfraSite, SealedValue, SealKey, SudoMode } from '@yoda/shared'
import { SealKeyMismatch, checkSealKeys, privateKeyProblem, rememberRunnerKeys, runnerKeyChanges, sealForSite, shortFingerprint } from '~/utils/infraSsh'

/**
 * นำเข้า (import) or แทนที่ (replace) a credential (1.101.0): the value is sealed here, in the browser, to every
 * confirmed runner key of the site, and only the sealed copies are sent. The field is cleared after sealing; core
 * cannot open what it stores, and nobody can view it again. Keys: OpenSSH format without a passphrase; RSA 3072+.
 *
 * Security review of #205 (M1): each runner key's fingerprint is recomputed here before sealing, the fingerprints are
 * shown, and a key that changed since this browser last sealed for the site must be acknowledged first.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ sites: InfraSite[]; credentials: InfraCredential[]; replacing?: InfraCredential | null }>()
const emit = defineEmits<{ saved: [c: InfraCredential] }>()
const { t } = useI18n()
const api = useApi()
const busy = ref(false)
const error = ref('')
const kind = ref<'ssh_key' | 'password' | 'sudo'>('ssh_key')
const siteId = ref<string | null>(null)
const name = ref('')
const loginUser = ref('')
const sudoMode = ref<SudoMode>('none')
const boundTo = ref<string | null>(null)
const scopeKind = ref<CredentialScope['kind']>('site')
const tags = ref('')
const rotateDays = ref(180)
const secret = ref('')
const keyInfo = ref<{ problem: string | null; publicKey: string | null; fingerprint: string | null } | null>(null)
const keys = ref<SealKey[]>([])
/** A key whose fingerprint is not the hash of its public key (refused), and keys new since this browser's last seal. */
const keyMismatch = ref<string | null>(null)
const keyChanges = ref<{ known: boolean; changed: SealKey[] }>({ known: false, changed: [] })
const keysAck = ref(false)

watch(open, async (v) => {
  secret.value = ''
  keyInfo.value = null
  if (!v) return
  error.value = ''
  const r = props.replacing
  kind.value = r ? r.kind : 'ssh_key'
  siteId.value = r?.siteId ?? (props.sites.length === 1 ? props.sites[0]!.id : null)
  name.value = r?.name ?? ''
  loginUser.value = r?.loginUser ?? ''
  sudoMode.value = r?.sudoMode ?? 'none'
  boundTo.value = r?.boundTo ?? null
  scopeKind.value = 'site'
  tags.value = ''
  rotateDays.value = 180
})
watch(siteId, async (id) => {
  keys.value = id ? await api<SealKey[]>(`/infra/sites/${id}/seal-keys`).catch(() => []) : []
  keyMismatch.value = null
  keysAck.value = false
  try {
    await checkSealKeys(keys.value)
  } catch (e) {
    keyMismatch.value = e instanceof SealKeyMismatch ? e.runnerName : '?'
  }
  keyChanges.value = id ? runnerKeyChanges(id, keys.value) : { known: false, changed: [] }
})
watch([secret, kind], async ([text, k]) => {
  keyInfo.value = k === 'ssh_key' && text.trim() ? await privateKeyProblem(text) : null
})

const kindItems = computed(() => (['ssh_key', 'password', 'sudo'] as const).map((v) => ({ value: v, title: t(`infra.vault.kind.${v}`) })))
const siteItems = computed(() => props.sites.map((s) => ({ value: s.id, title: s.name })))
const sudoItems = computed(() => (kind.value === 'ssh_key' || kind.value === 'password' ? (['nopasswd', 'password', 'root', 'none'] as const) : []).map((v) => ({ value: v, title: t(`infra.vault.sudo.${v}`) })))
const loginItems = computed(() => props.credentials.filter((c) => c.siteId === siteId.value && c.kind !== 'sudo' && c.status === 'active').map((c) => ({ value: c.id, title: c.name })))
const scopeItems = computed(() => (['site', 'tags'] as const).map((v) => ({ value: v, title: t(`infra.vault.scope.${v}`) })))
const scope = computed<CredentialScope | null>(() => {
  if (scopeKind.value === 'site') return { kind: 'site' }
  const list = tags.value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
  return list.length ? { kind: 'tags', tags: list } : null
})
const replacing = computed(() => !!props.replacing)
const canSubmit = computed(() => {
  if (!siteId.value || !keys.value.length || !secret.value || keyMismatch.value) return false
  if (keyChanges.value.changed.length && !keysAck.value) return false
  if (kind.value === 'ssh_key' && (!keyInfo.value || keyInfo.value.problem)) return false
  if (replacing.value) return true
  if (!name.value.trim() || !scope.value) return false
  if (kind.value === 'sudo') return !!boundTo.value
  return /^[a-z_][a-z0-9_.-]{0,31}$/i.test(loginUser.value.trim())
})

async function submit() {
  if (!canSubmit.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const id = props.replacing?.id ?? crypto.randomUUID()
    const value: SealedValue = kind.value === 'ssh_key' ? { kind: 'ssh_key', privateKey: `${secret.value.trim()}\n` } : { kind: kind.value, password: secret.value }
    // A replaced value is sealed for the next generation (an older seal put back no longer opens).
    const generation = props.replacing ? props.replacing.generation + 1 : 1
    const seals = await sealForSite(keys.value, id, value, generation)
    // The value is not kept: only the sealed copies leave this page.
    secret.value = ''
    const publicKey = kind.value === 'ssh_key' ? keyInfo.value!.publicKey! : undefined
    let c: InfraCredential
    if (props.replacing) c = await api<InfraCredential>(`/infra/credentials/${id}/replace`, { method: 'POST', body: { publicKey, generation, seals } })
    else {
      const meta = { id, siteId: siteId.value, name: name.value.trim(), scope: scope.value, rotateDays: rotateDays.value, seals }
      const body = kind.value === 'sudo' ? { ...meta, kind: 'sudo', boundTo: boundTo.value } : { ...meta, kind: kind.value, loginUser: loginUser.value.trim(), sudoMode: sudoMode.value, ...(publicKey ? { publicKey } : {}) }
      c = await api<InfraCredential>('/infra/credentials', { method: 'POST', body })
    }
    rememberRunnerKeys(siteId.value!, keys.value)
    emit('saved', c)
    open.value = false
  } catch (e) {
    if (e instanceof SealKeyMismatch) {
      error.value = t('infra.vault.import.keyMismatch', { name: e.runnerName })
      return
    }
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`infra.vault.reason.${reason}`, t(errorKey(e))) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="replacing ? t('infra.vault.import.replaceTitle', { name: replacing ? props.replacing!.name : '' }) : t('infra.vault.import.title')" size="form" :busy="busy" :dirty="!!secret" data-testid="infra-import-dialog">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <v-alert type="info" variant="tonal" density="compact" class="mb-4">{{ t('infra.vault.import.sealNote') }}</v-alert>
    <template v-if="!replacing">
      <v-select v-model="kind" :items="kindItems" :label="t('infra.vault.kindLabel')" />
      <v-select v-model="siteId" :items="siteItems" :label="t('infra.vault.site')" />
      <v-text-field v-model="name" :label="t('infra.vault.name')" maxlength="120" />
      <template v-if="kind !== 'sudo'">
        <v-text-field v-model="loginUser" :label="t('infra.vault.loginUser')" spellcheck="false" autocapitalize="off" />
        <v-select v-model="sudoMode" :items="sudoItems" :label="t('infra.vault.sudoMode')" />
        <v-select v-model="scopeKind" :items="scopeItems" :label="t('infra.vault.scopeLabel')" />
        <v-text-field v-if="scopeKind === 'tags'" v-model="tags" :label="t('infra.vault.tags')" :hint="t('infra.vault.tagsHint')" persistent-hint class="mb-2" />
      </template>
      <v-select v-else v-model="boundTo" :items="loginItems" :label="t('infra.vault.boundTo')" :hint="t('infra.vault.boundToHint')" persistent-hint class="mb-2" />
    </template>
    <v-alert v-if="siteId && !keys.length" type="warning" variant="tonal" density="compact" class="mb-4">{{ t('infra.vault.import.noKeys') }}</v-alert>
    <template v-else-if="keys.length">
      <v-alert v-if="keyMismatch" type="error" variant="tonal" density="compact" class="mb-2" data-testid="infra-import-key-mismatch">{{ t('infra.vault.import.keyMismatch', { name: keyMismatch }) }}</v-alert>
      <p class="text-caption text-medium-emphasis mb-1">{{ t('infra.vault.import.sealToKeys') }}</p>
      <ul class="text-caption mb-2 seal-keys" data-testid="infra-import-seal-keys">
        <li v-for="k in keys" :key="k.runnerId">
          {{ k.runnerName }} · <code :title="k.fingerprint">{{ k.fingerprint }}</code>
          <v-chip v-if="keyChanges.changed.some((c) => c.runnerId === k.runnerId)" size="x-small" color="warning" variant="tonal" class="ml-1">{{ keyChanges.known ? t('infra.vault.import.keyChanged') : t('infra.vault.import.keyNew') }}</v-chip>
        </li>
      </ul>
      <v-checkbox
        v-if="keyChanges.changed.length"
        v-model="keysAck"
        density="compact"
        hide-details
        class="mb-2"
        :label="t('infra.vault.import.keysAck', { fps: keyChanges.changed.map((k) => shortFingerprint(k.fingerprint)).join(', ') })"
        data-testid="infra-import-keys-ack"
      />
    </template>
    <v-textarea
      v-if="kind === 'ssh_key'"
      v-model="secret"
      :label="t('infra.vault.import.privateKey')"
      rows="5"
      spellcheck="false"
      autocomplete="off"
      class="secret"
      data-testid="infra-import-secret"
    />
    <v-text-field v-else v-model="secret" type="password" autocomplete="new-password" :label="kind === 'sudo' ? t('infra.vault.import.sudoPassword') : t('infra.vault.import.password')" data-testid="infra-import-secret" />
    <p v-if="keyInfo?.problem" class="text-caption text-error mt-n2" data-testid="infra-import-problem">{{ t(`infra.vault.import.problem.${keyInfo.problem}`) }}</p>
    <p v-else-if="keyInfo?.fingerprint" class="text-caption text-medium-emphasis mt-n2">{{ t('infra.vault.import.keyFingerprint', { fp: keyInfo.fingerprint }) }}</p>
    <p v-if="!replacing && kind === 'password'" class="text-caption text-warning">{{ t('infra.vault.import.passwordNote') }}</p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" :disabled="!canSubmit" :loading="busy" data-testid="infra-import-submit" @click="submit">{{ t('infra.vault.import.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.secret :deep(textarea) { font-family: ui-monospace, monospace; font-size: 12px; }
.seal-keys { padding-left: 1.2em; }
.seal-keys code { word-break: break-all; }
</style>
