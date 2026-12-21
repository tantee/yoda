<script setup lang="ts">
import { AiErrorClass, AI_FAILURE_RETENTION_DAYS, type AiFailure } from '@yoda/shared'

/**
 * The AI failure log (ผู้ดูแล → AI → บันทึกข้อผิดพลาด, 1.40): failed or refused AI calls from the gateway, newest first,
 * with the feature, project, provider / model, error class, the provider's message (secrets redacted), latency and the
 * request id. `?id=<request id>` (the chat failure's admin link) opens that entry. Admins only; kept 30 days.
 */
const { t, te } = useI18n()
const api = useApi()
const route = useRoute()
const { dateTime } = useDateFormat()

const items = ref<AiFailure[]>([])
const features = ref<string[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
const feature = ref<string | null>(null)
const errorClass = ref<string | null>(null)
const search = ref(typeof route.query.id === 'string' ? route.query.id : '')
const focus = computed(() => (typeof route.query.id === 'string' ? route.query.id : null))
const more = ref(false)
const PAGE = 100

const classItems = computed(() => AiErrorClass.options.map((c) => ({ value: c, title: classText(c) })))
const featureItems = computed(() => features.value.map((f) => ({ value: f, title: featureText(f) })))
const featureText = (f: string) => (te(`aiErrors.feature.${f}`) ? t(`aiErrors.feature.${f}`) : f)
const classText = (c: string) => (te(`aiErrors.class.${c}`) ? t(`aiErrors.class.${c}`) : c)
const classColor = (c: string) => (['budget_exceeded', 'no_ai', 'aborted'].includes(c) ? 'warning' : 'error')

async function load(append = false) {
  try {
    const query: Record<string, string> = { limit: String(PAGE) }
    if (feature.value) query.feature = feature.value
    if (errorClass.value) query.errorClass = errorClass.value
    if (search.value?.trim()) query.q = search.value.trim()
    if (append && items.value.length) query.before = items.value.at(-1)!.createdAt
    const res = await api<{ items: AiFailure[]; features: string[] }>('/admin/ai-failures', { query })
    items.value = append ? [...items.value, ...res.items] : res.items
    features.value = res.features
    more.value = res.items.length === PAGE
    loaded.value = true
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null
watch([feature, errorClass], () => load())
watch(search, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => load(), 300)
})
onMounted(() => load())
</script>

<template>
  <div data-testid="ai-errors">
    <PageHeader :title="t('aiErrors.title')">
      <template #context>
        <NuxtLink to="/admin/ai">{{ t('ai.deptTitle') }}</NuxtLink>
      </template>
      <template #meta>{{ t('aiErrors.meta', { days: AI_FAILURE_RETENTION_DAYS }) }}</template>
    </PageHeader>

    <v-card class="mb-4">
      <!-- The grid sits inside the card body: a block body spaces stacked fields (1.108.1) and would push this row apart. -->
      <div class="card-body">
        <div class="filters">
          <v-text-field v-model="search" :label="t('aiErrors.search')" :placeholder="t('aiErrors.searchPlaceholder')" prepend-inner-icon="mdi-magnify" hide-details clearable data-testid="ai-errors-search" />
          <v-select v-model="feature" :items="featureItems" :label="t('aiErrors.col.feature')" hide-details clearable data-testid="ai-errors-feature" />
          <v-select v-model="errorClass" :items="classItems" :label="t('aiErrors.col.class')" hide-details clearable data-testid="ai-errors-class" />
        </div>
      </div>
    </v-card>

    <ErrorState v-if="loadFailure && !loaded" :error="loadFailure" @retry="load()" />
    <v-card v-else-if="!loaded"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!items.length" icon="mdi-check-circle-outline" :title="t('aiErrors.empty')" :text="t('aiErrors.emptyText')" data-testid="ai-errors-empty" />
    <v-card v-else>
      <ul class="failure-list" data-testid="ai-errors-list">
        <li v-for="f in items" :key="f.id" :class="{ 'failure--focus': f.id === focus }" data-testid="ai-error" :data-id="f.id">
          <div class="d-flex align-center flex-wrap ga-2">
            <v-chip size="x-small" :color="classColor(f.errorClass)" variant="tonal" data-testid="ai-error-class">{{ classText(f.errorClass) }}</v-chip>
            <span class="font-weight-medium">{{ featureText(f.feature) }}</span>
            <span v-if="f.projectName" class="text-body-2">· {{ f.projectName }}</span>
            <span class="text-caption text-medium-emphasis ml-auto tabular-nums" :title="f.createdAt">{{ dateTime(f.createdAt) }}</span>
          </div>
          <p v-if="f.message" class="failure-message text-body-2" data-testid="ai-error-message">{{ f.message }}</p>
          <div class="failure-meta text-caption text-medium-emphasis">
            <span v-if="f.provider || f.model">{{ t('aiErrors.col.model') }}: {{ [f.provider, f.model].filter(Boolean).join(' / ') }}</span>
            <span v-if="f.job" data-testid="ai-error-job">{{ t('aiErrors.col.job') }}: {{ te(`ai.job.${f.job}`) ? t(`ai.job.${f.job}`) : f.job }}</span>
            <span v-if="f.steps != null" class="tabular-nums" data-testid="ai-error-steps">{{ t('aiErrors.col.steps') }}: {{ t('aiErrors.stepsValue', { n: f.steps }) }}<template v-if="f.stopReason"> · {{ te(`chatAgent.stop.${f.stopReason}`) ? t(`chatAgent.stop.${f.stopReason}`) : f.stopReason }}</template></span>
            <span v-if="f.latencyMs != null" class="tabular-nums">{{ t('aiErrors.col.latency') }}: {{ t('aiErrors.ms', { n: f.latencyMs.toLocaleString() }) }}</span>
            <span>{{ t('aiErrors.col.requestId') }}: <code>{{ f.id }}</code></span>
            <NuxtLink v-if="f.conversationId" :to="`/chat?c=${f.conversationId}`">{{ t('aiErrors.openChat') }}</NuxtLink>
          </div>
        </li>
      </ul>
      <div v-if="more" class="text-center pa-3">
        <v-btn variant="text" color="primary" data-testid="ai-errors-more" @click="load(true)">{{ t('aiErrors.more') }}</v-btn>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.filters { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 12px; }
@media (max-width: 720px) { .filters { grid-template-columns: 1fr; } }
.failure-list { list-style: none; margin: 0; padding: 0; }
.failure-list li { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.failure-list li:first-child { border-top: 0; }
.failure--focus { box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .04); }
.failure-message { margin: 6px 0 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; overflow-wrap: anywhere; white-space: pre-wrap; }
.failure-meta { display: flex; flex-wrap: wrap; gap: 4px 16px; overflow-wrap: anywhere; }
</style>
