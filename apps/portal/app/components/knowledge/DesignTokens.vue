<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import { splitDesignDoc, type DesignSource, type Repo } from '@yoda/shared'
import { correctDesign, paintable, tokenSections, type TokenRow } from '~/utils/designTokens'
import { saveText } from '~/utils/knowledgeReview'
import { sourceHref } from '~/utils/knowledgeView'

/**
 * The typed values of the project's design document (1.118.0): every value with its source file and whether it is a
 * guess, per user interface. A person corrects values in place; `save` carries the whole document with the corrections.
 */
const props = defineProps<{ body: string; repos: Repo[]; projectId: string; canEdit?: boolean; busy?: boolean; saveLabel: string }>()
const emit = defineEmits<{ save: [body: string] }>()
const { t } = useI18n()

const doc = computed(() => splitDesignDoc(props.body))
const apps = computed(() => (doc.value.design?.apps ?? []).map((app, i) => ({ app, i, sections: tokenSections(app, i) })))
const editing = ref(false)
const edits = ref<Record<string, string>>({})
const primary = ref<number | null>(null)
const error = ref('')
const key = (r: TokenRow) => JSON.stringify(r.path)
const valueOf = (r: TokenRow) => edits.value[key(r)] ?? r.value
const primaryNow = computed(() => {
  const i = apps.value.findIndex(a => a.app.primary)
  return i < 0 ? null : i
})
function start() {
  edits.value = {}
  primary.value = primaryNow.value
  error.value = ''
  editing.value = true
}
watch(() => props.body, () => (editing.value = false))
function save() {
  const rows = apps.value.flatMap(a => a.sections.flatMap(s => s.rows))
  const r = correctDesign(props.body, rows, edits.value, primary.value)
  if ('error' in r) error.value = t('knowledge.design.invalid', { detail: r.error })
  else emit('save', r.markdown)
}
const href = (s: DesignSource) => sourceHref({ repo: s.repo, path: s.path }, props.repos, props.projectId)
</script>

<template>
  <section class="dt" data-testid="design-tokens">
    <div class="dt__head">
      <h2>{{ t('knowledge.design.values') }}</h2>
      <div class="dt__actions">
        <template v-if="editing">
          <v-btn variant="text" :disabled="busy" data-testid="design-cancel" @click="editing = false">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" data-testid="design-save" @click="save">{{ saveLabel }}</v-btn>
        </template>
        <template v-else>
          <v-btn v-if="canEdit && doc.design" variant="outlined" prepend-icon="mdi-pencil-outline" data-testid="design-correct" @click="start">{{ t('knowledge.design.correct') }}</v-btn>
          <v-btn variant="outlined" prepend-icon="mdi-download" data-testid="design-download" @click="saveText('DESIGN.md', body)">DESIGN.md</v-btn>
        </template>
      </div>
    </div>
    <p class="dt__hint">{{ t('knowledge.design.hint') }}</p>
    <v-alert v-if="!doc.design" type="warning" variant="tonal" density="compact" data-testid="design-broken">{{ t('knowledge.design.invalid', { detail: doc.error }) }}</v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="design-error">{{ error }}</v-alert>

    <v-radio-group v-if="editing && apps.length > 1" v-model="primary" :label="t('knowledge.design.primaryPick')" density="compact" hide-details class="mb-3" data-testid="design-primary">
      <v-radio v-for="a in apps" :key="a.i" :label="`${a.app.name} · ${a.app.repo}`" :value="a.i" />
    </v-radio-group>

    <div v-for="{ app, i, sections } in apps" :key="i" class="dt__app" data-testid="design-app">
      <div class="dt__app-head">
        <h3>{{ app.name }}</h3>
        <v-chip v-if="app.primary && apps.length > 1" size="x-small" color="primary" variant="tonal">{{ t('knowledge.design.primary') }}</v-chip>
        <span class="dt__meta">{{ app.repo }}<template v-if="app.library"> · {{ app.library.name }} {{ app.library.version }}</template> · {{ app.modes.map(m => t(`knowledge.design.mode.${m}`)).join(', ') }}</span>
      </div>
      <details v-for="s in sections" :key="s.key" class="dt__section" :open="editing || s.key === 'colors'" :data-section="s.key">
        <summary>{{ t(`knowledge.design.section.${s.key}`) }} <span class="count-pill ml-1">{{ s.rows.length }}</span></summary>
        <ul class="dt__rows">
          <li v-for="r in s.rows" :key="key(r)" class="dt__row" data-testid="design-row">
            <span class="dt__label">{{ r.label }}</span>
            <span class="dt__value">
              <span v-if="r.kind === 'color'" class="dt__swatch" :class="{ 'dt__swatch--none': !paintable(valueOf(r)) }" :style="paintable(valueOf(r)) ? { backgroundColor: valueOf(r) } : undefined" aria-hidden="true" />
              <v-checkbox v-if="editing && r.kind === 'bool'" :model-value="valueOf(r) === 'true'" :aria-label="r.label" density="compact" hide-details @update:model-value="(v: boolean | null) => (edits[key(r)] = String(!!v))" />
              <v-textarea v-else-if="editing && r.kind === 'list'" :model-value="valueOf(r)" :aria-label="r.label" rows="3" auto-grow hide-details @update:model-value="(v: string) => (edits[key(r)] = v)" />
              <v-text-field v-else-if="editing" :model-value="valueOf(r)" :aria-label="r.label" hide-details @update:model-value="(v: string) => (edits[key(r)] = v)" />
              <code v-else>{{ r.kind === 'list' ? r.value.split('\n').join(', ') : r.value }}</code>
            </span>
            <span class="dt__source">
              <v-chip v-if="r.guess" size="x-small" color="warning" variant="tonal" data-testid="design-guess">{{ t('knowledge.design.guess') }}</v-chip>
              <a v-if="href(r.source)" :href="href(r.source)!" target="_blank" rel="noopener noreferrer">{{ r.source.path }}<template v-if="r.source.line">:{{ r.source.line }}</template></a>
              <span v-else>{{ r.source.path }}<template v-if="r.source.line">:{{ r.source.line }}</template></span>
            </span>
          </li>
        </ul>
      </details>
    </div>
  </section>
</template>

<style scoped>
.dt { margin-bottom: 24px; padding: 14px 16px 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; container-type: inline-size; }
.dt__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dt__head h2 { margin: 0; font-size: 1rem; font-weight: 600; }
.dt__actions { display: flex; flex-wrap: wrap; gap: 8px; }
.dt__hint, .dt__meta { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); overflow-wrap: anywhere; }
.dt__hint { margin: 4px 0 12px; }
.dt__app + .dt__app { margin-top: 16px; padding-top: 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.dt__app-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-bottom: 4px; }
.dt__app-head h3 { margin: 0; font-size: .9375rem; font-weight: 600; }
.dt__section summary { cursor: pointer; padding: 6px 0; font-size: .875rem; font-weight: 500; }
.dt__rows { list-style: none; margin: 0 0 8px; padding: 0; font-size: .8125rem; }
.dt__row { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px 12px; padding: 6px 0; border-top: 1px solid rgba(var(--v-border-color), .08); }
.dt__label { font-weight: 500; overflow-wrap: anywhere; }
.dt__value { display: flex; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.dt__swatch { flex: none; width: 18px; height: 18px; border-radius: 4px; border: 1px solid rgba(var(--v-theme-on-surface), .2); }
.dt__swatch--none { border-style: dashed; }
.dt__source { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; overflow-wrap: anywhere; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.dt__source a { color: rgb(var(--v-theme-primary)); text-decoration: none; }
.dt__source a:hover { text-decoration: underline; }
@container (min-width: 640px) {
  .dt__row { grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1.2fr); align-items: center; }
}
</style>
