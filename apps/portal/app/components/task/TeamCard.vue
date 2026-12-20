<script setup lang="ts">
import type { TaskTeam, WorkspaceCandidate, WorkspaceTeammate } from '@yoda/shared'
import { initials, teamColour } from '~/utils/workspaceTeam'

/**
 * The people on a task (1.106.0): its owner (the assignee, who hands it in) and its teammates (เพื่อนร่วมทีม) with the
 * part given to each. The owner, a PM or an admin adds and removes teammates and changes their part; a teammate may
 * leave. The task's workspace shares this list.
 */
const props = defineProps<{
  team: TaskTeam
  meId: string | null
  busy?: boolean
  error?: string
  loadCandidates: () => Promise<WorkspaceCandidate[]>
}>()
const emit = defineEmits<{ add: [personId: string, note: string]; remove: [personId: string]; keep: [personId: string]; note: [personId: string, note: string] }>()
const { t } = useI18n()
const { date } = useDateFormat()

const full = computed(() => props.team.members.length >= props.team.max)
const isMember = computed(() => props.team.me === 'teammate')

const adding = ref(false)
const candidates = ref<WorkspaceCandidate[] | null>(null)
const pick = ref<string | null>(null)
const note = ref('')
async function startAdd() {
  adding.value = true
  pick.value = null
  note.value = ''
  candidates.value = null
  try {
    candidates.value = await props.loadCandidates()
  } catch {
    candidates.value = []
  }
}
function add() {
  if (!pick.value) return
  emit('add', pick.value, note.value.trim())
  adding.value = false
}

const editing = ref<WorkspaceTeammate | null>(null)
const editNote = ref('')
function startNote(m: WorkspaceTeammate) {
  editing.value = m
  editNote.value = m.note ?? ''
}
function saveNote() {
  if (!editing.value) return
  emit('note', editing.value.personId, editNote.value.trim())
  editing.value = null
}

const confirm = ref<{ personId: string; name: string; self: boolean } | null>(null)
function remove() {
  if (!confirm.value) return
  emit('remove', confirm.value.personId)
  confirm.value = null
}
</script>

<template>
  <v-card class="mb-4" data-testid="task-team">
    <div class="task-team__head">
      <h2 class="text-subtitle-2">{{ t('task.team.title') }}</h2>
      <span class="text-caption text-medium-emphasis tabular-nums" data-testid="task-team-count">{{ t('task.team.count', { n: team.members.length, max: team.max }) }}</span>
    </div>
    <div class="task-team__body">
      <ul class="task-team__list">
        <li class="task-team__row" data-testid="task-team-owner">
          <span class="task-team__avatar" :style="{ background: teamColour(team.owner?.personId) }" aria-hidden="true">{{ team.owner ? initials(team.owner.name) : '–' }}</span>
          <div class="task-team__who">
            <div class="task-team__name">
              {{ team.owner?.name ?? t('task.unassigned') }}<template v-if="team.owner && team.owner.personId === meId"> ({{ t('workspace.team.you') }})</template>
            </div>
            <div class="task-team__sub">{{ t('task.team.ownerRole') }}</div>
          </div>
        </li>
        <li v-for="m in team.members" :key="m.personId" class="task-team__row" :data-testid="`task-team-member-${m.personId}`">
          <span class="task-team__avatar" :style="{ background: teamColour(m.personId) }" aria-hidden="true">{{ initials(m.name) }}</span>
          <div class="task-team__who">
            <div class="task-team__name">{{ m.name }}<template v-if="m.personId === meId"> ({{ t('workspace.team.you') }})</template></div>
            <div v-if="m.keptUntil" class="task-team__sub">{{ t('task.team.keptUntil', { date: date(m.keptUntil) }) }}</div>
            <div v-if="m.note" class="task-team__part" data-testid="task-team-part">
              <v-icon icon="mdi-puzzle-outline" size="14" aria-hidden="true" /><span>{{ m.note }}</span>
            </div>
            <div v-else-if="!m.keptUntil" class="task-team__sub">{{ t('task.team.noPart') }}</div>
          </div>
          <v-menu v-if="team.canManage || (team.canRemove && m.personId !== meId)" location="bottom end">
            <template #activator="{ props: mp }">
              <v-btn v-bind="mp" icon="mdi-dots-vertical" size="small" variant="text" density="comfortable" :aria-label="t('task.team.actionsFor', { name: m.name })" :disabled="busy" :data-testid="`task-team-actions-${m.personId}`" />
            </template>
            <v-list density="compact">
              <v-list-item v-if="team.canManage" prepend-icon="mdi-puzzle-edit-outline" :title="t('task.team.editPart')" data-testid="task-team-edit-part" @click="startNote(m)" />
              <v-list-item v-if="team.canManage && m.keptUntil" prepend-icon="mdi-pin-outline" :title="t('task.team.keep')" data-testid="task-team-keep" @click="emit('keep', m.personId)" />
              <v-list-item v-if="m.personId !== meId" prepend-icon="mdi-account-remove-outline" base-color="error" :title="t('workspace.team.remove')" data-testid="task-team-remove" @click="confirm = { personId: m.personId, name: m.name, self: false }" />
            </v-list>
          </v-menu>
        </li>
      </ul>
      <p v-if="!team.members.length && !team.blocked" class="text-body-2 text-medium-emphasis mt-1 mb-0" data-testid="task-team-empty">
        {{ team.canManage ? t('task.team.emptyManage') : t('task.team.empty') }}
      </p>
      <p v-if="team.blocked && team.blocked !== 'closed'" class="text-body-2 text-medium-emphasis mt-1 mb-0" data-testid="task-team-blocked">{{ t(`task.team.blocked.${team.blocked}`) }}</p>
      <p v-if="team.workspaceIds.length && (team.members.length || team.canManage)" class="task-team__hint text-caption" data-testid="task-team-workspace-hint">
        <v-icon icon="mdi-link-variant" size="14" aria-hidden="true" />{{ t('task.team.workspaceShared') }}
      </p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="task-team-error">{{ error }}</v-alert>
      <div v-if="team.canManage || isMember" class="task-team__actions">
        <v-btn v-if="team.canManage" variant="outlined" color="primary" size="small" prepend-icon="mdi-account-plus-outline" :disabled="busy || full" data-testid="task-team-add" @click="startAdd">
          {{ t('workspace.team.add') }}
        </v-btn>
        <v-btn v-if="isMember" variant="text" color="error" size="small" :disabled="busy" data-testid="task-team-leave" @click="confirm = { personId: meId!, name: '', self: true }">{{ t('workspace.team.leave') }}</v-btn>
      </div>
    </div>

    <AppDialog v-model="adding" :title="t('workspace.team.addTitle')" size="form" data-testid="task-team-add-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('task.team.addHint') }}</p>
      <v-progress-linear v-if="candidates === null" indeterminate class="mb-3" />
      <p v-else-if="!candidates.length" class="text-body-2">{{ t('workspace.team.noCandidates') }}</p>
      <v-autocomplete v-else v-model="pick" :items="candidates" item-title="name" item-value="personId" :label="t('workspace.team.person')" autofocus data-testid="task-team-pick">
        <template #item="{ props: ip, item }">
          <v-list-item v-bind="ip" :subtitle="item.raw.roles.join(', ')" />
        </template>
      </v-autocomplete>
      <v-text-field v-model="note" :label="t('task.team.part')" :placeholder="t('task.team.partPlaceholder')" maxlength="300" counter data-testid="task-team-note" />
      <template #actions>
        <v-btn variant="text" @click="adding = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!pick" :loading="busy" data-testid="task-team-add-save" @click="add">{{ t('workspace.team.addButton') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!editing" :title="t('task.team.editPartTitle', { name: editing?.name ?? '' })" size="form" data-testid="task-team-part-dialog" @update:model-value="(v: boolean) => !v && (editing = null)">
      <v-text-field v-model="editNote" :label="t('task.team.part')" :placeholder="t('task.team.partPlaceholder')" maxlength="300" counter autofocus data-testid="task-team-part-input" />
      <template #actions>
        <v-btn variant="text" @click="editing = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="task-team-part-save" @click="saveNote">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!confirm" :title="confirm?.self ? t('task.team.leaveTitle') : t('workspace.team.removeTitle', { name: confirm?.name ?? '' })" size="form" data-testid="task-team-confirm" @update:model-value="(v: boolean) => !v && (confirm = null)">
      <p class="text-body-2">{{ confirm?.self ? t('task.team.leaveHint') : t('task.team.removeHint') }}</p>
      <template #actions>
        <v-btn variant="text" @click="confirm = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" variant="flat" :loading="busy" data-testid="task-team-confirm-ok" @click="remove">{{ confirm?.self ? t('workspace.team.leave') : t('workspace.team.remove') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.task-team__head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; padding: 8px 16px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.task-team__head h2 { margin: 0; font-weight: 600; }
.task-team__body { padding: 16px; min-width: 0; }
.task-team__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
.task-team__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.task-team__row { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.task-team__avatar {
  flex: none; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 50%;
  color: #fff; font-size: 12px; font-weight: 600; user-select: none;
}
.task-team__who { flex: 1 1 auto; min-width: 0; }
.task-team__name { font-size: .875rem; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.task-team__sub { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-team__part {
  display: inline-flex; align-items: flex-start; gap: 4px; margin-top: 2px; padding: 2px 8px; border-radius: 4px; max-width: 100%;
  font-size: .75rem; line-height: 1.45; color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .07); overflow-wrap: anywhere;
}
.task-team__part .v-icon { margin-top: 2px; }
.task-team__hint { display: flex; align-items: center; gap: 4px; margin: 10px 0 0; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
