<script setup lang="ts">
import { ref, useApi, useI18n } from '#imports'
import { toolIcon, toolName, type SessionRow } from '~/utils/runSession'

/**
 * The rows of a run's session (presentational): the agent's words, tool calls (collapsed: name and argument
 * summary; open: the result excerpt), errors, progress notes and the final result. `live` marks the last open
 * tool call as running.
 */
const props = defineProps<{ rows: SessionRow[]; live?: boolean; runId?: string }>()
const { t } = useI18n()
const api = useApi()
/**
 * 1.84.0: the agent works in the working language; a person may read any of its steps in the team language
 * (translated on demand and cached, the original still shown).
 */
const translated = ref<Record<string, string | null>>({})
const translating = ref<Record<string, boolean>>({})
const translatable = (r: SessionRow) => !!props.runId && (r.type === 'text' || r.type === 'result' || r.type === 'error') && r.key.startsWith('s')
async function translate(r: SessionRow) {
  if (!props.runId || translating.value[r.key]) return
  if (r.key in translated.value) {
    const { [r.key]: _gone, ...rest } = translated.value
    translated.value = rest
    return
  }
  translating.value = { ...translating.value, [r.key]: true }
  try {
    const out = await api<{ text: string; translated: boolean }>(`/runs/${props.runId}/session/translate`, { method: 'POST', body: { seq: Number(r.key.slice(1)) } })
    translated.value = { ...translated.value, [r.key]: out.translated ? out.text : null }
  } catch {
    translated.value = { ...translated.value, [r.key]: null }
  } finally {
    translating.value = { ...translating.value, [r.key]: false }
  }
}
const open = ref<Record<string, boolean>>({})
const toggle = (key: string) => { open.value = { ...open.value, [key]: !open.value[key] } }
const time = (at: string) => {
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Bangkok' })
}
</script>

<template>
  <ol class="session-steps" data-testid="session-steps">
    <li v-for="r in rows" :key="r.key" class="session-step" :class="`session-step--${r.type}`" :data-kind="r.type">
      <span class="session-step__time tabular-nums" aria-hidden="true">{{ time(r.at) }}</span>
      <div class="session-step__body">
        <template v-if="r.type === 'tool'">
          <button
            type="button"
            class="session-tool"
            :aria-expanded="!!open[r.key]"
            :disabled="!r.output"
            data-testid="session-tool"
            @click="toggle(r.key)"
          >
            <v-icon :icon="toolIcon(r.tool)" size="16" class="session-tool__icon" aria-hidden="true" />
            <span class="session-tool__name">{{ toolName(r.tool) }}</span>
            <code v-if="r.args" class="session-tool__args">{{ r.args }}</code>
            <span class="session-tool__state">
              <v-progress-circular v-if="!r.done && live" indeterminate size="12" width="2" color="primary" :aria-label="t('runners.session.toolRunning')" />
              <v-icon v-else-if="r.done && r.ok === false" icon="mdi-alert-circle-outline" size="16" color="error" :aria-label="t('runners.session.toolFailed')" data-testid="session-tool-failed" />
              <v-icon v-else-if="r.done" icon="mdi-check" size="16" class="text-medium-emphasis" :aria-label="t('runners.session.toolOk')" />
              <v-icon v-if="r.output" :icon="open[r.key] ? 'mdi-chevron-up' : 'mdi-chevron-down'" size="16" class="text-medium-emphasis" aria-hidden="true" />
            </span>
          </button>
          <pre v-if="open[r.key] && r.output" class="session-tool__output" data-testid="session-tool-output">{{ r.output }}</pre>
        </template>
        <p v-else-if="r.type === 'text'" class="session-text">{{ r.text }}</p>
        <div v-else-if="r.type === 'progress'" class="session-badge session-badge--progress">
          <v-icon icon="mdi-flag-outline" size="14" aria-hidden="true" />
          <span><strong>{{ t('runners.session.progress') }}</strong> {{ r.text }}</span>
        </div>
        <div v-else-if="r.type === 'error'" class="session-badge session-badge--error" role="status">
          <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" />
          <span><strong>{{ t('runners.session.error') }}</strong> {{ r.text }}</span>
        </div>
        <div v-else-if="r.type === 'result'" class="session-badge" :class="r.ok ? 'session-badge--result' : 'session-badge--error'">
          <v-icon :icon="r.ok ? 'mdi-flag-checkered' : 'mdi-alert-outline'" size="14" aria-hidden="true" />
          <div><strong>{{ t('runners.session.result') }}</strong><p class="session-text mb-0">{{ r.text }}</p></div>
        </div>
        <p v-else class="session-note text-medium-emphasis">
          {{ r.text.startsWith('session_full:') ? t('runners.session.full') : r.text }}
        </p>
        <template v-if="translatable(r)">
          <p v-if="translated[r.key]" class="session-text session-translation" data-testid="session-translation">{{ translated[r.key] }}</p>
          <button
            type="button"
            class="session-translate text-caption"
            :aria-pressed="r.key in translated"
            :disabled="translating[r.key]"
            data-testid="session-translate"
            @click="translate(r)"
          >
            <v-icon icon="mdi-translate" size="12" aria-hidden="true" />
            {{ translating[r.key] ? t('runners.session.translating') : r.key in translated ? (translated[r.key] ? t('runners.session.hideTranslation') : t('runners.session.noTranslation')) : t('runners.session.translate') }}
          </button>
        </template>
      </div>
    </li>
  </ol>
</template>

<style scoped>
.session-translation { margin-top: 4px; padding-left: 8px; border-left: 2px solid rgba(var(--v-theme-primary), 0.4); }
.session-translate { display: inline-flex; align-items: center; gap: 4px; margin-top: 2px; padding: 0; border: 0; background: none; color: rgba(var(--v-theme-on-surface), 0.6); cursor: pointer; }
.session-translate:hover, .session-translate:focus-visible { color: rgb(var(--v-theme-primary)); }
.session-steps { list-style: none; margin: 0; padding: 0; }
.session-step {
  display: grid;
  grid-template-columns: 4.5rem minmax(0, 1fr);
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.06);
}
.session-step__time { font-size: 0.75rem; color: rgba(var(--v-theme-on-surface), 0.5); padding-top: 3px; }
.session-step__body { min-width: 0; }
.session-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.875rem; line-height: 1.5; }
.session-tool {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 32px;
  padding: 4px 8px;
  border: 1px solid rgba(var(--v-border-color), 0.12);
  border-radius: 6px;
  background: rgba(var(--v-theme-primary), 0.03);
  color: inherit;
  font: inherit;
  font-size: 0.8125rem;
  text-align: left;
  cursor: pointer;
}
.session-tool:disabled { cursor: default; }
.session-tool:not(:disabled):hover { background: rgba(var(--v-theme-primary), 0.07); }
.session-tool:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.session-tool__icon { color: rgb(var(--v-theme-primary)); flex: none; }
.session-tool__name { font-weight: 600; flex: none; }
.session-tool__args {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: none;
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-size: 0.75rem;
}
.session-tool__state { display: inline-flex; align-items: center; gap: 2px; flex: none; margin-left: auto; }
.session-tool__output {
  margin: 4px 0 0;
  padding: 8px;
  max-height: 240px;
  overflow: auto;
  border-radius: 6px;
  background: rgba(var(--v-theme-on-surface), 0.04);
  font-size: 0.75rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.session-badge {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}
.session-badge strong { margin-right: 4px; }
.session-badge--progress { background: rgba(var(--v-theme-info), 0.08); }
.session-badge--result { background: rgba(var(--v-theme-success), 0.08); }
.session-badge--error { background: rgba(var(--v-theme-error), 0.08); }
.session-note { margin: 0; font-size: 0.8125rem; font-style: italic; }
@media (max-width: 599px) {
  .session-step { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
