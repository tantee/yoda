<script setup lang="ts">
import type { PackageEcosystem, ProjectMember, ProjectSurface } from '@yoda/shared'

/**
 * What a project publishes for other projects and its directory settings (work across projects §4.5, §8.1; its PM):
 * packages added by hand or hidden, open to consumers (D2), unlisted (D5), and the default contacts for questions.
 */
const props = defineProps<{ modelValue: boolean; projectId: string; surface: ProjectSurface; members: ProjectMember[] }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; saved: [] }>()

const { t } = useI18n()
const api = useApi()
const open = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) })
const busy = ref(false)
const error = ref('')
const form = reactive({ manual: [] as string[], hidden: [] as string[], openToConsumers: false, unlisted: false, contacts: [] as string[] })
const detected = computed(() => props.surface.packages.filter((p) => p.source === 'detected').map((p) => p.name))

watch(open, (v) => {
  if (!v) return
  error.value = ''
  form.manual = props.surface.packages.filter((p) => p.source === 'manual').map((p) => p.name)
  form.hidden = []
  form.openToConsumers = props.surface.openToConsumers
  form.unlisted = props.surface.unlisted
  form.contacts = props.surface.defaultContacts.map((c) => c.id)
}, { immediate: true })

const ecosystemOf = (name: string): PackageEcosystem => (name.includes(':') && !name.startsWith('@') ? 'maven' : 'npm')
const memberItems = computed(() => props.members.map((m) => ({ title: m.displayName, value: m.personId })))

async function save() {
  busy.value = true
  error.value = ''
  try {
    await api(`/projects/${props.projectId}/surface`, {
      method: 'PATCH',
      body: {
        manualPackages: form.manual.map((name) => ({ ecosystem: ecosystemOf(name.trim()), name: name.trim() })),
        ...(form.hidden.length ? { hiddenPackages: form.hidden } : {}),
        openToConsumers: form.openToConsumers,
        unlisted: form.unlisted,
        defaultContacts: form.contacts,
      },
    })
    emit('saved')
    open.value = false
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="t('xp.surface.editTitle')" :busy="busy" data-testid="xp-surface-dialog">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.surface.editHint') }}</p>
    <v-combobox v-model="form.manual" :label="t('xp.surface.manual')" :hint="t('xp.surface.manualHint')" persistent-hint multiple chips closable-chips density="compact" class="mb-3" data-testid="xp-surface-manual" />
    <v-autocomplete v-if="detected.length" v-model="form.hidden" :items="detected" :label="t('xp.surface.hide')" :hint="t('xp.surface.hideHint')" persistent-hint multiple chips closable-chips density="compact" class="mb-3" />
    <v-switch v-model="form.openToConsumers" color="primary" inset density="compact" :label="t('xp.surface.openLabel')" :hint="t('xp.surface.openHint')" persistent-hint class="mb-2" data-testid="xp-surface-open" />
    <v-switch v-model="form.unlisted" color="primary" inset density="compact" :label="t('xp.surface.unlistedLabel')" :hint="t('xp.surface.unlistedHint')" persistent-hint class="mb-3" data-testid="xp-surface-unlisted" />
    <v-autocomplete v-model="form.contacts" :items="memberItems" :label="t('xp.surface.contacts')" :hint="t('xp.surface.contactsHint')" persistent-hint multiple chips closable-chips density="compact" />
    <template #actions>
      <v-btn variant="text" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="xp-surface-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
