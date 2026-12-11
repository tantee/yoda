<script setup lang="ts">
import type { OrgUnit, OrgUnitInput } from '@yoda/shared'
import { hrErrorKey } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'

/** หน่วยงาน: the organisation's units, by code. HR admins add, rename, move and close them; a closed unit is not offered for new records. */
defineProps<{ hrAdmin: boolean }>()
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const units = ref<OrgUnit[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    units.value = await api<OrgUnit[]>('/hr/units')
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)

const byId = computed(() => new Map(units.value.map(u => [u.id, u])))
/** Units in tree order: each parent followed by its children, indented. */
const tree = computed(() => {
  const kids = new Map<string | null, OrgUnit[]>()
  for (const u of units.value) {
    const k = u.parentId && byId.value.has(u.parentId) ? u.parentId : null
    kids.set(k, [...(kids.get(k) ?? []), u])
  }
  const out: { unit: OrgUnit; depth: number }[] = []
  const walk = (k: string | null, depth: number, seen: Set<string>) => {
    for (const u of (kids.get(k) ?? []).sort((a, b) => a.code.localeCompare(b.code))) {
      if (seen.has(u.id)) continue
      seen.add(u.id)
      out.push({ unit: u, depth })
      walk(u.id, depth + 1, seen)
    }
  }
  walk(null, 0, new Set())
  return out
})

const open = ref(false)
const editing = ref<OrgUnit | null>(null)
const draft = reactive({ code: '', nameTh: '', nameEn: '', parentId: null as string | null })
const busy = ref(false)
const error = ref('')
function openEdit(u: OrgUnit | null) {
  editing.value = u
  draft.code = u?.code ?? ''
  draft.nameTh = u?.nameTh ?? ''
  draft.nameEn = u?.nameEn ?? ''
  draft.parentId = u?.parentId ?? null
  error.value = ''
  open.value = true
}
const parentItems = computed(() => units.value.filter(u => u.id !== editing.value?.id).map(u => ({ value: u.id, title: `${u.nameTh} (${u.code})` })))

async function run(fn: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
const save = () => run(async () => {
  if (editing.value) await api(`/hr/units/${editing.value.id}`, { method: 'PATCH', body: { nameTh: draft.nameTh.trim(), nameEn: draft.nameEn.trim(), parentId: draft.parentId } })
  else await api('/hr/units', { method: 'POST', body: { code: draft.code.trim(), nameTh: draft.nameTh.trim(), nameEn: draft.nameEn.trim(), parentId: draft.parentId } satisfies OrgUnitInput })
  open.value = false
})
const toggleClosed = (u: OrgUnit) => run(async () => {
  await api(`/hr/units/${u.id}`, { method: 'PATCH', body: { activeTo: u.activeTo ? null : bangkokToday() } })
})
</script>

<template>
  <div>
    <div v-if="hrAdmin" class="d-flex justify-end mb-4">
      <v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="unit-add" @click="openEdit(null)">{{ t('staff.units.add') }}</v-btn>
    </div>
    <v-alert v-if="error && !open" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!loaded"><SkeletonList :rows="4" quiet /></v-card>
    <EmptyState v-else-if="!units.length" icon="mdi-file-tree-outline" :title="t('staff.units.empty')" :text="hrAdmin ? t('staff.units.emptyText') : undefined" data-testid="units-empty" />
    <v-card v-else data-testid="units-list">
      <v-table>
        <thead><tr><th>{{ t('staff.units.code') }}</th><th>{{ t('staff.units.nameTh') }}</th><th>{{ t('staff.units.nameEn') }}</th><th>{{ t('staff.units.state') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
        <tbody>
          <tr v-for="{ unit: u, depth } in tree" :key="u.id" data-testid="unit-row">
            <td :style="{ paddingLeft: `${16 + depth * 20}px` }" class="font-weight-medium">{{ u.code }}</td>
            <td>{{ u.nameTh }}</td>
            <td>{{ u.nameEn || '–' }}</td>
            <td><v-chip size="x-small" variant="tonal" :color="u.activeTo ? undefined : 'success'">{{ u.activeTo ? t('staff.units.closedOn', { date: date(u.activeTo) }) : t('staff.units.open') }}</v-chip></td>
            <td class="text-right text-no-wrap">
              <template v-if="hrAdmin">
                <v-btn size="small" variant="text" :disabled="busy" data-testid="unit-toggle" @click="toggleClosed(u)">{{ t(u.activeTo ? 'staff.units.reopen' : 'staff.units.close') }}</v-btn>
                <v-btn size="small" variant="text" color="primary" data-testid="unit-edit" @click="openEdit(u)">{{ t('people.edit') }}</v-btn>
              </template>
            </td>
          </tr>
        </tbody>
      </v-table>
    </v-card>

    <AppDialog v-model="open" :busy="busy" data-testid="unit-dialog">
      <template #title>{{ t(editing ? 'staff.units.editTitle' : 'staff.units.addTitle') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-text-field v-model="draft.code" :label="t('staff.units.code')" :readonly="!!editing" :hint="t('staff.units.codeHint')" persistent-hint autofocus class="mb-2" data-testid="unit-code" />
      <v-text-field v-model="draft.nameTh" :label="t('staff.units.nameTh')" data-testid="unit-name-th" />
      <v-text-field v-model="draft.nameEn" :label="t('staff.units.nameEn')" data-testid="unit-name-en" />
      <v-autocomplete v-model="draft.parentId" :items="parentItems" :label="t('staff.units.parent')" clearable data-testid="unit-parent" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!draft.code.trim() || !draft.nameTh.trim()" data-testid="unit-save" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>
