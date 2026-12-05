<script setup lang="ts">
import type { Release, ReleaseState, ReleaseView } from '@yoda/shared'

/**
 * Large projects D6: the project's releases (รุ่น). The PM starts one (Yoda suggests the next version); its page
 * shows what is ready, Yoda's merge order, version and changelog, for a person to confirm. The PM also chooses whether
 * a freeze cuts a `release/x.y` branch (off by default: trunk-based).
 */
const props = defineProps<{ projectId: string; canManage: boolean; releaseBranches: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const { date } = useDateFormat()
const api = useApi()
const router = useRouter()
const releases = ref<Release[] | null>(null)
const error = ref('')
const createOpen = ref(false)
const name = ref('')
const version = ref('')
const createError = ref('')
const busy = ref(false)
const branches = ref(props.releaseBranches)
watch(() => props.releaseBranches, (v) => (branches.value = v))
const STATE_COLOR: Record<ReleaseState, string> = { planning: 'default', frozen: 'info', testing: 'warning', released: 'success' }

async function load() {
  try {
    releases.value = await api<Release[]>(`/projects/${props.projectId}/releases`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

async function create() {
  createError.value = ''
  busy.value = true
  try {
    const v = await api<ReleaseView>(`/projects/${props.projectId}/releases`, {
      method: 'POST',
      body: { name: name.value.trim(), ...(version.value.trim() ? { version: version.value.trim() } : {}) },
    })
    createOpen.value = false
    router.push(`/releases/${v.release.id}`)
  } catch (e) {
    const code = (e as { data?: { error?: string } })?.data?.error
    createError.value = code === 'name_taken' ? t('releases.versionTaken') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function toggleBranches(v: boolean | null) {
  try {
    await api(`/projects/${props.projectId}`, { method: 'PATCH', body: { releaseBranches: !!v } })
    emit('changed')
  } catch (e) {
    branches.value = !v
    error.value = t(errorKey(e))
  }
}

watch(createOpen, (v) => {
  if (v) {
    name.value = ''
    version.value = ''
    createError.value = ''
  }
})
onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <div data-testid="releases-tab">
    <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-3">
      <p class="text-body-2 text-medium-emphasis mb-0 releases-intro">{{ t('releases.intro') }}</p>
      <v-btn v-if="canManage" color="primary" prepend-icon="mdi-plus" data-testid="release-new" @click="createOpen = true">{{ t('releases.new') }}</v-btn>
    </div>
    <v-switch
      v-if="canManage"
      v-model="branches"
      :label="t('releases.branchesSetting')"
      :hint="t('releases.branchesHint')"
      persistent-hint
      color="primary"
      density="compact"
      inset
      class="mb-3"
      data-testid="release-branches-toggle"
      @update:model-value="toggleBranches"
    />
    <ProjectTrainsCard :project-id="projectId" :can-manage="canManage" />
    <v-alert v-if="error && releases" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <ErrorState v-if="error && !releases" @retry="load" />
    <SkeletonDetail v-else-if="!releases" quiet />
    <EmptyState v-else-if="!releases.length" icon="mdi-tag-multiple-outline" :title="t('releases.empty')" :text="t('releases.emptyHint')" data-testid="releases-empty" />
    <v-card v-else>
      <v-list lines="two" data-testid="releases-list">
        <v-list-item v-for="r in releases" :key="r.id" :to="`/releases/${r.id}`" data-testid="release-row">
          <template #prepend><v-icon icon="mdi-tag-outline" /></template>
          <v-list-item-title class="font-weight-medium">v{{ r.version }}<span v-if="r.name" class="text-medium-emphasis"> · {{ r.name }}</span></v-list-item-title>
          <v-list-item-subtitle>
            {{ t('releases.itemCount', { n: r.itemCount }) }}
            <template v-if="r.targetDate"> · {{ t('releases.target', { date: date(r.targetDate) }) }}</template>
            <template v-if="r.releasedAt"> · {{ t('releases.releasedOn', { date: date(r.releasedAt) }) }}</template>
            <template v-if="r.trainId"> · <v-icon icon="mdi-train" size="14" aria-hidden="true" /></template>
          </v-list-item-subtitle>
          <template #append>
            <v-chip size="small" :color="STATE_COLOR[r.state]" variant="tonal">{{ t(`releases.state.${r.state}`) }}</v-chip>
          </template>
        </v-list-item>
      </v-list>
    </v-card>

    <v-dialog v-model="createOpen" max-width="480">
      <v-card data-testid="release-create-dialog">
        <v-card-title>{{ t('releases.new') }}</v-card-title>
        <v-card-text class="d-flex flex-column ga-3">
          <v-alert v-if="createError" type="error" variant="tonal" density="compact">{{ createError }}</v-alert>
          <v-text-field v-model="name" :label="t('releases.name')" :hint="t('releases.nameHint')" persistent-hint density="compact" maxlength="120" data-testid="release-name" />
          <v-text-field v-model="version" :label="t('releases.version')" :hint="t('releases.versionHint')" persistent-hint density="compact" placeholder="1.4.0" data-testid="release-version" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="createOpen = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" data-testid="release-create" @click="create">{{ t('releases.create') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.releases-intro { max-width: 70ch; }
</style>
