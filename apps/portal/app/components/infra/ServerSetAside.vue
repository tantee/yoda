<script setup lang="ts">
import type { SetAsideRow } from '@yoda/shared'
import { byteSize } from '~/utils/infraDisk'
import { opsErrorText } from '~/utils/infraOps'

/** Folders a plan moved aside on this server (1.128.0): still there, still taking space, until a person decides. */
const props = defineProps<{ assetId: string }>()
const { t, te } = useI18n()
const { relative, dateTime } = useDateFormat()
const api = useApi()
const router = useRouter()
const rows = ref<SetAsideRow[]>([])
const busy = ref<string | null>(null)
const reading = ref(false)
const error = ref('')
let gone = false
let timer: ReturnType<typeof setTimeout> | null = null

async function load() {
  rows.value = await api<SetAsideRow[]>(`/infra/assets/${props.assetId}/set-aside`).catch(() => rows.value)
}
onMounted(load)
onBeforeUnmount(() => {
  gone = true
  if (timer) clearTimeout(timer)
})
/** Core reads the server first when what it knows is too old; ask again until it has, for two minutes. */
async function finish(r: SetAsideRow, action: 'delete' | 'restore', tries = 24) {
  busy.value = `${r.id}:${action}`
  error.value = ''
  try {
    const got = await api<{ planId: string | null; reading: boolean }>(`/infra/set-aside/${r.id}`, { method: 'POST', body: { action } })
    if (gone) return
    if (got.planId) return void (await router.push(`/infra/ops/plans/${got.planId}`))
    if (tries > 0) {
      reading.value = true
      timer = setTimeout(() => void finish(r, action, tries - 1), 5000)
      return
    }
    error.value = t('infra.ops.setAside.notRead')
  } catch (e) {
    error.value = opsErrorText(e, t, te)
    await load()
  }
  busy.value = null
  reading.value = false
}
</script>

<template>
  <v-card v-if="rows.length" class="mt-4" data-testid="server-set-aside">
    <div class="card-head"><h2>{{ t('infra.ops.setAside.title') }}</h2></div>
    <div class="card-body text-body-2">
      <p>{{ t('infra.ops.setAside.what') }}</p>
      <ul class="rows">
        <li v-for="r in rows" :key="r.id">
          <div class="name"><code>{{ r.path }}</code> <span class="tabular-nums">{{ byteSize(r.bytes) }}</span></div>
          <div class="text-caption text-medium-emphasis">
            <span :title="dateTime(r.movedAt)">{{ t('infra.ops.setAside.moved', { when: relative(r.movedAt) }) }}</span> · {{ t('infra.ops.remove.aside.now') }} <code class="name">{{ r.at }}</code> · <NuxtLink :to="`/infra/ops/plans/${r.planId}`">{{ t('infra.ops.action.openPlan') }}</NuxtLink>
          </div>
          <div v-if="!r.whole" class="text-warning" data-testid="server-set-aside-unsure"><v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.setAside.unsure') }}</div>
          <NuxtLink v-if="r.openPlanId" :to="`/infra/ops/plans/${r.openPlanId}`" data-testid="server-set-aside-open">{{ t('infra.ops.setAside.open') }}</NuxtLink>
          <div v-else-if="r.canAct" class="d-flex flex-wrap ga-2 mt-1">
            <v-btn size="small" variant="tonal" :disabled="!!busy" :loading="busy === `${r.id}:restore`" data-testid="server-set-aside-restore" @click="finish(r, 'restore')">{{ t('infra.ops.setAside.restore') }}</v-btn>
            <v-btn size="small" variant="text" color="error" :disabled="!!busy" :loading="busy === `${r.id}:delete`" data-testid="server-set-aside-delete" @click="finish(r, 'delete')">{{ t(r.whole ? 'infra.ops.setAside.delete' : 'infra.ops.setAside.deleteRest') }}</v-btn>
          </div>
        </li>
      </ul>
      <p v-if="reading" role="status" class="text-medium-emphasis mt-2 mb-0">{{ t('infra.ops.setAside.reading') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>
    </div>
  </v-card>
</template>

<style scoped>
.rows { list-style: none; margin: 0; padding: 0; }
.rows li + li { margin-top: 14px; }
.name { overflow-wrap: anywhere; }
</style>
