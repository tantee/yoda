<script setup lang="ts">
import type { GitHubManifestForm } from '@yoda/shared'
import { computed, ref, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { codeHostSlug } from '~/utils/codeHosts'
import AppDialog from '../AppDialog.vue'

/**
 * Creates a GitHub App with the manifest flow (docs/design/code-hosts-proposal.md §6.2): core makes the manifest
 * (permissions, events, this connection's webhook URL) and a signed state; the browser posts it to GitHub, where
 * the admin confirms; GitHub sends them back to `/admin/code-hosts/github/callback`, which finishes the connection.
 */
const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; reauth: [] }>()
const { t } = useI18n()
const api = useApi()

const name = ref('')
const slug = ref('')
const slugTouched = ref(false)
const ownerType = ref<'org' | 'user'>('org')
const org = ref('')
const appName = ref('')
const busy = ref(false)
const error = ref('')

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    name.value = ''
    slug.value = ''
    slugTouched.value = false
    ownerType.value = 'org'
    org.value = ''
    appName.value = ''
    error.value = ''
  },
)
watch(name, (n) => {
  if (!slugTouched.value) slug.value = codeHostSlug(n)
})
watch(org, (o) => {
  if (!appName.value || appName.value.startsWith('Yoda')) appName.value = o ? `Yoda (${o})`.slice(0, 34) : 'Yoda'
})

const valid = computed(
  () =>
    !!name.value.trim() &&
    /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug.value) &&
    !!appName.value.trim() &&
    (ownerType.value === 'user' || /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org.value.trim())),
)

/** Posts the manifest to GitHub in this window (a form post: GitHub reads `manifest` from the body). */
function postToGitHub(f: GitHubManifestForm) {
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = f.action
  const input = document.createElement('input')
  input.type = 'hidden'
  input.name = 'manifest'
  input.value = f.manifest
  form.appendChild(input)
  document.body.appendChild(form)
  form.submit()
}

async function start() {
  busy.value = true
  error.value = ''
  try {
    const f = await api<GitHubManifestForm>('/admin/code-hosts/github/manifest', {
      method: 'POST',
      body: {
        name: name.value.trim(),
        slug: slug.value,
        appName: appName.value.trim(),
        owner: ownerType.value === 'org' ? { type: 'org', login: org.value.trim() } : { type: 'user' },
      },
    })
    postToGitHub(f)
  } catch (e) {
    const code = (e as { data?: { error?: string } })?.data?.error
    if (code === 'reauth_required') emit('reauth')
    else error.value = code === 'invalid_settings' ? t('codeHosts.dialog.invalid') : t(errorKey(e))
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('codeHosts.app.title')" size="form" :busy="busy" :dirty="!!name" data-testid="github-app-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="github-app-error">{{ error }}</v-alert>
    <div class="app-form">
      <v-text-field v-model="name" :label="t('codeHosts.field.name')" :hint="t('codeHosts.field.nameHint')" persistent-hint autofocus data-testid="github-app-name" />
      <v-text-field v-model="slug" :label="t('codeHosts.field.slug')" :hint="t('codeHosts.field.slugHint')" persistent-hint data-testid="github-app-slug" @update:model-value="slugTouched = true" />
      <v-btn-toggle v-model="ownerType" mandatory density="compact" color="primary" variant="outlined" data-testid="github-app-owner">
        <v-btn value="org">{{ t('codeHosts.app.org') }}</v-btn>
        <v-btn value="user">{{ t('codeHosts.app.user') }}</v-btn>
      </v-btn-toggle>
      <v-text-field v-if="ownerType === 'org'" v-model="org" :label="t('codeHosts.app.orgLogin')" placeholder="acme" data-testid="github-app-org" />
      <v-text-field v-model="appName" :label="t('codeHosts.app.appName')" :hint="t('codeHosts.app.appNameHint')" persistent-hint maxlength="34" data-testid="github-app-appname" />
      <v-alert type="info" variant="tonal" density="compact" data-testid="github-app-next">{{ t('codeHosts.app.next') }}</v-alert>
    </div>
    <template #actions>
      <v-spacer />
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" prepend-icon="mdi-open-in-new" :loading="busy" :disabled="!valid" data-testid="github-app-start" @click="start">{{ t('codeHosts.app.create') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.app-form { display: flex; flex-direction: column; gap: 12px; }
</style>
