<script setup lang="ts">
import type { ProjectListItem } from '@yoda/shared'
import { SHARED_SPACE_ICON } from '~/utils/projects'

/** `/shared`: opens the department's shared space (งานส่วนกลาง), whose id differs per install. */
const { t } = useI18n()
const api = useApi()
const missing = ref(false)
const failure = ref<unknown>(null)

async function open() {
  failure.value = null
  try {
    const shared = (await api<ProjectListItem[]>('/projects')).find(p => p.kind === 'shared')
    if (shared) await navigateTo({ path: `/projects/${shared.id}`, query: useRoute().query }, { replace: true })
    else missing.value = true
  } catch (e) {
    failure.value = e
  }
}
onMounted(open)
</script>

<template>
  <div>
    <ErrorState v-if="failure" :error="failure" data-testid="load-error" @retry="open" />
    <EmptyState v-else-if="missing" :icon="SHARED_SPACE_ICON" :title="t('shared.notFound')" :text="t('shared.notFoundHint')" data-testid="shared-missing" />
    <SkeletonDetail v-else />
  </div>
</template>
