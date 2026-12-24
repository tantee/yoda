<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import type { CredentialScope, InfraCredential, InfraSite, SudoMode } from '@yoda/shared'

/**
 * สร้างกุญแจใหม่ (1.101.0, the recommended way): a runner of the site makes an ed25519 key and seals it to the site's
 * runner keys; nobody ever holds the private half. The dialog shows the `authorized_keys` line to install (with
 * `from=` and the restrictions) once the runner has made it.
 */
const LOGIN_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ sites: InfraSite[] }>()
const emit = defineEmits<{ created: [c: InfraCredential] }>()
const { t } = useI18n()
const api = useApi()
const busy = ref(false)
const error = ref('')
const siteId = ref<string | null>(null)
const name = ref('')
const loginUser = ref('yoda-ops')
const sudoMode = ref<SudoMode>('none')
/** The site lists no runner addresses: the key would work from anywhere; only with this acknowledgement (audited). */
const anyAddressAck = ref(false)
const scopeKind = ref<CredentialScope['kind']>('site')
const tags = ref('')
const rotateDays = ref(180)
const made = ref<InfraCredential | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null

watch(open, (v) => {
  if (!v) return
  error.value = ''
  made.value = null
  siteId.value = props.sites.length === 1 ? props.sites[0]!.id : null
  name.value = ''
  loginUser.value = 'yoda-ops'
  sudoMode.value = 'none'
  anyAddressAck.value = false
  scopeKind.value = 'site'
  tags.value = ''
  rotateDays.value = 180
})
onBeforeUnmount(() => timer && clearTimeout(timer))
const siteItems = computed(() => props.sites.map((s) => ({ value: s.id, title: s.name, subtitle: s.runners.length ? s.runners.map((r) => r.name).join(', ') : t('infra.vault.sites.noRunner') })))
const site = computed(() => props.sites.find((s) => s.id === siteId.value) ?? null)
const sudoItems = computed(() => (['none', 'nopasswd', 'root'] as const).map((v) => ({ value: v, title: t(`infra.vault.sudo.${v}`) })))
const scopeItems = computed(() => (['site', 'tags'] as const).map((v) => ({ value: v, title: t(`infra.vault.scope.${v}`) })))
const scope = computed<CredentialScope | null>(() => {
  if (scopeKind.value === 'site') return { kind: 'site' }
  const list = tags.value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
  return list.length ? { kind: 'tags', tags: list } : null
})
const noFrom = computed(() => !!site.value && !site.value.fromAddresses.length)
/** What still has to be filled in or ticked, in the form's order. */
const missing = computed(() => [
  ...(siteId.value ? [] : [t('infra.vault.site')]),
  ...(noFrom.value && !anyAddressAck.value ? [t('infra.vault.generate.missingNoFromAck')] : []),
  ...missingText(t, t('infra.vault.name'), name.value),
  ...missingText(t, t('infra.vault.loginUser'), loginUser.value),
  ...(scope.value ? [] : [t('infra.vault.tags')]),
])
const loginBad = computed(() => !!loginUser.value.trim() && !LOGIN_USER.test(loginUser.value.trim()))
// A site without a runner says so in its own alert.
const canSubmit = computed(() => !missing.value.length && !loginBad.value && !!site.value?.runners.length)

async function poll(id: string) {
  try {
    const c = await api<InfraCredential>(`/infra/credentials/${id}`)
    made.value = c
    if (c.status === 'pending' && open.value) timer = setTimeout(() => poll(id), 2500)
    else emit('created', c)
  } catch {
    if (open.value) timer = setTimeout(() => poll(id), 5000)
  }
}

async function submit() {
  if (!canSubmit.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const c = await api<InfraCredential>('/infra/credentials/generate', {
      method: 'POST',
      body: { siteId: siteId.value, name: name.value.trim(), loginUser: loginUser.value.trim(), sudoMode: sudoMode.value, scope: scope.value, rotateDays: rotateDays.value, allowAnyAddress: noFrom.value && anyAddressAck.value },
    })
    made.value = c
    void poll(c.id)
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`infra.vault.reason.${reason}`, t(errorKey(e))) : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
const copied = ref(false)
async function copy() {
  if (!made.value?.authorizedKeysLine) return
  await navigator.clipboard.writeText(made.value.authorizedKeysLine)
  copied.value = true
  setTimeout(() => (copied.value = false), 2000)
}
</script>

<template>
  <AppDialog v-model="open" :title="t('infra.vault.generate.title')" size="form" :busy="busy" :dirty="!!name.trim() && !made" data-testid="infra-generate-dialog">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <template v-if="!made">
      <p class="text-body-2 text-medium-emphasis">{{ t('infra.vault.generate.intro') }}</p>
      <v-select v-model="siteId" :items="siteItems" :label="t('infra.vault.site')" />
      <v-alert v-if="site && !site.runners.length" type="warning" variant="tonal" density="compact" class="mb-4">{{ t('infra.vault.generate.noRunner') }}</v-alert>
      <v-alert v-if="noFrom" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="infra-generate-no-from">
        {{ t('infra.vault.generate.noFrom') }}
        <v-checkbox v-model="anyAddressAck" density="compact" hide-details :label="t('infra.vault.generate.noFromAck')" data-testid="infra-generate-no-from-ack" />
      </v-alert>
      <v-text-field v-model="name" :label="t('infra.vault.name')" :hint="t('infra.vault.nameHint')" persistent-hint maxlength="120" class="mb-2" />
      <v-text-field v-model="loginUser" :label="t('infra.vault.loginUser')" :hint="t('infra.vault.generate.loginHint')" persistent-hint :error-messages="loginBad ? [t('infra.vault.loginUserBad')] : []" spellcheck="false" autocapitalize="off" class="mb-2" />
      <v-select v-model="sudoMode" :items="sudoItems" :label="t('infra.vault.sudoMode')" :hint="t('infra.vault.generate.sudoHint')" persistent-hint class="mb-2" />
      <v-select v-model="scopeKind" :items="scopeItems" :label="t('infra.vault.scopeLabel')" />
      <v-text-field v-if="scopeKind === 'tags'" v-model="tags" :label="t('infra.vault.tags')" :hint="t('infra.vault.tagsHint')" persistent-hint class="mb-2" />
      <v-text-field v-model.number="rotateDays" type="number" min="7" max="3650" :label="t('infra.vault.rotateDays')" :suffix="t('infra.vault.days')" class="rotate" />
    </template>
    <template v-else>
      <div v-if="made.status === 'pending'" class="d-flex align-center ga-3 mb-4" data-testid="infra-generate-pending">
        <v-progress-circular indeterminate size="20" width="2" />
        <span class="text-body-2">{{ t('infra.vault.generate.waiting') }}</span>
      </div>
      <template v-else>
        <v-alert type="success" variant="tonal" density="compact" class="mb-4">{{ t('infra.vault.generate.done', { fp: made.fingerprint ?? '' }) }}</v-alert>
        <p class="text-body-2">{{ t('infra.vault.generate.install', { user: made.loginUser ?? '' }) }}</p>
        <pre class="ak-line" data-testid="infra-authorized-keys">{{ made.authorizedKeysLine }}</pre>
        <v-btn size="small" variant="tonal" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" class="mt-2" @click="copy">{{ copied ? t('infra.vault.copied') : t('infra.vault.copy') }}</v-btn>
        <p class="text-caption text-medium-emphasis mt-3 mb-0">{{ t('infra.vault.generate.next') }}</p>
      </template>
    </template>
    <template #start><MissingFields v-if="!made" id="infra-generate-missing" :items="missing" /></template>
    <template #actions>
      <template v-if="!made">
        <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="missing.length ? 'infra-generate-missing' : undefined" :disabled="!canSubmit" :loading="busy" data-testid="infra-generate-submit" @click="submit">{{ t('infra.vault.generate.submit') }}</v-btn>
      </template>
      <v-btn v-else color="primary" @click="open = false">{{ t('common.close') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.ak-line { white-space: pre-wrap; word-break: break-all; font-size: 12px; padding: 8px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), 0.05); margin: 0; }
.rotate { max-width: 220px; }
</style>
