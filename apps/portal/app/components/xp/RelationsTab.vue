<script setup lang="ts">
import type { DirectoryCard, ProjectMember, ProjectRelations, RelationKind, RelationView } from '@yoda/shared'
import { answersProposal, CONTRACT_KIND_LABEL, evidenceWhere, otherSide, RELATION_KIND_ICON, usesLine, versionLine } from '~/utils/relations'

/**
 * ความเชื่อมโยง (work across projects phase A, 1.104.0): the projects this one uses, the projects that use it, loose
 * links, Yoda's suggestions from the repositories (its PM), and what this project publishes for other projects.
 */
const props = defineProps<{ projectId: string; members: ProjectMember[] }>()
// Work across projects (1.109.0): ส่งคำขอ to a related project.
const askTo = ref<{ id: string; name: string } | null>(null)

const { t } = useI18n()
const { relative } = useDateFormat()
const api = useApi()
const data = ref<ProjectRelations | null>(null)
const error = ref('')
const actionError = ref('')
const busy = ref<string | null>(null)

async function load() {
  try {
    data.value = await api<ProjectRelations>(`/projects/${props.projectId}/relations`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

async function act(key: string, fn: () => Promise<unknown>) {
  actionError.value = ''
  busy.value = key
  try {
    await fn()
    await load()
    return true
  } catch (e) {
    const code = (e as { data?: { reason?: string } })?.data?.reason
    actionError.value = code === 'relation_exists' ? t('xp.errors.exists') : t(errorKey(e))
    return false
  } finally {
    busy.value = null
  }
}

const canManage = computed(() => !!data.value?.canManage)
const confirmSuggestion = (v: RelationView) => act(`confirm:${v.id}`, () => api(`/relations/${v.id}/confirm`, { method: 'POST', body: { asProjectId: props.projectId } }))
const dismissSuggestion = (v: RelationView) => act(`dismiss:${v.id}`, () => api(`/relations/${v.id}/dismiss`, { method: 'POST', body: { asProjectId: props.projectId } }))
const accept = (v: RelationView) => act(`accept:${v.id}`, () => api(`/relations/${v.id}/decide`, { method: 'POST', body: { accept: true } }))
const scanQueued = ref(false)
const scan = () => act('scan', async () => {
  await api(`/projects/${props.projectId}/relations/scan`, { method: 'POST' })
  scanQueued.value = true
})

/* Reason dialogs: decline a proposal, end a relation. */
const reasonFor = ref<{ mode: 'decline' | 'end'; v: RelationView } | null>(null)
const reasonOpen = computed({ get: () => !!reasonFor.value, set: (v) => { if (!v) reasonFor.value = null } })
const reason = ref('')
watch(reasonFor, () => (reason.value = ''))
async function submitReason() {
  const r = reasonFor.value
  if (!r || !reason.value.trim()) return
  const ok = await act(`${r.mode}:${r.v.id}`, () =>
    r.mode === 'decline'
      ? api(`/relations/${r.v.id}/decide`, { method: 'POST', body: { accept: false, reason: reason.value.trim() } })
      : api(`/relations/${r.v.id}/end`, { method: 'POST', body: { reason: reason.value.trim() } }),
  )
  if (ok) reasonFor.value = null
}

/* Declare a relation: pick a project from the directory. */
const declareOpen = ref(false)
const directory = ref<DirectoryCard[]>([])
const declare = reactive<{ providerProjectId: string | null; kind: RelationKind; packages: string[] }>({ providerProjectId: null, kind: 'uses_library', packages: [] })
const choices = computed(() => directory.value.filter((c) => c.id !== props.projectId).map((c) => ({ title: c.name, value: c.id, props: { subtitle: c.packages.map((p) => p.name).slice(0, 3).join(', ') || c.description.slice(0, 80) } })))
const chosenPackages = computed(() => directory.value.find((c) => c.id === declare.providerProjectId)?.packages.map((p) => p.name) ?? [])
async function openDeclare() {
  declare.providerProjectId = null
  declare.kind = 'uses_library'
  declare.packages = []
  declareOpen.value = true
  if (!directory.value.length) directory.value = await api<DirectoryCard[]>('/directory').catch(() => [])
}
async function submitDeclare() {
  if (!declare.providerProjectId) return
  const ok = await act('declare', () =>
    api(`/projects/${props.projectId}/relations`, {
      method: 'POST',
      body: { providerProjectId: declare.providerProjectId, kind: declare.kind, ...(declare.kind === 'uses_library' && declare.packages.length ? { packages: declare.packages } : {}) },
    }),
  )
  if (ok) declareOpen.value = false
}

/* Contacts of one relation (the provider's PM). */
const contactsFor = ref<RelationView | null>(null)
const contactsOpen = computed({ get: () => !!contactsFor.value, set: (v) => { if (!v) contactsFor.value = null } })
const contactIds = ref<string[]>([])
watch(contactsFor, (v) => (contactIds.value = v?.contacts.map((c) => c.id) ?? []))
const memberItems = computed(() => props.members.map((m) => ({ title: m.displayName, value: m.personId })))
async function submitContacts() {
  const v = contactsFor.value
  if (!v) return
  if (await act(`contacts:${v.id}`, () => api(`/relations/${v.id}/contacts`, { method: 'PUT', body: { personIds: contactIds.value } }))) contactsFor.value = null
}

const surfaceOpen = ref(false)
const KINDS: RelationKind[] = ['uses_library', 'calls_api', 'related']
const stateColor = (v: RelationView) => (v.state === 'active' ? 'success' : 'warning')

onMounted(load)
defineExpose({ reload: load })
// 1.112.0: ถามโครงการ from an active relation.
const questionTo = ref<{ id: string; name: string } | null>(null)
const questionSent = ref('')
</script>

<template>
  <div data-testid="relations-tab">
    <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-3">
      <p class="text-body-2 text-medium-emphasis mb-0 xp-intro">{{ t('xp.intro') }}</p>
      <div v-if="canManage" class="d-flex ga-2">
        <v-btn variant="text" prepend-icon="mdi-magnify-scan" :loading="busy === 'scan'" data-testid="xp-scan" @click="scan">{{ t('xp.scan') }}</v-btn>
        <v-btn color="primary" prepend-icon="mdi-link-variant-plus" data-testid="xp-declare" @click="openDeclare">{{ t('xp.declare') }}</v-btn>
      </div>
    </div>
    <v-alert v-if="scanQueued" type="info" variant="tonal" density="compact" closable class="mb-3" @click:close="scanQueued = false">{{ t('xp.scanQueued') }}</v-alert>
    <v-alert v-if="actionError" type="error" variant="tonal" density="compact" closable class="mb-3" data-testid="xp-error" @click:close="actionError = ''">{{ actionError }}</v-alert>
    <ErrorState v-if="error && !data" @retry="load" />
    <SkeletonDetail v-else-if="!data" quiet />
    <div v-else class="card-stack">
      <!-- Yoda's suggestions: the PM confirms or dismisses each one. -->
      <v-card v-if="data.suggestions.length" class="xp-suggest" data-testid="xp-suggestions">
        <v-card-title class="text-subtitle-1 d-flex align-center ga-2">
          <v-icon icon="mdi-lightbulb-on-outline" color="primary" size="20" aria-hidden="true" />{{ t('xp.suggestions', { n: data.suggestions.length }) }}
        </v-card-title>
        <v-card-subtitle class="xp-wrap">{{ t('xp.suggestionsHint') }}</v-card-subtitle>
        <v-list lines="two">
          <v-list-item v-for="s in data.suggestions" :key="s.id" data-testid="xp-suggestion">
            <template #prepend><v-icon :icon="RELATION_KIND_ICON[s.kind]" /></template>
            <v-list-item-title class="font-weight-medium">
              {{ otherSide(s, projectId).name }} <span class="text-medium-emphasis text-body-2">· {{ t(`xp.kind.${s.kind}`) }}</span>
            </v-list-item-title>
            <v-list-item-subtitle class="xp-wrap">
              <span v-if="usesLine(s)">{{ usesLine(s) }} · </span>{{ t('xp.foundIn') }}
              <code v-for="(e, i) in s.evidence.slice(0, 3)" :key="i" class="xp-evidence">{{ evidenceWhere(e) }}</code>
              <span v-if="s.evidence.length > 3"> {{ t('xp.more', { n: s.evidence.length - 3 }) }}</span>
            </v-list-item-subtitle>
            <div v-if="s.what.claims?.length" class="text-caption text-medium-emphasis" data-testid="xp-claims">{{ t('xp.claimedBecause', { how: s.what.claims.map((c) => t(`xp.claim.${c}`)).join(', ') }) }}</div>
            <div v-if="s.alsoClaimedBy.length" class="text-caption text-warning" data-testid="xp-also-claimed">
              <v-icon icon="mdi-alert-outline" size="14" /> {{ t('xp.alsoClaimedBy', { names: s.alsoClaimedBy.map((p) => p.name).join(', ') }) }}
            </div>
            <template #append>
              <div class="d-flex ga-1">
                <v-btn size="small" color="primary" variant="flat" :loading="busy === `confirm:${s.id}`" data-testid="xp-confirm" @click="confirmSuggestion(s)">{{ t('xp.link') }}</v-btn>
                <v-btn size="small" variant="text" :loading="busy === `dismiss:${s.id}`" data-testid="xp-dismiss" @click="dismissSuggestion(s)">{{ t('xp.notThis') }}</v-btn>
              </div>
            </template>
          </v-list-item>
        </v-list>
      </v-card>

      <div class="xp-sections">
        <div v-for="section in (['uses', 'usedBy', 'related'] as const)" :key="section" :class="{ 'xp-sections__wide': section === 'related' }">
          <v-card class="h-100" :data-testid="`xp-${section}`">
            <v-card-title class="text-subtitle-1">{{ t(`xp.section.${section}`) }}</v-card-title>
            <v-card-subtitle class="xp-wrap">{{ t(`xp.section.${section}Hint`) }}</v-card-subtitle>
            <div v-if="!data[section].length" class="px-4 pb-4 pt-2 text-body-2 text-medium-emphasis">{{ t('xp.none') }}</div>
            <v-list v-else lines="three">
              <v-list-item v-for="v in data[section]" :key="v.id" data-testid="xp-relation">
                <template #prepend><v-icon :icon="RELATION_KIND_ICON[v.kind]" /></template>
                <v-list-item-title class="font-weight-medium d-flex align-center flex-wrap ga-2">
                  {{ otherSide(v, projectId).name }}
                  <v-chip size="x-small" variant="tonal" :color="stateColor(v)" data-testid="xp-state">{{ t(`xp.state.${v.state}`) }}</v-chip>
                  <v-chip v-if="v.kind === 'calls_api'" size="x-small" variant="outlined" color="primary">{{ t('xp.pair') }}</v-chip>
                </v-list-item-title>
                <v-list-item-subtitle class="xp-wrap">
                  {{ t(`xp.kind.${v.kind}`) }}<template v-if="usesLine(v)"> · {{ usesLine(v) }}</template>
                  <template v-if="v.kind === 'uses_library' && (versionLine(v).used.length || versionLine(v).latest)">
                    ·
                    <span :class="{ 'text-warning font-weight-medium': versionLine(v).behind }" data-testid="xp-versions">
                      <template v-if="versionLine(v).used.length">{{ t('xp.usesVersion', { v: versionLine(v).used.join(', ') }) }}</template>
                      <template v-if="versionLine(v).used.length && versionLine(v).latest"> · </template>
                      <template v-if="versionLine(v).latest">{{ t('xp.latestVersion', { v: versionLine(v).latest }) }}</template>
                    </span>
                  </template>
                </v-list-item-subtitle>
                <v-list-item-subtitle v-if="v.contacts.length" class="xp-wrap">{{ t('xp.contacts') }}: {{ v.contacts.map(c => c.name).join(', ') }}</v-list-item-subtitle>
                <v-list-item-subtitle v-if="v.state === 'proposed' && !answersProposal(v, projectId)" class="xp-wrap">{{ t('xp.waitingOther', { name: otherSide(v, projectId).name }) }} · {{ relative(v.updatedAt) }}</v-list-item-subtitle>
                <template #append>
                  <div class="d-flex ga-1 flex-wrap justify-end">
                    <!-- 1.112.0: what the other project publishes, and a question to its people. -->
                    <v-btn
                      v-if="v.state === 'active'"
                      size="small"
                      variant="text"
                      icon="mdi-book-open-variant"
                      :title="t('xp.surfacePage.open')"
                      :aria-label="t('xp.surfacePage.open')"
                      :to="`/directory/${otherSide(v, projectId).id}`"
                      data-testid="xp-surface-open"
                    />
                    <v-btn
                      v-if="v.state === 'active'"
                      size="small"
                      variant="text"
                      icon="mdi-comment-question-outline"
                      :title="t('xp.surfacePage.ask')"
                      :aria-label="t('xp.surfacePage.ask')"
                      data-testid="xp-question"
                      @click="questionTo = otherSide(v, projectId)"
                    />
                    <v-btn
                      v-if="v.state === 'active' && v.provider.id !== projectId || v.state === 'active' && v.kind === 'related'"
                      size="small"
                      variant="text"
                      icon="mdi-send-outline"
                      :title="t('xp.send.open')"
                      :aria-label="t('xp.send.open')"
                      data-testid="xp-ask"
                      @click="askTo = otherSide(v, projectId)"
                    />
                    <template v-if="canManage && answersProposal(v, projectId)">
                      <v-btn size="small" color="primary" variant="flat" :loading="busy === `accept:${v.id}`" data-testid="xp-accept" @click="accept(v)">{{ t('xp.accept') }}</v-btn>
                      <v-btn size="small" variant="text" data-testid="xp-decline" @click="reasonFor = { mode: 'decline', v }">{{ t('xp.decline') }}</v-btn>
                    </template>
                    <v-btn v-if="canManage && v.provider.id === projectId && v.kind !== 'related'" size="small" variant="text" icon="mdi-account-voice" :title="t('xp.setContacts')" :aria-label="t('xp.setContacts')" data-testid="xp-contacts" @click="contactsFor = v" />
                    <v-btn v-if="canManage" size="small" variant="text" icon="mdi-link-variant-off" :title="v.state === 'proposed' ? t('xp.withdraw') : t('xp.end')" :aria-label="t('xp.end')" data-testid="xp-end" @click="reasonFor = { mode: 'end', v }" />
                  </div>
                </template>
              </v-list-item>
            </v-list>
          </v-card>
        </div>
      </div>

      <!-- What this project publishes for other projects (its surface). -->
      <v-card data-testid="xp-surface">
        <v-card-title class="text-subtitle-1 d-flex align-center ga-2">
          {{ t('xp.surface.title') }}
          <v-chip v-if="data.surface.openToConsumers" size="x-small" color="primary" variant="tonal">{{ t('xp.surface.open') }}</v-chip>
          <v-chip v-if="data.surface.unlisted" size="x-small" variant="outlined">{{ t('xp.surface.unlisted') }}</v-chip>
          <v-spacer />
          <v-btn v-if="canManage" size="small" variant="text" prepend-icon="mdi-pencil-outline" data-testid="xp-surface-edit" @click="surfaceOpen = true">{{ t('xp.surface.edit') }}</v-btn>
        </v-card-title>
        <v-card-subtitle class="xp-wrap">{{ t('xp.surface.hint') }}</v-card-subtitle>
        <v-card-text>
          <dl class="xp-facts">
            <dt>{{ t('xp.surface.packages') }}</dt>
            <dd>
              <template v-if="data.surface.packages.length">
                <v-chip v-for="p in data.surface.packages" :key="p.name" size="small" class="mr-1 mb-1" :prepend-icon="p.source === 'manual' ? 'mdi-hand-back-left-outline' : 'mdi-package-variant-closed'">
                  {{ p.name }}<span v-if="p.version" class="text-medium-emphasis ml-1">{{ p.version }}</span>
                </v-chip>
              </template>
              <span v-else class="text-medium-emphasis">{{ t('xp.none') }}</span>
            </dd>
            <dt>{{ t('xp.surface.apis') }}</dt>
            <dd>
              <span v-if="data.surface.apiKinds.length">{{ data.surface.apiKinds.map(k => CONTRACT_KIND_LABEL[k]).join(', ') }}<span v-if="data.surface.apiNames.length" class="text-medium-emphasis"> · {{ t('xp.surface.names', { n: data.surface.apiNames.length }) }}</span></span>
              <span v-else class="text-medium-emphasis">{{ t('xp.none') }}</span>
            </dd>
            <dt>{{ t('xp.surface.contacts') }}</dt>
            <dd>{{ data.surface.defaultContacts.length ? data.surface.defaultContacts.map(c => c.name).join(', ') : t('xp.surface.contactsDefault') }}</dd>
            <dt>{{ t('xp.surface.scanned') }}</dt>
            <dd>
              {{ data.surface.scannedAt ? relative(data.surface.scannedAt) : t('xp.surface.notScanned') }}
              <div v-for="p in data.surface.scanProblems" :key="p.repoPath" class="text-warning text-caption">{{ p.repoPath }}: {{ t(`xp.problem.${p.problem}`) }}</div>
            </dd>
          </dl>
        </v-card-text>
      </v-card>
    </div>

    <AppDialog v-model="declareOpen" :title="t('xp.declare')" :busy="busy === 'declare'" data-testid="xp-declare-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.declareHint') }}</p>
      <v-autocomplete v-model="declare.providerProjectId" :items="choices" :label="t('xp.otherProject')" class="mb-3" autofocus data-testid="xp-declare-project" />
      <v-radio-group v-model="declare.kind" :label="t('xp.kindLabel')" density="compact">
        <v-radio v-for="k in KINDS" :key="k" :value="k" :label="t(`xp.kind.${k}`)" :data-testid="`xp-kind-${k}`">
          <template #label><span>{{ t(`xp.kind.${k}`) }} <span class="text-medium-emphasis text-caption">— {{ t(`xp.kindHint.${k}`) }}</span></span></template>
        </v-radio>
      </v-radio-group>
      <v-combobox v-if="declare.kind === 'uses_library'" v-model="declare.packages" :items="chosenPackages" :label="t('xp.packagesUsed')" multiple chips closable-chips />
      <template #actions>
        <v-btn variant="text" @click="declareOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!declare.providerProjectId" :loading="busy === 'declare'" data-testid="xp-declare-submit" @click="submitDeclare">{{ t('xp.declareSubmit') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="reasonOpen" size="confirm" :title="reasonFor?.mode === 'decline' ? t('xp.declineTitle') : t('xp.endTitle')" :dirty="!!reason.trim()" data-testid="xp-reason-dialog">
      <p class="text-body-2 mb-3">{{ reasonFor ? t(reasonFor.mode === 'decline' ? 'xp.declineText' : 'xp.endText', { name: otherSide(reasonFor.v, projectId).name }) : '' }}</p>
      <v-textarea v-model="reason" :label="t('xp.reason')" rows="2" maxlength="500" counter autofocus data-testid="xp-reason" />
      <template #actions>
        <v-btn variant="text" @click="reasonFor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!reason.trim()" :loading="!!busy" data-testid="xp-reason-submit" @click="submitReason">{{ t('common.confirm') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="contactsOpen" :title="t('xp.setContacts')" data-testid="xp-contacts-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.contactsHint') }}</p>
      <v-autocomplete v-model="contactIds" :items="memberItems" :label="t('xp.contacts')" multiple chips closable-chips />
      <template #actions>
        <v-btn variant="text" @click="contactsFor = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="!!busy" @click="submitContacts">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <XpSurfaceDialog v-if="data" v-model="surfaceOpen" :project-id="projectId" :surface="data.surface" :members="members" @saved="load" />
    <XpRequestDialog
      :model-value="!!askTo"
      :from-project-id="projectId"
      :draft="askTo ? { toProjectId: askTo.id, toProjectName: askTo.name } : null"
      @update:model-value="v => { if (!v) askTo = null }"
    />
    <XpAskDialog :model-value="!!questionTo" :to="questionTo" :from-project-id="projectId" @update:model-value="v => { if (!v) questionTo = null }" @sent="questionSent = t('xp.ask.sent', { name: questionTo?.name ?? '' })" />
    <v-snackbar :model-value="!!questionSent" color="success" timeout="4000" @update:model-value="v => { if (!v) questionSent = '' }">{{ questionSent }}</v-snackbar>
  </div>
</template>

<style scoped>
.xp-intro { max-width: 72ch; }
.xp-wrap { white-space: normal; overflow-wrap: anywhere; -webkit-line-clamp: unset; line-clamp: unset; }
.xp-evidence { font-size: 12px; margin-left: 4px; padding: 0 4px; border-radius: 4px; background: rgba(var(--v-theme-on-surface), .06); }
.xp-suggest { border-left: 3px solid rgb(var(--v-theme-primary)); }
.xp-sections { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--card-gap); }
.xp-sections__wide { grid-column: 1 / -1; }
@media (max-width: 959px) { .xp-sections { grid-template-columns: minmax(0, 1fr); } }
.xp-facts { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; margin: 0; }
.xp-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); font-size: 14px; }
.xp-facts dd { margin: 0; font-size: 14px; }
@media (max-width: 599px) { .xp-facts { grid-template-columns: 1fr; } .xp-facts dd { margin-bottom: 8px; } }
</style>
