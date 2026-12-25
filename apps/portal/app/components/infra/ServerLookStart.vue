<script setup lang="ts">
import type { LookOffer, LookSessionRow } from '@yoda/shared'
import { errorKey } from '~/utils/errors'

/**
 * The start card of a looking session (1.127.0): the question, what the AI may read, that it goes to the AI provider, and
 * the answer about patient data. Nothing runs before the click. On the server's page and in the chat (`offerId` given: that
 * card starts one session, and then links to it).
 */
const props = withDefaults(defineProps<{ assetId: string; question?: string; offerId?: string; showName?: boolean }>(), { question: '', offerId: undefined, showName: false })
const emit = defineEmits<{ started: [string] }>()
const { t, te } = useI18n()
const { date } = useDateFormat()
const api = useApi()

const offer = ref<LookOffer | null>(null)
const failure = ref<unknown>(null)
const started = ref<LookSessionRow | null>(null)
const text = ref(props.question)
const appLogs = ref(false)
const names = ref(false)
const holds = ref<'no' | 'yes' | null>(null)
const busy = ref(false)
const error = ref('')
let mine = props.offerId ?? crypto.randomUUID()

async function load() {
  try {
    if (props.offerId) started.value = (await api<LookSessionRow[]>('/infra/looks', { query: { assetId: props.assetId, offerId: props.offerId } }))[0] ?? null
    offer.value = await api<LookOffer>(`/infra/assets/${props.assetId}/look-offer`)
    failure.value = null
  } catch (e) {
    failure.value = e
  }
}
onMounted(load)

// The two a person can settle here; the others say why it cannot start.
const asks = computed(() => offer.value?.problems.some((p) => p === 'patient_not_answered' || p === 'patient_signs') ?? false)
const blocking = computed(() => (offer.value?.problems ?? []).filter((p) => p !== 'patient_not_answered' && p !== 'patient_signs'))
const say = (e: unknown) => {
  const reason = (e as { data?: { reason?: string } }).data?.reason ?? ''
  return te(`infra.look.problem.${reason}`) ? t(`infra.look.problem.${reason}`) : t(errorKey(e))
}

async function answer() {
  busy.value = true
  error.value = ''
  try {
    offer.value = await api<LookOffer>(`/infra/assets/${props.assetId}/patient-data`, { method: 'POST', body: { holds: holds.value === 'yes', signs: offer.value!.patient.signs } })
    holds.value = null
  } catch (e) {
    error.value = say(e)
    void load()
  } finally {
    busy.value = false
  }
}
async function start() {
  busy.value = true
  error.value = ''
  try {
    // What is on screen may be older than its ten minutes: the terms are read again, and shown again if they changed.
    const now = await api<LookOffer>(`/infra/assets/${props.assetId}/look-offer`)
    const same = (o: LookOffer) => JSON.stringify({ ...o, terms: '' })
    const changed = same(now) !== same(offer.value!)
    offer.value = now
    if (changed) {
      error.value = t('infra.look.problem.terms_changed')
      return
    }
    const { id } = await api<{ id: string }>('/infra/looks', { method: 'POST', body: { assetId: props.assetId, offerId: mine, question: text.value, scope: { appLogs: appLogs.value, names: names.value }, terms: now.terms } })
    if (!props.offerId) mine = crypto.randomUUID()
    emit('started', id)
    await navigateTo(`/infra/looks/${id}`)
  } catch (e) {
    error.value = say(e)
    void load()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="text-body-2" :aria-label="t('infra.look.title')" data-testid="server-look-start">
    <ErrorState v-if="failure && !offer" :error="failure" @retry="load" />
    <SkeletonList v-else-if="!offer" :rows="2" quiet />
    <template v-else-if="started">
      <p class="mb-2">{{ started.question }}</p>
      <NuxtLink :to="`/infra/looks/${started.id}`" data-testid="server-look-open">{{ t(started.status === 'ended' ? 'infra.look.openEnded' : 'infra.look.openRunning') }}</NuxtLink>
    </template>
    <template v-else>
      <p v-if="showName" class="mb-2"><NuxtLink :to="`/infra/assets/${assetId}?tab=server`" class="font-weight-medium">{{ offer.assetName }}</NuxtLink></p>
      <p class="text-medium-emphasis mb-3">{{ t('infra.look.intro') }}</p>
      <v-alert v-if="blocking.length" type="info" variant="tonal" density="compact" data-testid="server-look-blocked">
        <div v-for="p in blocking" :key="p">{{ t(`infra.look.problem.${p}`) }}</div>
      </v-alert>

      <div v-else-if="asks" class="ask" data-testid="server-look-patient">
        <div class="font-weight-medium mb-1">{{ t('infra.look.patient.ask', { name: offer.assetName }) }}</div>
        <p class="mb-2">{{ t(offer.patient.answer === 'no' ? 'infra.look.patient.again' : 'infra.look.patient.why') }}</p>
        <template v-if="offer.patient.signs.length">
          <div>{{ t('infra.look.patient.signs') }}</div>
          <ul class="signs mb-2"><li v-for="s in offer.patient.signs" :key="s">{{ s }}</li></ul>
        </template>
        <p v-if="offer.patient.factsMissing" class="mb-2" data-testid="server-look-no-facts">{{ t('infra.look.patient.noFacts') }}</p>
        <template v-if="offer.patient.canAnswer">
          <v-radio-group v-model="holds" hide-details density="compact" class="mb-3">
            <v-radio value="no" :label="t('infra.look.patient.no')" data-testid="server-look-patient-no" />
            <v-radio value="yes" :label="t('infra.look.patient.yes')" data-testid="server-look-patient-yes" />
          </v-radio-group>
          <v-btn color="primary" variant="tonal" :disabled="!holds" :loading="busy" data-testid="server-look-patient-save" @click="answer">{{ t('infra.look.patient.save') }}</v-btn>
        </template>
        <p v-else class="text-medium-emphasis mb-0">{{ t('infra.look.patient.others') }}</p>
      </div>

      <template v-else>
        <v-textarea v-model="text" :label="t('infra.look.question')" rows="2" auto-grow maxlength="1000" hide-details class="mb-2" data-testid="server-look-question" />
        <v-checkbox v-model="appLogs" density="compact" hide-details :label="t('infra.look.appLogs')" data-testid="server-look-applogs" />
        <v-checkbox v-model="names" density="compact" hide-details :label="t('infra.look.names')" class="mb-2" data-testid="server-look-names" />
        <v-alert type="warning" variant="tonal" density="compact" class="mb-3" data-testid="server-look-provider">{{ t('infra.look.goesTo', { provider: offer.provider ?? '—' }) }}</v-alert>
        <details class="mb-3">
          <summary>{{ t('infra.look.readsTitle') }}</summary>
          <ul class="signs">
            <li>{{ t('infra.look.reads.readers') }}</li>
            <li>{{ t(offer.commands ? 'infra.look.reads.commands' : 'infra.look.reads.noCommands') }}</li>
            <li>{{ t('infra.look.reads.hidden') }}</li>
            <li>{{ t('infra.look.reads.limits', { steps: offer.maxItems, minutes: offer.minutes, days: offer.outputDays }) }}</li>
            <li v-if="offer.patient.byName && offer.patient.at">{{ t('infra.look.reads.patient', { name: offer.patient.byName, date: date(offer.patient.at) }) }}</li>
          </ul>
        </details>
        <v-btn color="primary" :disabled="text.trim().length < 3" :loading="busy" data-testid="server-look-go" @click="start">{{ t('infra.look.start') }}</v-btn>
      </template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="server-look-error">{{ error }}</v-alert>
    </template>
  </section>
</template>

<style scoped>
.signs { padding-left: 20px; margin: 4px 0 0; overflow-wrap: anywhere; }
.signs li + li { margin-top: 4px; }
details > summary { cursor: pointer; padding: 4px 0; }
</style>
