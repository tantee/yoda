<script setup lang="ts">
import type { BuiltinKeycloakStatus, SettingsCategoryView, SettingsPutResponse, SettingsTestResult, SetupClaimResult, SetupProgress } from '@yoda/shared'
import { computed, onMounted, reactive, ref, shallowRef, useI18n, watch } from '#imports'
import CategorySection from '~/components/settings/CategorySection.vue'
import CopyField from '~/components/settings/CopyField.vue'
import TestResult from '~/components/settings/TestResult.vue'
import { builtinKeycloakError, keycloakClientValues, passwordAcceptable, type SetupFetcher } from '~/utils/setup'
import { loadZxcvbn, type Scorer } from '~/utils/zxcvbn'
import PasswordMeter from './PasswordMeter.vue'
import StepFrame from './StepFrame.vue'

/**
 * Step 4 (proposal §4.2 and §7.3, mockup `installer-oidc.html`): where people sign in.
 *
 * - Existing Keycloak: issuer, client id, staff group and an optional internal JWKS URL, the values to paste into
 *   the Keycloak client, and the connection test (discovery, JWKS, client). Next opens once the saved values passed;
 *   the real sign-in through them is the claim at the end (step 10).
 * - Built-in Keycloak (only with `install.sh --with-keycloak`): one button points sign-in at it and configures its
 *   realm from the public URL (core does it over the admin API: client, mappers, the staff group as everyone's default
 *   group, policies); then the first administrator is created in it here, which is the claim. Next opens once both
 *   are done. Changing the public name later updates Keycloak by itself.
 */
const props = defineProps<{
  api: SetupFetcher
  view: SettingsCategoryView | null
  publicUrl: string
  done: boolean
  progress: SetupProgress
  builtin: BuiltinKeycloakStatus | null
}>()
const emit = defineEmits<{ back: []; next: []; changed: [view?: SettingsCategoryView]; builtin: [] }>()
const { t } = useI18n()
const kc = computed(() => keycloakClientValues(props.publicUrl))
const onSaved = (res: SettingsPutResponse | null) => emit('changed', res?.category)

const available = computed(() => !!props.builtin?.available)
const mode = ref<'existing' | 'builtin'>(props.builtin?.active || props.builtin?.available ? 'builtin' : 'existing')
watch(
  () => props.builtin,
  (b) => {
    if (b?.active) mode.value = 'builtin'
  },
)
const builtinOn = computed(() => mode.value === 'builtin' && available.value)
const active = computed(() => !!props.builtin?.active)
const claimed = computed(() => props.progress.claimed)

const staffGroup = ref(props.builtin?.active ? props.builtin.staffGroup : (props.builtin?.defaultStaffGroup ?? '/yoda-staff'))
const groupOk = computed(() => /^(\/[^/]{1,64})+$/.test(staffGroup.value))
const busy = ref('')
const error = ref('')
const useResult = ref<SettingsTestResult | null>(null)

async function useBuiltin() {
  busy.value = 'use'
  error.value = ''
  try {
    useResult.value = await props.api<SettingsTestResult>('/keycloak/use', { method: 'POST', body: { staffGroup: staffGroup.value } })
    emit('builtin')
    emit('changed')
  } catch (e) {
    const m = builtinKeycloakError(e)
    error.value = t(m.key, m.named ?? {})
  } finally {
    busy.value = ''
  }
}

const form = reactive({ username: '', firstName: '', lastName: '', email: '', password: '', confirm: '' })
const scorer = shallowRef<Scorer | null>(null)
onMounted(() => {
  loadZxcvbn().then((f) => (scorer.value = f), () => {})
})
const user = computed(() => form.username.trim().toLowerCase())
const score = computed(() => (scorer.value && form.password ? scorer.value(form.password, [user.value, 'yoda', 'admin', form.email]) : null))
const mismatch = computed(() => form.confirm !== '' && form.confirm !== form.password)
const usernameOk = computed(() => /^[a-z0-9][a-z0-9._-]{1,62}$/.test(user.value))
const ready = computed(() => usernameOk.value && form.password.length >= 12 && passwordAcceptable(user.value, form.password, score.value ?? undefined) && form.password === form.confirm)

async function createAdmin() {
  if (!ready.value || busy.value) return
  busy.value = 'admin'
  error.value = ''
  try {
    await props.api<SetupClaimResult>('/keycloak/admin', {
      method: 'POST',
      body: { username: user.value, password: form.password, email: form.email.trim(), firstName: form.firstName.trim() || undefined, lastName: form.lastName.trim() || undefined },
    })
    form.password = ''
    form.confirm = ''
    emit('changed')
  } catch (e) {
    const m = builtinKeycloakError(e)
    error.value = t(m.key, m.named ?? {})
  } finally {
    busy.value = ''
  }
}

const canNext = computed(() => (builtinOn.value ? props.done && !!claimed.value : props.done))
const hint = computed(() => {
  if (builtinOn.value) return claimed.value ? t('setup.signin.builtin.ready') : active.value && props.done ? t('setup.signin.builtin.hintAdmin') : t('setup.signin.builtin.hint')
  return props.done ? t('setup.signin.passed') : t('setup.signin.hint')
})
</script>

<template>
  <StepFrame
    :kicker="t('setup.signin.kicker')"
    :title="t('setup.signin.title')"
    :lead="builtinOn ? t('setup.signin.builtin.lead') : t('setup.signin.lead')"
    :hint="hint"
    :hint-icon="canNext ? 'mdi-check-circle-outline' : 'mdi-information-outline'"
    back
    :next-label="t('setup.nav.nextTo', { step: t('setup.step.email') })"
    :next-disabled="!canNext"
    @back="emit('back')"
    @next="emit('next')"
  >
    <div class="setup-choice mb-5" role="radiogroup" :aria-label="t('setup.signin.mode')" data-testid="setup-signin-mode">
      <button
        type="button"
        :class="['setup-choice__card', 'text-left', !builtinOn ? 'setup-choice__card--on' : '']"
        role="radio"
        :aria-checked="!builtinOn"
        :disabled="active"
        data-testid="setup-signin-mode-existing"
        @click="mode = 'existing'"
      >
        <v-icon :icon="!builtinOn ? 'mdi-radiobox-marked' : 'mdi-radiobox-blank'" :color="!builtinOn ? 'primary' : undefined" size="20" aria-hidden="true" />
        <div><div class="font-weight-medium">{{ t('setup.signin.existing') }}</div><div class="setup-help mt-0">{{ t('setup.signin.existingHelp') }}</div></div>
      </button>
      <button
        type="button"
        :class="['setup-choice__card', 'text-left', mode === 'builtin' && available ? 'setup-choice__card--on' : '', available ? '' : 'setup-choice__card--off']"
        role="radio"
        :aria-checked="mode === 'builtin' && available"
        :aria-disabled="!available"
        :disabled="!available"
        data-testid="setup-signin-mode-builtin"
        @click="mode = 'builtin'"
      >
        <v-icon :icon="mode === 'builtin' && available ? 'mdi-radiobox-marked' : 'mdi-radiobox-blank'" :color="mode === 'builtin' && available ? 'primary' : undefined" size="20" aria-hidden="true" />
        <div><div class="font-weight-medium">{{ t('setup.signin.bundled') }}</div><div class="setup-help mt-0">{{ available ? t('setup.signin.bundledHelp') : t('setup.signin.bundledOff') }}</div></div>
      </button>
    </div>

    <template v-if="builtinOn">
      <section class="setup-builtin" data-testid="setup-builtin">
        <h2 class="setup-subhead">{{ t('setup.signin.builtin.realmTitle') }}</h2>
        <p class="text-body-2 mb-3">{{ t('setup.signin.builtin.realmHow', { url: `${kc.webOrigin}/auth` }) }}</p>
        <div class="setup-grid">
          <v-text-field
            v-model="staffGroup"
            :label="t('setup.signin.builtin.staffGroup')"
            :hint="t('setup.signin.builtin.staffGroupHelp')"
            persistent-hint
            :error-messages="groupOk ? '' : t('setup.signin.builtin.staffGroupInvalid')"
            :disabled="active && done"
            spellcheck="false"
            data-testid="setup-builtin-staff-group"
          />
        </div>
        <v-btn
          v-if="!(active && done)"
          color="primary"
          variant="flat"
          class="mt-4"
          prepend-icon="mdi-shield-key-outline"
          :loading="busy === 'use'"
          :disabled="!groupOk"
          data-testid="setup-builtin-use"
          @click="useBuiltin"
        >{{ t('setup.signin.builtin.use') }}</v-btn>
        <v-alert v-else type="success" variant="tonal" density="compact" class="mt-4 setup-wrap" data-testid="setup-builtin-active">
          {{ t('setup.signin.builtin.active', { issuer: builtin?.issuer ?? '' }) }}
        </v-alert>
        <TestResult v-if="useResult" :result="useResult" class="mt-4" />
      </section>

      <section v-if="active && done" class="setup-builtin mt-6" data-testid="setup-builtin-admin">
        <h2 class="setup-subhead">{{ t('setup.signin.builtin.adminTitle') }}</h2>
        <v-alert v-if="claimed" type="success" variant="tonal" density="compact" data-testid="setup-builtin-admin-done">{{ t('setup.signin.builtin.adminDone', { username: claimed.username }) }}</v-alert>
        <template v-else>
          <p class="text-body-2 mb-3">{{ t('setup.signin.builtin.adminHow') }}</p>
          <v-form @submit.prevent="createAdmin">
            <div class="setup-grid setup-grid--rows">
              <v-text-field v-model="form.username" :label="t('setup.signin.builtin.username')" :hint="t('setup.signin.builtin.usernameHelp')" persistent-hint :error-messages="form.username && !usernameOk ? t('setup.signin.builtin.usernameInvalid') : ''" autocomplete="username" autocapitalize="none" spellcheck="false" data-testid="setup-builtin-username" />
              <v-text-field v-model="form.email" :label="t('setup.signin.builtin.email')" type="email" autocomplete="email" data-testid="setup-builtin-email" />
              <v-text-field v-model="form.firstName" :label="t('setup.signin.builtin.firstName')" autocomplete="given-name" data-testid="setup-builtin-first-name" />
              <v-text-field v-model="form.lastName" :label="t('setup.signin.builtin.lastName')" autocomplete="family-name" data-testid="setup-builtin-last-name" />
              <div>
                <v-text-field v-model="form.password" :label="t('setup.signin.builtin.password')" type="password" autocomplete="new-password" :hint="t('setup.signin.builtin.passwordHelp')" persistent-hint data-testid="setup-builtin-password" />
                <PasswordMeter :password="form.password" :username="user" :score="score" class="mt-4" />
              </div>
              <v-text-field v-model="form.confirm" :label="t('setup.admin.confirm')" type="password" autocomplete="new-password" :error-messages="mismatch ? t('setup.admin.mismatch') : ''" data-testid="setup-builtin-confirm" />
            </div>
            <v-btn type="submit" color="primary" variant="flat" class="mt-4" prepend-icon="mdi-account-plus-outline" :loading="busy === 'admin'" :disabled="!ready" data-testid="setup-builtin-admin-create">{{ t('setup.signin.builtin.adminCreate') }}</v-btn>
          </v-form>
        </template>
        <p class="setup-help mt-4">{{ t('setup.signin.builtin.console', { url: builtin?.adminConsole ?? `${kc.webOrigin}/auth/admin/` }) }}</p>
      </section>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-4" role="alert" data-testid="setup-builtin-error">{{ error }}</v-alert>
    </template>

    <CategorySection
      v-else-if="view"
      category="signin"
      :view="view"
      :title="t('setup.signin.formTitle')"
      icon="mdi-shield-account-outline"
      :client="api"
      base-path="/settings"
      @saved="onSaved"
      @tested="emit('changed')"
      @reload="emit('changed')"
    >
      <template #after>
        <h2 class="setup-subhead mt-6">{{ t('setup.signin.keycloakValues') }}</h2>
        <div class="setup-copy-list">
          <CopyField :label="t('setup.signin.redirectUris')" :value="kc.redirect" testid="setup-kc-redirect" />
          <CopyField :label="t('setup.signin.postLogoutUris')" :value="kc.postLogout" testid="setup-kc-post-logout" />
          <CopyField :label="t('setup.signin.webOrigins')" :value="kc.webOrigin" testid="setup-kc-web-origin" />
        </div>
        <p class="setup-help">{{ t('setup.signin.saveThenTest') }}</p>
      </template>
    </CategorySection>
  </StepFrame>
</template>

<style scoped>
.setup-choice__card { background: transparent; color: inherit; font: inherit; cursor: pointer; }
.setup-choice__card:disabled { cursor: default; }
.setup-grid.setup-grid--rows { row-gap: 16px; }
.setup-wrap { overflow-wrap: anywhere; }
.setup-choice__card:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
</style>
