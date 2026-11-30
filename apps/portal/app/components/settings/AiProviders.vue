<script setup lang="ts">
import { AI_EMBEDDING_DIMENSIONS, AI_PRESETS, ANTHROPIC_PRESET, type AiPresetId, type AiProviderSlot, type AiRole, type MasterKeyView, type SettingView, type SettingsTestResult } from '@yoda/shared'
import { computed, reactive, ref, useI18n } from '#imports'
import {
  AI_CARD_KEYS,
  ANTHROPIC_KEY,
  PRESET_ORDER,
  ROLES,
  ROLE_KEYS,
  SLOT_KEYS,
  baseUrlForPreset,
  listedIds,
  modelAfterProviderChange,
  modelOptions,
  roleParts,
  roleProviders,
  roleValue,
  showBaseUrl,
  slotState,
  type CompatSlot,
} from '~/utils/aiProviders'
import { fieldRules, secretBlocked, type FormValue, type SecretDraft, type SectionDraft } from '~/utils/settings'
import EnvLockChip from './EnvLockChip.vue'
import ProviderMark from './ProviderMark.vue'
import SecretField from './SecretField.vue'
import SettingField from './SettingField.vue'
import TestResult from './TestResult.vue'

/**
 * The AI providers card body (System settings > AI and the setup wizard): one card per provider slot with a preset
 * picker, then the model of each role as a provider and a model picked from the preset's suggestions (and what the
 * last connection test listed). It only edits the draft CategorySection owns: saving, re-auth, locks and the
 * write-only secrets work as for every other category.
 */
type TestOutcome = { result?: SettingsTestResult; error?: string; draft: boolean }
const props = defineProps<{
  views: SettingView[]
  draft: SectionDraft
  errorOf: (key: string) => string | null
  notes: Record<string, string>
  keyStatus?: MasterKeyView['status'] | null
  /** Runs the in-depth test of one provider on the unsaved form. */
  testProvider?: (provider: AiProviderSlot) => Promise<TestOutcome>
  /** Queues a re-embed of the knowledge base (admin pages only); resolves to the number of entries. */
  reembed?: () => Promise<number>
}>()
const emit = defineEmits<{ value: [key: string, value: FormValue]; secret: [key: string, value: SecretDraft] }>()
const { t } = useI18n()

const view = (key: string) => props.views.find(v => v.key === key) ?? null
const val = (key: string) => {
  const v = props.draft.values[key]
  return typeof v === 'string' ? v : ''
}
const editable = (key: string) => {
  const v = view(key)
  return !!v && fieldRules(v).editable
}
const lockOf = (key: string) => {
  const v = view(key)
  return v ? fieldRules(v).lock : null
}

const SLOTS: AiProviderSlot[] = ['anthropic', 'openai', 'custom']
const states = computed(() => Object.fromEntries(SLOTS.map(s => [s, slotState(props.views, props.draft, s)])) as Record<AiProviderSlot, ReturnType<typeof slotState>>)
const roles = computed(() => Object.fromEntries(ROLES.map(r => [r, roleParts(props.draft.values[ROLE_KEYS[r]])])) as Record<AiRole, ReturnType<typeof roleParts>>)
const usedBy = (slot: AiProviderSlot) => ROLES.filter(r => roles.value[r].provider === slot)

const presetName = (p: AiPresetId) => t(`settings.aiProviders.preset.${p}`)
const slotName = (slot: AiProviderSlot) => {
  if (slot === 'anthropic') return 'Anthropic'
  if (states.value[slot].empty) return t(`settings.aiProviders.slot.${slot}`)
  const p = states.value[slot].preset!
  return `${presetName(p)} (${t(`settings.aiProviders.slotShort.${slot}`)})`
}
const presetItems = computed(() => PRESET_ORDER.map(id => ({ value: id, title: presetName(id), selfHosted: AI_PRESETS[id].selfHosted })))

function pickPreset(slot: CompatSlot, preset: AiPresetId | null) {
  if (!preset) return
  const k = SLOT_KEYS[slot]
  emit('value', k.preset, preset)
  if (editable(k.baseUrl)) {
    const next = baseUrlForPreset(slot, preset, val(k.baseUrl))
    if (next !== val(k.baseUrl)) emit('value', k.baseUrl, next)
  }
}

// What each provider's last connection test listed, for the model pickers.
const listed = reactive<Record<AiProviderSlot, string[]>>({ anthropic: [], openai: [], custom: [] })
const testing = ref<AiProviderSlot | ''>('')
const outcomes = reactive<Partial<Record<AiProviderSlot, TestOutcome>>>({})
async function runTest(slot: AiProviderSlot) {
  if (!props.testProvider) return
  testing.value = slot
  delete outcomes[slot]
  try {
    const o = await props.testProvider(slot)
    outcomes[slot] = o
    const models = o.result?.checks.find(c => c.id === 'models')
    if (models?.ok) listed[slot] = listedIds(models.detail)
  } finally {
    testing.value = ''
  }
}

function pickRoleProvider(role: AiRole, provider: AiProviderSlot | 'off' | null) {
  if (provider === 'off' || !provider) {
    emit('value', ROLE_KEYS[role], '')
    return
  }
  const model = modelAfterProviderChange(provider, states.value[provider].preset, role, roles.value[role].model, listed[provider])
  emit('value', ROLE_KEYS[role], roleValue(provider, model))
}
function pickRoleModel(role: AiRole, model: string | null) {
  const provider = roles.value[role].provider
  if (!provider) return
  emit('value', ROLE_KEYS[role], roleValue(provider, model ?? ''))
}
const roleProviderItems = (role: AiRole): { value: string; title: string }[] => [
  ...roleProviders(role).map(s => ({
    value: s,
    title: states.value[s].configured ? slotName(s) : t('settings.aiProviders.notConfiguredOption', { name: slotName(s) }),
  })),
  ...(role === 'embed' ? [{ value: 'off', title: t('settings.aiProviders.embedOff') }] : []),
]
const roleModels = (role: AiRole) => {
  const p = roles.value[role].provider
  return p ? modelOptions(p, states.value[p].preset, role, listed[p]) : []
}

const extraViews = computed(() => props.views.filter(v => !AI_CARD_KEYS.has(v.key)))
const keyUrl = (slot: AiProviderSlot) => (slot === 'anthropic' ? ANTHROPIC_PRESET.keyUrl : AI_PRESETS[states.value[slot].preset!].keyUrl)
const docsUrl = (slot: AiProviderSlot) => (slot === 'anthropic' ? ANTHROPIC_PRESET.docsUrl : AI_PRESETS[states.value[slot].preset!].docsUrl)

const reembedding = ref(false)
const reembedMsg = ref('')
async function startReembed() {
  if (!props.reembed) return
  reembedding.value = true
  reembedMsg.value = ''
  try {
    const n = await props.reembed()
    reembedMsg.value = t('settings.aiProviders.reembedDone', { n })
  } catch {
    reembedMsg.value = ''
  } finally {
    reembedding.value = false
  }
}
const savedEmbed = computed(() => !!view(ROLE_KEYS.embed)?.value)
</script>

<template>
  <div class="ai-providers" data-testid="ai-providers">
    <p class="setting-meta mt-0 mb-4">{{ t('settings.aiProviders.intro') }}</p>

    <h3 class="ai-heading">
      {{ t('settings.aiProviders.providersTitle') }}
      <span v-if="t('settings.aiProviders.providersTitleEn')" class="ai-heading__en">{{ t('settings.aiProviders.providersTitleEn') }}</span>
    </h3>
    <div class="ai-slots">
      <section
        v-for="slot in SLOTS"
        :key="slot"
        class="ai-slot"
        :class="{ 'ai-slot--ready': states[slot].configured }"
        :data-slot="slot"
        :data-ready="states[slot].configured"
        :data-testid="`ai-slot-${slot}`"
      >
        <header class="ai-slot__head">
          <ProviderMark :preset="slot === 'anthropic' ? 'anthropic' : states[slot].empty ? 'other' : states[slot].preset!" />
          <div class="ai-slot__title">
            <div class="text-body-1 font-weight-medium">{{ t(`settings.aiProviders.slot.${slot}`) }}</div>
            <div class="text-caption text-medium-emphasis">
              {{ usedBy(slot).length ? t('settings.aiProviders.inUse', { roles: usedBy(slot).map(r => t(`settings.aiProviders.role.${r}`)).join(', ') }) : t('settings.aiProviders.unused') }}
            </div>
          </div>
          <span class="ai-chip" :class="states[slot].configured ? 'ai-chip--ok' : 'ai-chip--off'" :data-testid="`ai-slot-state-${slot}`">
            <v-icon :icon="states[slot].configured ? 'mdi-check-circle-outline' : 'mdi-circle-outline'" size="14" aria-hidden="true" />
            {{ states[slot].configured ? t('settings.aiProviders.ready') : t('settings.aiProviders.notReady') }}
          </span>
        </header>

        <div class="ai-slot__body">
          <!-- OpenAI-compatible slots: the preset picker, its note, and the base URL when it has none fixed. -->
          <template v-if="slot !== 'anthropic'">
            <div class="setting-field">
              <label :for="`ai-preset-${slot}`" class="setting-label">{{ t('settings.aiProviders.presetLabel') }}</label>
              <div class="d-flex align-center ga-2">
                <v-select
                  :id="`ai-preset-${slot}`"
                  :model-value="states[slot].empty ? null : states[slot].preset"
                  :items="presetItems"
                  :placeholder="t('settings.aiProviders.addProvider')"
                  :disabled="!editable(SLOT_KEYS[slot].preset)"
                  hide-details
                  :data-testid="`ai-preset-${slot}`"
                  @update:model-value="(p: AiPresetId | null) => pickPreset(slot as CompatSlot, p)"
                >
                  <template #item="{ props: itemProps, item }">
                    <v-list-item v-bind="itemProps" :data-preset="item.value">
                      <template #prepend><ProviderMark :preset="item.value" small class="mr-3" /></template>
                      <template v-if="item.raw.selfHosted" #append>
                        <span class="ai-chip ai-chip--local"><v-icon icon="mdi-shield-home-outline" size="14" aria-hidden="true" />{{ t('settings.aiProviders.selfHostedShort') }}</span>
                      </template>
                    </v-list-item>
                  </template>
                </v-select>
                <EnvLockChip v-if="lockOf(SLOT_KEYS[slot].preset)" :reason="lockOf(SLOT_KEYS[slot].preset)!.reason" :env-name="lockOf(SLOT_KEYS[slot].preset)!.envName" :how-key="lockOf(SLOT_KEYS[slot].preset)!.howKey" />
              </div>
              <p v-if="states[slot].empty" class="setting-meta mb-0">{{ t('settings.aiProviders.addProviderHint') }}</p>
              <p v-else class="setting-meta mb-0">{{ t(`settings.aiProviders.presetHint.${states[slot].preset}`) }}</p>
            </div>
            <div
              v-if="!states[slot].empty"
              class="ai-privacy"
              :class="states[slot].selfHosted ? 'ai-privacy--local' : 'ai-privacy--cloud'"
              :data-testid="`ai-privacy-${slot}`"
            >
              <v-icon :icon="states[slot].selfHosted ? 'mdi-shield-home-outline' : 'mdi-cloud-arrow-up-outline'" size="18" aria-hidden="true" />
              <span>
                {{ states[slot].selfHosted ? t('settings.aiProviders.selfHosted') : t('settings.aiProviders.cloud') }}
                <span v-if="states[slot].selfHosted" class="d-block text-caption">{{ t('settings.aiProviders.free') }}</span>
              </span>
            </div>
            <SettingField
              v-if="!states[slot].empty && view(SLOT_KEYS[slot].baseUrl) && showBaseUrl(states[slot].preset!, val(SLOT_KEYS[slot].baseUrl), !!lockOf(SLOT_KEYS[slot].baseUrl))"
              :view="view(SLOT_KEYS[slot].baseUrl)!"
              :model-value="draft.values[SLOT_KEYS[slot].baseUrl] ?? ''"
              :error="errorOf(SLOT_KEYS[slot].baseUrl)"
              :note="notes[SLOT_KEYS[slot].baseUrl]"
              :hint="t('settings.aiProviders.baseUrlHelp', { example: AI_PRESETS[states[slot].preset!].urlExample })"
              :placeholder="AI_PRESETS[states[slot].preset!].urlExample"
              @update:model-value="(v: FormValue) => emit('value', SLOT_KEYS[slot as CompatSlot].baseUrl, v)"
            />
          </template>

          <template v-for="key in states[slot].empty ? [] : [slot === 'anthropic' ? ANTHROPIC_KEY : SLOT_KEYS[slot as CompatSlot].key]" :key="key">
            <p v-if="states[slot].keyNeed === 'none' && !view(key)?.secretState?.set" class="setting-meta mb-0" :data-testid="`ai-nokey-${slot}`">
              <v-icon icon="mdi-key-remove" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.keyNone') }}
            </p>
            <SecretField
              v-else-if="view(key)"
              :view="view(key)!"
              :model-value="draft.secrets[key] ?? { mode: 'keep', value: '' }"
              :error="errorOf(key)"
              :key-blocked="secretBlocked(view(key)!, keyStatus)"
              @update:model-value="(s: SecretDraft) => emit('secret', key, s)"
            />
          </template>
          <p v-if="!states[slot].empty && states[slot].keyNeed === 'optional'" class="setting-meta mt-n2 mb-0">{{ t('settings.aiProviders.apiKey') }}: {{ t('settings.aiProviders.keyOptional') }}</p>
          <p v-if="slot === 'anthropic'" class="setting-meta mb-0" data-testid="ai-anthropic-no-embed">
            <v-icon icon="mdi-information-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.noEmbeddings') }}
          </p>

          <div v-if="!states[slot].empty" class="ai-slot__links text-caption">
            <a v-if="keyUrl(slot)" :href="keyUrl(slot)" target="_blank" rel="noopener noreferrer" class="text-primary">{{ t('settings.aiProviders.getKey') }} <v-icon icon="mdi-open-in-new" size="12" aria-hidden="true" /></a>
            <a :href="docsUrl(slot)" target="_blank" rel="noopener noreferrer" class="text-primary">{{ t('settings.aiProviders.docs') }} <v-icon icon="mdi-open-in-new" size="12" aria-hidden="true" /></a>
          </div>

          <div v-if="testProvider && !states[slot].empty" class="ai-slot__test">
            <v-btn
              variant="tonal"
              color="primary"
              size="small"
              prepend-icon="mdi-connection"
              :loading="testing === slot"
              :disabled="!!testing"
              :data-testid="`ai-test-${slot}`"
              @click="runTest(slot)"
            >{{ t('settings.aiProviders.test') }}</v-btn>
            <span class="text-caption text-medium-emphasis">{{ t('settings.aiProviders.testHint') }}</span>
          </div>
          <TestResult v-if="outcomes[slot]?.result" :result="outcomes[slot]!.result!" :draft="outcomes[slot]!.draft" class="mt-2" :data-testid="`ai-test-result-${slot}`" />
          <p v-if="listed[slot].length" class="setting-meta mb-0">{{ t('settings.aiProviders.listed', { n: listed[slot].length }) }}</p>
          <v-alert v-if="outcomes[slot]?.error" type="error" variant="tonal" density="compact" class="mt-2">{{ outcomes[slot]!.error }}</v-alert>
        </div>
      </section>
    </div>

    <h3 class="ai-heading mt-6">
      {{ t('settings.aiProviders.rolesTitle') }}
      <span v-if="t('settings.aiProviders.rolesTitleEn')" class="ai-heading__en">{{ t('settings.aiProviders.rolesTitleEn') }}</span>
    </h3>
    <div class="ai-roles">
      <div v-for="role in ROLES" :key="role" class="ai-role" :data-role="role" :data-testid="`ai-role-${role}`">
        <div class="ai-role__name">
          <div class="text-body-2 font-weight-medium d-flex align-center ga-2">
            {{ t(`settings.aiProviders.role.${role}`) }}
            <EnvLockChip v-if="lockOf(ROLE_KEYS[role])" :reason="lockOf(ROLE_KEYS[role])!.reason" :env-name="lockOf(ROLE_KEYS[role])!.envName" :how-key="lockOf(ROLE_KEYS[role])!.howKey" />
          </div>
          <div class="text-caption text-medium-emphasis">{{ t(`settings.aiProviders.roleHelp.${role}`, { dims: AI_EMBEDDING_DIMENSIONS }) }}</div>
        </div>
        <v-select
          :model-value="roles[role].provider ?? (role === 'embed' ? 'off' : null)"
          :items="roleProviderItems(role)"
          :label="t('settings.aiProviders.provider')"
          :disabled="!editable(ROLE_KEYS[role])"
          hide-details
          density="comfortable"
          :data-testid="`ai-role-provider-${role}`"
          @update:model-value="(p: string | null) => pickRoleProvider(role, p as AiProviderSlot | 'off' | null)"
        />
        <v-combobox
          :model-value="roles[role].model"
          :items="roleModels(role)"
          :label="t('settings.aiProviders.model')"
          :hint="t('settings.aiProviders.modelHint')"
          :disabled="!editable(ROLE_KEYS[role]) || !roles[role].provider"
          :error-messages="errorOf(ROLE_KEYS[role]) ? [errorOf(ROLE_KEYS[role])!] : []"
          class="setting-mono"
          hide-details="auto"
          density="comfortable"
          :data-testid="`ai-role-model-${role}`"
          @update:model-value="(m: string | null) => pickRoleModel(role, m)"
        />
        <p v-if="roles[role].provider && !states[roles[role].provider!].configured" class="ai-role__note text-caption text-warning mb-0" data-testid="ai-role-not-ready">
          <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.roleProviderNotReady') }}
        </p>
        <template v-if="role === 'embed'">
          <p
            v-if="roles.embed.provider && roles.embed.provider !== 'anthropic' && !modelOptions(roles.embed.provider, states[roles.embed.provider].preset, 'embed').length"
            class="ai-role__note text-caption text-medium-emphasis mb-0"
          >{{ t('settings.aiProviders.noEmbedSuggest') }}</p>
          <p class="ai-role__note text-caption text-medium-emphasis mb-0">
            <v-icon icon="mdi-database-refresh-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.embedNote') }}
          </p>
          <div v-if="reembed && savedEmbed" class="ai-role__note d-flex flex-wrap align-center ga-2">
            <v-btn variant="text" color="primary" size="small" prepend-icon="mdi-database-sync-outline" :loading="reembedding" data-testid="ai-reembed" @click="startReembed">{{ t('settings.aiProviders.reembed') }}</v-btn>
            <span class="text-caption text-medium-emphasis">{{ t('settings.aiProviders.reembedHelp') }}</span>
            <span v-if="reembedMsg" class="text-caption text-success" role="status" data-testid="ai-reembed-done">{{ reembedMsg }}</span>
          </div>
        </template>
      </div>
    </div>

    <div v-if="extraViews.length" class="ai-extra">
      <SettingField
        v-for="v in extraViews"
        :key="v.key"
        :view="v"
        :model-value="draft.values[v.key] ?? ''"
        :error="errorOf(v.key)"
        :note="notes[v.key]"
        @update:model-value="(x: FormValue) => emit('value', v.key, x)"
      />
    </div>
  </div>
</template>

<style scoped>
.ai-heading { font-size: .9375rem; font-weight: 600; margin: 0 0 12px; display: flex; align-items: baseline; gap: 8px; }
.ai-heading__en { font-size: .8125rem; font-weight: 400; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-slots { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 16px; align-items: start; }
.ai-slot { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface)); min-width: 0; }
.ai-slot--ready { border-color: rgba(var(--v-theme-primary), .35); }
.ai-slot__head { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.ai-slot__title { flex: 1 1 auto; min-width: 0; }
.ai-slot__body { display: grid; gap: 16px; padding: 16px; }
.ai-slot__links { display: flex; flex-wrap: wrap; gap: 16px; }
.ai-slot__links a { text-decoration: none; }
.ai-slot__test { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 12px; border-top: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.ai-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: .75rem; white-space: nowrap; }
.ai-chip--ok { background: rgba(var(--v-theme-success), .12); color: rgb(var(--v-theme-success)); }
.ai-chip--off { background: rgba(var(--v-theme-on-surface), .06); color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-chip--local { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.ai-privacy { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: 6px; font-size: .8125rem; }
.ai-privacy--local { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.ai-privacy--cloud { background: rgba(var(--v-theme-on-surface), .04); color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-roles { display: grid; gap: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.ai-role { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); gap: 10px 16px; align-items: center; padding: 14px 16px; }
.ai-role__name { grid-column: 1 / -1; }
.ai-role + .ai-role { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.ai-role__note { grid-column: 1 / -1; }
.ai-extra { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 20px 24px; margin-top: 24px; }
@media (max-width: 959px) {
  .ai-role { grid-template-columns: minmax(0, 1fr); }
}
</style>
