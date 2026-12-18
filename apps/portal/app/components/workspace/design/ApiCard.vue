<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import { apiBadge, apiLabel, apiSnippet, exampleLang, highlightCode, isApiType, shown, typeParts, type WsApi } from '@yoda/shared'

/**
 * One API element as a card (1.100.0, docs/design/design-api-kinds.md): its kind badge (QUERY, MUTATION, GET,
 * EVENT…), name or path, a one-line purpose, what it is against the existing code (new, changed, reused), its
 * arguments and fields as tables with type names linked to their definitions, and its spec (GraphQL SDL, OpenAPI, proto,
 * AsyncAPI, made by code) and example, collapsed, highlighted and copyable. Model text is drawn as text, never HTML.
 */
const props = defineProps<{
  api: WsApi
  /** Type names to the ids of the elements that define them. */
  types: Map<string, string>
  /** "C-2 Appointment service" for a component id. */
  nameOf: (id: string) => string
  /** The change mark of the version looked at (ws-new / ws-changed). */
  mark: string | null
  pins: number
  canPin: boolean
  /** Open the spec when the card is drawn (the tab's "show code"). */
  codeOpen?: boolean
  /** Briefly marked: a link led here. */
  flash?: boolean
}>()
const emit = defineEmits<{ open: []; pin: []; goto: [id: string] }>()
const { t } = useI18n()

const a = computed(() => props.api)
const badge = computed(() => apiBadge(a.value))
/** The badge's tone: reads blue, writes dark blue, deletes red, events outlined, types grey. */
const tone = computed(() => {
  const b = badge.value
  if (isApiType(a.value)) return 'type'
  if (b === 'GET' || b === 'QUERY') return 'read'
  if (b === 'DELETE') return 'delete'
  if (b === 'EVENT' || b === 'SUBSCRIPTION' || b === 'MESSAGE') return 'event'
  return 'write'
})
const label = computed(() => apiLabel(a.value))
const isEnum = computed(() => a.value.apiKind === 'enum')
const snippet = computed(() => apiSnippet(a.value))
const tokens = computed(() => highlightCode(snippet.value.text, snippet.value.lang))
const exampleTokens = computed(() => (a.value.example.trim() ? highlightCode(a.value.example.trim(), exampleLang(a.value)) : []))
const specName = computed(() => t(`workspace.design.api.spec.${a.value.style}`))
const codeShown = ref(!!props.codeOpen)
const exampleShown = ref(false)
watch(
  () => props.codeOpen,
  (v) => {
    codeShown.value = !!v
  },
)
const parts = (expr: string) => typeParts(expr, props.types)
const copied = ref(false)
async function copy() {
  try {
    await navigator.clipboard.writeText(snippet.value.text)
    copied.value = true
    setTimeout(() => (copied.value = false), 2000)
  } catch {
    // no clipboard (an insecure page): the code is selectable in the open block
    codeShown.value = true
  }
}
const people = computed(() => [
  a.value.component ? { k: a.value.style === 'event' || a.value.style === 'websocket' ? 'producer' : 'component', v: props.nameOf(a.value.component) } : null,
  a.value.consumers.length ? { k: 'consumers', v: a.value.consumers.map(props.nameOf).join(', ') } : null,
])
</script>

<template>
  <article :id="`wd-api-${api.id}`" class="wa" :class="[mark, { 'wa--flash': flash }]" :data-testid="`wd-api-card-${api.id}`">
    <header class="wa__head">
      <span class="wa__badge" :class="`wa__badge--${tone}`" data-testid="wd-api-badge">{{ badge }}</span>
      <code class="wa__name" :title="label">{{ label }}</code>
      <span v-if="api.returns.trim()" class="wa__returns">
        <span class="wa__colon">:</span>
        <code class="wa__type">
          <template v-for="(p, i) in parts(api.returns)" :key="i">
            <button v-if="p.ref" type="button" class="wa__link" :data-testid="`wd-api-type-${p.ref}`" @click="emit('goto', p.ref)">{{ p.text }}</button>
            <template v-else>{{ p.text }}</template>
          </template>
        </code>
      </span>
      <span class="wa__change" :class="`wa__change--${api.change}`" data-testid="wd-api-change">{{ t(`workspace.design.apiChange.${api.change}`) }}</span>
      <span class="wa__spacer" />
      <span v-if="pins" class="wa__pins" :title="t('workspace.design.pin.list', { n: pins })"><v-icon icon="mdi-pin" size="13" aria-hidden="true" />{{ pins }}</span>
      <span class="wa__id">{{ api.id }}</span>
      <v-btn v-if="canPin" icon="mdi-pin-outline" size="x-small" variant="text" :aria-label="t('workspace.design.pin.add', { id: api.id })" :data-testid="`wd-pin-${api.id}`" @click="emit('pin')" />
      <v-btn icon="mdi-pencil-outline" size="x-small" variant="text" :aria-label="t('workspace.design.api.open', { id: api.id })" :data-testid="`wd-api-open-${api.id}`" @click="emit('open')" />
    </header>

    <p v-if="shown(api.title)" class="wa__purpose">{{ shown(api.title) }}</p>
    <div class="wa__meta text-caption">
      <span class="wa__style">{{ t(`workspace.design.api.style.${api.style}`) }}</span>
      <span v-if="api.extends.trim()" class="wa__extends" :title="api.extends"><v-icon icon="mdi-source-fork" size="12" aria-hidden="true" />{{ t('workspace.design.api.extends') }} <code>{{ api.extends }}</code></span>
      <template v-for="x in people" :key="x?.k">
        <span v-if="x">{{ t(`workspace.design.api.${x.k}`) }}: {{ x.v }}</span>
      </template>
      <span v-if="!isApiType(api)">{{ api.stories.length ? t('workspace.design.serves', { ids: api.stories.join(', ') }) : t('workspace.design.servesNone') }}</span>
    </div>
    <p v-if="shown(api.detail)" class="wa__detail text-body-2">{{ shown(api.detail) }}</p>

    <template v-for="list in (['args', 'members'] as const)" :key="list">
      <div v-if="api[list].length" class="wa__table-wrap">
        <table class="wa__table" :data-testid="`wd-api-${list}`">
          <caption>{{ t(list === 'args' ? (api.style === 'rest' ? 'workspace.design.api.params' : 'workspace.design.api.args') : isEnum ? 'workspace.design.api.values' : api.style === 'rest' ? 'workspace.design.api.body' : api.style === 'event' || api.style === 'websocket' ? 'workspace.design.api.payload' : 'workspace.design.api.fields') }}</caption>
          <thead>
            <tr>
              <th>{{ t('workspace.rowCol.name') }}</th>
              <th v-if="!isEnum">{{ t('workspace.rowCol.type') }}</th>
              <th v-if="!isEnum" class="wa__c">{{ t('workspace.rowCol.required') }}</th>
              <th>{{ t('workspace.rowCol.description') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="f in api[list]" :key="`${f.in ?? ''}${f.name}`" :class="`wa__row--${f.mark}`">
              <td class="wa__mono">
                {{ f.name }}<span v-if="f.in" class="wa__in">{{ f.in }}</span><span v-if="api.change === 'changed' && f.mark !== 'existing'" class="wa__mark">{{ t(`workspace.design.mark.${f.mark}`) }}</span>
              </td>
              <td v-if="!isEnum" class="wa__mono">
                <template v-for="(p, i) in parts(f.type)" :key="i">
                  <button v-if="p.ref" type="button" class="wa__link" @click="emit('goto', p.ref)">{{ p.text }}</button>
                  <template v-else>{{ p.text }}</template>
                </template>
              </td>
              <td v-if="!isEnum" class="wa__c">
                <v-icon v-if="f.required" icon="mdi-check" size="14" color="primary" :aria-label="t('workspace.rowCol.required')" />
                <span v-else class="text-medium-emphasis">—</span>
              </td>
              <td class="wa__desc">{{ shown(f.description) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <div v-if="api.statuses.length" class="wa__statuses">
      <span v-for="s in api.statuses" :key="s.code" class="wa__status" :class="{ 'wa__status--err': s.code >= 400 }"><b>{{ s.code }}</b> {{ shown(s.description) }}</span>
    </div>
    <dl v-if="api.request || api.response || api.errors" class="wa__free text-body-2">
      <template v-for="k in (['request', 'response', 'errors'] as const)" :key="k">
        <template v-if="api[k]">
          <dt>{{ t(`workspace.field.${k}`) }}</dt>
          <dd>{{ shown(api[k]) }}</dd>
        </template>
      </template>
    </dl>

    <div class="wa__code">
      <div class="wa__code-bar">
        <button type="button" class="wa__toggle" :aria-expanded="codeShown" :data-testid="`wd-api-code-${api.id}`" @click="codeShown = !codeShown">
          <v-icon :icon="codeShown ? 'mdi-chevron-down' : 'mdi-chevron-right'" size="16" aria-hidden="true" />{{ specName }}
        </button>
        <button v-if="api.example.trim()" type="button" class="wa__toggle" :aria-expanded="exampleShown" @click="exampleShown = !exampleShown">
          <v-icon :icon="exampleShown ? 'mdi-chevron-down' : 'mdi-chevron-right'" size="16" aria-hidden="true" />{{ t('workspace.design.api.example') }}
        </button>
        <span class="wa__spacer" />
        <v-btn size="x-small" variant="text" color="primary" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" :data-testid="`wd-api-copy-${api.id}`" @click="copy">
          {{ copied ? t('workspace.design.api.copied') : t('workspace.design.api.copy', { spec: specName }) }}
        </v-btn>
      </div>
      <pre v-if="codeShown" class="wa__pre" :data-testid="`wd-api-snippet-${api.id}`"><code><span v-for="(tk, i) in tokens" :key="i" :class="`tk tk--${tk.kind}`">{{ tk.text }}</span></code></pre>
      <pre v-if="exampleShown && exampleTokens.length" class="wa__pre wa__pre--example"><code><span v-for="(tk, i) in exampleTokens" :key="i" :class="`tk tk--${tk.kind}`">{{ tk.text }}</span></code></pre>
    </div>
  </article>
</template>

<style scoped>
.wa { border: 1px solid rgba(26, 36, 51, 0.1); border-radius: 10px; padding: 12px 14px; background: rgb(var(--v-theme-surface)); min-width: 0; transition: box-shadow 0.3s, border-color 0.3s; }
.wa + .wa { margin-top: 10px; }
.wa.ws-new { border-left: 3px solid #2F8A4F; }
.wa.ws-changed { border-left: 3px dashed #B07800; }
.wa--flash { border-color: #1F5FBF; box-shadow: 0 0 0 3px rgba(31, 95, 191, 0.18); }
.wa__head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.wa__badge { font: 600 11px/1 'IBM Plex Mono', ui-monospace, monospace; letter-spacing: 0.04em; padding: 4px 7px; border-radius: 5px; flex: none; }
.wa__badge--read { background: #E8F0FB; color: #1F5FBF; }
.wa__badge--write { background: #1A3A6B; color: #fff; }
.wa__badge--delete { background: #FBEAEA; color: #9B2C2C; }
.wa__badge--event { background: #fff; color: #1A3A6B; box-shadow: inset 0 0 0 1.5px #1A3A6B; }
.wa__badge--type { background: #EEF1F5; color: #3D4A5C; }
.wa__name { font: 600 13.5px/1.4 'IBM Plex Mono', ui-monospace, monospace; color: #1A2433; min-width: 0; overflow-wrap: anywhere; }
.wa__returns { display: inline-flex; align-items: baseline; gap: 4px; min-width: 0; }
.wa__colon { color: rgba(26, 36, 51, 0.72); }
.wa__type { font: 12.5px/1.4 'IBM Plex Mono', ui-monospace, monospace; color: #3D4A5C; overflow-wrap: anywhere; }
.wa__link { font: inherit; color: #1F5FBF; background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; text-decoration-color: rgba(31, 95, 191, 0.35); text-underline-offset: 2px; }
.wa__link:hover, .wa__link:focus-visible { text-decoration-color: currentColor; }
.wa__change { font-size: 11px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.wa__change--new { background: #E5F3EA; color: #1D6B3A; }
.wa__change--changed { background: #FCF0D7; color: #7A5300; }
.wa__change--reused { background: #EEF1F5; color: #3D4A5C; }
.wa__spacer { flex: 1; }
.wa__id { font: 12px ui-monospace, monospace; color: rgba(26, 36, 51, 0.72); }
.wa__pins { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; color: #7A5300; }
.wa__purpose { margin: 6px 0 2px; font-size: 14px; color: #1A2433; }
.wa__meta { display: flex; flex-wrap: wrap; gap: 4px 14px; color: rgba(26, 36, 51, 0.72); min-width: 0; }
.wa__style { font-weight: 600; color: #1A3A6B; }
.wa__extends { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; }
.wa__extends code { font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; min-width: 0; }
.wa__detail { margin: 6px 0 0; color: rgba(26, 36, 51, 0.8); white-space: pre-line; overflow-wrap: anywhere; }
.wa__table-wrap { overflow-x: auto; margin-top: 10px; }
.wa__table { width: 100%; border-collapse: collapse; font-size: 13px; }
.wa__table th:first-child { width: 30%; }
.wa__table th:nth-child(2):not(:last-child) { width: 26%; }
.wa__table caption { text-align: left; font-size: 12px; font-weight: 600; color: rgba(26, 36, 51, 0.7); padding-bottom: 4px; }
.wa__table th { text-align: left; font-weight: 600; font-size: 12px; color: rgba(26, 36, 51, 0.72); background: #F5F7FA; padding: 5px 8px; white-space: nowrap; }
.wa__table td { padding: 5px 8px; border-bottom: 1px solid rgba(26, 36, 51, 0.07); vertical-align: top; }
.wa__c { text-align: center !important; width: 64px; }
.wa__mono { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 12.5px; white-space: nowrap; }
.wa__desc { color: rgba(26, 36, 51, 0.78); overflow-wrap: anywhere; min-width: 160px; }
.wa__in { margin-left: 6px; font-size: 10.5px; padding: 0 5px; border-radius: 4px; background: #EEF1F5; color: #3D4A5C; }
.wa__mark { margin-left: 6px; font-family: inherit; font-size: 10.5px; padding: 0 6px; border-radius: 999px; background: #E5F3EA; color: #1D6B3A; }
.wa__row--changed .wa__mark { background: #FCF0D7; color: #7A5300; }
.wa__row--removed td { text-decoration: line-through; color: rgba(26, 36, 51, 0.72); }
.wa__statuses { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.wa__status { font-size: 12px; padding: 2px 8px; border-radius: 6px; background: #E8F0FB; color: #1A3A6B; }
.wa__status--err { background: #F3F4F6; color: #3D4A5C; }
.wa__free { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 12px; margin: 10px 0 0; }
.wa__free dt { color: rgba(26, 36, 51, 0.72); }
.wa__free dd { margin: 0; overflow-wrap: anywhere; }
.wa__code { margin-top: 10px; border-top: 1px solid rgba(26, 36, 51, 0.07); padding-top: 6px; }
.wa__code-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.wa__toggle { display: inline-flex; align-items: center; gap: 2px; font-size: 12.5px; font-weight: 500; color: #1A3A6B; background: none; border: 0; padding: 2px 0; cursor: pointer; }
.wa__pre { margin: 6px 0 0; padding: 10px 12px; background: #0F1E33; color: #DCE6F2; border-radius: 8px; overflow-x: auto; font: 12.5px/1.55 'IBM Plex Mono', ui-monospace, monospace; max-width: 100%; }
.wa__pre--example { background: #F5F7FA; color: #1A2433; border: 1px solid rgba(26, 36, 51, 0.08); }
.tk--kw { color: #8FB8F5; font-weight: 600; }
.tk--type { color: #F2D493; }
.tk--str { color: #A8D8B9; }
.tk--com { color: #7F93AD; font-style: italic; }
.tk--num { color: #F0B38A; }
.tk--key { color: #8FB8F5; }
.tk--punct { color: #A9B8CC; }
.wa__pre--example .tk--kw, .wa__pre--example .tk--key { color: #1F5FBF; }
.wa__pre--example .tk--type { color: #7A5300; }
.wa__pre--example .tk--str { color: #1D6B3A; }
.wa__pre--example .tk--com { color: #5B6B82; }
.wa__pre--example .tk--num { color: #9B4A13; }
.wa__pre--example .tk--punct { color: #5B6B82; }
</style>
