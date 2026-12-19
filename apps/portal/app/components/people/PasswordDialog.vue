<script setup lang="ts">
import { ACCOUNT_SET_COOLING_DAYS, failedPasswordRules, type AccountsView, type Person } from '@yoda/shared'
import { computed, ref, useI18n, watch } from '#imports'
import AppDialog from '../AppDialog.vue'
import { accountFailure, generatePassword, accountRuleText } from '~/utils/accounts'

/**
 * Admin → People → a person → ตั้งรหัสผ่านชั่วคราว (1.104.0): a temporary password (the person sets their own at the
 * next sign-in) or Keycloak's email to set one; either way their Keycloak sessions end. Never for a directory account
 * (its password is in AD/LDAP) or the admin's own.
 */
const props = defineProps<{ modelValue: boolean; person: Person | null; view: AccountsView }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; done: [method: 'password' | 'invite']; reauth: [] }>()
const { t } = useI18n()
const api = useApi()

const method = ref<'password' | 'invite'>('password')
const password = ref('')
const show = ref(false)
const tried = ref(false)
const busy = ref(false)
const error = ref<{ text: string; rules: string[]; detail: string } | null>(null)
const done = ref<{ method: 'password' | 'invite'; password: string } | null>(null)

/** Another administrator, or HR rights this administrator lacks: only the email to the person's own address. */
const guard = computed(() => (props.person ? props.view.guarded?.[props.person.id] : undefined))

watch(() => props.modelValue, (open) => {
  if (open) {
    if (guard.value) method.value = 'invite'
    return
  }
  password.value = ''
  method.value = 'password'
  show.value = false
  tried.value = false
  error.value = null
  done.value = null
})

const canEmail = computed(() => props.view.smtp && !!props.person?.email)
const failed = computed(() => (method.value === 'password' ? failedPasswordRules(props.view.passwordPolicy, password.value, { username: props.person?.username, email: props.person?.email }) : []))
const rules = computed(() => props.view.passwordPolicy.filter(r => r.kind !== 'passwordHistory' && r.kind !== 'passwordBlacklist').map(r => ({ ...r, ...accountRuleText(r), ok: !failed.value.includes(r.kind) })))
const passwordError = computed(() => (method.value !== 'password' ? '' : !password.value ? t('people.account.error.password_required') : failed.value.length ? t('people.account.error.password_policy') : ''))

function generate() {
  password.value = generatePassword(props.view.passwordPolicy)
  show.value = true
}

async function submit() {
  tried.value = true
  error.value = null
  if (!props.person || passwordError.value) return
  busy.value = true
  try {
    await api(`/admin/accounts/${props.person.id}/password`, { method: 'POST', body: method.value === 'password' ? { method: 'password', password: password.value } : { method: 'invite' } })
    done.value = { method: method.value, password: password.value }
    password.value = ''
    emit('done', method.value)
  } catch (e) {
    const f = accountFailure(e)
    if (f.reauth) {
      emit('reauth')
      return
    }
    error.value = {
      text: t(f.key, { minutes: Math.max(1, Math.ceil((f.retryAfter ?? 60) / 60)) }),
      rules: f.rules.map(k => t(`people.account.rule.${k}`, { n: props.view.passwordPolicy.find(r => r.kind === k)?.value ?? '' })),
      detail: f.detail,
    }
  } finally {
    busy.value = false
  }
}

async function copy() {
  if (done.value?.password) await navigator.clipboard?.writeText(done.value.password).catch(() => {})
}
</script>

<template>
  <AppDialog :model-value="modelValue" :busy="busy" :dirty="!!password && !done" size="form" data-testid="password-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <template #title>{{ t('people.account.resetTitle') }} <em>{{ person?.displayName }}</em></template>
    <div v-if="done" data-testid="password-done">
      <v-alert type="success" variant="tonal" density="compact" class="mb-3">
        {{ done.method === 'password' ? t('people.account.resetDone', { name: person?.displayName }) : t('people.account.resetEmailDone', { email: person?.email }) }}
      </v-alert>
      <div v-if="done.method === 'password'" class="d-flex align-center ga-2 mb-2">
        <code class="reset-secret">{{ show ? done.password : '•'.repeat(Math.min(done.password.length, 16)) }}</code>
        <v-btn size="x-small" variant="text" :icon="show ? 'mdi-eye-off-outline' : 'mdi-eye-outline'" :aria-label="t(show ? 'people.account.hidePassword' : 'people.account.showPassword')" @click="show = !show" />
        <v-btn size="x-small" variant="text" icon="mdi-content-copy" :aria-label="t('people.account.copyPassword')" @click="copy" />
      </div>
      <p class="text-caption text-medium-emphasis mb-0">{{ t('people.account.resetSessions') }}</p>
    </div>
    <div v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="password-error">
        {{ error.text }}
        <ul v-if="error.rules.length" class="mt-1 mb-0 pl-4"><li v-for="r in error.rules" :key="r">{{ r }}</li></ul>
        <div v-if="error.detail" class="text-caption mt-1">{{ t('people.account.keycloakSaid', { detail: error.detail }) }}</div>
      </v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ person?.username }}<template v-if="person?.email"> · {{ person.email }}</template></p>
      <v-btn-toggle v-model="method" mandatory divided density="compact" variant="outlined" color="primary" class="mb-3" data-testid="password-method">
        <v-btn value="password" :disabled="!!guard" data-testid="password-method-password">{{ t('people.account.methodPassword') }}</v-btn>
        <v-btn value="invite" :disabled="!canEmail" data-testid="password-method-invite">{{ t('people.account.methodEmail') }}</v-btn>
      </v-btn-toggle>
      <p v-if="guard" class="text-caption text-medium-emphasis mt-n1 mb-3" data-testid="password-guard">{{ t(`people.account.guard.${guard}`) }}</p>
      <p v-if="!canEmail" class="text-caption text-medium-emphasis mt-n1 mb-3">{{ view.smtp ? t('people.account.noEmailOnFile') : t('people.account.noSmtp') }}</p>
      <template v-if="method === 'password'">
        <v-text-field
          v-model="password"
          autofocus
          :type="show ? 'text' : 'password'"
          :label="t('people.account.tempPassword')"
          :error-messages="tried ? passwordError : ''"
          autocomplete="new-password"
          spellcheck="false"
          data-testid="password-input"
        >
          <template #append-inner>
            <v-btn size="small" variant="text" :icon="show ? 'mdi-eye-off-outline' : 'mdi-eye-outline'" :aria-label="t(show ? 'people.account.hidePassword' : 'people.account.showPassword')" @click="show = !show" />
          </template>
        </v-text-field>
        <div class="d-flex align-start ga-3 mb-2">
          <ul v-if="rules.length" class="reset-rules">
            <li v-for="r in rules" :key="r.kind" :class="{ 'reset-rules--ok': r.ok && password, 'reset-rules--bad': !r.ok && password }">
              <v-icon :icon="!password ? 'mdi-circle-small' : r.ok ? 'mdi-check-circle' : 'mdi-close-circle'" size="small" /> {{ t(r.key, { n: r.n }) }}
            </li>
          </ul>
          <v-btn class="ml-auto flex-shrink-0" size="small" variant="tonal" color="primary" prepend-icon="mdi-dice-multiple-outline" @click="generate">{{ t('people.account.generate') }}</v-btn>
        </div>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('people.account.tempPasswordHint') }}</p>
        <p class="text-caption text-warning mb-0 mt-1" data-testid="password-cooling-hint">{{ t('people.account.coolingHint', { days: ACCOUNT_SET_COOLING_DAYS }) }}</p>
      </template>
      <p v-else class="text-caption text-medium-emphasis mb-0">{{ t('people.account.resetEmailHint') }}</p>
    </div>
    <template #actions>
      <v-btn v-if="done" color="primary" variant="flat" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <template v-else>
        <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!!guard && !canEmail" data-testid="password-submit" @click="submit">{{ method === 'password' ? t('people.account.resetSubmit') : t('people.account.resetEmailSubmit') }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>

<style scoped>
.reset-rules { list-style: none; margin: 0; padding: 0; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.reset-rules li { display: flex; align-items: center; gap: 4px; }
.reset-rules--ok { color: rgb(var(--v-theme-success)); }
.reset-rules--bad { color: rgb(var(--v-theme-error)); }
.reset-secret { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9375rem; padding: 4px 8px; border-radius: 6px; background: rgb(var(--v-theme-background)); }
</style>
