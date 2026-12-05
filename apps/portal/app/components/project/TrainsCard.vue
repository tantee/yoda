<script setup lang="ts">
import type { ReleaseTrain, Stream, TrainCadence } from '@yoda/shared'

/**
 * Large projects phase D: the project's release trains (รถไฟรุ่น). A train departs on a schedule (Bangkok time); before
 * each departure Yoda opens its release with the ready items, carries over what the last one held or did not merge,
 * and tells the PM and the stream lead. People still confirm every merge and the tag on the release page.
 */
const props = defineProps<{ projectId: string; canManage: boolean }>()

const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const trains = ref<ReleaseTrain[] | null>(null)
const streams = ref<Stream[]>([])
const error = ref('')
const open = ref(false)
const editing = ref<ReleaseTrain | null>(null)
const busy = ref(false)
const formError = ref('')
const form = reactive({ name: '', streamId: null as string | null, cadence: 'weekly' as TrainCadence, day: 3, time: '10:00', leadDays: 2 })

const CADENCES: TrainCadence[] = ['weekly', 'biweekly', 'monthly']
const cadenceItems = computed(() => CADENCES.map((c) => ({ value: c, title: t(`trains.cadences.${c}`) })))
const dayItems = computed(() =>
  form.cadence === 'monthly'
    ? Array.from({ length: 28 }, (_, i) => ({ value: i + 1, title: String(i + 1) }))
    : Array.from({ length: 7 }, (_, i) => ({ value: i + 1, title: t(`trains.weekdays.${i + 1}`) })),
)
const streamItems = computed(() => [{ value: null, title: t('trains.wholeProject') }, ...streams.value.map((s) => ({ value: s.id, title: s.nameTh }))])
watch(() => form.cadence, (c) => {
  if (c !== 'monthly' && form.day > 7) form.day = 1
})

const scheduleText = (tr: ReleaseTrain) =>
  tr.cadence === 'monthly'
    ? t('trains.everyMonth', { day: tr.day, time: tr.time })
    : t('trains.every', { cadence: t(`trains.cadences.${tr.cadence}`), day: t(`trains.weekdays.${tr.day}`), time: tr.time })

async function load() {
  try {
    trains.value = await api<ReleaseTrain[]>(`/projects/${props.projectId}/release-trains`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
  if (props.canManage) streams.value = await api<Stream[]>(`/projects/${props.projectId}/streams`).catch(() => [])
}

function startNew() {
  editing.value = null
  Object.assign(form, { name: '', streamId: null, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2 })
  formError.value = ''
  open.value = true
}

function startEdit(tr: ReleaseTrain) {
  editing.value = tr
  Object.assign(form, { name: tr.name, streamId: tr.streamId, cadence: tr.cadence, day: tr.day, time: tr.time, leadDays: tr.leadDays })
  formError.value = ''
  open.value = true
}

async function save() {
  busy.value = true
  formError.value = ''
  try {
    const body = { name: form.name.trim(), cadence: form.cadence, day: form.day, time: form.time, leadDays: form.leadDays }
    if (editing.value) await api(`/release-trains/${editing.value.id}`, { method: 'PATCH', body })
    else await api(`/projects/${props.projectId}/release-trains`, { method: 'POST', body: { ...body, streamId: form.streamId, active: true } })
    open.value = false
    await load()
  } catch (e) {
    formError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function setActive(tr: ReleaseTrain, active: boolean) {
  try {
    await api(`/release-trains/${tr.id}`, { method: 'PATCH', body: { active } })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

onMounted(load)
</script>

<template>
  <v-card class="mb-4" data-testid="trains-card">
    <v-card-title class="d-flex align-center flex-wrap ga-2">
      <v-icon icon="mdi-train" size="20" aria-hidden="true" />
      <span>{{ t('trains.title') }}</span>
      <v-spacer />
      <v-btn v-if="canManage" size="small" variant="tonal" prepend-icon="mdi-plus" data-testid="train-new" @click="startNew">{{ t('trains.new') }}</v-btn>
    </v-card-title>
    <v-card-text>
      <p class="text-body-2 text-medium-emphasis trains-intro">{{ t('trains.intro') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
      <SkeletonDetail v-if="!trains && !error" quiet />
      <p v-else-if="trains && !trains.length" class="text-caption text-medium-emphasis mb-0" data-testid="trains-empty">{{ t('trains.empty') }}</p>
      <div v-for="tr in trains ?? []" :key="tr.id" class="train-row" data-testid="train-row">
        <div class="min-w-0">
          <div class="d-flex align-center flex-wrap ga-2">
            <span class="font-weight-medium">{{ tr.name }}</span>
            <v-chip size="x-small" variant="outlined" :prepend-icon="tr.streamId ? 'mdi-source-branch' : 'mdi-folder-outline'">{{ tr.streamName ?? t('trains.wholeProject') }}</v-chip>
            <v-chip v-if="!tr.active" size="x-small" variant="tonal">{{ t('trains.paused') }}</v-chip>
          </div>
          <div class="text-caption text-medium-emphasis">
            {{ scheduleText(tr) }}<template v-if="tr.nextDeparture"> · {{ t('trains.next', { when: dateTime(tr.nextDeparture) }) }}</template>
          </div>
          <NuxtLink v-if="tr.openRelease" :to="`/releases/${tr.openRelease.id}`" class="text-caption" data-testid="train-open-release">
            {{ t('trains.open', { version: tr.openRelease.version, n: tr.openRelease.itemCount }) }}
          </NuxtLink>
        </div>
        <div v-if="canManage" class="d-flex ga-1">
          <v-btn size="x-small" variant="text" prepend-icon="mdi-pencil-outline" @click="startEdit(tr)">{{ t('trains.edit') }}</v-btn>
          <v-btn size="x-small" variant="text" :prepend-icon="tr.active ? 'mdi-pause' : 'mdi-play'" data-testid="train-toggle" @click="setActive(tr, !tr.active)">
            {{ tr.active ? t('trains.pause') : t('trains.resume') }}
          </v-btn>
        </div>
      </div>
    </v-card-text>

    <v-dialog v-model="open" max-width="480">
      <v-card data-testid="train-dialog">
        <v-card-title>{{ editing ? editing.name : t('trains.new') }}</v-card-title>
        <v-card-text class="d-flex flex-column ga-3">
          <v-alert v-if="formError" type="error" variant="tonal" density="compact">{{ formError }}</v-alert>
          <v-text-field v-model="form.name" :label="t('trains.name')" density="compact" maxlength="120" data-testid="train-name" />
          <v-select v-if="!editing" v-model="form.streamId" :items="streamItems" :label="t('trains.stream')" density="compact" data-testid="train-stream" />
          <v-select v-model="form.cadence" :items="cadenceItems" :label="t('trains.cadence')" density="compact" data-testid="train-cadence" />
          <div class="d-flex ga-3">
            <v-select v-model="form.day" :items="dayItems" :label="form.cadence === 'monthly' ? t('trains.dayOfMonth') : t('trains.day')" density="compact" data-testid="train-day" />
            <v-text-field v-model="form.time" :label="t('trains.time')" type="time" density="compact" data-testid="train-time" />
          </div>
          <v-text-field v-model.number="form.leadDays" :label="t('trains.leadDays')" type="number" min="0" max="14" density="compact" data-testid="train-lead" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="open = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!form.name.trim()" data-testid="train-save" @click="save">{{ t('trains.save') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card>
</template>

<style scoped>
.trains-intro { max-width: 70ch; }
.train-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap; padding: 8px 0; }
.train-row + .train-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
</style>
