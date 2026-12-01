<script setup lang="ts">
import type { CodeHostConnection, SettingsTestResult } from '@yoda/shared'
import { computed, ref, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { codeHostSlug, generateSecret } from '~/utils/codeHosts'
import AppDialog from '../AppDialog.vue'
import TestResult from './TestResult.vue'

/**
 * Add or edit a GitLab code host connection (docs/design/code-hosts-proposal.md §6.1). Secrets are write-only:
 * editing shows "set" and takes a new value only when typed. A changed URL needs the token again (core clears the
 * saved one otherwise). The test runs on the form's values before saving.
 */
const props = defineProps<{ modelValue: boolean; connection: CodeHostConnection | null; type?: 'gitlab' | 'github' }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; saved: [id: string]; reauth: [] }>()
const { t } = useI18n()
const api = useApi()

const name = ref('')
const slug = ref('')
const slugTouched = ref(false)
const baseUrl = ref('')
const scopeLabel = ref('')
const token = ref('')
const webhookSecret = ref('')
const isDefault = ref(false)
const busy = ref(false)
const testing = ref(false)
const error = ref('')
const result = ref<SettingsTestResult | null>(null)
const showSecret = ref(false)

const editing = computed(() => props.connection !== null)
const kind = computed(() => props.connection?.type ?? props.type ?? 'gitlab')
const github = computed(() => kind.value === 'github')
/** A GitHub App's key and webhook secret came from GitHub (the manifest flow): only its names are edited here. */
const isApp = computed(() => props.connection?.credentialType === 'app')
const urlChanged = computed(() => !github.value && editing.value && baseUrl.value.trim().replace(/\/+$/, '') !== (props.connection?.baseUrl ?? ''))
const dirty = computed(() => !!(token.value || webhookSecret.value || (!editing.value && (name.value || baseUrl.value))))
const valid = computed(() => {
  if (!name.value.trim() || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug.value)) return false
  if (!github.value && !/^https?:\/\/\S+$/.test(baseUrl.value.trim())) return false
  if (isApp.value) return true
  if (!editing.value) return !!token.value.trim() && webhookSecret.value.trim().length >= 16
  if (urlChanged.value && !token.value.trim()) return false
  return !webhookSecret.value || webhookSecret.value.trim().length >= 16
})

watch(
  () => [props.modelValue, props.connection] as const,
  ([open, c]) => {
    if (!open) return
    name.value = c?.name ?? ''
    slug.value = c?.slug ?? ''
    slugTouched.value = !!c
    baseUrl.value = c?.baseUrl ?? ''
    scopeLabel.value = c?.scopeLabel ?? ''
    token.value = ''
    webhookSecret.value = ''
    isDefault.value = false
    error.value = ''
    result.value = null
    showSecret.value = false
  },
  { immediate: true },
)
watch(name, (n) => {
  if (!slugTouched.value) slug.value = codeHostSlug(n)
})

function newSecret() {
  webhookSecret.value = generateSecret()
  showSecret.value = true
}

const code = (e: unknown) => (e as { data?: { error?: string } })?.data?.error

async function test() {
  testing.value = true
  error.value = ''
  try {
    result.value = await api<SettingsTestResult>('/admin/code-hosts/test', {
      method: 'POST',
      body: {
        ...(props.connection ? { id: props.connection.id } : {}),
        type: kind.value,
        ...(github.value ? {} : { baseUrl: baseUrl.value.trim() }),
        ...(token.value.trim() ? { token: token.value.trim() } : {}),
      },
    })
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    testing.value = false
  }
}

async function save() {
  busy.value = true
  error.value = ''
  try {
    let saved: CodeHostConnection
    if (props.connection) {
      saved = await api<CodeHostConnection>(`/admin/code-hosts/${props.connection.id}`, {
        method: 'PATCH',
        body: {
          version: props.connection.version,
          name: name.value.trim(),
          slug: slug.value,
          ...(github.value ? {} : { baseUrl: baseUrl.value.trim() }),
          scopeLabel: scopeLabel.value.trim() || null,
          ...(token.value.trim() && !isApp.value ? { token: token.value.trim() } : {}),
          ...(webhookSecret.value.trim() && !isApp.value ? { webhookSecret: webhookSecret.value.trim() } : {}),
        },
      })
    } else {
      saved = await api<CodeHostConnection>('/admin/code-hosts', {
        method: 'POST',
        body: {
          type: kind.value,
          name: name.value.trim(),
          slug: slug.value,
          ...(github.value ? {} : { baseUrl: baseUrl.value.trim() }),
          scopeLabel: scopeLabel.value.trim() || null,
          token: token.value.trim(),
          webhookSecret: webhookSecret.value.trim(),
          isDefault: isDefault.value,
        },
      })
    }
    emit('saved', saved.id)
    emit('update:modelValue', false)
  } catch (e) {
    const c = code(e)
    if (c === 'reauth_required') emit('reauth')
    else if (c === 'invalid_state') error.value = t('codeHosts.dialog.stale')
    else if (c === 'invalid_settings') error.value = t('codeHosts.dialog.invalid')
    else error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="t(editing ? (github ? 'codeHosts.dialog.editGitHubTitle' : 'codeHosts.dialog.editTitle') : github ? 'codeHosts.dialog.addGitHubTitle' : 'codeHosts.dialog.addTitle')"
    size="form"
    :busy="busy"
    :dirty="dirty"
    data-testid="code-host-dialog"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="code-host-error">{{ error }}</v-alert>
    <div class="host-form">
      <v-text-field v-model="name" :label="t('codeHosts.field.name')" :hint="t('codeHosts.field.nameHint')" persistent-hint autofocus data-testid="code-host-name" />
      <v-text-field v-model="slug" :label="t('codeHosts.field.slug')" :hint="t('codeHosts.field.slugHint')" persistent-hint data-testid="code-host-slug" @update:model-value="slugTouched = true" />
      <v-text-field v-if="!github" v-model="baseUrl" :label="t('codeHosts.field.baseUrl')" placeholder="https://gitlab.example.org" :hint="t('codeHosts.field.baseUrlHint')" persistent-hint inputmode="url" data-testid="code-host-url" />
      <v-text-field v-model="scopeLabel" :label="t('codeHosts.field.scope')" :hint="t('codeHosts.field.scopeHint')" persistent-hint data-testid="code-host-scope" />
      <v-text-field
        v-if="!isApp"
        v-model="token"
        :label="t(github ? 'codeHosts.field.githubToken' : 'codeHosts.field.token')"
        :placeholder="editing && connection?.tokenSet && !urlChanged ? t('codeHosts.field.secretSet') : ''"
        :hint="urlChanged ? t('codeHosts.field.tokenAgain') : t(github ? 'codeHosts.field.githubTokenHint' : 'codeHosts.field.tokenHint')"
        persistent-hint
        type="password"
        autocomplete="new-password"
        data-testid="code-host-token"
      />
      <div v-if="!isApp" class="secret-row">
        <v-text-field
          v-model="webhookSecret"
          :label="t('codeHosts.field.webhookSecret')"
          :placeholder="editing && connection?.webhookSecretSet ? t('codeHosts.field.secretSet') : ''"
          :hint="t('codeHosts.field.webhookSecretHint')"
          persistent-hint
          :type="showSecret ? 'text' : 'password'"
          autocomplete="new-password"
          class="secret-row__field"
          data-testid="code-host-secret"
        />
        <v-btn variant="tonal" prepend-icon="mdi-dice-multiple-outline" data-testid="code-host-generate" @click="newSecret">{{ t('codeHosts.field.generate') }}</v-btn>
      </div>
      <v-checkbox v-if="!editing" v-model="isDefault" :label="t('codeHosts.field.default')" hide-details density="compact" data-testid="code-host-default" />
      <TestResult v-if="result" :result="result" draft data-testid="code-host-test-result" />
    </div>
    <template #actions>
      <v-btn variant="text" :loading="testing" :disabled="(!github && !baseUrl.trim()) || (github && !token.trim() && !editing) || busy" prepend-icon="mdi-connection" data-testid="code-host-test" @click="test">{{ t('codeHosts.test') }}</v-btn>
      <v-spacer />
      <v-btn variant="text" :disabled="busy" data-testid="code-host-cancel" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!valid" data-testid="code-host-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.host-form { display: flex; flex-direction: column; gap: 12px; }
.secret-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
.secret-row__field { flex: 1 1 260px; min-width: 0; }
.secret-row .v-btn { margin-top: 8px; }
</style>
