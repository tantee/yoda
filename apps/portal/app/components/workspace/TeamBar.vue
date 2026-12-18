<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import type { WorkspaceCandidate, WorkspacePresence, WorkspaceTeamPart } from '@yoda/shared'
import { initials, presentNow, teamColour } from '~/utils/workspaceTeam'

/**
 * The team of a workspace (1.98.0, docs/design/workspace-teammates.md phase 1): who is here now (avatars, with the tab
 * and the element each has open), the team (the owner, the co-editors, who edits by role), adding and removing
 * teammates (the owner, a PM, an admin), and the AI turn that is running and whose it is, with a stop button.
 */
const props = defineProps<{
  part: WorkspaceTeamPart
  present: WorkspacePresence[]
  meId: string | null
  busy?: boolean
  error?: string
  /** The live stream is down: the page looks again every 20 seconds. */
  offline?: boolean
  loadCandidates: () => Promise<WorkspaceCandidate[]>
}>()
const emit = defineEmits<{ add: [personId: string, note: string]; remove: [personId: string]; keep: [personId: string]; stop: [] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()

const here = computed(() => presentNow(props.present, props.meId))
const open = ref(false)
const adding = ref(false)
const candidates = ref<WorkspaceCandidate[] | null>(null)
const pick = ref<string | null>(null)
const note = ref('')
const confirm = ref<{ personId: string; name: string; self: boolean } | null>(null)
const full = computed(() => props.part.team.members.length >= props.part.team.max)
const isMember = computed(() => props.part.team.members.some((m) => m.personId === props.meId))

function where(p: WorkspacePresence): string {
  const bits: string[] = []
  if (p.tab) bits.push(t('workspace.team.onTab', { tab: tabLabel(p.tab) }))
  if (p.elementId) bits.push(t(p.editing ? 'workspace.team.editing' : 'workspace.team.looking', { id: p.elementId }))
  return bits.join(' · ')
}
function tabLabel(tab: string): string {
  const key = ['overview', 'sequences', 'api', 'decisions', 'impact', 'requirement'].includes(tab) ? `workspace.design.tab.${tab}` : tab === 'chat' ? 'workspace.pane.chat' : `workspace.tab.${tab}`
  return t(key)
}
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
function remove() {
  if (!confirm.value) return
  emit('remove', confirm.value.personId)
  confirm.value = null
}
</script>

<template>
  <div class="ws-team" data-testid="ws-team">
    <div class="ws-team__here" :aria-label="t('workspace.team.here')" data-testid="ws-here">
      <v-tooltip v-for="p in here" :key="p.personId" location="bottom">
        <template #activator="{ props: tp }">
          <span v-bind="tp" class="ws-team__avatar" :class="{ 'ws-team__avatar--editing': p.editing }" :style="{ background: teamColour(p.personId) }" :data-testid="`ws-here-${p.personId}`">{{ initials(p.name) }}</span>
        </template>
        <div>
          <strong>{{ p.name }}<template v-if="p.personId === meId"> ({{ t('workspace.team.you') }})</template></strong>
        </div>
        <div v-if="where(p)" class="text-caption">{{ where(p) }}</div>
      </v-tooltip>
    </div>

    <v-alert v-if="part.turn" type="info" variant="tonal" density="compact" class="ws-team__turn text-body-2" icon="mdi-creation-outline" data-testid="ws-turn">
      <div class="d-flex align-center ga-2 flex-wrap">
        <span>{{ part.turn.name ? t('workspace.team.turn', { name: part.turn.name }) : t('workspace.team.turnSystem') }}</span>
        <v-btn v-if="part.turn.canStop" size="small" variant="outlined" color="error" prepend-icon="mdi-stop" :disabled="busy" data-testid="ws-turn-stop" @click="emit('stop')">{{ t('workspace.team.stop') }}</v-btn>
      </div>
    </v-alert>
    <v-chip v-if="offline" size="small" variant="tonal" color="warning" prepend-icon="mdi-wifi-off" data-testid="ws-offline">{{ t('workspace.team.offline') }}</v-chip>

    <v-menu v-model="open" location="bottom end" :close-on-content-click="false">
      <template #activator="{ props: mp }">
        <v-btn v-bind="mp" variant="text" prepend-icon="mdi-account-multiple-outline" append-icon="mdi-menu-down" data-testid="ws-team-menu">{{ t('workspace.team.button', { n: part.team.members.length + (part.team.owner ? 1 : 0) }) }}</v-btn>
      </template>
      <v-card min-width="320" max-width="420" data-testid="ws-team-card">
        <v-list density="compact">
          <v-list-subheader>{{ t('workspace.team.owner') }}</v-list-subheader>
          <v-list-item v-if="part.team.owner" :title="part.team.owner.name" data-testid="ws-team-owner">
            <template #prepend><span class="ws-team__avatar ws-team__avatar--sm" :style="{ background: teamColour(part.team.owner.personId) }">{{ initials(part.team.owner.name) }}</span></template>
          </v-list-item>
          <v-list-subheader>{{ t('workspace.team.teammate') }} · {{ t('workspace.team.max', { n: part.team.members.length, max: part.team.max }) }}</v-list-subheader>
          <v-list-item v-if="!part.team.members.length" :subtitle="t('workspace.team.none')" />
          <v-list-item
            v-for="m in part.team.members"
            :key="m.personId"
            :title="m.name"
            :subtitle="m.keptUntil ? t('workspace.team.keptUntil', { date: dateTime(m.keptUntil) }) : (m.note ?? '')"
            :data-testid="`ws-team-member-${m.personId}`"
          >
            <template #prepend><span class="ws-team__avatar ws-team__avatar--sm" :style="{ background: teamColour(m.personId) }">{{ initials(m.name) }}</span></template>
            <template #append>
              <v-btn v-if="part.team.canManage && m.keptUntil" size="x-small" variant="text" :disabled="busy" data-testid="ws-team-keep" @click="emit('keep', m.personId)">{{ t('workspace.team.keep') }}</v-btn>
              <v-btn v-if="part.team.canManage && m.personId !== meId" size="x-small" variant="text" color="error" :disabled="busy" data-testid="ws-team-remove" @click="confirm = { personId: m.personId, name: m.name, self: false }">{{ t('workspace.team.remove') }}</v-btn>
            </template>
          </v-list-item>
          <template v-if="part.team.byRole.length">
            <v-list-subheader>{{ t('workspace.team.byRole') }}</v-list-subheader>
            <v-list-item :subtitle="part.team.byRole.map((r) => r.name).join(', ')" :title="t('workspace.team.byRoleHint')" class="ws-team__byrole" />
          </template>
        </v-list>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mx-3 mb-2" data-testid="ws-team-error">{{ error }}</v-alert>
        <v-card-actions>
          <v-btn v-if="isMember" variant="text" color="error" :disabled="busy" data-testid="ws-team-leave" @click="confirm = { personId: meId!, name: '', self: true }">{{ t('workspace.team.leave') }}</v-btn>
          <v-spacer />
          <v-btn v-if="part.team.canManage" color="primary" variant="flat" prepend-icon="mdi-account-plus-outline" :disabled="busy || full" data-testid="ws-team-add" @click="startAdd">{{ t('workspace.team.add') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-menu>

    <AppDialog v-model="adding" :title="t('workspace.team.addTitle')" size="form" data-testid="ws-team-add-dialog">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workspace.team.addHint') }}</p>
      <v-progress-linear v-if="candidates === null" indeterminate class="mb-3" />
      <p v-else-if="!candidates.length" class="text-body-2">{{ t('workspace.team.noCandidates') }}</p>
      <v-autocomplete
        v-else
        v-model="pick"
        :items="candidates"
        item-title="name"
        item-value="personId"
        :label="t('workspace.team.person')"
        autofocus
        data-testid="ws-team-pick"
      >
        <template #item="{ props: ip, item }">
          <v-list-item v-bind="ip" :subtitle="item.raw.roles.join(', ')" />
        </template>
      </v-autocomplete>
      <v-text-field v-model="note" :label="t('workspace.team.note')" :placeholder="t('workspace.team.notePlaceholder')" maxlength="300" counter data-testid="ws-team-note" />
      <template #actions>
        <v-btn variant="text" @click="adding = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!pick" :loading="busy" data-testid="ws-team-add-save" @click="add">{{ t('workspace.team.addButton') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!confirm" :title="confirm?.self ? t('workspace.team.leaveTitle') : t('workspace.team.removeTitle', { name: confirm?.name ?? '' })" size="form" data-testid="ws-team-confirm" @update:model-value="(v: boolean) => !v && (confirm = null)">
      <p class="text-body-2">{{ confirm?.self ? t('workspace.team.leaveHint') : t('workspace.team.removeHint') }}</p>
      <template #actions>
        <v-btn variant="text" @click="confirm = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" variant="flat" :loading="busy" data-testid="ws-team-confirm-ok" @click="remove">{{ confirm?.self ? t('workspace.team.leave') : t('workspace.team.remove') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>
.ws-team { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ws-team__here { display: flex; align-items: center; }
.ws-team__avatar { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 50%; color: #fff; font-size: 12px; font-weight: 600; border: 2px solid rgb(var(--v-theme-surface)); margin-left: -6px; cursor: default; user-select: none; }
.ws-team__here .ws-team__avatar:first-child { margin-left: 0; }
.ws-team__avatar--editing { box-shadow: 0 0 0 2px rgb(var(--v-theme-warning)); }
.ws-team__avatar--sm { width: 26px; height: 26px; font-size: 11px; margin: 0 10px 0 0; }
.ws-team__turn { flex: 1 1 260px; min-width: 0; }
.ws-team__byrole :deep(.v-list-item-title) { white-space: normal; font-size: 12px; color: rgb(var(--v-theme-on-surface), 0.7); }
</style>
