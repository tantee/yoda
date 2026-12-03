<script setup lang="ts">
import { PolicyTag, type WorkflowPolicyView } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * The department's workflow policy (D5, admins): floors each request type needs on top of the built-in ones (which
 * show locked), and built-in workflows the department does not use. Changes are audited.
 */
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()

const view = ref<WorkflowPolicyView | null>(null)
const floors = ref<Record<string, string[]>>({})
const hidden = ref<string[]>([])
const busy = ref(false)
const error = ref('')
const saved = ref(false)

function reset(v: WorkflowPolicyView) {
  view.value = v
  floors.value = Object.fromEntries(v.requestTypes.map(type => [type, [...(v.builtinFloors[type] ?? []), ...(v.policy.requestTypeFloors[type] ?? [])]]))
  hidden.value = [...v.policy.hidden]
}
onMounted(async () => {
  try {
    reset(await api<WorkflowPolicyView>('/admin/workflow-policy'))
  } catch (e) {
    error.value = t(errorKey(e))
  }
})

const locked = (type: string, tag: string) => (view.value?.builtinFloors[type] ?? []).includes(tag as PolicyTag)
const tagItems = computed(() => PolicyTag.options.map(tag => ({ value: tag, title: t(`policyTag.${tag}`) })))
const builtinItems = computed(() => (view.value?.builtins ?? []).map(b => ({ value: b.key, title: localized(b.name, locale.value) })))
const dirty = computed(() => {
  const v = view.value
  if (!v) return false
  const now = JSON.stringify({ f: floors.value, h: [...hidden.value].sort() })
  const was = JSON.stringify({ f: Object.fromEntries(v.requestTypes.map(type => [type, [...(v.builtinFloors[type] ?? []), ...(v.policy.requestTypeFloors[type] ?? [])]])), h: [...v.policy.hidden].sort() })
  return now !== was
})

function setFloors(type: string, tags: string[]) {
  // Built-in floors can never be removed.
  floors.value = { ...floors.value, [type]: [...new Set([...(view.value?.builtinFloors[type] ?? []), ...tags])] }
}

async function save() {
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    reset(await api<WorkflowPolicyView>('/admin/workflow-policy', { method: 'PUT', body: { requestTypeFloors: floors.value, hidden: hidden.value } }))
    saved.value = true
    emit('changed')
  } catch (e) {
    error.value = workflowErrorText(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card data-testid="workflow-policy">
    <div class="card-head"><h2>{{ t('workflowEditor.policy.title') }}</h2></div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-4">{{ t('workflowEditor.policy.hint') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
      <template v-if="view">
        <h3 class="text-body-1 font-weight-medium mb-2">{{ t('workflowEditor.policy.floors') }}</h3>
        <div class="wf-floors mb-4">
          <template v-for="type in view.requestTypes" :key="type">
            <div class="text-body-2">{{ t(`requestType.${type}`) === `requestType.${type}` ? type : t(`requestType.${type}`) }}</div>
            <v-select
              :model-value="floors[type] ?? []"
              :items="tagItems"
              multiple
              chips
              closable-chips
              density="compact"
              hide-details
              :data-testid="`workflow-policy-floor-${type}`"
              @update:model-value="(v: string[]) => setFloors(type, v)"
            >
              <template #chip="{ item, props: chip }">
                <v-chip v-bind="chip" :closable="!locked(type, item.value)" :prepend-icon="locked(type, item.value) ? 'mdi-lock-outline' : undefined" size="small" />
              </template>
            </v-select>
          </template>
        </div>
        <v-alert v-if="view.unserved.length" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="workflow-policy-unserved">
          {{ t('workflowEditor.policy.unserved', { types: view.unserved.map(x => t(`requestType.${x}`)).join(', ') }) }}
        </v-alert>
        <h3 class="text-body-1 font-weight-medium mb-2">{{ t('workflowEditor.policy.hidden') }}</h3>
        <v-select
          v-model="hidden"
          :items="builtinItems"
          multiple
          chips
          closable-chips
          :label="t('workflowEditor.policy.hiddenLabel')"
          density="compact"
          data-testid="workflow-policy-hidden"
        />
        <div class="d-flex align-center ga-3 mt-2">
          <v-btn color="primary" variant="flat" :disabled="!dirty" :loading="busy" data-testid="workflow-policy-save" @click="save">{{ t('common.save') }}</v-btn>
          <span v-if="saved" class="text-caption text-success">{{ t('workflow.saved') }}</span>
        </div>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.wf-floors { display: grid; grid-template-columns: minmax(120px, 200px) minmax(0, 1fr); gap: 8px 12px; align-items: center; }
@media (max-width: 599px) { .wf-floors { grid-template-columns: minmax(0, 1fr); } }
</style>
