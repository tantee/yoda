<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import { missingText } from '~/utils/missingFields'
import CopyBox from '~/components/infra/CopyBox.vue'
import NeverAlone from '~/components/infra/NeverAlone.vue'
import { ACCOUNT_SET_COOLING_DAYS, OPS_REASON_MIN, OPS_REJECTION_SHOWN_DAYS, aloneChecks, type RunLogEntry, type ServerPlanView } from '@yoda/shared'
import { recentSignIn } from '~/utils/accounts'
import { byteSize } from '~/utils/infraDisk'
import { checkRow, removal } from '~/utils/infraRemove'
import { opsErrorText, planLive, planStatusColor, riskColor, stepStatusColor, waitingKey } from '~/utils/infraOps'
import { outcomeColor } from '~/utils/infraSsh'

/**
 * A server plan (server operations, 1.103.0; phase 3 1.107.0: windows, urgent start, serials, maxFailPercent): the AI's typed steps with the risk core computed, the dry run per
 * host, who approved and who is still needed, and the buttons core says this person may press (confirm, approve,
 * reject, start, check again). Approving sends the plan and dry-run hashes shown here, so a plan that changed in the
 * meantime is refused (409) instead of approved unseen. Once started, the run card takes over below.
 */
/**
 * Approving and confirming happen on the full page only, under every step's exact parameters and once the dry run's
 * log has loaded there (`logReady`); the chat's compact card links to it (security review of #210, B1).
 */
const props = withDefaults(defineProps<{ planId: string; full?: boolean; logDigest?: string | null; /** The rows `logDigest` covers. */ log?: RunLogEntry[] | null }>(), { full: false, logDigest: null, log: null })
const emit = defineEmits<{ rechecked: [planId: string]; status: [status: string] }>()
const { t, te, locale } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const plan = ref<ServerPlanView | null>(null)
const loadError = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
const blastAck = ref(false)
const rejectOpen = ref(false)
const rejectReason = ref('')
/** storage.format: the approver types each disk's serial (from the plan's steps, never pre-filled). */
const serialText = ref('')
const urgentOpen = ref(false)
const urgentReason = ref('')
/** 1.126.0: the admin who asked approves alone (the "one admin" setting): what is lost, a reason, a recent sign-in. */
const aloneOpen = ref(false)
const aloneReason = ref('')
/** The steps nothing else vouches for, each with its own tick (security review of #294, S3); core refuses without them. */
const aloneRead = ref<string[]>([])
const toRead = computed(() => aloneChecks(p.value?.plan.steps ?? []).map((c) => ({ ...c, n: p.value!.plan.steps.findIndex((s) => s.id === c.stepId) + 1, step: p.value!.plan.steps.find((s) => s.id === c.stepId)! })))
const reauthOpen = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null
let stopped = false

async function load() {
  if (timer) clearTimeout(timer)
  try {
    plan.value = await api<ServerPlanView>(`/infra/ops/plans/${props.planId}`)
    loadError.value = null
    emit('status', plan.value.status)
  } catch (e) {
    loadError.value = e
  }
  // Also while the second AI compares: approving opens with its answer.
  if (!stopped && (loadError.value || (plan.value && (planLive(plan.value.status) || (plan.value.status === 'awaiting_approval' && comparing.value)) && !plan.value.runId))) timer = setTimeout(load, loadError.value ? 10_000 : 3000)
}
watch(() => props.planId, load, { immediate: true })
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearTimeout(timer)
})

async function act(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    error.value = opsErrorText(e, t, te)
    await load()
  } finally {
    busy.value = false
  }
}
const p = computed(() => plan.value)
const goal = computed(() => (p.value ? (locale.value === 'th' ? p.value.plan.goalTh : p.value.plan.goal) : ''))
const stepRisk = (id: string) => p.value?.plan.stepRisks.find((s) => s.stepId === id)
/** Why core raised a step above its catalogue risk (the base risk itself is not news). */
const raised = (id: string) => (stepRisk(id)?.reasons ?? []).filter((r) => !r.startsWith('base:'))
const stepTitle = (s: { title: string; titleTh: string }) => (locale.value === 'th' ? s.titleTh : s.title)
/** What goes and how much comes back, from the rows the approval's digest covers (1.128.0). */
const goes = computed(() => (p.value ? removal(p.value.plan.steps, props.log) : null))
const size = (bytes: number, atMost = false) => (atMost ? t('infra.ops.space.atMost', { size: byteSize(bytes) }) : byteSize(bytes))
const lookId = computed(() => (p.value?.plan.origin?.kind === 'look' ? p.value.plan.origin.sessionId : null))
const doubts = computed(() => (p.value?.secondCheck?.steps ?? []).filter((x) => x.says !== 'matches').map((x) => ({ ...x, n: p.value!.plan.steps.findIndex((s) => s.id === x.stepId) + 1 })))
/** On production with the one-admin setting one person may approve named items; the AI picked them, and the page says so. */
const aiChose = computed(() => !!lookId.value && !!goes.value && !!p.value?.production.length && !!p.value.oneAdmin?.on && !p.value.oneAdmin.never)
const approveLabel = computed(() => (goes.value?.items ? t('infra.ops.remove.approve', { n: goes.value.items, size: size(goes.value.bytes, goes.value.atMost) }, goes.value.items) : t('infra.ops.action.approve')))
const hostName = (id: string) => p.value?.hosts.find((h) => h.assetId === id)?.name ?? id
const dryRunDone = computed(() => !!p.value && p.value.status !== 'checking')
/** May this person approve or confirm here: the full page, with the dry-run log in front of them. */
const canDecide = computed(() => !!p.value && (p.value.can.approve || p.value.can.confirm || p.value.can.approveAlone))
const urgentMissing = computed(() => missingText(t, t('infra.ops.plan.urgentReason'), urgentReason.value, 10))
const rejectMissing = computed(() => missingText(t, t('infra.ops.plan.rejectReason'), rejectReason.value))
/** Core refuses an approval until the second AI has compared the steps, or its time is up. */
const comparing = computed(() => p.value?.secondCheck?.state === 'running')
const decideReady = computed(() => props.full && !!props.logDigest && !comparing.value)

const serials = computed(() => serialText.value.split(/[\s,]+/).filter(Boolean))
const serialsOk = computed(() => !p.value?.serialsNeeded || serials.value.length >= p.value.serialsNeeded)
function approve() {
  return act(() => api(`/infra/ops/plans/${props.planId}/approve`, { method: 'POST', body: { planHash: p.value!.planHash, dryRunHash: p.value!.dryRunHash, blastRadiusAck: blastAck.value, logDigest: props.logDigest, serials: serials.value } }))
}
const aloneMissing = computed(() => [...toRead.value.filter((c) => !aloneRead.value.includes(c.stepId)).map((c) => t('infra.ops.alone.stepShort', { n: c.n })), ...(p.value?.plan.blastRadiusAck && !blastAck.value ? [t('infra.ops.alone.ackShort')] : []), ...missingText(t, t('infra.ops.alone.reason'), aloneReason.value, OPS_REASON_MIN)])
/** The sign-in is asked for before the dialog opens, so nothing typed is lost on the way. */
function askAlone() {
  const { $keycloak } = useNuxtApp()
  if (recentSignIn(($keycloak?.tokenParsed as { auth_time?: number } | undefined)?.auth_time)) {
    aloneRead.value = []
    aloneOpen.value = true
  } else reauthOpen.value = true
}
function approveAlone() {
  return act(async () => {
    try {
      await api(`/infra/ops/plans/${props.planId}/approve`, { method: 'POST', body: { planHash: p.value!.planHash, dryRunHash: p.value!.dryRunHash, blastRadiusAck: blastAck.value, logDigest: props.logDigest, alone: { reason: aloneReason.value.trim(), read: aloneRead.value } } })
      aloneReason.value = ''
    } catch (e) {
      if ((e as { data?: { error?: string } }).data?.error !== 'reauth_required') throw e
      reauthOpen.value = true
    } finally {
      aloneOpen.value = false
    }
  })
}
/** Outside the hosts' maintenance window, a start waits for it (the run is queued until the window opens). */
const outsideWindow = computed(() => !!p.value?.window?.needed && !p.value.window.open)
function startUrgent() {
  return act(async () => {
    await api(`/infra/ops/plans/${props.planId}/start`, { method: 'POST', body: { urgent: { reason: urgentReason.value.trim() } } })
    urgentOpen.value = false
    urgentReason.value = ''
  })
}
function reject() {
  return act(async () => {
    await api(`/infra/ops/plans/${props.planId}/reject`, { method: 'POST', body: { reason: rejectReason.value.trim() } })
    rejectOpen.value = false
    rejectReason.value = ''
  })
}
function start() {
  return act(() => api(`/infra/ops/plans/${props.planId}/start`, { method: 'POST' }))
}
function recheck() {
  return act(async () => {
    const { id } = await api<{ id: string }>(`/infra/ops/plans/${props.planId}/recheck`, { method: 'POST' })
    emit('rechecked', id)
  })
}
</script>

<template>
  <div class="action-card__row align-start" data-testid="server-plan-card">
    <span class="action-card__icon action-card__icon--warning"><v-icon icon="mdi-clipboard-list-outline" size="18" aria-hidden="true" /></span>
    <div class="action-card__main">
      <div v-if="loadError && !p" class="text-caption text-error">{{ t('infra.ssh.card.loadFailed') }}</div>
      <v-progress-linear v-else-if="!p" indeterminate class="my-2" />
      <template v-else>
        <div class="action-card__kind">{{ t('infra.ops.plan.kind') }}</div>
        <div class="action-card__title" data-testid="server-plan-goal">{{ goal }}</div>
        <div class="d-flex flex-wrap ga-1 my-1">
          <v-chip size="x-small" :color="riskColor(p.plan.risk)" variant="tonal" data-testid="server-plan-risk">{{ t(`infra.ops.risk.${p.plan.risk}`) }}</v-chip>
          <v-chip size="x-small" :color="planStatusColor(p.status)" variant="tonal" data-testid="server-plan-status">{{ t(`infra.ops.planStatus.${p.status}`) }}</v-chip>
          <v-chip size="x-small" variant="outlined">{{ t(`infra.ops.rule.${p.plan.rule}`) }}</v-chip>
          <v-chip v-if="p.plan.unsure" size="x-small" color="warning" variant="outlined">{{ t('infra.ops.plan.unsure') }}</v-chip>
          <v-chip v-if="p.plan.stopOn && typeof p.plan.stopOn === 'object'" size="x-small" variant="outlined" data-testid="server-plan-max-fail">{{ t('infra.ops.plan.maxFail', { n: p.plan.stopOn.maxFailPercent }) }}</v-chip>
        </div>
        <div class="text-caption text-medium-emphasis">
          {{ t('infra.ops.plan.hosts', { n: p.hosts.length }) }}<template v-if="p.siteName"> · {{ p.siteName }}</template>
          · {{ t('infra.ops.plan.batches', { n: p.plan.batches.length }) }}
          <template v-if="p.requestedByName"> · {{ t('infra.ops.plan.by', { name: p.requestedByName }) }}</template>
          · <span :title="dateTime(p.createdAt)">{{ relative(p.createdAt) }}</span>
        </div>

        <v-alert v-if="p.proposingOff" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-proposing-off">{{ t('infra.ops.reason.proposing_off') }}</v-alert>
        <template v-if="full">
          <section v-if="goes" class="goes mt-3" data-testid="server-plan-goes">
            <div v-if="goes.items" class="text-body-1 font-weight-medium">{{ t('infra.ops.remove.total', { n: goes.items, size: size(goes.bytes, goes.atMost) }, goes.items) }}</div>
            <div v-if="goes.aside">{{ t('infra.ops.remove.totalAside', { n: goes.aside, size: byteSize(goes.asideBytes) }) }}</div>
            <div v-if="goes.forGood.length" class="text-error font-weight-medium">{{ t('infra.ops.remove.forGood', { steps: goes.forGood.join(', ') }) }}</div>
            <div v-if="goes.signIn.length" class="text-warning font-weight-medium" data-testid="server-plan-sign-in">{{ t('infra.ops.remove.signIn', { steps: goes.signIn.join(', ') }) }}</div>
            <div v-if="goes.programs.length">{{ t('infra.ops.remove.programs', { steps: goes.programs.join(', ') }) }}</div>
            <div v-if="goes.programs.length && p.production.length" class="text-error font-weight-medium" data-testid="server-plan-program-production">{{ t('infra.ops.remove.programsProduction') }}</div>
          </section>
          <div v-for="w in p.production" :key="w.assetId" class="text-body-2 mt-2" data-testid="server-plan-production">
            {{ t(`infra.ops.production.${w.why}`, { host: hostName(w.assetId), name: w.name ?? '', until: w.until ? dateTime(w.until) : '' }) }}
          </div>
          <v-alert v-if="aiChose" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-ai-chose">{{ t('infra.ops.remove.aiChose') }}</v-alert>
          <p v-if="lookId" class="text-body-2 mt-2 mb-0">{{ t('infra.ops.remove.fromLook') }} <NuxtLink :to="`/infra/looks/${lookId}`">{{ t('infra.ops.remove.openLook') }}</NuxtLink></p>
          <v-alert v-if="p.secondCheck?.state === 'done' && doubts.length" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-doubts">
            <div v-for="d in doubts" :key="d.stepId">{{ t(`infra.ops.second.${d.says}`, { n: d.n }) }}</div>
          </v-alert>
          <div v-else-if="p.secondCheck && p.secondCheck.state !== 'done'" class="text-caption text-medium-emphasis mt-2" data-testid="server-plan-second">{{ t(`infra.ops.second.${p.secondCheck.state}`) }}</div>
        </template>

        <ol class="step-list">
          <li v-for="s in p.plan.steps" :key="s.id">
            <code class="text-caption">{{ s.kind }}</code>
            <v-chip size="x-small" :color="riskColor(stepRisk(s.id)?.risk ?? 'high')" variant="tonal" class="ml-1">{{ t(`infra.ops.risk.${stepRisk(s.id)?.risk ?? 'high'}`) }}</v-chip>
            <InfraServerStepDetail :step="s" :host-name="hostName" :row="checkRow(log, s.id)" />
            <div v-if="full && s.claim" class="text-caption text-medium-emphasis" data-testid="server-plan-claim">
              <span class="ai-label">{{ t('infra.ops.detail.aiWords') }}</span> {{ locale === 'th' ? s.claim.effectTh : s.claim.effect }}
              <template v-if="lookId"><NuxtLink v-for="n in s.claim.steps" :key="n" :to="`/infra/looks/${lookId}#step-${n}`" class="mr-1">{{ t('infra.look.step', { n }) }}</NuxtLink></template>
            </div>
            <div class="text-caption text-medium-emphasis"><span class="ai-label">{{ t('infra.ops.detail.aiWords') }}</span> {{ stepTitle(s) }}<template v-if="full && s.why"> — {{ s.why }}</template></div>
            <div v-if="full && raised(s.id).length" class="text-caption text-medium-emphasis">
              {{ raised(s.id).map((r) => (te(`infra.ops.riskReason.${r}`) ? t(`infra.ops.riskReason.${r}`) : r)).join(' · ') }}
            </div>
          </li>
        </ol>
        <div v-if="full" class="text-caption text-medium-emphasis">
          {{ t('infra.ops.plan.downtime', { perHost: p.plan.expectedDowntime.perHost, total: p.plan.expectedDowntime.total }) }}
          <template v-if="p.plan.verify.length"><br />{{ t('infra.ops.detail.verify') }} {{ p.plan.verify.map((v) => v.kind).join(', ') }}</template>
          <template v-if="p.plan.notes"><br /><span class="ai-label">{{ t('infra.ops.detail.aiWords') }}</span> {{ p.plan.notes }}</template>
        </div>

        <div class="mt-2">
          <div class="text-caption font-weight-medium">{{ t('infra.ops.plan.dryRun') }}</div>
          <v-progress-linear v-if="!dryRunDone" indeterminate class="my-1" />
          <ul v-else class="host-list" data-testid="server-plan-dry-run">
            <li v-for="h in p.dryRun" :key="h.assetId">
              <NuxtLink :to="`/infra/assets/${h.assetId}?tab=server`">{{ hostName(h.assetId) }}</NuxtLink>
              <v-chip v-if="h.outcome" size="x-small" :color="outcomeColor(h.outcome)" variant="tonal" class="ml-1">{{ t(`infra.ops.outcome.${h.outcome}`) }}</v-chip>
              <span v-if="h.error" class="text-caption text-error ml-1">{{ h.error }}</span>
              <span v-for="st in h.steps.filter((x) => x.note || x.status !== 'ok')" :key="st.stepId" class="text-caption ml-2">
                <v-chip size="x-small" :color="stepStatusColor(st.status)" variant="text" class="px-0 mr-1">{{ t(`infra.ops.stepStatus.${st.status}`) }}</v-chip>
                <span v-if="st.note" class="ml-1">{{ st.note }}</span>
              </span>
            </li>
          </ul>
          <div v-if="p.error" class="text-caption text-error">{{ te(`infra.ops.planError.${p.error}`) ? t(`infra.ops.planError.${p.error}`) : p.error }}</div>
        </div>

        <div v-if="p.approvals.length" class="mt-2 text-caption">
          <div v-for="(a, i) in p.approvals" :key="i">
            <v-icon :icon="a.decision === 'reject' ? 'mdi-close-circle-outline' : 'mdi-check-circle-outline'" size="14" :color="a.decision === 'reject' ? 'error' : 'success'" aria-hidden="true" />
            {{ t(`infra.ops.decision.${a.decision}`, { name: a.personName ?? '—' }) }}
            <span class="text-medium-emphasis" :title="dateTime(a.at)">· {{ relative(a.at) }}</span>
            <v-chip v-if="a.alone" size="x-small" color="warning" variant="tonal" class="ml-1" data-testid="server-plan-alone">{{ t('infra.ops.alone.chip') }}</v-chip>
            <template v-if="a.reason"> — {{ a.reason }}</template>
          </div>
        </div>
        <div v-if="p.status === 'awaiting_approval' && p.waitingFor.length" class="mt-1 text-caption text-warning" data-testid="server-plan-waiting">
          {{ t('infra.ops.waiting.label') }} {{ p.waitingFor.map((w) => t(waitingKey(w).key, waitingKey(w).values)).join(' · ') }}
        </div>
        <v-alert v-if="p.tooFew" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-too-few">
          <div>{{ p.tooFew.names.length ? t('infra.ops.tooFew.names', { names: p.tooFew.names.join(', ') }) : t('infra.ops.tooFew.nobody') }}</div>
          <div v-if="p.tooFew.cooling.length">{{ t('infra.ops.tooFew.cooling', { names: p.tooFew.cooling.join(', '), days: ACCOUNT_SET_COOLING_DAYS }) }}</div>
          <div v-if="!p.can.approveAlone">{{ t('infra.ops.tooFew.fix') }}</div>
          <NeverAlone v-if="p.oneAdmin?.never" :never="p.oneAdmin.never" data-testid="server-plan-two-always" />
          <div v-else-if="p.oneAdmin && !p.oneAdmin.on" data-testid="server-plan-one-admin">
            {{ t('infra.ops.tooFew.oneAdmin') }} <NuxtLink to="/admin/settings/security#one-admin">{{ t('infra.ops.tooFew.oneAdminLink') }}</NuxtLink>
          </div>
        </v-alert>
        <v-alert v-if="p.aloneVoid" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-alone-void">
          <div>{{ t('infra.ops.alone.void') }}</div>
          <NeverAlone v-if="p.oneAdmin?.never" :never="p.oneAdmin.never" />
        </v-alert>
        <v-alert v-if="p.earlierRejections.length" type="warning" variant="tonal" density="compact" class="mt-2 text-body-2" data-testid="server-plan-earlier-rejections">
          <div>{{ t('infra.ops.plan.earlierRejections', { days: OPS_REJECTION_SHOWN_DAYS }) }}</div>
          <div v-for="r in p.earlierRejections" :key="r.planId">
            <NuxtLink :to="`/infra/ops/plans/${r.planId}`">{{ locale === 'th' ? r.goalTh : r.goal }}</NuxtLink> · {{ r.byName ?? '—' }} · <span :title="dateTime(r.at)">{{ relative(r.at) }}</span><template v-if="r.reason"> — {{ r.reason }}</template>
          </div>
        </v-alert>
        <div v-if="p.window?.needed && !p.runId" class="text-caption mt-1" :class="p.window.missing.length ? 'text-error' : p.window.open ? 'text-success' : 'text-warning'" data-testid="server-plan-window">
          <v-icon icon="mdi-calendar-clock-outline" size="14" class="mr-1" aria-hidden="true" />
          <template v-if="p.window.missing.length">{{ t('infra.ops.window.missing', { hosts: p.window.missing.join(', ') }) }}</template>
          <template v-else-if="p.window.open">{{ t('infra.ops.window.openNow', { closes: p.window.closes ? dateTime(p.window.closes) : '—' }) }}</template>
          <template v-else-if="p.window.nextOpen">{{ t('infra.ops.window.closedNow', { opens: dateTime(p.window.nextOpen) }) }}</template>
          <template v-else>{{ t('infra.ops.window.noneAhead') }}</template>
          <NuxtLink to="/infra/ops" class="ml-1">{{ t('infra.ops.window.see') }}</NuxtLink>
        </div>
        <div v-if="p.approveBlocked && p.status === 'awaiting_approval'" class="mt-1 text-caption text-warning" data-testid="server-plan-approve-blocked">
          {{ t(`infra.ops.reason.${p.approveBlocked}`, { days: ACCOUNT_SET_COOLING_DAYS }) }}
        </div>
        <div v-if="p.expiresAt && (p.status === 'awaiting_approval' || p.status === 'approved')" class="text-caption text-medium-emphasis">
          {{ t('infra.ops.plan.expires', { when: dateTime(p.expiresAt) }) }}<div v-if="goes">{{ t(goes.programs.length ? 'infra.ops.remove.programValid' : 'infra.ops.remove.checkedAgain') }}</div>
          <div v-if="goes?.programs.length && goes.items">{{ t('infra.ops.remove.checkedAgain') }}</div>
        </div>

        <div v-if="full && canDecide && !logDigest" class="text-caption text-medium-emphasis mt-1">{{ t('infra.ops.plan.readLogFirst') }}</div>
        <div v-if="full && canDecide && comparing" role="status" class="text-body-2 text-warning mt-1" data-testid="server-plan-comparing">{{ t('infra.ops.second.wait') }}</div>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
        <v-checkbox
          v-if="full && p.can.approve && p.plan.blastRadiusAck"
          v-model="blastAck"
          density="compact"
          hide-details
          class="mt-2"
          :label="t('infra.ops.plan.blastAck', { n: p.hosts.length })"
          data-testid="server-plan-blast-ack"
        />
        <v-text-field
          v-if="full && p.can.approve && p.serialsNeeded"
          v-model="serialText"
          class="mt-2"
          :label="t('infra.ops.plan.serials', { n: p.serialsNeeded })"
          :hint="t('infra.ops.plan.serialsHint')"
          persistent-hint
          autocomplete="off"
          data-testid="server-plan-serials"
        />
        <div class="d-flex flex-wrap ga-2 mt-2">
          <template v-if="full">
            <v-btn v-if="p.can.confirm" size="small" color="primary" :loading="busy" :disabled="!decideReady" data-testid="server-plan-confirm" @click="approve">{{ t('infra.ops.action.confirm') }}</v-btn>
            <v-btn v-if="p.can.approve" size="small" color="primary" :loading="busy" :disabled="!decideReady || (p.plan.blastRadiusAck && !blastAck) || !serialsOk" data-testid="server-plan-approve" @click="approve">{{ approveLabel }}</v-btn>
            <v-btn v-if="p.can.approveAlone" size="small" color="warning" :loading="busy" :disabled="!decideReady" data-testid="server-plan-approve-alone" @click="askAlone">{{ t('infra.ops.alone.action') }}</v-btn>
          </template>
          <v-btn v-else-if="canDecide" size="small" color="primary" variant="tonal" :to="`/infra/ops/plans/${p.id}`" data-testid="server-plan-review">{{ t('infra.ops.action.review') }}</v-btn>
          <v-btn v-if="p.can.start" size="small" color="primary" :loading="busy" data-testid="server-plan-start" @click="start">{{ outsideWindow ? t('infra.ops.action.startInWindow') : t('infra.ops.action.start') }}</v-btn>
          <v-btn v-if="p.can.start && p.can.startUrgent && outsideWindow" size="small" color="error" variant="tonal" :disabled="busy" data-testid="server-plan-start-urgent" @click="urgentOpen = true">{{ t('infra.ops.action.startUrgent') }}</v-btn>
          <v-btn v-if="p.can.recheck" size="small" variant="tonal" :loading="busy" data-testid="server-plan-recheck" @click="recheck">{{ t('infra.ops.action.recheck') }}</v-btn>
          <v-btn v-if="p.can.reject" size="small" variant="text" color="error" :disabled="busy" data-testid="server-plan-reject" @click="rejectOpen = true">{{ t('infra.ops.action.reject') }}</v-btn>
          <v-btn v-if="!full && !canDecide" size="small" variant="text" :to="`/infra/ops/plans/${p.id}`">{{ t('infra.ops.action.openPlan') }}</v-btn>
        </div>
        <InfraServerRunCard v-if="p.runId" :run-id="p.runId" class="mt-3" />
      </template>
    </div>

    <AppDialog v-model="urgentOpen" :title="t('infra.ops.action.startUrgent')" size="form" :busy="busy">
      <div class="text-body-2 mb-2">{{ t('infra.ops.plan.urgentIntro') }}</div>
      <v-textarea v-model="urgentReason" :label="t('infra.ops.plan.urgentReason')" :hint="t('infra.ops.plan.urgentReasonHint')" persistent-hint rows="2" auto-grow maxlength="1000" counter data-testid="server-plan-urgent-reason" />
      <template #start><MissingFields id="server-plan-urgent-missing" :items="urgentMissing" /></template>
      <template #actions>
        <v-btn variant="text" @click="urgentOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :aria-describedby="urgentMissing.length ? 'server-plan-urgent-missing' : undefined" :disabled="!!urgentMissing.length" :loading="busy" data-testid="server-plan-urgent-go" @click="startUrgent">{{ t('infra.ops.action.startUrgent') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="aloneOpen" :title="t('infra.ops.alone.action')" size="form" :busy="busy">
      <p class="text-body-2 mb-2">{{ t('infra.ops.alone.intro') }}</p>
      <section v-for="c in toRead" :key="c.stepId" class="mb-3" data-testid="server-plan-alone-step">
        <div class="text-body-2 font-weight-medium">{{ t(`infra.ops.alone.step.${c.kind}`, { n: c.n }) }}</div>
        <template v-if="c.code !== null">
          <code v-if="'path' in c.step.params" class="text-caption">{{ c.step.params.path }}</code>
          <CopyBox :text="c.code" read-only :max-height="240" testid="server-plan-alone-code" />
        </template>
        <InfraServerStepDetail v-else :step="c.step" :host-name="hostName" :row="checkRow(log, c.stepId)" />
        <v-checkbox v-model="aloneRead" :value="c.stepId" density="compact" hide-details :label="t(`infra.ops.alone.read.${c.kind}`)" data-testid="server-plan-alone-read" />
      </section>
      <v-checkbox v-if="p?.plan.blastRadiusAck" v-model="blastAck" density="compact" hide-details class="mb-2" :label="t('infra.ops.plan.blastAck', { n: p.hosts.length })" data-testid="server-plan-alone-ack" />
      <v-textarea v-model="aloneReason" :label="t('infra.ops.alone.reason')" :hint="t('infra.ops.alone.reasonHint', { n: OPS_REASON_MIN })" persistent-hint rows="2" auto-grow maxlength="1000" counter data-testid="server-plan-alone-reason" />
      <template #start><MissingFields id="server-plan-alone-missing" :items="aloneMissing" /></template>
      <template #actions>
        <v-btn variant="text" @click="aloneOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="warning" :aria-describedby="aloneMissing.length ? 'server-plan-alone-missing' : undefined" :disabled="!!aloneMissing.length" :loading="busy" data-testid="server-plan-alone-go" @click="approveAlone">{{ goes?.items ? t('infra.ops.remove.approveAlone', { n: goes.items, size: size(goes.bytes, goes.atMost) }, goes.items) : t('infra.ops.alone.action') }}</v-btn>
      </template>
    </AppDialog>
    <SettingsReauthDialog v-model="reauthOpen" :stash="null" :text="t('infra.ops.alone.reauth')" />

    <AppDialog v-model="rejectOpen" :title="t('infra.ops.action.reject')" size="form" :busy="busy">
      <v-textarea v-model="rejectReason" :label="t('infra.ops.plan.rejectReason')" rows="2" auto-grow maxlength="1000" />
      <template #start><MissingFields id="server-plan-reject-missing" :items="rejectMissing" /></template>
      <template #actions>
        <v-btn variant="text" @click="rejectOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" :aria-describedby="rejectMissing.length ? 'server-plan-reject-missing' : undefined" :disabled="!!rejectMissing.length" data-testid="server-plan-reject-go" :loading="busy" @click="reject">{{ t('infra.ops.action.reject') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>

<style scoped>

.goes { padding: 10px 12px; border-radius: 6px; background: rgba(var(--v-theme-on-surface), 0.05); }
.step-list { margin: 6px 0 0; padding-left: 20px; font-size: 0.875rem; }
.step-list li + li { margin-top: 2px; }
.ai-label { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }
.host-list { list-style: none; margin: 4px 0 0; padding: 0; font-size: 0.875rem; }
.host-list li + li { margin-top: 2px; }
</style>
