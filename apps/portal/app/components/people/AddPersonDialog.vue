<script setup lang="ts">
import { failedPasswordRules, type AccountCreateBody, type AccountCreated, type AccountsView, type OrgUnit } from '@yoda/shared'
import { computed, reactive, ref, useI18n, watch } from '#imports'
import AppDialog from '../AppDialog.vue'
import { accountFailure, EMAIL_RE, generatePassword, accountRuleText, usernameProblem } from '~/utils/accounts'

/**
 * Admin → People → เพิ่มบุคลากร (1.105.0): a local account in the built-in Keycloak, made by core through its service
 * account. The temporary password is typed (or generated) here once and sent with the request; it is never kept
 * after the dialog closes. An administrator who is also an HR admin can make the HR staff record in the same step.
 * The page checks re-authentication before it opens this (`reauth` is emitted if core still asks for it).
 */
const props = defineProps<{ modelValue: boolean; view: AccountsView; hrAdmin: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; added: [created: AccountCreated]; reauth: [] }>()
const { t } = useI18n()
const api = useApi()

const blank = () => ({
  username: '',
  firstName: '',
  lastName: '',
  email: '',
  access: 'staff' as 'staff' | 'requester',
  method: 'password' as 'password' | 'invite',
  password: '',
  personRecord: true,
  staffRecord: false,
  employeeId: '',
  position: '',
  unitId: null as string | null,
})
const form = reactive(blank())
const showPassword = ref(false)
const tried = ref(false)
const busy = ref(false)
const error = ref<{ text: string; rules: string[]; detail: string } | null>(null)
const done = ref<{ created: AccountCreated; name: string; email: string; password: string } | null>(null)
const units = ref<OrgUnit[]>([])

watch(() => props.modelValue, (open) => {
  if (!open) {
    // The password leaves memory with the dialog.
    Object.assign(form, blank())
    done.value = null
    error.value = null
    tried.value = false
    showPassword.value = false
    return
  }
  if (props.hrAdmin && !units.value.length) api<OrgUnit[]>('/hr/units').then(u => { units.value = u.filter(x => !x.activeTo) }).catch(() => {})
})
// The employee ID follows the username until the admin types one (an employee-ID style username is common).
const employeeIdTouched = ref(false)
watch(() => form.username, (u) => { if (!employeeIdTouched.value) form.employeeId = u.trim() })
watch(() => form.personRecord, (on) => { if (!on) form.staffRecord = false })

const usernameError = computed(() => {
  const k = usernameProblem(form.username, props.view.username)
  return k ? t(k, { min: props.view.username.min, max: props.view.username.max }) : ''
})
const emailError = computed(() => {
  if (!form.email.trim()) return form.method === 'invite' ? t('people.account.error.email_required') : ''
  return EMAIL_RE.test(form.email.trim()) ? '' : t('people.account.error.email_invalid')
})
const firstNameError = computed(() => (form.firstName.trim() ? '' : t('people.account.error.firstName_required')))
const failedRules = computed(() =>
  form.method === 'password' ? failedPasswordRules(props.view.passwordPolicy, form.password, { username: form.username.trim().toLowerCase(), email: form.email.trim() || null }) : [],
)
const passwordError = computed(() => (form.method !== 'password' ? '' : !form.password ? t('people.account.error.password_required') : failedRules.value.length ? t('people.account.error.password_policy') : ''))
const employeeError = computed(() => (form.staffRecord && !form.employeeId.trim() ? t('people.account.error.employeeId_required') : ''))
const valid = computed(() => !usernameError.value && !emailError.value && !firstNameError.value && !passwordError.value && !employeeError.value)
const dirty = computed(() => !done.value && !!(form.username || form.firstName || form.lastName || form.email || form.password))
const show = (msg: string) => (tried.value ? msg : '')
const rules = computed(() => props.view.passwordPolicy.filter(r => r.kind !== 'passwordHistory' && r.kind !== 'passwordBlacklist').map(r => ({ ...r, ...accountRuleText(r), ok: !failedRules.value.includes(r.kind) })))
const unitItems = computed(() => [{ value: null, title: t('people.account.unitNone') }, ...units.value.map(u => ({ value: u.id, title: u.nameTh }))])

function generate() {
  form.password = generatePassword(props.view.passwordPolicy)
  showPassword.value = true
}

async function submit() {
  tried.value = true
  error.value = null
  if (!valid.value) return
  const body: AccountCreateBody = {
    username: form.username.trim(),
    firstName: form.firstName.trim(),
    lastName: form.lastName.trim(),
    email: form.email.trim() || null,
    access: form.access,
    method: form.method,
    ...(form.method === 'password' ? { password: form.password } : {}),
    personRecord: form.personRecord,
    staffRecord: form.staffRecord ? { employeeId: form.employeeId.trim(), position: form.position.trim(), unitId: form.unitId } : null,
  }
  busy.value = true
  try {
    const created = await api<AccountCreated>('/admin/accounts', { method: 'POST', body })
    done.value = { created, name: `${body.firstName} ${body.lastName ?? ''}`.trim(), email: body.email ?? '', password: form.password }
    form.password = ''
    emit('added', created)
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

async function copyPassword() {
  if (done.value?.password) await navigator.clipboard?.writeText(done.value.password).catch(() => {})
}
</script>

<template>
  <AppDialog :model-value="modelValue" :busy="busy" :dirty="dirty" size="form" scrollable data-testid="add-person-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <template #title>{{ done ? t('people.account.addedTitle') : t('people.account.addTitle') }}</template>

    <!-- Added: what to tell the person -->
    <div v-if="done" data-testid="add-person-done">
      <v-alert type="success" variant="tonal" density="compact" class="mb-4">
        {{ t('people.account.added', { name: done.name, username: done.created.username }) }}
      </v-alert>
      <template v-if="done.created.method === 'password'">
        <p class="text-body-2 mb-3">{{ t('people.account.addedPassword') }}</p>
        <div class="account-secret mb-3">
          <div class="account-secret__row"><span class="text-medium-emphasis">{{ t('people.account.username') }}</span><code data-testid="add-person-done-username">{{ done.created.username }}</code></div>
          <div class="account-secret__row">
            <span class="text-medium-emphasis">{{ t('people.account.tempPassword') }}</span>
            <code>{{ showPassword ? done.password : '•'.repeat(Math.min(done.password.length, 16)) }}</code>
            <span class="ml-auto d-flex ga-1">
              <v-btn size="x-small" variant="text" :icon="showPassword ? 'mdi-eye-off-outline' : 'mdi-eye-outline'" :aria-label="t(showPassword ? 'people.account.hidePassword' : 'people.account.showPassword')" @click="showPassword = !showPassword" />
              <v-btn size="x-small" variant="text" icon="mdi-content-copy" :aria-label="t('people.account.copyPassword')" data-testid="add-person-copy" @click="copyPassword" />
            </span>
          </div>
        </div>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('people.account.addedPasswordNote') }}</p>
      </template>
      <p v-else class="text-body-2 mb-0">{{ t('people.account.addedInvite', { email: done.email }) }}</p>
      <p v-if="!done.created.personId" class="text-caption text-medium-emphasis mt-3 mb-0">{{ t('people.account.addedNoRecord') }}</p>
    </div>

    <!-- The form -->
    <div v-else>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="add-person-error">
        {{ error.text }}
        <ul v-if="error.rules.length" class="mt-1 mb-0 pl-4">
          <li v-for="r in error.rules" :key="r">{{ r }}</li>
        </ul>
        <div v-if="error.detail" class="text-caption mt-1">{{ t('people.account.keycloakSaid', { detail: error.detail }) }}</div>
      </v-alert>
      <v-alert v-if="view.directory.connected" type="info" variant="tonal" density="compact" class="mb-4" data-testid="add-person-directory">
        {{ t('people.account.directoryNote', { names: view.directory.names.join(', ') }) }}
      </v-alert>

      <h3 class="account-section">{{ t('people.account.sectionAccount') }}</h3>
      <v-text-field
        v-model="form.username"
        autofocus
        :label="t('people.account.username')"
        :hint="t('people.account.usernameHint')"
        persistent-hint
        :error-messages="show(usernameError)"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        class="mb-3"
        data-testid="add-person-username"
      />
      <div class="account-row">
        <v-text-field v-model="form.firstName" :label="t('people.account.firstName')" :error-messages="show(firstNameError)" autocomplete="off" data-testid="add-person-first" />
        <v-text-field v-model="form.lastName" :label="t('people.account.lastName')" autocomplete="off" data-testid="add-person-last" />
      </div>
      <v-text-field
        v-model="form.email"
        type="email"
        :label="form.method === 'invite' ? t('people.account.email') : t('people.account.emailOptional')"
        :error-messages="show(emailError)"
        autocomplete="off"
        class="mb-1"
        data-testid="add-person-email"
      />

      <h3 class="account-section">{{ t('people.account.sectionAccess') }}</h3>
      <v-radio-group v-model="form.access" hide-details class="mb-3" data-testid="add-person-access">
        <v-radio value="staff" data-testid="add-person-access-staff">
          <template #label>
            <div>
              <div>{{ t('people.account.accessStaff') }}</div>
              <div class="text-caption text-medium-emphasis">{{ t('people.account.accessStaffHint', { group: view.staffGroup }) }}</div>
            </div>
          </template>
        </v-radio>
        <v-radio value="requester" data-testid="add-person-access-requester">
          <template #label>
            <div>
              <div>{{ t('people.account.accessRequester') }}</div>
              <div class="text-caption text-medium-emphasis">{{ t('people.account.accessRequesterHint') }}</div>
            </div>
          </template>
        </v-radio>
      </v-radio-group>

      <h3 class="account-section">{{ t('people.account.sectionPassword') }}</h3>
      <v-btn-toggle v-model="form.method" mandatory divided density="compact" variant="outlined" color="primary" class="mb-3" data-testid="add-person-method">
        <v-btn value="password" data-testid="add-person-method-password">{{ t('people.account.methodPassword') }}</v-btn>
        <v-btn value="invite" :disabled="!view.smtp" data-testid="add-person-method-invite">{{ t('people.account.methodInvite') }}</v-btn>
      </v-btn-toggle>
      <p v-if="!view.smtp" class="text-caption text-medium-emphasis mt-n1 mb-3" data-testid="add-person-no-smtp">{{ t('people.account.noSmtp') }}</p>
      <template v-if="form.method === 'password'">
        <v-text-field
          v-model="form.password"
          :type="showPassword ? 'text' : 'password'"
          :label="t('people.account.tempPassword')"
          :error-messages="show(passwordError)"
          autocomplete="new-password"
          spellcheck="false"
          data-testid="add-person-password"
        >
          <template #append-inner>
            <v-btn size="small" variant="text" :icon="showPassword ? 'mdi-eye-off-outline' : 'mdi-eye-outline'" :aria-label="t(showPassword ? 'people.account.hidePassword' : 'people.account.showPassword')" @click="showPassword = !showPassword" />
          </template>
        </v-text-field>
        <div class="d-flex align-start ga-3 mb-2">
          <ul v-if="rules.length" class="account-rules" data-testid="add-person-rules">
            <li v-for="r in rules" :key="r.kind" :class="{ 'account-rules--ok': r.ok && form.password, 'account-rules--bad': !r.ok && form.password }">
              <v-icon :icon="!form.password ? 'mdi-circle-small' : r.ok ? 'mdi-check-circle' : 'mdi-close-circle'" size="small" />
              {{ t(r.key, { n: r.n }) }}
            </li>
          </ul>
          <v-btn class="ml-auto flex-shrink-0" size="small" variant="tonal" color="primary" prepend-icon="mdi-dice-multiple-outline" data-testid="add-person-generate" @click="generate">{{ t('people.account.generate') }}</v-btn>
        </div>
        <p class="text-caption text-medium-emphasis mb-1">{{ t('people.account.tempPasswordHint') }}</p>
      </template>
      <p v-else class="text-caption text-medium-emphasis mb-1">{{ t('people.account.inviteHint') }}</p>

      <h3 class="account-section">{{ t('people.account.sectionYoda') }}</h3>
      <v-checkbox v-model="form.personRecord" hide-details density="compact" color="primary" data-testid="add-person-record">
        <template #label>
          <div>
            <div>{{ t('people.account.personRecord') }}</div>
            <div class="text-caption text-medium-emphasis">{{ t('people.account.personRecordHint') }}</div>
          </div>
        </template>
      </v-checkbox>
      <template v-if="hrAdmin">
        <v-checkbox v-model="form.staffRecord" :disabled="!form.personRecord" hide-details density="compact" color="primary" class="mt-1" data-testid="add-person-staff-record">
          <template #label>
            <div>
              <div>{{ t('people.account.staffRecord') }}</div>
              <div class="text-caption text-medium-emphasis">{{ t('people.account.staffRecordHint') }}</div>
            </div>
          </template>
        </v-checkbox>
        <div v-if="form.staffRecord" class="account-hr mt-2" data-testid="add-person-hr">
          <v-text-field v-model="form.employeeId" :label="t('people.account.employeeId')" :error-messages="show(employeeError)" @update:model-value="employeeIdTouched = true" />
          <v-text-field v-model="form.position" :label="t('people.account.position')" />
          <v-select v-model="form.unitId" :items="unitItems" :label="t('people.account.unit')" />
        </div>
      </template>
      <p v-else class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('people.account.staffRecordHrOnly') }}</p>
    </div>

    <template #actions>
      <template v-if="done">
        <v-btn color="primary" variant="flat" data-testid="add-person-close" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      </template>
      <template v-else>
        <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" prepend-icon="mdi-account-plus-outline" data-testid="add-person-submit" @click="submit">{{ t('people.account.submit') }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>

<style scoped>
.account-section { font-size: .8125rem; font-weight: 600; letter-spacing: .02em; color: rgb(var(--v-theme-secondary)); margin: 16px 0 8px; text-transform: none; }
.account-section:first-of-type { margin-top: 0; }
.account-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px; }
.account-hr { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 12px; }
.account-hr > :last-child { grid-column: 1 / -1; }
@media (max-width: 599px) { .account-row, .account-hr { grid-template-columns: 1fr; } }
.account-rules { list-style: none; margin: 0; padding: 0; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.account-rules li { display: flex; align-items: center; gap: 4px; }
.account-rules--ok { color: rgb(var(--v-theme-success)); }
.account-rules--bad { color: rgb(var(--v-theme-error)); }
.account-secret { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 12px; background: rgb(var(--v-theme-background)); }
.account-secret__row { display: flex; align-items: center; gap: 12px; min-height: 32px; font-size: .875rem; }
.account-secret__row > span:first-child { width: 128px; flex: none; }
.account-secret code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9375rem; letter-spacing: .02em; overflow-wrap: anywhere; }
</style>
