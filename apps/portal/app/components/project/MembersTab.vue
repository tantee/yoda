<script setup lang="ts">
import type { MemberRole, Person, ProjectDetail, ProjectMember, ProjectRole } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { initials } from '~/utils/nav'

const ROLES: ProjectRole[] = ['PM', 'BA', 'SA', 'DEV', 'QC', 'OPS', 'OWNER']
/** OPS and OWNER (workflow library D11) are not engineering roles: their names are spelled out. */
const roleLabel = (r: MemberRole, t: (k: string) => string, shared = false) =>
  r === 'MEMBER' ? t('shared.member') : r === 'PM' && shared ? `PM · ${t('shared.coordinator')}` : r === 'OPS' || r === 'OWNER' ? `${r} · ${t(`projects.roleNames.${r}`)}` : r
/** A role chip's text: the shared space's PM is its coordinator ("ผู้ดูแล"), MEMBER is "member". */
const roleChip = (r: MemberRole, t: (k: string) => string, shared = false) =>
  r === 'MEMBER' ? t('shared.member') : r === 'PM' && shared ? t('shared.coordinator') : r

/**
 * Settings › Members (proposal §8.2): a read-only member table, and dialogs to add a member, edit roles or remove one
 * (PM or admin).
 */
const props = defineProps<{ project: ProjectDetail; people: Person[]; canManage: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { width } = useDisplay()
const { me } = useMe()
const stacked = computed(() => width.value < 1280) // the settings menu takes 224 px beside it
/** The shared space (งานส่วนกลาง): every staff member is in it, so nobody is added or removed; roles may be none. */
const shared = computed(() => props.project.kind === 'shared')

const candidates = computed(() => props.people.filter(p => p.isStaff && !props.project.members.some(m => m.personId === p.id)))

function message(e: unknown): string {
  const code = (e as { data?: { error?: string } })?.data?.error
  return code === 'last_pm' ? t('projects.lastPm') : code === 'not_staff' ? t('projects.notStaff') : t(errorKey(e))
}

// Add / edit roles: one dialog. `editing` null = add.
const rolesOpen = ref(false)
const editing = ref<ProjectMember | null>(null)
const personId = ref<string | null>(null)
const roles = ref<MemberRole[]>([])
const dialogError = ref('')
const tried = ref(false)
const busy = ref(false)

function openAdd() {
  editing.value = null
  personId.value = null
  roles.value = []
  dialogError.value = ''
  tried.value = false
  rolesOpen.value = true
}
function openEdit(m: ProjectMember) {
  editing.value = m
  personId.value = m.personId
  roles.value = m.roles.filter(r => r !== 'MEMBER')
  dialogError.value = ''
  tried.value = false
  rolesOpen.value = true
}
async function saveRoles() {
  tried.value = true
  if (!personId.value || (!roles.value.length && !shared.value)) return
  busy.value = true
  dialogError.value = ''
  try {
    const body = { roles: roles.value.length ? roles.value : ['MEMBER'] }
    await api(`/projects/${props.project.id}/members/${personId.value}`, { method: 'PUT', body })
    rolesOpen.value = false
    emit('changed')
  } catch (e) {
    dialogError.value = message(e)
  } finally {
    busy.value = false
  }
}

const removeOpen = ref(false)
const removing = ref<ProjectMember | null>(null)
function openRemove(m: ProjectMember) {
  removing.value = m
  dialogError.value = ''
  removeOpen.value = true
}
async function remove() {
  if (!removing.value) return
  busy.value = true
  dialogError.value = ''
  try {
    await api(`/projects/${props.project.id}/members/${removing.value.personId}`, { method: 'DELETE' })
    removeOpen.value = false
    emit('changed')
  } catch (e) {
    dialogError.value = message(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="members-tab">
    <v-card>
      <div class="card-head">
        <h2>{{ t('projects.members') }} <span class="count-pill ml-1">{{ project.members.length }}</span></h2>
        <v-btn v-if="canManage && !shared" color="primary" variant="tonal" size="small" prepend-icon="mdi-account-plus-outline" data-testid="add-member-open" @click="openAdd">{{ t('projects.addMember') }}</v-btn>
      </div>
      <p v-if="shared" class="card-body text-caption text-medium-emphasis mb-0 pb-0" data-testid="shared-everyone">{{ t('shared.everyone') }}</p>
      <p v-if="!project.members.length" class="card-body text-medium-emphasis mb-0">{{ t('status.peopleEmpty') }}</p>
      <v-table v-else-if="!stacked" class="members-table" data-testid="members">
        <thead>
          <tr>
            <th>{{ t('projects.membersCols.name') }}</th>
            <th>{{ t('projects.membersCols.roles') }}</th>
            <th class="text-right">{{ t('projects.membersCols.load') }}</th>
            <th v-if="canManage" class="text-right"><span class="d-sr-only">{{ t('projects.membersCols.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in project.members" :key="m.personId" :data-person="m.personId" data-testid="member-row">
            <td>
              <div class="d-flex align-center ga-2">
                <v-avatar size="28" color="primary-soft" class="members-avatar" aria-hidden="true">{{ initials(m.displayName) }}</v-avatar>
                <span class="font-weight-medium">{{ m.displayName }}</span>
              </div>
            </td>
            <td>
              <span class="d-inline-flex flex-wrap ga-1" data-testid="member-roles">
                <v-chip v-for="r in m.roles" :key="r" size="small" variant="outlined" :title="roleLabel(r, t, shared)">{{ roleChip(r, t, shared) }}</v-chip>
              </span>
            </td>
            <td class="text-right">{{ m.openTasks ?? '–' }}</td>
            <td v-if="canManage" class="text-right members-actions">
              <v-btn variant="text" color="primary" size="small" data-testid="edit-roles" @click="openEdit(m)">{{ t('projects.editRoles') }}</v-btn>
              <v-menu v-if="!shared">
                <template #activator="{ props: menuProps }">
                  <v-btn v-bind="menuProps" icon="mdi-dots-horizontal" variant="text" size="small" :aria-label="t('projects.memberMenu', { name: m.displayName })" data-testid="member-menu" />
                </template>
                <v-list density="compact">
                  <v-list-item base-color="error" :title="t('projects.removeEllipsis')" prepend-icon="mdi-account-remove-outline" data-testid="remove-member" @click="openRemove(m)" />
                </v-list>
              </v-menu>
            </td>
          </tr>
        </tbody>
      </v-table>
      <ul v-else class="members-stack" data-testid="members">
        <li v-for="m in project.members" :key="m.personId" :data-person="m.personId" data-testid="member-row">
          <div class="d-flex align-center ga-2">
            <v-avatar size="28" color="primary-soft" class="members-avatar" aria-hidden="true">{{ initials(m.displayName) }}</v-avatar>
            <span class="font-weight-medium flex-grow-1">{{ m.displayName }}</span>
            <template v-if="canManage">
              <v-btn variant="text" color="primary" size="small" data-testid="edit-roles" @click="openEdit(m)">{{ t('projects.editRoles') }}</v-btn>
              <v-menu v-if="!shared">
                <template #activator="{ props: menuProps }">
                  <v-btn v-bind="menuProps" icon="mdi-dots-horizontal" variant="text" size="small" :aria-label="t('projects.memberMenu', { name: m.displayName })" data-testid="member-menu" />
                </template>
                <v-list density="compact">
                  <v-list-item base-color="error" :title="t('projects.removeEllipsis')" prepend-icon="mdi-account-remove-outline" data-testid="remove-member" @click="openRemove(m)" />
                </v-list>
              </v-menu>
            </template>
          </div>
          <div class="members-stack__meta text-caption text-medium-emphasis">
            <v-chip v-for="r in m.roles" :key="r" size="x-small" variant="outlined" :title="roleLabel(r, t, shared)">{{ roleChip(r, t, shared) }}</v-chip>
            <span v-if="m.openTasks !== undefined">{{ t('projects.membersCols.load') }} {{ m.openTasks }}</span>
          </div>
        </li>
      </ul>
    </v-card>

    <AppDialog
      v-model="rolesOpen"
      :title="editing ? t('projects.editRolesTitle', { name: editing.displayName }) : t('projects.addMember')"
      :busy="busy"
      data-testid="roles-dialog"
    >
      <v-alert v-if="dialogError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="roles-error">{{ dialogError }}</v-alert>
      <v-autocomplete
        v-if="!editing"
        v-model="personId"
        autofocus
        :items="candidates"
        item-title="displayName"
        item-value="id"
        :label="t('projects.person')"
        :no-data-text="t('projects.noCandidates')"
        :error-messages="tried && !personId ? [t('projects.personRequired')] : []"
        class="mb-3"
        data-testid="member-person"
      />
      <fieldset class="roles-field">
        <legend class="text-body-2 mb-1">{{ t('projects.roles') }}</legend>
        <div class="d-flex flex-wrap ga-2">
          <v-checkbox
            v-for="r in ROLES"
            :key="r"
            v-model="roles"
            :value="r"
            :label="roleLabel(r, t, shared)"
            :disabled="r === 'OWNER' && !me?.isAdmin && !(editing?.roles ?? []).includes('OWNER')"
            hide-details
            density="compact"
            :data-testid="`member-role-${r}`"
          />
        </div>
        <v-alert
          v-if="showsCoordinatorNote(shared, roles)"
          type="info"
          variant="tonal"
          density="compact"
          class="mt-3"
          data-testid="coordinator-note"
        >{{ t('shared.coordinatorNote') }}</v-alert>
        <p v-if="tried && !roles.length && !shared" class="text-caption text-error mt-1 mb-0 d-flex align-center ga-1" data-testid="roles-required">
          <v-icon icon="mdi-alert-circle-outline" size="14" aria-hidden="true" />{{ t('projects.rolesRequired') }}
        </p>
      </fieldset>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="rolesOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="roles-save" @click="saveRoles">{{ editing ? t('common.save') : t('projects.add') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      v-model="removeOpen"
      :title="removing ? t('projects.removeTitle', { name: removing.displayName }) : ''"
      :text="removing ? t('projects.removeText', { name: removing.displayName }) : ''"
      :confirm-label="t('projects.removeConfirm')"
      destructive
      :busy="busy"
      :error="dialogError"
      confirm-testid="remove-confirm"
      cancel-testid="remove-keep"
      data-testid="remove-dialog"
      @confirm="remove"
    />
  </div>
</template>

<style scoped>
.members-table :deep(th) { white-space: nowrap; }
.members-avatar { font-size: .75rem; font-weight: 600; color: rgb(var(--v-theme-on-primary-soft)); flex: none; }
.members-actions { white-space: nowrap; }
.members-stack { list-style: none; margin: 0; padding: 0; }
.members-stack li { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.members-stack li:first-child { border-top: 0; }
.members-stack__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: 6px; padding-left: 36px; }
.roles-field { border: 0; padding: 0; margin: 0; }
</style>
