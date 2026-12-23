<script setup lang="ts">
import type { OutsideBrief, OutsideResultOutcome, ResultIssue, TaskViewData } from '@yoda/shared'

/**
 * A task done outside Yoda (docs/design/code-agent-handoff.md §14.3, §14.5): the brief to work from (copy or
 * download), and วางผลงาน, the filled result pasted back. Yoda checks it; a result kept goes into the person's draft,
 * and they still submit the task here. A "do not send to AI" project's brief asks the person to confirm the rule first.
 */
const props = defineProps<{ taskId: string; canBrief: boolean; canPaste: boolean; seed?: TaskViewData | null }>()
const emit = defineEmits<{ pasted: [] }>()
const { t, te, locale } = useI18n()
const api = useApi()

const brief = ref<OutsideBrief | null>(null)
const promised = ref(false)
const copied = ref(false)
const pasting = ref(false)
const bundle = ref('')
const reason = ref('')
const outcome = ref<OutsideResultOutcome | null>(null)
const busy = ref('')
const error = ref('')

const th = computed(() => locale.value === 'th')
const say = (i: ResultIssue) => (th.value ? i.th : i.en) + (i.path ? ` (${i.path})` : '')
const ready = computed(() => !!brief.value && (!brief.value.personOnly || promised.value))

function fail(e: unknown) {
  const r = (e as { data?: { reason?: string } })?.data?.reason
  error.value = r && te(`outside.reason.${r}`) ? t(`outside.reason.${r}`) : t(errorKey(e))
}

async function openBrief() {
  busy.value = 'brief'
  error.value = ''
  copied.value = false
  promised.value = false
  try {
    brief.value = await api<OutsideBrief>(`/tasks/${props.taskId}/outside/brief`, { method: 'POST', body: { seed: props.seed ?? null } })
  } catch (e) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

async function copyBrief() {
  if (!ready.value) return
  try {
    await navigator.clipboard.writeText(brief.value!.markdown)
    copied.value = true
  } catch {
    // the download stays
  }
}

function download() {
  if (!ready.value) return
  const url = URL.createObjectURL(new Blob([brief.value!.markdown], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = brief.value!.fileName
  a.click()
  URL.revokeObjectURL(url)
}

async function check(withReason = false) {
  busy.value = withReason ? 'keep' : 'check'
  error.value = ''
  try {
    outcome.value = await api<OutsideResultOutcome>(`/tasks/${props.taskId}/outside/result`, {
      method: 'POST',
      body: { bundle: bundle.value, ...(withReason && reason.value.trim() ? { reason: reason.value.trim() } : {}) },
    })
    if (outcome.value.applied) {
      bundle.value = ''
      reason.value = ''
      emit('pasted')
    }
  } catch (e) {
    fail(e)
  } finally {
    busy.value = ''
  }
}
</script>

<template>
  <div class="outside-result mb-3" data-testid="outside-result">
    <v-alert v-if="error" type="error" density="compact" class="mb-2" closable @click:close="error = ''">{{ error }}</v-alert>
    <p v-if="canPaste" class="text-body-2 mb-2" data-testid="outside-paste-hint">{{ t('outside.pasteHint') }}</p>
    <div class="d-flex flex-wrap ga-2 mb-2">
      <v-btn v-if="canBrief" size="small" variant="tonal" color="primary" prepend-icon="mdi-file-document-outline" :loading="busy === 'brief'" data-testid="outside-brief" @click="openBrief">{{ t('outside.brief') }}</v-btn>
      <v-btn v-if="canPaste" size="small" variant="tonal" prepend-icon="mdi-clipboard-arrow-down-outline" data-testid="outside-paste" @click="pasting = !pasting">{{ t('outside.paste') }}</v-btn>
    </div>

    <!-- The brief: copy or download (D18: a no-AI project's brief is for a person only). -->
    <div v-if="brief" class="outside-box mb-2" data-testid="outside-brief-ready" :data-person-only="brief.personOnly">
      <v-alert v-if="brief.personOnly" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="outside-brief-no-ai">
        <div class="font-weight-medium">{{ t('outside.noAiBrief') }}</div>
        <v-checkbox v-model="promised" :label="t('outside.noAiPromise')" density="compact" hide-details data-testid="outside-brief-promise" />
      </v-alert>
      <p v-if="brief.sensitive" class="text-body-2 text-medium-emphasis mb-2">{{ t('outside.sensitiveBrief') }}</p>
      <p class="text-body-2 mb-2">{{ t('outside.briefHow') }}</p>
      <div class="d-flex flex-wrap ga-2">
        <v-btn size="small" :disabled="!ready" :variant="copied ? 'tonal' : 'outlined'" :color="copied ? 'success' : undefined" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" data-testid="outside-brief-copy" @click="copyBrief">{{ copied ? t('outside.copied') : t('outside.copy') }}</v-btn>
        <v-btn size="small" :disabled="!ready" variant="outlined" prepend-icon="mdi-download" data-testid="outside-brief-download" @click="download">{{ t('outside.download') }}</v-btn>
      </div>
    </div>

    <!-- วางผลงาน: paste, check, keep (D17). -->
    <div v-if="pasting && canPaste" class="outside-box" data-testid="outside-paste-box">
      <v-textarea v-model="bundle" :label="t('outside.pasteLabel')" rows="6" auto-grow max-rows="16" counter="200000" maxlength="200000" class="mb-2" data-testid="outside-paste-text" />
      <v-btn size="small" color="primary" :disabled="!bundle.trim()" :loading="busy === 'check'" data-testid="outside-paste-check" @click="check(false)">{{ t('outside.pasteCheck') }}</v-btn>

      <template v-if="outcome">
        <v-alert v-if="outcome.applied" type="success" variant="tonal" density="compact" class="mt-2" data-testid="outside-paste-applied">{{ t(outcome.data ? 'outside.pasteAppliedForm' : 'outside.pasteAppliedText') }}</v-alert>
        <div v-if="outcome.blocking.length" class="mt-2" data-testid="outside-paste-blocking">
          <div class="text-subtitle-2 text-error">{{ t('outside.missing') }}</div>
          <ul class="outside-list text-body-2"><li v-for="(i, n) in outcome.blocking" :key="n">{{ say(i) }}</li></ul>
        </div>
        <div v-if="outcome.warnings.length" class="mt-2" data-testid="outside-paste-warnings">
          <div class="text-subtitle-2 text-warning">{{ t('outside.warnings') }}</div>
          <ul class="outside-list text-body-2"><li v-for="(i, n) in outcome.warnings" :key="n">{{ say(i) }}</li></ul>
          <div v-if="outcome.ok && !outcome.applied" class="d-flex flex-wrap align-center ga-2 mt-1">
            <v-text-field v-model="reason" :label="t('outside.keepReason')" hide-details maxlength="1000" class="outside-keep-reason" data-testid="outside-paste-reason" />
            <v-btn size="small" color="warning" variant="tonal" :disabled="!reason.trim()" :loading="busy === 'keep'" data-testid="outside-paste-keep" @click="check(true)">{{ t('outside.keepAnyway') }}</v-btn>
          </div>
        </div>
        <ul v-if="outcome.notes.length" class="outside-list text-body-2 text-medium-emphasis mt-2" data-testid="outside-paste-notes"><li v-for="(i, n) in outcome.notes" :key="n">{{ say(i) }}</li></ul>
      </template>
    </div>
  </div>
</template>

<style scoped>
.outside-box { padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.outside-list { padding-inline-start: 20px; }
.outside-keep-reason { flex: 1 1 260px; min-width: 0; }
</style>
