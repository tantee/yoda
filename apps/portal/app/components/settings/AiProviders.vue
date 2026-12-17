<script setup lang="ts">
import { AI_EMBEDDING_DIMENSIONS, providerSpec, type AiModelList, type AiProviderEntry, type AiProviderType, type AiProviderView, type AiRole, type MasterKeyView, type SettingView, type SettingsTestResult } from '@yoda/shared'
import { computed, onMounted, reactive, ref, useI18n } from '#imports'
import {
  ADD_ORDER,
  AI_CARD_KEYS,
  PROVIDERS_KEY,
  PROVIDER_KEYS_KEY,
  ROLES,
  ROLE_KEYS,
  draftProviders,
  keyDraftKey,
  filledFromList,
  modelAfterProviderChange,
  newProvider,
  renamedId,
  providerState,
  removeProvider,
  roleParts,
  roleNeedsModel,
  roleProviders,
  roleValue,
  rolesUsing,
  serializeProviders,
  suggestedModels,
  updateProvider,
} from '~/utils/aiProviders'
import { fieldRules, type FormValue, type SecretDraft, type SectionDraft } from '~/utils/settings'
import AiModelPicker from './AiModelPicker.vue'
import AiProviderCard from './AiProviderCard.vue'
import EnvLockChip from './EnvLockChip.vue'
import ProviderMark from './ProviderMark.vue'
import SettingField from './SettingField.vue'

/**
 * The AI card body (System settings > AI and the setup wizard), 1.8.0: the list of providers (add from a preset,
 * name, type, URL, key, on/off, test, remove), then the model of each role as one of those providers and a model
 * from its whole list (or any typed id). It only edits the draft CategorySection owns: the list is one JSON value
 * (`ai.providers`), the keys a patch (`ai.providerKeys:<id>` drafts); saving, re-auth and locks work as for every
 * other category.
 */
type TestOutcome = { result?: SettingsTestResult; error?: string; draft: boolean }
const props = defineProps<{
  views: SettingView[]
  draft: SectionDraft
  errorOf: (key: string) => string | null
  notes: Record<string, string>
  keyStatus?: MasterKeyView['status'] | null
  /** The providers as saved (keys: set or not, hints; locks). */
  providerViews: AiProviderView[]
  /** Runs the in-depth test of one provider on the unsaved form. */
  testProvider?: (provider: string) => Promise<TestOutcome>
  /** A saved provider's model list (core's cache; `refresh` fetches again). */
  loadModels?: (provider: string, refresh: boolean) => Promise<AiModelList>
  /** Queues a re-embed of the knowledge base (admin pages only); resolves to the number of entries. */
  reembed?: () => Promise<number>
}>()
const emit = defineEmits<{ value: [key: string, value: FormValue]; secret: [key: string, value: SecretDraft] }>()
const { t } = useI18n()

const view = (key: string) => props.views.find(v => v.key === key) ?? null
const editable = (key: string) => {
  const v = view(key)
  return !!v && fieldRules(v).editable
}
const lockOf = (key: string) => {
  const v = view(key)
  return v ? fieldRules(v).lock : null
}

const list = computed(() => draftProviders(props.draft.values[PROVIDERS_KEY]))
const savedById = computed(() => new Map(props.providerViews.map(p => [p.id, p])))
const listEditable = computed(() => editable(PROVIDERS_KEY))
const keyBlocked = computed(() => !!props.keyStatus && props.keyStatus !== 'ok')
const keyDraft = (id: string) => props.draft.secrets[keyDraftKey(id)]
const setList = (next: AiProviderEntry[]) => emit('value', PROVIDERS_KEY, serializeProviders(next))
const states = computed(() => Object.fromEntries(list.value.map(e => [e.id, providerState(e, savedById.value.get(e.id), keyDraft(e.id))])))
const nameOf = (id: string) => list.value.find(e => e.id === id)?.name || id

// Which provider cards are open: a new one opens to be filled in.
const opened = reactive<Record<string, boolean>>({})
function add(type: AiProviderType) {
  const e = newProvider(list.value, type)
  setList([...list.value, e])
  opened[e.id] = true
}
function change(id: string, patch: Partial<Omit<AiProviderEntry, 'id'>>) {
  setList(updateProvider(list.value, id, patch))
}
/** Once its name is typed (blur), a provider not saved yet takes its id from it (`Local Llama` → `local-llama`). */
function settleId(id: string) {
  if (savedById.value.has(id)) return
  const newId = renamedId(list.value, id)
  if (newId === id) return
  setList(list.value.map(e => (e.id === id ? { ...e, id: newId } : e)))
  const kd = keyDraft(id)
  if (kd) {
    emit('secret', keyDraftKey(newId), kd)
    emit('secret', keyDraftKey(id), { mode: 'keep', value: '' })
  }
  for (const r of ROLES) if (roles.value[r].provider === id) emit('value', ROLE_KEYS[r], roleValue(newId, roles.value[r].model))
  opened[newId] = opened[id] ?? true
  delete opened[id]
  if (outcomes[id]) delete outcomes[id]
}
const blocked = ref('')
function remove(id: string) {
  const r = removeProvider(list.value, id, props.draft.values)
  if (!r.ok) {
    blocked.value = t('settings.aiProviders.removeBlocked', { name: nameOf(id), roles: r.roles.map(x => t(`settings.aiProviders.role.${x}`)).join(', ') })
    return
  }
  blocked.value = ''
  setList(r.list)
  emit('secret', keyDraftKey(id), { mode: 'keep', value: '' })
  delete opened[id]
}
const nameError = (e: AiProviderEntry) => (!e.name.trim() ? t('settings.aiProviders.nameRequired') : null)
const addItems = computed(() => ADD_ORDER.map(type => ({ type, title: t(`settings.aiProviders.preset.${type}`), selfHosted: providerSpec(type).selfHosted })))

// Tests run on the unsaved form, one provider at a time.
const testing = ref('')
const outcomes = reactive<Record<string, TestOutcome>>({})
async function runTest(id: string) {
  if (!props.testProvider) return
  testing.value = id
  delete outcomes[id]
  try {
    outcomes[id] = await props.testProvider(id)
    // A test of a saved provider refreshes core's model list: read it again.
    if (savedById.value.has(id) && !states.value[id]?.endpointMoved) void loadList(id, false)
  } finally {
    testing.value = ''
  }
}

// The model lists of saved providers, from core's cache.
const catalogs = reactive<Record<string, AiModelList | null>>({})
const loading = reactive<Record<string, boolean>>({})
async function loadList(id: string, refresh: boolean) {
  if (!props.loadModels) return
  loading[id] = true
  try {
    catalogs[id] = await props.loadModels(id, refresh)
  } catch {
    catalogs[id] = { provider: id, fetchedAt: null, models: [], truncated: false, cached: false, code: 'failed' }
  } finally {
    loading[id] = false
  }
}
/** The list can be fetched: the provider is saved with this type and URL. */
const canList = (id: string) => !!props.loadModels && savedById.value.has(id) && !states.value[id]?.endpointMoved

// The saved providers the roles use: their lists are loaded at once (core's cache), so each model shows whether
// it is listed, with its name and context.
onMounted(() => {
  for (const r of ROLES) {
    const id = roleParts(props.draft.values[ROLE_KEYS[r]]).provider
    if (id && canList(id) && catalogs[id] === undefined && !loading[id]) void loadList(id, false)
  }
})

// Roles.
/** A role's value filled in from its server's model list (the server chose it): the page says so until it changes. */
const listFilled = reactive<Partial<Record<AiRole, string | null>>>({})
const roles = computed(() => Object.fromEntries(ROLES.map(r => [r, roleParts(props.draft.values[ROLE_KEYS[r]])])) as Record<AiRole, ReturnType<typeof roleParts>>)
function pickRoleProvider(role: AiRole, provider: string | null) {
  if (provider === 'off' || !provider) {
    emit('value', ROLE_KEYS[role], '')
    return
  }
  const e = list.value.find(x => x.id === provider)
  if (!e) return
  const model = modelAfterProviderChange(e.type, role, roles.value[role].model, catalogs[provider]?.models ?? [])
  listFilled[role] = filledFromList(e.type, role, roles.value[role].model, model) ? `${provider}:${model}` : null
  emit('value', ROLE_KEYS[role], roleValue(provider, model))
  if (canList(provider) && !catalogs[provider]) void loadList(provider, false)
}
function pickRoleModel(role: AiRole, model: string) {
  const provider = roles.value[role].provider
  if (!provider) return
  emit('value', ROLE_KEYS[role], roleValue(provider, model))
}
const roleProviderItems = (role: AiRole) => [
  ...roleProviders(list.value, role).map(e => ({
    value: e.id,
    title: !e.enabled ? t('settings.aiProviders.offOption', { name: e.name }) : states.value[e.id]?.ready ? e.name : t('settings.aiProviders.notConfiguredOption', { name: e.name }),
    type: e.type,
  })),
  ...(role === 'embed' ? [{ value: 'off', title: t('settings.aiProviders.embedOff'), type: null }] : []),
  // 1.91.0: deep unset runs on the drafting model.
  ...(role === 'deep' ? [{ value: 'off', title: t('settings.aiProviders.deepOff'), type: null }] : []),
]
const roleEntry = (role: AiRole) => list.value.find(e => e.id === roles.value[role].provider) ?? null
const roleNote = (role: AiRole): string | null => {
  const id = roles.value[role].provider
  if (!id) return null
  const e = roleEntry(role)
  if (!e) return t('settings.aiProviders.roleUnknownProvider', { id })
  if (!e.enabled) return t('settings.aiProviders.roleProviderOff')
  if (!states.value[id]?.ready) return t('settings.aiProviders.roleProviderNotReady')
  return null
}

const extraViews = computed(() => props.views.filter(v => !AI_CARD_KEYS.has(v.key)))
const listError = computed(() => props.errorOf(PROVIDERS_KEY) ?? props.errorOf(PROVIDER_KEYS_KEY))

const reembedding = ref(false)
const reembedMsg = ref('')
async function startReembed() {
  if (!props.reembed) return
  reembedding.value = true
  reembedMsg.value = ''
  try {
    reembedMsg.value = t('settings.aiProviders.reembedDone', { n: await props.reembed() })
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

    <div class="ai-heading-row">
      <h3 class="ai-heading">
        {{ t('settings.aiProviders.providersTitle') }}
        <span v-if="t('settings.aiProviders.providersTitleEn')" class="ai-heading__en">{{ t('settings.aiProviders.providersTitleEn') }}</span>
        <span class="ai-count">{{ list.length }}</span>
      </h3>
      <v-menu v-if="listEditable" location="bottom end">
        <template #activator="{ props: menu }">
          <v-btn v-bind="menu" color="primary" variant="flat" prepend-icon="mdi-plus" :disabled="list.length >= 30" data-testid="ai-add-provider">{{ t('settings.aiProviders.add') }}</v-btn>
        </template>
        <v-list density="compact" class="ai-add-menu" data-testid="ai-add-menu">
          <v-list-subheader>{{ t('settings.aiProviders.addPick') }}</v-list-subheader>
          <v-list-item v-for="it in addItems" :key="it.type" :data-preset="it.type" @click="add(it.type)">
            <template #prepend><ProviderMark :preset="it.type" small class="mr-3" /></template>
            <v-list-item-title>{{ it.title }}</v-list-item-title>
            <template v-if="it.selfHosted" #append>
              <span class="ai-tag-local"><v-icon icon="mdi-shield-home-outline" size="12" aria-hidden="true" />{{ t('settings.aiProviders.selfHostedShort') }}</span>
            </template>
          </v-list-item>
        </v-list>
      </v-menu>
    </div>

    <div class="ai-list" data-testid="ai-provider-list">
      <AiProviderCard
        v-for="e in list"
        :key="e.id"
        :entry="e"
        :view="savedById.get(e.id)"
        :key-draft="keyDraft(e.id)"
        :roles="rolesUsing(draft.values, e.id)"
        :open="!!opened[e.id]"
        :editable="listEditable"
        :key-blocked="keyBlocked"
        :testing="testing === e.id"
        :test-disabled="!!testing"
        :outcome="outcomes[e.id]"
        :can-test="!!testProvider"
        :name-error="nameError(e)"
        @update:open="(o: boolean) => (opened[e.id] = o)"
        @change="(p) => change(e.id, p)"
        @name-done="settleId(e.id)"
        @key="(d: SecretDraft) => emit('secret', keyDraftKey(e.id), d)"
        @remove="remove(e.id)"
        @test="runTest(e.id)"
      />
      <div v-if="!list.length" class="ai-empty text-body-2 text-medium-emphasis" data-testid="ai-provider-empty">
        <v-icon icon="mdi-robot-off-outline" size="20" aria-hidden="true" /> {{ t('settings.aiProviders.empty') }}
      </div>
    </div>
    <v-alert v-if="blocked" type="warning" variant="tonal" density="compact" class="mt-2" closable data-testid="ai-remove-blocked" @click:close="blocked = ''">{{ blocked }}</v-alert>
    <v-alert v-if="listError" type="error" variant="tonal" density="compact" class="mt-2">{{ listError }}</v-alert>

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
          :model-value="roles[role].provider ?? (role === 'embed' || role === 'deep' ? 'off' : null)"
          :items="roleProviderItems(role)"
          :label="t('settings.aiProviders.provider')"
          :disabled="!editable(ROLE_KEYS[role])"
          hide-details
          density="comfortable"
          :data-testid="`ai-role-provider-${role}`"
          @update:model-value="(p: string | null) => pickRoleProvider(role, p)"
        >
          <template #item="{ props: itemProps, item }">
            <v-list-item v-bind="itemProps" :data-provider="item.value">
              <template v-if="item.raw.type" #prepend><ProviderMark :preset="item.raw.type" small class="mr-3" /></template>
            </v-list-item>
          </template>
        </v-select>
        <AiModelPicker
          :model-value="roles[role].model"
          :provider-name="roleEntry(role)?.name ?? ''"
          :list="roles[role].provider ? (catalogs[roles[role].provider!] ?? null) : null"
          :loading="roles[role].provider ? !!loading[roles[role].provider!] : false"
          :can-load="!!roles[role].provider && canList(roles[role].provider!)"
          :suggestions="roleEntry(role) ? suggestedModels(roleEntry(role)!.type, role) : []"
          :label="t('settings.aiProviders.model')"
          :disabled="!editable(ROLE_KEYS[role]) || !roles[role].provider"
          :error-messages="roleNeedsModel(draft.values[ROLE_KEYS[role]]) ? [t('settings.aiProviders.modelRequired')] : errorOf(ROLE_KEYS[role]) ? [errorOf(ROLE_KEYS[role])!] : []"
          :testid="`ai-role-model-${role}`"
          :chat-role="role !== 'embed'"
          @update:model-value="(m: string) => pickRoleModel(role, m)"
          @load="(refresh: boolean) => roles[role].provider && loadList(roles[role].provider!, refresh)"
        />
        <p v-if="listFilled[role] && listFilled[role] === draft.values[ROLE_KEYS[role]]" class="ai-role__note text-caption text-medium-emphasis mb-0" data-testid="ai-role-filled-from-list">
          <v-icon icon="mdi-information-outline" size="14" aria-hidden="true" /> {{ t('settings.aiProviders.filledFromList') }}
        </p>
        <p v-if="roleNote(role)" class="ai-role__note text-caption text-warning mb-0" data-testid="ai-role-not-ready">
          <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ roleNote(role) }}
        </p>
        <template v-if="role === 'embed'">
          <p v-if="roleEntry('embed') && !suggestedModels(roleEntry('embed')!.type, 'embed').length" class="ai-role__note text-caption text-medium-emphasis mb-0">{{ t('settings.aiProviders.noEmbedSuggest') }}</p>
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
.ai-heading-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.ai-heading { font-size: .9375rem; font-weight: 600; margin: 0; display: flex; align-items: baseline; gap: 8px; }
.ai-heading.mt-6 { margin-bottom: 12px; }
.ai-heading__en { font-size: .8125rem; font-weight: 400; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ai-count { font-size: .75rem; font-weight: 500; padding: 0 8px; border-radius: 999px; background: rgba(var(--v-theme-on-surface), .06); }
.ai-list { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; overflow: hidden; }
.ai-empty { display: flex; align-items: center; gap: 8px; padding: 20px 16px; }
.ai-tag-local { display: inline-flex; align-items: center; gap: 3px; padding: 1px 8px; border-radius: 999px; font-size: .6875rem; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); }
.ai-roles { display: grid; gap: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.ai-role { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr); gap: 10px 16px; align-items: start; padding: 14px 16px; }
.ai-role__name { grid-column: 1 / -1; }
.ai-role + .ai-role { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.ai-role__note { grid-column: 1 / -1; }
.ai-extra { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 20px 24px; margin-top: 24px; }
@media (max-width: 959px) {
  .ai-role { grid-template-columns: minmax(0, 1fr); }
}
</style>
