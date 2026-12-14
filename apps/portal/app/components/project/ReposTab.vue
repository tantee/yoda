<script setup lang="ts">
import type { ProjectCodeHost, Repo, RepoSearchItem, RepoSearchResult, WorkItemDetail } from '@yoda/shared'
import { linkInput } from '~/utils/codeHosts'

const props = defineProps<{ projectId: string; canManage: boolean; canImport: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const repos = ref<Repo[]>([])
const error = ref('')
const path = ref('')
const busy = ref(false)
const importRepo = ref<string | null>(null)
const importIid = ref('')
const importError = ref('')
/** 1.47.0: a new work item from a branch or merge request made outside Yoda. */
const branchImportOpen = ref(false)
// Code hosts (1.9): the connection a path is linked through, and the repos it can see for the picker.
const hosts = ref<ProjectCodeHost[]>([])
const hostId = ref<string | null>(null)
const found = ref<RepoSearchItem[]>([])
const searching = ref(false)
const several = computed(() => hosts.value.length > 1)
const hostName = (r: Repo) => r.connection?.name ?? ''
// The dev profile (D11) a runner checks a change with.
const profileRepo = ref<Repo | null>(null)
const profileOpen = ref(false)
function editProfile(r: Repo) {
  profileRepo.value = r
  profileOpen.value = true
}
const profileSaved = ref(false)
// 1.67.0: the repository's role in the project (what planning across repositories reads).
const roleRepo = ref<Repo | null>(null)
const roleText = ref('')
const roleBusy = ref(false)
const roleError = ref('')
const roleSaved = ref(false)
const roleOpen = computed({ get: () => !!roleRepo.value, set: (v) => { if (!v) roleRepo.value = null } })
function editRole(r: Repo) {
  roleRepo.value = r
  roleText.value = r.role ?? ''
  roleError.value = ''
}
async function saveRole() {
  if (!roleRepo.value) return
  roleBusy.value = true
  roleError.value = ''
  try {
    await api(`/projects/${props.projectId}/repos/${roleRepo.value.id}/role`, { method: 'PUT', body: { role: roleText.value.trim() } })
    roleRepo.value = null
    roleSaved.value = true
    await load()
  } catch (e) {
    roleError.value = t(errorKey(e))
  } finally {
    roleBusy.value = false
  }
}

const code = (e: unknown) => (e as { data?: { error?: string } })?.data?.error

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const list = await api<Repo[]>(`/projects/${props.projectId}/repos`)
    if (mine !== seq) return
    repos.value = list
    if (!importRepo.value && list.length) importRepo.value = list[0]!.id
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

async function loadHosts() {
  if (!props.canManage) return
  try {
    hosts.value = await api<ProjectCodeHost[]>(`/projects/${props.projectId}/code-hosts`)
    hostId.value = hosts.value.find((h) => h.isDefault)?.id ?? hosts.value[0]?.id ?? null
  } catch {
    // Linking by path still works against the default connection.
  }
}

let searchSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
function search(q: string | null) {
  clearTimeout(searchTimer)
  const term = (q ?? '').trim()
  if (!hostId.value || /^https?:\/\//i.test(term)) {
    found.value = []
    return
  }
  searchTimer = setTimeout(async () => {
    const mine = ++searchSeq
    searching.value = true
    try {
      const r = await api<RepoSearchResult>(`/projects/${props.projectId}/repo-search`, { query: { connectionId: hostId.value, search: term } })
      if (mine === searchSeq) found.value = r.items
    } catch {
      if (mine === searchSeq) found.value = []
    } finally {
      if (mine === searchSeq) searching.value = false
    }
  }, 300)
}
watch(hostId, () => search(path.value))

async function link() {
  const input = linkInput(typeof path.value === 'string' ? path.value : '')
  if (!input) return
  error.value = ''
  busy.value = true
  try {
    const body = 'url' in input ? input : { ...input, ...(hostId.value ? { connectionId: hostId.value } : {}) }
    await api(`/projects/${props.projectId}/repos`, { method: 'POST', body })
    path.value = ''
    found.value = []
    emit('changed')
  } catch (e) {
    const c = code(e)
    error.value = c === 'invalid_state' ? t('gitlab.repos.duplicate') : c === 'no_connection_for_host' ? t('gitlab.repos.noConnection') : t(errorKey(e))
  } finally {
    busy.value = false
  }
  await load()
}

async function unlink(r: Repo) {
  error.value = ''
  try {
    await api(`/projects/${props.projectId}/repos/${r.id}`, { method: 'DELETE' })
    emit('changed')
  } catch (e) {
    error.value = code(e) === 'invalid_state' ? t('gitlab.repos.hasIssues') : t(errorKey(e))
  }
  await load()
}

const iid = computed(() => (/^\d+$/.test(importIid.value.trim()) ? Number(importIid.value.trim()) : null))

async function importIssue() {
  if (!importRepo.value || !iid.value) return
  importError.value = ''
  busy.value = true
  try {
    const item = await api<WorkItemDetail>(`/projects/${props.projectId}/import-issue`, {
      method: 'POST',
      body: { repoId: importRepo.value, issueIid: iid.value },
    })
    await navigateTo(`/work-items/${item.id}`)
  } catch (e) {
    importError.value = code(e) === 'invalid_state' ? t('gitlab.import.duplicate') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void load()
  void loadHosts()
})
</script>

<template>
  <div data-testid="repos-tab">
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" data-testid="repos-error">{{ error }}</v-alert>
    <v-card class="mb-4">
      <div class="card-head">
        <h2>{{ t('gitlab.repos.title') }} <span class="count-pill ml-1">{{ repos.length }}</span></h2>
      </div>
      <p v-if="!repos.length" class="card-body text-medium-emphasis mb-0" data-testid="repos-empty">{{ t('gitlab.repos.empty') }}</p>
      <ul v-else class="repo-list" data-testid="repos">
        <li v-for="r in repos" :key="r.id" class="repo-row" data-testid="repo-row">
          <v-icon :icon="r.connection?.type === 'github' ? 'mdi-github' : 'mdi-gitlab'" size="20" class="text-medium-emphasis" aria-hidden="true" />
          <div class="repo-row__main">
            <a :href="r.webUrl" target="_blank" rel="noopener noreferrer" class="row-link" :title="t('gitlab.repos.open')">
              {{ r.pathWithNamespace }} <v-icon icon="mdi-open-in-new" size="14" aria-hidden="true" />
            </a>
            <div class="text-caption text-medium-emphasis">
              <v-icon icon="mdi-source-branch" size="14" aria-hidden="true" /> {{ t('gitlab.repos.defaultBranch') }}: {{ r.defaultBranch ?? '—' }}
              <span v-if="several && hostName(r)" class="ml-3" data-testid="repo-host"><v-icon icon="mdi-server-network-outline" size="14" aria-hidden="true" /> {{ hostName(r) }}</span>
            </div>
            <div class="text-caption mt-1" data-testid="repo-role">
              <v-icon icon="mdi-tag-outline" size="14" aria-hidden="true" />
              <span v-if="r.role"> {{ r.role }}</span>
              <span v-else class="text-medium-emphasis"> {{ t('repoRole.none') }}</span>
            </div>
          </div>
          <v-btn v-if="canManage" variant="text" size="small" prepend-icon="mdi-tag-edit-outline" :title="t('repoRole.hint')" data-testid="repo-role-edit" @click="editRole(r)">{{ t('repoRole.edit') }}</v-btn>
          <v-btn
            v-if="canManage"
            variant="text"
            size="small"
            prepend-icon="mdi-test-tube"
            :title="t('devProfile.hint')"
            data-testid="repo-dev-profile"
            @click="editProfile(r)"
          >{{ t('devProfile.title') }}<span class="text-caption text-medium-emphasis ml-1">· {{ r.devProfile ? Object.keys(r.devProfile).length : t('devProfile.none') }}</span><v-icon v-if="r.devProfileNeedsFix?.length" icon="mdi-alert" color="warning" size="small" class="ml-1" :title="t('devProfile.toFix', { n: r.devProfileNeedsFix.length })" data-testid="repo-dev-profile-needs-fix" /></v-btn>
          <v-btn v-if="canManage" variant="text" color="error" size="small" prepend-icon="mdi-link-off" data-testid="repo-unlink" @click="unlink(r)">{{ t('gitlab.repos.unlink') }}</v-btn>
        </li>
      </ul>
      <div v-if="canManage" class="repo-form">
        <v-select
          v-if="several"
          v-model="hostId"
          :items="hosts"
          item-title="name"
          item-value="id"
          :label="t('gitlab.repos.connection')"
          hide-details
          prepend-inner-icon="mdi-server-network-outline"
          class="repo-form__host"
          data-testid="repo-host-select"
        >
          <template #item="{ props: p, item }">
            <v-list-item v-bind="p" :subtitle="item.raw.baseUrl ?? ''" />
          </template>
        </v-select>
        <v-combobox
          v-model="path"
          :items="found"
          item-title="path"
          item-value="path"
          :return-object="false"
          :loading="searching"
          :label="t('gitlab.repos.path')"
          :hint="t('gitlab.repos.pathHint')"
          persistent-hint
          no-filter
          prepend-inner-icon="mdi-magnify"
          class="repo-form__field"
          data-testid="repo-path"
          @update:search="search"
          @keyup.enter="link"
        >
          <template #item="{ props: p, item }">
            <v-list-item v-bind="p" :subtitle="item.raw.linked ? t('gitlab.repos.alreadyLinked') : (item.raw.defaultBranch ?? '')" :disabled="item.raw.linked" />
          </template>
        </v-combobox>
        <v-btn color="primary" variant="tonal" :disabled="!linkInput(typeof path === 'string' ? path : '')" :loading="busy" data-testid="repo-link" @click="link">{{ t('gitlab.repos.link') }}</v-btn>
      </div>
    </v-card>

    <v-card v-if="canImport && repos.length">
      <div class="card-head"><h2>{{ t('gitlab.import.title') }}</h2></div>
      <div class="card-body">
        <v-alert v-if="importError" type="error" variant="tonal" density="compact" class="mb-4" data-testid="import-error">{{ importError }}</v-alert>
        <div class="repo-form repo-form--plain">
          <v-select
            v-model="importRepo"
            :items="repos"
            item-title="pathWithNamespace"
            item-value="id"
            :label="t('gitlab.import.repo')"
            hide-details
            class="repo-form__field"
            data-testid="import-repo"
          />
          <v-text-field v-model="importIid" :label="t('gitlab.import.issueIid')" prefix="#" inputmode="numeric" hide-details class="repo-form__iid" data-testid="import-iid" />
          <v-btn color="primary" :disabled="!importRepo || !iid" :loading="busy" data-testid="import-submit" @click="importIssue">{{ t('gitlab.import.submit') }}</v-btn>
        </div>
      </div>
    </v-card>

    <v-card v-if="canImport && repos.length" data-testid="branch-import-card">
      <div class="card-head"><h2>{{ t('branchImport.newTitle') }}</h2></div>
      <div class="card-body d-flex align-center flex-wrap ga-3">
        <p class="text-body-2 mb-0 flex-grow-1">{{ t('branchImport.newHint') }}</p>
        <v-btn color="primary" variant="tonal" prepend-icon="mdi-source-pull" data-testid="branch-import-new" @click="branchImportOpen = true">{{ t('branchImport.newOpen') }}</v-btn>
      </div>
    </v-card>
    <WorkItemImportBranchDialog v-if="canImport" v-model="branchImportOpen" :project-id="projectId" @created="(item) => navigateTo(`/work-items/${item.id}`)" />
    <ProjectDevProfileDialog v-model="profileOpen" :project-id="projectId" :repo="profileRepo" @saved="profileSaved = true; load()" />
    <AppDialog v-model="roleOpen" :title="t('repoRole.label')" size="form" :busy="roleBusy" data-testid="repo-role-dialog">
      <p class="text-caption text-medium-emphasis mb-3">{{ roleRepo?.pathWithNamespace }}</p>
      <v-alert v-if="roleError" type="error" variant="tonal" density="compact" class="mb-3">{{ roleError }}</v-alert>
      <v-textarea v-model="roleText" :label="t('repoRole.label')" :hint="t('repoRole.hint')" persistent-hint rows="2" auto-grow counter="500" maxlength="500" data-testid="repo-role-input" />
      <template #actions>
        <v-btn variant="text" @click="roleRepo = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="roleBusy" data-testid="repo-role-save" @click="saveRole">{{ t('repoWork.save') }}</v-btn>
      </template>
    </AppDialog>
    <v-snackbar v-model="roleSaved" :timeout="3000" location="top">{{ t('repoRole.saved') }}</v-snackbar>
    <v-snackbar v-model="profileSaved" :timeout="3000" location="top">{{ t('devProfile.saved') }}</v-snackbar>
  </div>
</template>

<style scoped>
.repo-list { list-style: none; margin: 0; padding: 0; }
.repo-row { display: flex; align-items: center; gap: 12px; padding: 10px 16px; flex-wrap: wrap; }
.repo-row + .repo-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.repo-row__main { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.repo-form { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 12px; padding: 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.repo-form--plain { padding: 0; border-top: 0; align-items: center; }
.repo-form__field { flex: 1 1 260px; max-width: 480px; }
.repo-form__iid { flex: 0 1 160px; min-width: 120px; }
.repo-form__host { flex: 0 1 240px; min-width: 200px; }
.repo-form .v-btn { margin-top: 2px; }
</style>
