<script setup lang="ts">
import type { OrgUnitInput, OrgUnitOption, ProjectDetail } from '@yoda/shared'
import { unitOptions } from '~/utils/ownerUnits'

/**
 * 1.108.0: a PM of the project or an admin picks the unit that owns it (open units; the current one stays listed
 * even when it has been closed since). The change is recorded on the project's timeline.
 *
 * 1.113.6: it opens even while the tree is empty. Admins and HR admins add a unit right here (name, code, optional
 * parent: the rules and the HR audit of the หน่วยงาน page) and it is selected; anyone else is told who can add one.
 */
const open = defineModel<boolean>({ default: false })
const props = defineProps<{ project: Pick<ProjectDetail, 'id' | 'ownerUnitId'> }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()
const { units, mine, state, canAdd, hrAdmins, load } = useOrgUnits()
const chosen = ref<string | null>(null)
const busy = ref(false)
const error = ref('')
const adding = ref(false)
const draft = reactive({ nameTh: '', code: '', parentId: null as string | null })
const addError = ref('')
watch(open, async (v) => {
  if (!v) return
  error.value = ''
  addError.value = ''
  await load(true)
  chosen.value = props.project.ownerUnitId ?? mine.value
  adding.value = !units.value.length && canAdd.value
}, { immediate: true })
const items = computed(() => unitOptions(units.value, locale.value, { openOnly: true, keep: props.project.ownerUnitId }))
const parents = computed(() => unitOptions(units.value, locale.value, { openOnly: true }))
const dirty = computed(() => chosen.value !== (props.project.ownerUnitId ?? null))
/** Who to ask for a unit when the reader cannot add one. */
const askWho = computed(() => (hrAdmins.value.length ? t('units.add.askNamed', { names: hrAdmins.value.join(', ') }) : t('units.add.ask')))
const codeOk = computed(() => /^[A-Za-z0-9._-]{1,32}$/.test(draft.code.trim()))
const canCreate = computed(() => !!draft.nameTh.trim() && codeOk.value)

async function addUnit() {
  busy.value = true
  addError.value = ''
  try {
    const body: OrgUnitInput = { nameTh: draft.nameTh.trim(), nameEn: '', code: draft.code.trim(), parentId: draft.parentId }
    const u = await api<OrgUnitOption>('/org-units', { method: 'POST', body })
    await load(true)
    chosen.value = u.id
    adding.value = false
    Object.assign(draft, { nameTh: '', code: '', parentId: null })
  } catch (e) {
    addError.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function save() {
  busy.value = true
  error.value = ''
  try {
    await api(`/projects/${props.project.id}`, { method: 'PATCH', body: { ownerUnitId: chosen.value } })
    open.value = false
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="t('units.dialogTitle')" :busy="busy" :dirty="dirty || adding" data-testid="owner-unit-dialog">
    <p class="text-body-2 mb-3">{{ t('units.dialogText') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
    <v-alert v-if="state === 'module_off'" type="info" variant="tonal" density="compact" data-testid="owner-unit-module-off">{{ t('units.add.moduleOff') }}</v-alert>
    <template v-else>
      <v-select
        v-if="units.length"
        v-model="chosen"
        :items="items"
        item-title="title"
        item-value="value"
        :label="t('units.owner')"
        :placeholder="t('units.none')"
        persistent-placeholder
        clearable
        :autofocus="!adding"
        data-testid="owner-unit-select"
      >
        <template #item="{ props: itemProps, item }">
          <v-list-item v-bind="itemProps" :title="undefined" :style="{ paddingInlineStart: `${16 + item.raw.depth * 16}px` }">
            <span>{{ item.raw.title }}</span>
            <span class="text-caption text-medium-emphasis"> · {{ item.raw.code }}<template v-if="item.raw.closed"> · {{ t('units.closed') }}</template></span>
          </v-list-item>
        </template>
      </v-select>
      <v-alert v-else-if="!canAdd" type="info" variant="tonal" density="compact" data-testid="owner-unit-ask">{{ t('units.add.none') }} {{ askWho }}</v-alert>

      <template v-if="canAdd">
        <v-btn v-if="!adding" variant="text" color="primary" prepend-icon="mdi-plus" class="px-1" data-testid="owner-unit-add-open" @click="adding = true">{{ t('units.add.open') }}</v-btn>
        <v-sheet v-else border rounded class="pa-3" data-testid="owner-unit-add">
          <div class="text-subtitle-2 mb-1">{{ t('units.add.title') }}</div>
          <p v-if="!units.length" class="text-caption text-medium-emphasis mb-2">{{ t('units.add.first') }}</p>
          <v-alert v-if="addError" type="error" variant="tonal" density="compact" class="mb-2">{{ addError }}</v-alert>
          <v-text-field v-model="draft.nameTh" :label="t('units.add.name')" autofocus class="mb-3" data-testid="owner-unit-add-name" />
          <v-text-field
            v-model="draft.code"
            :label="t('units.add.code')"
            :hint="t('staff.units.codeHint')"
            persistent-hint
            :error="!!draft.code.trim() && !codeOk"
            class="mb-2"
            data-testid="owner-unit-add-code"
          />
          <v-select
            v-if="parents.length"
            v-model="draft.parentId"
            :items="parents"
            item-title="title"
            item-value="value"
            :label="t('units.add.parent')"
            clearable
            class="mb-2"
            data-testid="owner-unit-add-parent"
          />
          <p class="text-caption text-medium-emphasis mb-2">{{ t('units.add.audit') }}</p>
          <div class="d-flex ga-2 justify-end">
            <v-btn v-if="units.length" variant="text" :disabled="busy" @click="adding = false">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" variant="tonal" :loading="busy" :disabled="!canCreate" data-testid="owner-unit-add-save" @click="addUnit">{{ t('units.add.save') }}</v-btn>
          </div>
        </v-sheet>
      </template>
      <p v-else-if="units.length" class="text-caption text-medium-emphasis mt-1" data-testid="owner-unit-ask-more">{{ t('units.add.missing') }} {{ askWho }}</p>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!dirty || !units.length" data-testid="owner-unit-save" @click="save">{{ t('common.save') }}</v-btn>
    </template>
  </AppDialog>
</template>
