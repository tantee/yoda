<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import { ACCOUNT_SET_COOLING_DAYS, type InfraChangeView } from '@yoda/shared'
import { changeErrorText, changeLines, dryRunState, needTexts } from '~/utils/infraChanges'

/**
 * แผนการเปลี่ยนแปลง (the plan card, infra assets §6.4): goal, what changes, what it affects, the dry run, how to roll
 * back; then [ดูแผนเต็ม] [ดู MR] [อนุมัติ] [ขอแก้ไข] [ไม่อนุมัติ]. Approving sends the plan hash the person saw. After
 * approval it shows the apply, verify and rollback results. `compact`: one block in a history list. Production cards
 * (phase D, §6.4) are red-bordered, say ระบบใช้งานจริง, list every approval still needed, ask the approver to
 * acknowledge the blast radius, and cannot be approved outside the change window unless the change is urgent. An
 * emergency record, and a change merged in GitLab/GitHub without Yoda's approval (`merged_unapproved`), show their
 * review after the fact (D12). A revise sets urgency again (a PM or an admin) with its own reason.
 */
const props = defineProps<{ change: InfraChangeView; compact?: boolean }>()
const emit = defineEmits<{ changed: [InfraChangeView]; revised: [InfraChangeView] }>()

const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const busy = ref(false)
const error = ref('')
const fullOpen = ref(false)
const rejectOpen = ref(false)
const reviseOpen = ref(false)
const ackOpen = ref(false)
const ack = ref(false)
const reviewOpen = ref(false)
const note = ref('')
const reviseUrgent = ref(false)
const reviseUrgentReason = ref('')

const c = computed(() => props.change)
const lines = computed(() => changeLines(c.value.plan))
const dry = computed(() => dryRunState(c.value))
const others = computed(() => [...new Set(c.value.assets.map((a) => a.name))].join(', '))
const prod = computed(() => c.value.environment === 'prod' && c.value.origin !== 'emergency')
const afterTheFact = computed(() => c.value.origin === 'emergency' || c.value.state === 'merged_unapproved')
const ackMissing = computed(() => (ack.value ? [] : [t('infra.changes.card.missingAck')]))
const reviewMissing = computed(() => missingText(t, t('infra.changes.card.reviewNote'), note.value, 3))
const reviseMissing = computed(() => [
  ...missingText(t, t('infra.changes.card.reviseNote'), note.value, 3),
  ...(reviseUrgent.value ? missingText(t, t('infra.changes.dialog.urgentReason'), reviseUrgentReason.value, 10) : []),
])
const stillNeeded = computed(() => (c.value.state === 'awaiting_approval' ? needTexts(t, te, c.value.needs.filter((n) => n.startsWith('prod_') || n === 'change_window')) : []))
const roleOf = (a: InfraChangeView['approvals'][number]) =>
  a.as ? [a.as.pm ? t('infra.changes.card.asPm') : '', a.as.owner.length ? t('infra.changes.card.asOwner') : '', a.as.admin && !a.as.pm && !a.as.owner.length ? t('infra.changes.card.asAdmin') : ''].filter(Boolean).join(', ') : ''

async function post(path: string, body?: Record<string, unknown>, after?: (v: InfraChangeView) => void) {
  busy.value = true
  error.value = ''
  try {
    const v = await api<InfraChangeView>(`/infra-changes/${c.value.id}/${path}`, { method: 'POST', body: body ?? {} })
    if (after) after(v)
    else emit('changed', v)
    rejectOpen.value = false
    reviseOpen.value = false
    ackOpen.value = false
    reviewOpen.value = false
    ack.value = false
    note.value = ''
    reviseUrgent.value = false
    reviseUrgentReason.value = ''
  } catch (e) {
    error.value = changeErrorText(t, te, e)
  } finally {
    busy.value = false
  }
}
const approve = () => post('approve', { planHash: c.value.planHash, blastRadiusAck: prod.value && ack.value })
const askApprove = () => (prod.value ? (ackOpen.value = true) : approve())
const review = () => post('review', { note: note.value.trim() })
const reject = () => post('reject', { reason: note.value.trim() })
const revise = () =>
  post('revise', { note: note.value.trim(), ...(reviseUrgent.value ? { urgent: true, urgentReason: reviseUrgentReason.value.trim() } : {}) }, (v) => emit('revised', v))
const cancel = () => post('cancel')
</script>

<template>
  <v-card class="change-card" :class="{ 'change-card--compact': compact, 'change-card--prod': prod }" :data-testid="`infra-change-${change.id}`">
    <div class="card-head flex-wrap">
      <h2 class="d-flex align-center flex-wrap ga-2 text-body-1">
        <NuxtLink v-if="compact" :to="`/infra/changes/${change.id}`">{{ t('infra.changes.card.title') }}</NuxtLink>
        <span v-else>{{ t('infra.changes.card.title') }}</span>
        <span class="text-medium-emphasis text-body-2">· {{ change.projectName }} / {{ t(`infra.env.${change.environment}`) }}<template v-if="change.level"> · {{ t(`infra.changes.level.${change.level}`) }}</template></span>
      </h2>
      <div class="d-flex align-center ga-2">
        <v-chip v-if="prod" color="error" size="small" variant="flat" data-testid="infra-change-prod">{{ t('infra.changes.card.prod') }}</v-chip>
        <v-chip v-if="change.urgent" color="warning" size="small" variant="tonal">{{ t('infra.changes.card.urgent') }}</v-chip>
        <StatusChip kind="infraChange" :value="change.state" size="small" data-testid="infra-change-state" />
      </div>
    </div>
    <div class="card-body text-body-2">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="infra-change-card-error">{{ error }}</v-alert>
      <dl class="plan">
        <dt>{{ t('infra.changes.card.goal') }}</dt>
        <dd class="pre">{{ change.plan?.summary ?? change.goal }}</dd>
        <template v-if="change.requestReason">
          <dt>{{ t('infra.changes.card.requestReason') }}</dt>
          <dd class="pre">{{ change.requestReason }}</dd>
        </template>
        <template v-if="change.urgent && change.urgentReason">
          <dt>{{ t('infra.changes.card.urgentReason') }}</dt>
          <dd class="pre text-warning">{{ change.urgentReason }}<template v-if="change.urgentBy"> · {{ t('infra.changes.card.urgentBy', { name: change.urgentBy.name }) }}</template></dd>
        </template>
        <template v-if="change.revisedBy">
          <dt>{{ t('infra.changes.card.revisedBy') }}</dt>
          <dd>{{ change.revisedBy.name }}<template v-if="change.requestedBy"> · {{ t('infra.changes.card.requestedBy', { name: change.requestedBy.name }) }}</template></dd>
        </template>
        <template v-if="lines.length">
          <dt>{{ t('infra.changes.card.what') }}</dt>
          <dd><ul class="plain"><li v-for="l in lines" :key="l"><code>{{ l }}</code></li></ul></dd>
        </template>
        <dt>{{ t('infra.changes.card.affects') }}</dt>
        <dd>
          {{ others }}
          <template v-if="change.plan?.expectedDowntime"> · {{ t('infra.changes.card.downtime', { text: change.plan.expectedDowntime }) }}</template>
          <span v-if="change.assets.some((a) => a.holdsPatientData)" class="text-warning"> · {{ t('infra.changes.card.patient') }}</span>
        </dd>
        <template v-if="change.origin !== 'emergency'">
          <dt>{{ t('infra.changes.card.dryRun') }}</dt>
          <dd :class="{ 'text-error': dry === 'failed', 'text-success': dry === 'passed' }" data-testid="infra-change-dry">
            {{ t(`infra.changes.dry.${dry}`) }}
            <template v-if="change.plan?.panelDryRun?.warnings.length"> · {{ change.plan.panelDryRun.warnings.join(' · ') }}</template>
          </dd>
          <template v-if="change.plan">
            <dt>{{ t('infra.changes.card.rollback') }}</dt>
            <dd class="pre">{{ change.plan.rollback }}</dd>
          </template>
        </template>
        <template v-else>
          <dt>{{ t('infra.changes.card.reason') }}</dt>
          <dd class="pre">{{ change.reason }}</dd>
        </template>
        <template v-if="change.approvals.length">
          <dt>{{ t('infra.changes.card.approvedBy') }}</dt>
          <dd>
            <span v-for="(a, i) in change.approvals" :key="i">
              {{ i ? ', ' : '' }}{{ a.auto ? t('infra.changes.card.auto') : a.name }}<template v-if="roleOf(a)"> ({{ roleOf(a) }})</template><template v-if="a.prefilled"> ({{ t('infra.changes.card.prefilled') }})</template>
              <span class="text-medium-emphasis" :title="dateTime(a.at)"> · {{ relative(a.at) }}</span>
              <span v-if="a.codeHost === 'failed'" class="text-warning"> · {{ t('infra.changes.card.hostNotApproved') }}</span>
              <span v-else-if="a.codeHost === 'skipped'" class="text-medium-emphasis"> · {{ t('infra.changes.card.hostSkipped') }}</span>
              <span v-else-if="a.codeHost === 'production'" class="text-medium-emphasis"> · {{ t('infra.changes.card.hostProduction') }}</span>
            </span>
          </dd>
        </template>
        <template v-if="change.apply">
          <dt>{{ t('infra.changes.card.apply') }}</dt>
          <dd :class="change.apply.ok ? 'text-success' : 'text-error'">{{ change.apply.ok ? t('infra.changes.result.ok') : t('infra.changes.result.failed') }}<template v-if="change.apply.detail"> · {{ change.apply.detail }}</template></dd>
        </template>
        <template v-if="change.verify">
          <dt>{{ t('infra.changes.card.verify') }}</dt>
          <dd>
            <span :class="change.verify.ok ? 'text-success' : 'text-error'">{{ change.verify.ok ? t('infra.changes.result.ok') : t('infra.changes.result.failed') }}</span>
            <ul v-if="change.verify.checks.length" class="plain"><li v-for="k in change.verify.checks" :key="k.name">{{ k.ok ? '✓' : '✗' }} {{ k.name }}<span v-if="k.detail" class="text-medium-emphasis"> · {{ k.detail }}</span></li></ul>
          </dd>
        </template>
        <template v-if="change.rollback">
          <dt>{{ t('infra.changes.card.rolledBack') }}</dt>
          <dd :class="change.rollback.ok ? 'text-success' : 'text-error'">{{ change.rollback.ok ? t('infra.changes.result.ok') : t('infra.changes.result.failed') }}</dd>
        </template>
        <template v-if="stillNeeded.length">
          <dt>{{ t('infra.changes.card.stillNeeded') }}</dt>
          <dd data-testid="infra-change-needs"><ul class="plain"><li v-for="n in stillNeeded" :key="n">{{ n }}</li></ul></dd>
        </template>
        <template v-if="change.approveBlocked && change.state === 'awaiting_approval'">
          <dt>{{ t('infra.changes.card.approveBlocked') }}</dt>
          <dd class="text-warning" data-testid="infra-change-approve-blocked">{{ t(`infra.changes.reason.${change.approveBlocked}`, { days: ACCOUNT_SET_COOLING_DAYS }) }}</dd>
        </template>
        <template v-if="afterTheFact">
          <dt>{{ t('infra.changes.card.review') }}</dt>
          <dd v-if="change.review" class="pre" data-testid="infra-change-review">{{ change.review.by.name }} · <span :title="dateTime(change.review.at)">{{ relative(change.review.at) }}</span>: {{ change.review.note }}</dd>
          <dd v-else class="text-warning">{{ t('infra.changes.card.notReviewed') }}</dd>
        </template>
        <template v-if="change.reason && change.origin !== 'emergency' && te(`infra.changes.reason.${change.reason}`)">
          <dt>{{ t('infra.changes.card.why') }}</dt>
          <dd>{{ t(`infra.changes.reason.${change.reason}`) }}</dd>
        </template>
      </dl>
      <p v-if="change.state === 'awaiting_approval' && change.planExpiresAt" class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('infra.changes.card.validUntil', { when: dateTime(change.planExpiresAt) }) }}</p>
      <p v-if="change.needs.includes('merge_in_code_host')" class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('infra.changes.card.mergeHint') }}</p>
      <p v-if="change.rollbackOf" class="text-caption mt-2 mb-0"><NuxtLink :to="`/infra/changes/${change.rollbackOf}`">{{ t('infra.changes.card.rollbackOf') }}</NuxtLink></p>
      <p v-if="change.rolledBackBy" class="text-caption mt-2 mb-0"><NuxtLink :to="`/infra/changes/${change.rolledBackBy}`">{{ t('infra.changes.card.rolledBackBy') }}</NuxtLink></p>
    </div>
    <div class="card-actions">
      <v-btn v-if="change.plan" size="small" variant="text" prepend-icon="mdi-text-box-search-outline" data-testid="infra-change-full" @click="fullOpen = true">{{ t('infra.changes.card.full') }}</v-btn>
      <v-btn v-if="change.mergeRequest" size="small" variant="text" prepend-icon="mdi-source-merge" :href="change.mergeRequest.url" target="_blank" rel="noopener">{{ t('infra.changes.card.mr', { iid: change.mergeRequest.iid }) }}</v-btn>
      <v-spacer />
      <v-btn v-if="change.can.cancel" size="small" variant="text" :disabled="busy" data-testid="infra-change-cancel" @click="cancel">{{ t('infra.changes.card.cancel') }}</v-btn>
      <v-btn v-if="change.can.review" size="small" variant="tonal" :disabled="busy" data-testid="infra-change-review-open" @click="reviewOpen = true">{{ t('infra.changes.card.reviewAction') }}</v-btn>
      <template v-if="change.state === 'awaiting_approval'">
        <v-btn v-if="change.can.reject" size="small" variant="text" color="error" :disabled="busy" data-testid="infra-change-reject" @click="rejectOpen = true">{{ t('infra.changes.card.reject') }}</v-btn>
        <v-btn v-if="change.can.reject" size="small" variant="tonal" :disabled="busy" data-testid="infra-change-revise" @click="reviseOpen = true">{{ t('infra.changes.card.revise') }}</v-btn>
        <v-btn v-if="change.can.approve" size="small" :color="prod ? 'error' : 'primary'" variant="flat" :loading="busy" data-testid="infra-change-approve" @click="askApprove">{{ t('infra.changes.card.approve') }}</v-btn>
      </template>
    </div>

    <AppDialog v-model="fullOpen" :title="t('infra.changes.card.full')" size="editor">
      <template v-if="change.plan">
        <h3 class="text-subtitle-2 mb-1">{{ t('infra.changes.card.what') }}</h3>
        <ul class="plain mb-3"><li v-for="x in change.plan.changes" :key="`${x.asset}-${x.field}`"><code>{{ x.asset }} {{ x.field }}: {{ x.from ?? '—' }} → {{ x.to ?? '—' }}</code></li></ul>
        <template v-if="change.plan.panel">
          <h3 class="text-subtitle-2 mb-1">{{ t('infra.changes.card.panelAction') }}</h3>
          <pre class="mono mb-3">{{ JSON.stringify(change.plan.panel, null, 2) }}</pre>
        </template>
        <template v-if="change.plan.panelDryRun">
          <h3 class="text-subtitle-2 mb-1">{{ t('infra.changes.card.panelDryRun') }}</h3>
          <pre class="mono mb-3">{{ JSON.stringify(change.plan.panelDryRun, null, 2) }}</pre>
        </template>
        <h3 class="text-subtitle-2 mb-1">{{ t('infra.changes.card.dryRun') }}<template v-if="change.plan.dryRun.command"> · <code>{{ change.plan.dryRun.command }}</code></template></h3>
        <pre class="mono mb-3">{{ change.plan.dryRun.output || '—' }}</pre>
        <template v-if="change.plan.checks.length">
          <h3 class="text-subtitle-2 mb-1">{{ t('infra.changes.card.checks') }}</h3>
          <ul class="plain mb-3"><li v-for="k in change.plan.checks" :key="k">{{ k }}</li></ul>
        </template>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('infra.changes.card.hash') }} <code>{{ change.planHash?.slice(0, 16) }}</code></p>
      </template>
    </AppDialog>

    <AppDialog v-model="ackOpen" :title="t('infra.changes.card.ackTitle')" size="form" :busy="busy">
      <p class="text-body-2 mb-2">{{ t('infra.changes.card.ackIntro') }}</p>
      <p class="text-caption text-medium-emphasis mb-2" data-testid="infra-change-cooling-rule">{{ t('infra.changes.card.coolingRule', { days: ACCOUNT_SET_COOLING_DAYS }) }}</p>
      <ul class="text-body-2 mb-3">
        <li>{{ t('infra.changes.card.affects') }}: {{ others }}</li>
        <li v-if="change.plan?.expectedDowntime">{{ t('infra.changes.card.downtime', { text: change.plan.expectedDowntime }) }}</li>
        <li v-if="change.plan">{{ t('infra.changes.card.rollback') }}: {{ change.plan.rollback }}</li>
      </ul>
      <v-checkbox v-model="ack" :label="t('infra.changes.card.ack')" density="compact" data-testid="infra-change-ack" />
      <template #start><MissingFields id="infra-change-ack-missing" :items="ackMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="ackOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :aria-describedby="ackMissing.length ? 'infra-change-ack-missing' : undefined" :disabled="!!ackMissing.length" :loading="busy" data-testid="infra-change-ack-confirm" @click="approve">{{ t('infra.changes.card.approve') }}</v-btn>
      </template>
    </AppDialog>
    <AppDialog v-model="reviewOpen" :title="t('infra.changes.card.reviewAction')" size="form" :busy="busy">
      <p class="text-body-2 text-medium-emphasis">{{ t('infra.changes.card.reviewHint') }}</p>
      <v-textarea v-model="note" :label="t('infra.changes.card.reviewNote')" rows="3" auto-grow maxlength="2000" data-testid="infra-change-review-note" />
      <template #start><MissingFields id="infra-change-review-missing" :items="reviewMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="reviewOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="reviewMissing.length ? 'infra-change-review-missing' : undefined" :disabled="!!reviewMissing.length" :loading="busy" data-testid="infra-change-review-confirm" @click="review">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
    <AppDialog v-model="rejectOpen" :title="t('infra.changes.card.reject')" size="form" :busy="busy">
      <v-textarea v-model="note" :label="t('infra.changes.card.rejectReason')" rows="2" auto-grow maxlength="500" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="rejectOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :loading="busy" data-testid="infra-change-reject-confirm" @click="reject">{{ t('infra.changes.card.reject') }}</v-btn>
      </template>
    </AppDialog>
    <AppDialog v-model="reviseOpen" :title="t('infra.changes.card.revise')" size="form" :busy="busy">
      <p class="text-body-2 text-medium-emphasis">{{ t('infra.changes.card.reviseHint') }}</p>
      <v-textarea v-model="note" :label="t('infra.changes.card.reviseNote')" rows="3" auto-grow maxlength="2000" data-testid="infra-change-revise-note" />
      <template v-if="change.can.urgent">
        <v-checkbox v-model="reviseUrgent" class="mt-2" :label="t('infra.changes.dialog.urgent')" :hint="t('infra.changes.card.reviseUrgentHint')" persistent-hint density="compact" data-testid="infra-change-revise-urgent" />
        <v-textarea v-if="reviseUrgent" v-model="reviseUrgentReason" :label="t('infra.changes.dialog.urgentReason')" rows="2" auto-grow maxlength="1000" class="mt-2" data-testid="infra-change-revise-urgent-reason" />
      </template>
      <template #start><MissingFields id="infra-change-revise-missing" :items="reviseMissing" /></template>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="reviseOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :aria-describedby="reviseMissing.length ? 'infra-change-revise-missing' : undefined" :disabled="!!reviseMissing.length" :loading="busy" data-testid="infra-change-revise-confirm" @click="revise">{{ t('infra.changes.card.revise') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.plan { display: grid; grid-template-columns: minmax(110px, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
.plan dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.plan dd { margin: 0; overflow-wrap: anywhere; }
.plain { list-style: none; margin: 0; padding: 0; }
.pre { white-space: pre-wrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; white-space: pre-wrap; overflow-wrap: anywhere; background: rgba(var(--v-theme-on-surface), .04); padding: 8px; border-radius: 6px; max-height: 360px; overflow: auto; }
.change-card--prod { border: 2px solid rgb(var(--v-theme-error)); }
.card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 8px 12px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
@media (max-width: 599px) {
  .plan { grid-template-columns: minmax(0, 1fr); }
  .plan dt { margin-top: 6px; }
}
</style>
