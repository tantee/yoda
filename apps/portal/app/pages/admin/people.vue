<script setup lang="ts">
import { keycloakAddUserUrl, keycloakUserUrl, type AccountsView, type HrGrant, type HrGrantKind, type KeycloakConsole, type Person, type PersonPatch } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { peopleRows, type PeopleFilter } from '~/utils/people'
import { initials } from '~/utils/nav'
import { accountFailure, consoleReach, recentSignIn } from '~/utils/accounts'
import { loginLocale } from '~/utils/loginLocale'
import AddPersonDialog from '~/components/people/AddPersonDialog.vue'
import PasswordDialog from '~/components/people/PasswordDialog.vue'
import StaffAudit from '~/components/staff/StaffAudit.vue'
import StaffDirectory from '~/components/staff/StaffDirectory.vue'
import StaffGrants from '~/components/staff/StaffGrants.vue'
import StaffUnits from '~/components/staff/StaffUnits.vue'

const { t } = useI18n()
const api = useApi()
const { width } = useDisplay()
const stacked = computed(() => width.value < 1024)
const people = ref<Person[]>([])
const loaded = ref(false)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const q = ref('')
const filter = ref<PeopleFilter>('all')
const { me } = useMe()
const route = useRoute()

// บุคลากร is also the staff directory (phase 1). Tabs by role: accounts for Yoda administrators; the directory, the
// signed-in staff without a record, and units for HR readers; HR grants for administrators and HR admins; the access
// history for HR admins. A Yoda administrator sees no HR data by being administrator (D4).
const { nav: hrNav, ensure: ensureHr, refresh: refreshHr } = useHr()
type Tab = 'accounts' | 'directory' | 'unlinked' | 'units' | 'grants' | 'audit'
const tabs = computed<Tab[]>(() => {
  const out: Tab[] = []
  const hr = hrNav.value
  if (hr?.reader) out.push('directory', 'unlinked', 'units')
  if (me.value?.isAdmin) out.unshift('accounts')
  if (me.value?.isAdmin || hr?.hrAdmin) out.push('grants')
  if (hr?.hrAdmin) out.push('audit')
  return out
})
const router = useRouter()
const tab = computed<Tab>({
  get: () => {
    const q = route.query.tab as Tab | undefined
    return q && tabs.value.includes(q) ? q : (tabs.value[0] ?? 'accounts')
  },
  set: (v) => {
    void router.replace({ query: { ...route.query, tab: v === tabs.value[0] ? undefined : v, highlight: undefined } })
  },
})
// The HR roles column on the accounts tab: an administrator who is also an HR reader sees it (the grant list is HR
// data, D4; each read is in the access history), nobody else.
const hrGrants = ref<Map<string, HrGrantKind[]>>(new Map())
async function loadGrants() {
  if (!me.value?.isAdmin || !hrNav.value?.reader) {
    hrGrants.value = new Map()
    return
  }
  try {
    const list = await api<HrGrant[]>('/hr/grants')
    const m = new Map<string, HrGrantKind[]>()
    for (const g of list) m.set(g.personId, [...(m.get(g.personId) ?? []), g.grant])
    hrGrants.value = m
  } catch {
    hrGrants.value = new Map()
  }
}
async function grantsChanged() {
  await Promise.all([loadGrants(), refreshHr()])
}

// Accounts live in Keycloak: links to its admin console (admins only; hidden when Yoda cannot tell where it is, or
// when the console does not answer from this address: the built-in one opens from private addresses only).
const kcConsole = ref<KeycloakConsole | null>(null)
const consoleState = ref<'reachable' | 'blocked' | 'unknown'>('unknown')
const consoleLink = computed(() => (me.value?.isAdmin && consoleState.value !== 'blocked' ? keycloakAddUserUrl(kcConsole.value) : null))
const consoleUnknown = computed(() => !!me.value?.isAdmin && kcConsole.value !== null && !keycloakAddUserUrl(kcConsole.value))
const consoleHint = computed(() => t(kcConsole.value?.builtin ? 'people.keycloak.signinBuiltin' : 'people.keycloak.signinExternal'))
const userUrl = (p: Person) => (consoleLink.value ? keycloakUserUrl(kcConsole.value, p.keycloakId) : null)
async function loadConsole() {
  if (!me.value?.isAdmin) return
  try {
    kcConsole.value = await api<KeycloakConsole>('/admin/keycloak/console')
    if (kcConsole.value.builtin) consoleState.value = await consoleReach(kcConsole.value.url, window.location.origin)
  } catch {
    kcConsole.value = null
  }
}

// Accounts in the built-in Keycloak, from here (1.105.0): add a person, turn an account off or on, a temporary
// password. With an organisation's own Keycloak, a note and the console link instead.
const accounts = ref<AccountsView | null>(null)
async function loadAccounts() {
  if (!me.value?.isAdmin) return
  try {
    accounts.value = await api<AccountsView>('/admin/accounts')
  } catch {
    accounts.value = null
  }
}
const builtin = computed(() => accounts.value?.mode === 'builtin')
const manage = computed(() => builtin.value && !!accounts.value?.reachable)
const canAdd = computed(() => manage.value && !!accounts.value?.canCreate)
/** The external Keycloak's "add" link (the console), as before; the built-in one has the form. */
const addUserUrl = computed(() => (accounts.value?.mode === 'external' ? consoleLink.value : null))
const accountOf = (p: Person) => (p.keycloakId ? accounts.value?.accounts[p.keycloakId] : undefined)
const isOff = (p: Person) => accountOf(p)?.enabled === false
/** Off in Yoda, but Keycloak still has it on (re-review R2): turning it off again finishes it. */
const isPartial = (p: Person) => !!accountOf(p)?.partial
const fromDirectory = (p: Person) => !!accountOf(p)?.directory
/**
 * Another administrator: not turned off or given a typed password here (B1). HR rights are refused by the action
 * itself (the list does not say who holds them, re-review R5).
 */
const guardOf = (p: Person) => accounts.value?.guarded?.[p.id]
/** The password item: a typed one, or for a guarded person only the email (Keycloak's email set up). */
const canReset = (p: Person) => !fromDirectory(p) && (!guardOf(p) || !!accounts.value?.smtp)
const canToggle = (p: Person) => isOff(p) || !guardOf(p)

// A change needs a recent sign-in (8.6): asked before a dialog opens, so nothing typed is lost on the way.
const reauthOpen = ref(false)
const reauthBusy = ref(false)
const reauthResume = ref<string | null>(null)
function freshEnough(): boolean {
  const { $keycloak } = useNuxtApp()
  return recentSignIn(($keycloak?.tokenParsed as { auth_time?: number } | undefined)?.auth_time)
}
function askReauth(resume: string | null) {
  reauthResume.value = resume
  reauthOpen.value = true
}
async function goReauth() {
  reauthBusy.value = true
  const url = new URL(window.location.href)
  url.searchParams.delete('account')
  if (reauthResume.value) url.searchParams.set('account', reauthResume.value)
  const { $keycloak } = useNuxtApp()
  await $keycloak.login({ prompt: 'login', maxAge: 0, locale: loginLocale(document.cookie), redirectUri: url.toString() })
}

const addOpen = ref(false)
function openAdd() {
  if (!freshEnough()) return askReauth('add')
  addOpen.value = true
}
const notice = ref<{ type: 'success' | 'error'; text: string } | null>(null)
async function added() {
  await Promise.all([load(), loadAccounts()])
}

const passwordFor = ref<Person | null>(null)
const passwordOpen = ref(false)
function openPassword(p: Person) {
  if (!freshEnough()) return askReauth(null)
  passwordFor.value = p
  passwordOpen.value = true
}

const toggleFor = ref<Person | null>(null)
const toggleOpen = ref(false)
const toggleBusy = ref(false)
const toggleError = ref('')
/** What the dialog does: turn on (`true`), or off (`false`; also finishing a partial turn-off in Keycloak). */
const toggleTo = ref(false)
function openToggle(p: Person, to = isOff(p)) {
  if (!freshEnough()) return askReauth(null)
  toggleFor.value = p
  toggleTo.value = to
  toggleError.value = ''
  toggleOpen.value = true
}
async function toggleAccount() {
  const p = toggleFor.value
  if (!p) return
  const enabled = toggleTo.value
  toggleBusy.value = true
  toggleError.value = ''
  try {
    await api(`/admin/accounts/${p.id}/enabled`, { method: 'POST', body: { enabled } })
    toggleOpen.value = false
    notice.value = { type: 'success', text: t(enabled ? 'people.account.enabledDone' : 'people.account.disabledDone', { name: p.displayName }) }
    await loadAccounts()
  } catch (e) {
    const f = accountFailure(e)
    if (f.reauth) {
      toggleOpen.value = false
      askReauth(null)
      return
    }
    toggleError.value = t(f.key, { minutes: Math.max(1, Math.ceil((f.retryAfter ?? 60) / 60)) })
  } finally {
    toggleBusy.value = false
  }
}

// Edit dialog: a draft of the editable fields, saved in one PATCH.
const editing = ref<Person | null>(null)
const editOpen = ref(false)
const draft = reactive<{ skills: string[]; staffOverride: boolean | null; isAdmin: boolean; isInfraOperator: boolean }>({ skills: [], staffOverride: null, isAdmin: false, isInfraOperator: false })
const busy = ref(false)
const editError = ref('')

// From the jump box: `?highlight=<person id>` marks that row and scrolls it into view.
const highlight = computed(() => (typeof route.query.highlight === 'string' ? route.query.highlight : null))
watch([highlight, () => people.value.length], async ([id]) => {
  if (!id) return
  q.value = ''
  filter.value = 'all'
  await nextTick()
  document.querySelector(`[data-person-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' })
})

// null = follow Keycloak group, true = force staff, false = force requester
const overrideItems = computed(() => [
  { title: t('people.overrideAuto'), value: null },
  { title: t('people.overrideStaff'), value: true },
  { title: t('people.overrideRequester'), value: false },
])
const filterItems = computed(() => (['all', 'staff', 'requester', 'admin'] as const).map(v => ({ value: v, title: t(`people.filter.${v}`) })))
const rows = computed(() => peopleRows(people.value, q.value, filter.value))
const dirty = computed(() => {
  const p = editing.value
  if (!p) return false
  return draft.isAdmin !== p.isAdmin || draft.isInfraOperator !== !!p.isInfraOperator || draft.staffOverride !== p.staffOverride || draft.skills.join('\n') !== p.skills.join('\n')
})

async function load() {
  try {
    people.value = await api<Person[]>('/people')
    loaded.value = true
    loadError.value = ''
  } catch (e) {
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}

function openEdit(p: Person) {
  editing.value = p
  draft.skills = [...p.skills]
  draft.staffOverride = p.staffOverride
  draft.isAdmin = p.isAdmin
  draft.isInfraOperator = !!p.isInfraOperator
  editError.value = ''
  editOpen.value = true
}

async function save() {
  const p = editing.value
  if (!p) return
  const body: PersonPatch = {}
  const skills = draft.skills.map(s => s.trim()).filter(Boolean)
  if (skills.join('\n') !== p.skills.join('\n')) body.skills = skills
  if (draft.staffOverride !== p.staffOverride) body.staffOverride = draft.staffOverride
  if (draft.isAdmin !== p.isAdmin) body.isAdmin = draft.isAdmin
  if (draft.isInfraOperator !== !!p.isInfraOperator) body.isInfraOperator = draft.isInfraOperator
  if (!Object.keys(body).length) {
    editOpen.value = false
    return
  }
  busy.value = true
  editError.value = ''
  try {
    await api(`/people/${p.id}`, { method: 'PATCH', body })
    editOpen.value = false
    await load()
  } catch (e) {
    const code = (e as { data?: { error?: string } })?.data?.error
    editError.value = code === 'last_admin' ? t('people.lastAdmin') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

const refreshing = ref(false)
async function refresh() {
  refreshing.value = true
  try {
    await load()
  } finally {
    refreshing.value = false
  }
}

onMounted(async () => {
  const hr = me.value ? ensureHr(me.value.id) : Promise.resolve()
  if (!me.value?.isAdmin) return
  load()
  loadConsole()
  loadAccounts().then(() => {
    // Back from re-authentication for "add a person": open the form.
    if (route.query.account === 'add') {
      void router.replace({ query: { ...route.query, account: undefined } })
      if (canAdd.value) addOpen.value = true
    }
  })
  await hr.catch(() => null)
  loadGrants()
})
</script>

<template>
  <div>
    <PageHeader :title="t('nav.admin.people')">
      <template #meta>
        <span v-if="tab === 'accounts'">{{ t('people.hint') }} {{ builtin ? t('people.account.pageHint') : t('people.keycloak.firstLogin') }}</span>
        <span v-else>{{ t(`staff.tabHint.${tab}`) }}</span>
      </template>
      <template v-if="tabs.length > 1" #tabs>
        <v-tabs v-model="tab" density="compact" color="primary" data-testid="people-tabs">
          <v-tab v-for="k in tabs" :key="k" :value="k" :data-testid="`people-tab-${k}`">{{ t(`staff.tab.${k}`) }}</v-tab>
        </v-tabs>
      </template>
      <template v-if="tab === 'accounts'" #actions>
        <v-btn
          variant="text"
          prepend-icon="mdi-refresh"
          :loading="refreshing"
          :title="t('people.keycloak.refreshHint')"
          data-testid="people-refresh"
          @click="refresh"
        >{{ t('people.keycloak.refresh') }}</v-btn>
        <v-btn
          v-if="canAdd"
          color="primary"
          variant="flat"
          prepend-icon="mdi-account-plus-outline"
          data-testid="people-add"
          @click="openAdd"
        >{{ t('people.account.add') }}</v-btn>
        <v-tooltip v-if="addUserUrl" location="bottom" max-width="360">
          <template #activator="{ props: tip }">
            <v-btn
              v-bind="tip"
              :href="addUserUrl"
              target="_blank"
              rel="noopener noreferrer"
              color="primary"
              variant="flat"
              prepend-icon="mdi-account-plus-outline"
              append-icon="mdi-open-in-new"
              data-testid="people-kc-add"
            >{{ t('people.keycloak.add') }}</v-btn>
          </template>
          <span>{{ t('people.keycloak.addHint') }} {{ consoleHint }}</span>
        </v-tooltip>
      </template>
    </PageHeader>

    <StaffDirectory v-if="tab === 'directory' || tab === 'unlinked'" :key="tab" :view="tab" :hr-admin="!!hrNav?.hrAdmin" />
    <StaffUnits v-else-if="tab === 'units'" :hr-admin="!!hrNav?.hrAdmin" />
    <StaffGrants v-else-if="tab === 'grants'" :yoda-admin="!!me?.isAdmin" :hr-admin="!!hrNav?.hrAdmin" :hr-reader="!!hrNav?.reader" :me-id="me?.id ?? ''" @changed="grantsChanged" />
    <StaffAudit v-else-if="tab === 'audit'" />
    <template v-else>
    <v-alert v-if="notice" :type="notice.type" variant="tonal" density="compact" closable class="mb-4" data-testid="people-notice" @click:close="notice = null">{{ notice.text }}</v-alert>
    <template v-if="accounts">
      <v-alert v-if="accounts.mode === 'external'" type="info" variant="tonal" density="compact" class="mb-4" data-testid="people-external">
        {{ t('people.account.externalNote') }}
      </v-alert>
      <v-alert v-else-if="!accounts.reachable" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="people-kc-down">
        {{ t('people.account.keycloakDown') }}
      </v-alert>
      <v-alert v-else-if="accounts.blocked === 'directory_off'" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="people-directory-off">
        {{ t('people.account.directoryOff') }}
      </v-alert>
      <v-alert v-else-if="accounts.blocked === 'directory_writes'" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="people-directory-writes">
        {{ t('people.account.directoryWrites', { names: accounts.directory.names.join(', ') }) }}
      </v-alert>
      <v-alert v-else-if="accounts.directory.connected" type="info" variant="tonal" density="compact" class="mb-4" data-testid="people-directory">
        {{ t('people.account.directoryPage', { names: accounts.directory.names.join(', ') }) }}
      </v-alert>
      <p v-if="builtin && consoleState === 'blocked'" class="people-console-note mb-4" data-testid="people-kc-blocked">
        <v-icon icon="mdi-lan-disconnect" size="small" class="mr-1" />{{ t('people.account.consoleBlocked') }}
      </p>
    </template>
    <v-alert v-if="consoleUnknown" type="info" variant="tonal" density="compact" class="mb-4" data-testid="people-kc-unknown">
      {{ t('people.keycloak.unknown') }}
      <NuxtLink to="/admin/settings/signin" class="text-primary">{{ t('people.keycloak.unknownLink') }}</NuxtLink>
    </v-alert>

    <div class="people-filters mb-4">
      <v-text-field
        v-model="q"
        :label="t('people.search')"
        prepend-inner-icon="mdi-magnify"
        clearable
        hide-details
        class="people-filters__q"
        data-testid="people-search"
      />
      <v-select v-model="filter" :items="filterItems" :label="t('people.filterLabel')" hide-details class="people-filters__type" data-testid="people-filter" />
    </div>

    <ErrorState v-if="loadError && !loaded" :error="loadFailure" data-testid="people-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="people-loading"><SkeletonList :rows="6" /></v-card>
    <EmptyState v-else-if="!rows.length" icon="mdi-account-search-outline" :title="t('people.empty')" data-testid="people-empty" />
    <v-card v-else data-testid="people-list">
      <v-table v-if="!stacked" class="people-table">
        <thead>
          <tr>
            <th>{{ t('people.name') }}</th>
            <th>{{ t('people.type') }}</th>
            <th>{{ t('people.skills') }}</th>
            <th v-if="hrGrants.size">{{ t('staff.field.grants') }}</th>
            <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="p in rows"
            :key="p.id"
            :data-person-id="p.id"
            :class="{ 'person-row--highlight': p.id === highlight }"
            data-testid="person-row"
          >
            <td class="people-table__name">
              <div class="d-flex align-center ga-3">
                <v-avatar size="32" color="primary-soft" class="people-avatar" aria-hidden="true">{{ initials(p.displayName) }}</v-avatar>
                <div class="min-w-0">
                  <div class="font-weight-medium">{{ p.displayName }}</div>
                  <div class="text-caption text-medium-emphasis">{{ p.username }}</div>
                </div>
              </div>
            </td>
            <td>
              <div class="d-flex flex-wrap align-center ga-1">
                <v-chip size="x-small" :color="p.isStaff ? 'primary' : undefined" variant="tonal">{{ t(p.isStaff ? 'people.staff' : 'people.requester') }}</v-chip>
                <v-chip v-if="p.isAdmin" size="x-small" color="secondary" variant="tonal" prepend-icon="mdi-shield-account-outline" data-testid="person-admin">{{ t('people.admin') }}</v-chip>
                <v-chip v-if="p.isInfraOperator" size="x-small" color="secondary" variant="tonal" prepend-icon="mdi-server-security" data-testid="person-infra-operator">{{ t('people.infraOperator') }}</v-chip>
                <v-chip v-if="isOff(p)" size="x-small" color="error" variant="tonal" prepend-icon="mdi-account-cancel-outline" :title="isPartial(p) ? t('people.account.partialHint') : undefined" data-testid="person-off">{{ t(isPartial(p) ? 'people.account.partial' : 'people.account.off') }}</v-chip>
                <v-chip v-if="!p.signedIn" size="x-small" variant="outlined" :title="t('people.account.notSignedInHint')" data-testid="person-not-signed-in">{{ t('people.account.notSignedIn') }}</v-chip>
                <v-chip v-if="fromDirectory(p)" size="x-small" variant="outlined" prepend-icon="mdi-domain" :title="t('people.account.directoryHint')">{{ t('people.account.directory') }}</v-chip>
                <span v-if="p.staffOverride !== null" class="text-caption text-medium-emphasis" :title="t('people.overrideNote')">{{ t('people.overridden') }}</span>
              </div>
            </td>
            <td>
              <div v-if="p.skills.length" class="d-flex flex-wrap ga-1">
                <v-chip v-for="s in p.skills" :key="s" size="x-small" variant="outlined">{{ s }}</v-chip>
              </div>
              <span v-else class="text-caption text-medium-emphasis">–</span>
            </td>
            <td v-if="hrGrants.size" data-testid="person-hr-grants">
              <div v-if="hrGrants.get(p.id)" class="d-flex flex-wrap ga-1">
                <v-chip v-for="g in hrGrants.get(p.id)" :key="g" size="x-small" variant="tonal" color="secondary">{{ t(`staff.grant.${g}`) }}</v-chip>
              </div>
              <span v-else class="text-caption text-medium-emphasis">–</span>
            </td>
            <td class="text-right text-no-wrap">
              <v-btn
                v-if="userUrl(p)"
                size="small"
                variant="text"
                :href="userUrl(p)!"
                target="_blank"
                rel="noopener noreferrer"
                append-icon="mdi-open-in-new"
                :aria-label="t('people.keycloak.editNamed', { name: p.displayName })"
                :title="p.keycloakId ? consoleHint : t('people.keycloak.searchHint', { username: p.username })"
                data-testid="person-kc-edit"
              >{{ t('people.keycloak.edit') }}</v-btn>
              <v-btn size="small" variant="text" color="primary" :aria-label="t('people.editNamed', { name: p.displayName })" data-testid="person-edit" @click="openEdit(p)">{{ t('people.edit') }}</v-btn>
              <v-menu v-if="manage && p.id !== me?.id" location="bottom end">
                <template #activator="{ props: menu }">
                  <v-btn v-bind="menu" size="small" variant="text" icon="mdi-dots-vertical" :aria-label="t('people.account.menuNamed', { name: p.displayName })" data-testid="person-account-menu" />
                </template>
                <v-list density="compact" min-width="220">
                  <v-list-item v-if="canReset(p)" prepend-icon="mdi-form-textbox-password" :title="t('people.account.reset')" data-testid="person-reset" @click="openPassword(p)" />
                  <v-list-item
                    v-if="canToggle(p)"
                    :prepend-icon="isOff(p) ? 'mdi-account-check-outline' : 'mdi-account-cancel-outline'"
                    :title="isOff(p) ? t('people.account.enable') : t('people.account.disable')"
                    :base-color="isOff(p) ? undefined : 'error'"
                    data-testid="person-toggle"
                    @click="openToggle(p)"
                  />
                  <v-list-item v-if="isPartial(p)" prepend-icon="mdi-account-cancel-outline" :title="t('people.account.finishOff')" base-color="error" data-testid="person-finish-off" @click="openToggle(p, false)" />
                  <v-list-item v-if="guardOf(p)" disabled prepend-icon="mdi-shield-lock-outline" class="people-guard" :subtitle="t(`people.account.guard.${guardOf(p)}`)" data-testid="person-guard" />
                </v-list>
              </v-menu>
              <span v-else-if="manage" class="people-menu-spacer" aria-hidden="true" />
            </td>
          </tr>
        </tbody>
      </v-table>
      <ul v-else class="people-stack">
        <li v-for="p in rows" :key="p.id" :data-person-id="p.id" :class="{ 'person-row--highlight': p.id === highlight }" data-testid="person-row">
          <div class="d-flex align-center ga-3">
            <v-avatar size="32" color="primary-soft" class="people-avatar" aria-hidden="true">{{ initials(p.displayName) }}</v-avatar>
            <div class="flex-grow-1 min-w-0">
              <div class="font-weight-medium">{{ p.displayName }}</div>
              <div class="text-caption text-medium-emphasis">{{ p.username }}</div>
            </div>
            <v-btn
              v-if="userUrl(p)"
              size="small"
              variant="text"
              icon="mdi-open-in-new"
              :href="userUrl(p)!"
              target="_blank"
              rel="noopener noreferrer"
              :aria-label="t('people.keycloak.editNamed', { name: p.displayName })"
              :title="t('people.keycloak.edit')"
              data-testid="person-kc-edit"
            />
            <v-btn size="small" variant="text" color="primary" :aria-label="t('people.editNamed', { name: p.displayName })" data-testid="person-edit" @click="openEdit(p)">{{ t('people.edit') }}</v-btn>
            <v-menu v-if="manage && p.id !== me?.id" location="bottom end">
              <template #activator="{ props: menu }">
                <v-btn v-bind="menu" size="small" variant="text" icon="mdi-dots-vertical" :aria-label="t('people.account.menuNamed', { name: p.displayName })" />
              </template>
              <v-list density="compact" min-width="220">
                <v-list-item v-if="canReset(p)" prepend-icon="mdi-form-textbox-password" :title="t('people.account.reset')" @click="openPassword(p)" />
                <v-list-item v-if="guardOf(p)" disabled prepend-icon="mdi-shield-lock-outline" class="people-guard" :subtitle="t(`people.account.guard.${guardOf(p)}`)" />
                <v-list-item v-if="canToggle(p)" :prepend-icon="isOff(p) ? 'mdi-account-check-outline' : 'mdi-account-cancel-outline'" :title="isOff(p) ? t('people.account.enable') : t('people.account.disable')" :base-color="isOff(p) ? undefined : 'error'" @click="openToggle(p)" />
                <v-list-item v-if="isPartial(p)" prepend-icon="mdi-account-cancel-outline" :title="t('people.account.finishOff')" base-color="error" @click="openToggle(p, false)" />
              </v-list>
            </v-menu>
          </div>
          <div class="people-stack__meta">
            <v-chip size="x-small" :color="p.isStaff ? 'primary' : undefined" variant="tonal">{{ t(p.isStaff ? 'people.staff' : 'people.requester') }}</v-chip>
            <v-chip v-if="p.isAdmin" size="x-small" color="secondary" variant="tonal">{{ t('people.admin') }}</v-chip>
            <v-chip v-if="isOff(p)" size="x-small" color="error" variant="tonal" :title="isPartial(p) ? t('people.account.partialHint') : undefined">{{ t(isPartial(p) ? 'people.account.partial' : 'people.account.off') }}</v-chip>
            <v-chip v-if="!p.signedIn" size="x-small" variant="outlined">{{ t('people.account.notSignedIn') }}</v-chip>
            <v-chip v-for="s in p.skills" :key="s" size="x-small" variant="outlined">{{ s }}</v-chip>
          </div>
        </li>
      </ul>
    </v-card>

    </template>

    <AppDialog v-model="editOpen" :busy="busy" :dirty="dirty" data-testid="person-dialog">
      <template #title>{{ t('people.editTitle') }} <em>{{ editing?.displayName }}</em></template>
      <v-alert v-if="editError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ editError }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-4">
        {{ editing?.username }}<template v-if="editing?.email"> · {{ editing.email }}</template>
        <template v-if="editing && userUrl(editing)">
          <br>
          <a :href="userUrl(editing)!" target="_blank" rel="noopener noreferrer" class="text-primary" data-testid="person-dialog-kc">{{ t('people.keycloak.dialogLink') }} <v-icon icon="mdi-open-in-new" size="x-small" /></a>
        </template>
        <template v-else-if="editing && builtin && consoleState === 'blocked'">
          <br>
          <span class="text-caption" data-testid="person-dialog-kc-blocked">{{ t('people.account.dialogConsoleBlocked') }}</span>
        </template>
      </p>
      <v-combobox
        v-model="draft.skills"
        autofocus
        :label="t('people.skills')"
        :hint="t('people.skillsHint')"
        persistent-hint
        multiple
        chips
        closable-chips
        class="mb-4"
        data-testid="person-skills"
      />
      <v-select
        v-model="draft.staffOverride"
        :items="overrideItems"
        :label="t('people.staffOverride')"
        :hint="t('people.staffOverrideHint')"
        persistent-hint
        class="mb-4"
        data-testid="person-override"
      />
      <v-switch v-model="draft.isAdmin" :label="t('people.admin')" color="primary" inset hide-details density="compact" data-testid="person-admin-switch" />
      <p class="text-caption text-medium-emphasis mb-0">{{ t('people.adminHint') }}</p>
      <v-switch v-model="draft.isInfraOperator" :label="t('people.infraOperator')" color="primary" inset hide-details density="compact" class="mt-2" data-testid="person-infra-operator-switch" />
      <p class="text-caption text-medium-emphasis mb-0">{{ t('people.infraOperatorHint') }}</p>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="editOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="person-save" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AddPersonDialog v-if="accounts && canAdd" v-model="addOpen" :view="accounts" :hr-admin="!!hrNav?.hrAdmin" @added="added" @reauth="addOpen = false; askReauth('add')" />
    <PasswordDialog v-if="accounts && manage" v-model="passwordOpen" :person="passwordFor" :view="accounts" @reauth="passwordOpen = false; askReauth(null)" />
    <ConfirmDialog
      v-model="toggleOpen"
      :title="toggleTo ? t('people.account.enableTitle', { name: toggleFor?.displayName ?? '' }) : t('people.account.disableTitle', { name: toggleFor?.displayName ?? '' })"
      :text="toggleTo ? t('people.account.enableText') : t('people.account.disableText')"
      :confirm-label="toggleTo ? t('people.account.enable') : t('people.account.disable')"
      :destructive="!toggleTo"
      :busy="toggleBusy"
      :error="toggleError"
      confirm-testid="person-toggle-confirm"
      data-testid="person-toggle-dialog"
      @confirm="toggleAccount"
    />
    <ConfirmDialog
      v-model="reauthOpen"
      :title="t('settings.reauth.title')"
      :text="t('people.account.reauthText')"
      :confirm-label="t('settings.reauth.confirm')"
      :busy="reauthBusy"
      confirm-testid="reauth-confirm"
      data-testid="people-reauth"
      @confirm="goReauth"
    />
  </div>
</template>

<style scoped>
.people-filters { display: flex; flex-wrap: wrap; gap: 12px; }
.people-filters__q { flex: 1 1 280px; max-width: 420px; }
.people-filters__type { flex: 0 1 220px; min-width: 180px; }
.people-table :deep(th) { white-space: nowrap; }
.people-table__name { min-width: 240px; padding-top: 8px !important; padding-bottom: 8px !important; }
.people-avatar { flex: none; font-size: .75rem; font-weight: 600; color: rgb(var(--v-theme-on-primary-soft)); }
.person-row--highlight > td, li.person-row--highlight { background: rgb(var(--v-theme-primary-soft)); }
.people-stack { list-style: none; margin: 0; padding: 0; }
.people-stack li { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); min-width: 0; overflow-wrap: anywhere; }
.people-stack li:first-child { border-top: 0; }
.people-stack__meta { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; padding-left: 44px; }
.min-w-0 { min-width: 0; }
.people-menu-spacer { display: inline-block; width: 36px; }
.people-console-note { display: flex; align-items: center; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
