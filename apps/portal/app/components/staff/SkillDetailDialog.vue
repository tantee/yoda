<script setup lang="ts">
import type { CompetencyContext, SkillDetail, SkillReceipt, SkillRevision, SkillSummary } from '@yoda/shared'
import { SKILL_STATE_COLOR } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * One skill: the approved text, a draft waiting for a decision, and (for supervisors and HR readers) every revision and
 * decision. Approving is never one's own draft (HR admins excepted); retiring and merging are HR admins'. Each
 * decision carries the version read and one command id: a stale page gets a conflict, a double click decides once.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ skillId: string | null; context: CompetencyContext; skills: SkillSummary[] }>()
const emit = defineEmits<{ changed: []; revise: [SkillDetail] }>()
const { t } = useI18n()
const api = useApi()
const { date, dateTime } = useDateFormat()

const skill = ref<SkillDetail | null>(null)
const loadError = ref('')
const busy = ref(false)
const error = ref('')
const reason = ref('')
const mergeInto = ref<string | null>(null)
const confirm = ref<'obsolete' | 'merge' | null>(null)

async function load() {
  if (!props.skillId) return
  loadError.value = ''
  try {
    skill.value = await api<SkillDetail>(`/hr/skills/${props.skillId}`)
  } catch (e) {
    loadError.value = t(hrErrorKey(e))
  }
}
watch(open, (v) => {
  if (!v) return
  skill.value = null
  error.value = ''
  reason.value = ''
  mergeInto.value = null
  void load()
})

const canApprove = computed(() => !!skill.value?.draft && props.context.canDecide && (!skill.value.ownDraft || props.context.manage))
const canCancel = computed(() => !!skill.value?.draft && props.context.canDecide && (skill.value.ownDraft || props.context.manage))
const canReopen = computed(() => skill.value?.state === 'cancelled' && props.context.manage)
const open_ = computed(() => !!skill.value && ['draft', 'approved'].includes(skill.value.state))
const survivors = computed(() => props.skills.filter(s => s.state === 'approved' && s.id !== skill.value?.id).map(s => ({ value: s.id, title: `${s.title} (${s.code})` })))

async function decide(body: Record<string, unknown>, url = 'decisions') {
  if (!skill.value) return
  busy.value = true
  error.value = ''
  try {
    await api<SkillReceipt>(`/hr/skills/${skill.value.id}/${url}`, { method: 'POST', body: { ...body, version: skill.value.version, reason: reason.value.trim(), commandId: crypto.randomUUID() } })
    confirm.value = null
    reason.value = ''
    emit('changed')
    await load()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
const approve = () => decide({ decision: 'approve' })
const cancelDraft = () => decide({ decision: 'cancel_draft' })
const obsolete = () => decide({ decision: 'obsolete' })
const reopen = () => decide({ decision: 'reopen' })
const merge = () => decide({ intoId: mergeInto.value }, 'merge')

const levelsOf = (r: SkillRevision) => [...r.levels].sort((a, b) => a.level - b.level)
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" data-testid="skill-detail-dialog">
    <template #title>{{ skill?.title ?? '' }}</template>
    <v-alert v-if="loadError" type="error" variant="tonal" density="compact">{{ loadError }}</v-alert>
    <SkeletonList v-else-if="!skill" :rows="4" quiet />
    <template v-else>
      <div class="d-flex flex-wrap ga-2 align-center mb-3 text-body-2 text-medium-emphasis">
        <span class="font-weight-medium">{{ skill.code }}</span>
        <span>{{ t(`staff.skills.kind.${skill.kind}`) }}</span>
        <v-chip size="x-small" variant="tonal" :color="SKILL_STATE_COLOR[skill.state]" data-testid="skill-state">{{ t(`staff.skills.state.${skill.state}`) }}</v-chip>
        <span v-if="skill.mergedInto">{{ t('staff.skills.mergedInto', { code: skill.mergedInto.code, title: skill.mergedInto.title }) }}</span>
        <span v-if="skill.aliases.length">{{ t('staff.skills.aliases', { names: skill.aliases.join(', ') }) }}</span>
      </div>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

      <template v-for="r in [skill.draft, skill.current].filter((x): x is SkillRevision => !!x)" :key="r.id">
        <v-card variant="outlined" class="mb-4" :data-testid="r.id === skill.draft?.id ? 'skill-draft' : 'skill-current'">
          <v-card-title class="text-subtitle-1 d-flex align-center ga-2 flex-wrap">
            {{ t(r.id === skill.draft?.id ? 'staff.skills.draftSeq' : 'staff.skills.currentSeq', { seq: r.seq }) }}
            <v-chip v-if="r.origin !== 'human'" size="x-small" variant="tonal" :color="r.origin === 'ai' ? 'secondary' : undefined">{{ t(`staff.skills.origin.${r.origin}`) }}</v-chip>
          </v-card-title>
          <v-card-text>
            <div v-if="r.createdBy" class="text-caption text-medium-emphasis mb-2">{{ t('staff.skills.byOn', { name: r.createdBy, date: date(r.createdAt) }) }}<template v-if="r.reason"> · {{ r.reason }}</template></div>
            <p v-if="r.description" class="mb-2">{{ r.description }}</p>
            <div v-for="l in r.fcLinks" :key="l.code" class="text-body-2 mb-1"><v-chip size="x-small" variant="outlined" class="mr-1">{{ l.code }}</v-chip>{{ l.rationale }}</div>
            <v-table v-if="r.levels.length" density="compact" class="mt-2">
              <thead><tr><th>{{ t('staff.skills.level') }}</th><th>{{ t('staff.skills.field.expectation') }}</th><th>{{ t('staff.skills.field.evidenceList') }}</th></tr></thead>
              <tbody>
                <tr v-for="l in levelsOf(r)" :key="l.level"><td class="text-no-wrap">{{ t(`staff.level.${l.level}`) }}</td><td>{{ l.expectation }}</td><td class="text-medium-emphasis">{{ l.evidence.join(' · ') }}</td></tr>
              </tbody>
            </v-table>
            <div v-if="r.id === skill.draft?.id && (canApprove || canCancel)" class="d-flex justify-end flex-wrap ga-2 mt-3">
              <v-btn v-if="canCancel" variant="text" :disabled="busy" data-testid="skill-cancel" @click="cancelDraft">{{ t('staff.skills.cancelDraft') }}</v-btn>
              <v-btn v-if="canApprove" color="primary" variant="flat" prepend-icon="mdi-check" :loading="busy" data-testid="skill-approve" @click="approve">{{ t('staff.skills.approve') }}</v-btn>
            </div>
            <div v-else-if="r.id === skill.draft?.id && skill.ownDraft && context.canDecide" class="text-caption text-medium-emphasis mt-2">{{ t('staff.skills.ownDraftHint') }}</div>
          </v-card-text>
        </v-card>
      </template>

      <template v-if="skill.decisions.length || skill.revisions.length > 1">
        <h3 class="text-subtitle-2 mb-1">{{ t('staff.skills.history') }}</h3>
        <ul class="skill-history mb-2" data-testid="skill-history">
          <li v-for="d in skill.decisions" :key="d.id">
            <span class="font-weight-medium">{{ t(`staff.skills.decision.${d.decision}`, { seq: d.revisionSeq ?? '', code: d.mergedInto ?? '' }) }}</span>
            <v-chip v-if="d.selfApproved" size="x-small" color="warning" variant="tonal" class="ml-1" data-testid="skill-self-approved">{{ t('staff.skills.selfApproved') }}</v-chip>
            · {{ d.actorName ?? '–' }} ({{ t(`staff.skills.role.${d.actorRole}`) }}) · {{ dateTime(d.createdAt) }}<template v-if="d.reason"> · “{{ d.reason }}”</template>
          </li>
          <li v-for="r in skill.revisions" :key="r.id" class="text-medium-emphasis">{{ t('staff.skills.revisionLine', { seq: r.seq, name: r.createdBy ?? t(`staff.skills.origin.${r.origin}`) }) }} · {{ dateTime(r.createdAt) }}</li>
        </ul>
      </template>
    </template>

    <template #actions>
      <v-btn v-if="canReopen" variant="text" :disabled="busy" data-testid="skill-reopen" @click="reopen">{{ t('staff.skills.reopen') }}</v-btn>
      <template v-if="skill && open_">
        <v-btn v-if="context.manage" variant="text" color="error" :disabled="busy" data-testid="skill-obsolete" @click="confirm = 'obsolete'">{{ t('staff.skills.obsolete') }}</v-btn>
        <v-btn v-if="context.manage" variant="text" :disabled="busy || !survivors.length" data-testid="skill-merge" @click="confirm = 'merge'">{{ t('staff.skills.merge') }}</v-btn>
        <v-btn v-if="context.canDraft" variant="outlined" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="skill-revise" @click="emit('revise', skill)">{{ t('staff.skills.revise') }}</v-btn>
      </template>
      <v-spacer />
      <v-btn variant="text" @click="open = false">{{ t('common.close') }}</v-btn>
    </template>
  </AppDialog>

  <AppDialog :model-value="confirm !== null" size="confirm" :busy="busy" data-testid="skill-confirm" @update:model-value="(v: boolean) => { if (!v) confirm = null }">
    <template #title>{{ t(confirm === 'merge' ? 'staff.skills.mergeTitle' : 'staff.skills.obsoleteTitle') }}</template>
    <p class="text-body-2 mb-3">{{ t(confirm === 'merge' ? 'staff.skills.mergeHint' : 'staff.skills.obsoleteHint') }}</p>
    <v-autocomplete v-if="confirm === 'merge'" v-model="mergeInto" :items="survivors" :label="t('staff.skills.mergeInto')" data-testid="skill-merge-into" />
    <v-text-field v-model="reason" :label="t('staff.skills.field.reason')" data-testid="skill-decision-reason" />
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="confirm = null">{{ t('common.cancel') }}</v-btn>
      <v-btn v-if="confirm === 'merge'" color="primary" variant="flat" :loading="busy" :disabled="!mergeInto || !reason.trim()" data-testid="skill-merge-ok" @click="merge">{{ t('staff.skills.merge') }}</v-btn>
      <v-btn v-else color="error" variant="flat" :loading="busy" data-testid="skill-obsolete-ok" @click="obsolete">{{ t('staff.skills.obsolete') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.skill-history { padding-left: 18px; font-size: 13px; }
.skill-history li + li { margin-top: 2px; }
</style>
