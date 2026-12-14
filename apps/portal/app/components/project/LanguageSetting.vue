<script setup lang="ts">
import type { ProjectDetail, ProjectLanguage, WorkLanguage } from '@yoda/shared'
import { computed, ref, useApi, useI18n } from '#imports'
import { errorKey } from '~/utils/errors'

/**
 * 1.84.0 language settings (docs/design/language-settings.md): the language the project's AI works in, the one
 * people read (task page, notices, discussions, knowledge, merge requests) and the one of commit messages. Each
 * follows the department (System settings → AI → Language) unless the PM sets it here.
 */
const props = defineProps<{ project: ProjectDetail; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()

const FIELDS = ['team', 'working', 'commit'] as const
type Field = (typeof FIELDS)[number]
const DEPARTMENT = 'department'
const choices = computed(() => [
  { value: DEPARTMENT, title: t('projects.language.department') },
  { value: 'th', title: t('settings.option.th') },
  { value: 'en', title: t('settings.option.en') },
])
const current = (f: Field): string => (props.project.language as ProjectLanguage | undefined)?.[f] ?? DEPARTMENT
const label = (v: string) => choices.value.find(c => c.value === v)?.title ?? v
const error = ref('')

async function set(f: Field, v: string | null) {
  error.value = ''
  const value: WorkLanguage | null = v === 'th' || v === 'en' ? v : null
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { language: { [f]: value } } })
  } catch (e) {
    error.value = t(errorKey(e))
  }
  emit('changed')
}
</script>

<template>
  <div data-testid="language-setting">
    <div v-for="f in FIELDS" :key="f" class="mb-2">
      <v-select
        v-if="canManage"
        :model-value="current(f)"
        :items="choices"
        :label="t(`projects.language.${f}`)"
        density="compact"
        hide-details
        :data-testid="`language-${f}`"
        @update:model-value="(v: string | null) => set(f, v)"
      />
      <p v-else class="mb-0 text-body-2" :data-testid="`language-${f}-label`">{{ t(`projects.language.${f}`) }}: {{ label(current(f)) }}</p>
    </div>
    <span class="d-block text-caption text-medium-emphasis">{{ t('projects.language.help') }}</span>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2" data-testid="language-error">{{ error }}</v-alert>
  </div>
</template>
