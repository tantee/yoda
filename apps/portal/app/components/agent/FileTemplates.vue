<script setup lang="ts">
import { FILE_TEMPLATE_FORMATS, FILE_TEMPLATE_MAX_BYTES, FileTemplateKey, artifactFormatOf, type FileTemplateList, type FileTemplateView } from '@yoda/shared'
import { agentErrorText, fileSize } from '~/utils/agentTasks'

/**
 * The template library (runner-step-files §3): the department's templates (admins edit, `projectId` null) or a
 * project's (its PMs and admins edit; the department's are listed below as usable). A workflow step or an agent
 * preset names a template by its key; the runner copies it into `in/templates/` and the agent fills it.
 */
const props = defineProps<{ projectId?: string | null }>()
const { t, te } = useI18n()
const api = useApi()
const { saveTemplate, downloadTemplate } = useUpload()
const { relative } = useDateFormat()

const base = computed(() => (props.projectId ? `/projects/${props.projectId}/file-templates` : '/admin/file-templates'))
const list = ref<FileTemplateList>({ templates: [], canEdit: false })
const loaded = ref(false)
const error = ref('')
const own = computed(() => list.value.templates.filter(x => (props.projectId ? x.scope === 'project' : x.scope === 'department')))
const inherited = computed(() => (props.projectId ? list.value.templates.filter(x => x.scope === 'department') : []))
const accept = FILE_TEMPLATE_FORMATS.map(f => (f === 'mermaid' ? '.mmd' : `.${f}`)).join(',')

const open = ref(false)
const editing = ref<FileTemplateView | null>(null)
const form = ref({ key: '', name: '', description: '', noAi: false })
const file = ref<File | null>(null)
const busy = ref(false)
const formError = ref('')

async function load() {
  try {
    list.value = await api<FileTemplateList>(base.value)
    error.value = ''
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    loaded.value = true
  }
}

function edit(x: FileTemplateView | null) {
  editing.value = x
  form.value = x ? { key: x.key, name: x.name, description: x.description, noAi: x.noAi } : { key: '', name: '', description: '', noAi: false }
  file.value = null
  formError.value = ''
  open.value = true
}

function pick(files: File | File[] | null | undefined) {
  const f = Array.isArray(files) ? files[0] : files
  file.value = f ?? null
  formError.value = ''
  if (!f) return
  if (!artifactFormatOf(f.name)) formError.value = t('fileTemplates.error.template_format')
  else if (f.size > FILE_TEMPLATE_MAX_BYTES) formError.value = t('fileTemplates.error.template_too_large')
  // A new template's key from its file name, when none was typed yet.
  if (!editing.value && !form.value.key) {
    const guess = f.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '').slice(0, 40)
    if (FileTemplateKey.safeParse(guess).success) form.value.key = guess
  }
  if (!form.value.name) form.value.name = f.name.replace(/\.[^.]+$/, '')
}

const keyValid = computed(() => FileTemplateKey.safeParse(form.value.key.trim()).success)
const canSave = computed(() => keyValid.value && !!form.value.name.trim() && (!!editing.value || !!file.value) && !formError.value)

async function save() {
  if (!canSave.value) return
  busy.value = true
  formError.value = ''
  try {
    const fields = { key: form.value.key.trim(), name: form.value.name.trim(), description: form.value.description.trim(), noAi: String(form.value.noAi) }
    await saveTemplate(editing.value ? `/api${base.value}/${editing.value.id}` : `/api${base.value}`, editing.value ? 'PUT' : 'POST', fields, file.value)
    open.value = false
    await load()
  } catch (e) {
    const key = (e as { key?: string }).key
    formError.value = key && te(key) ? t(key) : t('errors.generic')
  } finally {
    busy.value = false
  }
}

const archiving = ref<FileTemplateView | null>(null)
async function archive() {
  const x = archiving.value
  if (!x) return
  try {
    await api(`${base.value}/${x.id}`, { method: 'DELETE' })
    archiving.value = null
    await load()
  } catch (e) {
    error.value = agentErrorText(e, t, te)
    archiving.value = null
  }
}

async function download(x: FileTemplateView) {
  try {
    await downloadTemplate(x.id, x.fileName)
  } catch (e) {
    const key = (e as { key?: string }).key
    error.value = key && te(key) ? t(key) : t('errors.generic')
  }
}

const ICONS: Record<string, string> = { md: 'mdi-language-markdown-outline', html: 'mdi-language-html5', svg: 'mdi-vector-square', mermaid: 'mdi-sitemap-outline', csv: 'mdi-table', pdf: 'mdi-file-pdf-box', docx: 'mdi-file-word-outline', pptx: 'mdi-file-powerpoint-outline', xlsx: 'mdi-file-excel-outline' }

onMounted(load)
</script>

<template>
  <v-card data-testid="file-templates">
    <div class="card-head">
      <h2>{{ projectId ? t('fileTemplates.projectTitle') : t('fileTemplates.departmentTitle') }}</h2>
      <v-btn v-if="list.canEdit" variant="outlined" color="primary" size="small" prepend-icon="mdi-upload" data-testid="file-template-add" @click="edit(null)">{{ t('fileTemplates.add') }}</v-btn>
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis">{{ t('fileTemplates.help') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
      <p v-if="loaded && !own.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="file-templates-empty">{{ t('fileTemplates.empty') }}</p>
      <ul v-else class="tpl-list">
        <li v-for="x in own" :key="x.id" class="tpl-row" data-testid="file-template-row">
          <v-icon :icon="ICONS[x.format] ?? 'mdi-file-outline'" size="22" class="tpl-row__icon" aria-hidden="true" />
          <div class="tpl-row__main">
            <div class="action-line font-weight-medium">
              <span class="tpl-row__desc">{{ x.name }} <code class="text-caption">{{ x.key }}</code></span>
              <v-chip v-if="x.noAi" size="x-small" variant="tonal" color="warning" data-testid="file-template-no-ai">{{ t('fileTemplates.noAiChip') }}</v-chip>
            </div>
            <div v-if="x.description" class="text-body-2 text-medium-emphasis tpl-row__desc">{{ x.description }}</div>
            <div class="text-caption text-medium-emphasis">
              {{ [x.fileName, fileSize(x.sizeBytes), t('fileTemplates.version', { n: x.version }), x.updatedByName ? t('fileTemplates.updatedBy', { name: x.updatedByName, time: relative(x.updatedAt) }) : relative(x.updatedAt)].join(' · ') }}
            </div>
          </div>
          <div class="tpl-row__actions">
            <v-btn variant="text" size="small" prepend-icon="mdi-download" data-testid="file-template-download" @click="download(x)">{{ t('fileTemplates.download') }}</v-btn>
            <template v-if="list.canEdit">
              <v-btn variant="text" size="small" data-testid="file-template-edit" @click="edit(x)">{{ t('fileTemplates.edit') }}</v-btn>
              <v-btn variant="text" size="small" color="error" data-testid="file-template-archive" @click="archiving = x">{{ t('fileTemplates.archive') }}</v-btn>
            </template>
          </div>
        </li>
      </ul>
      <template v-if="inherited.length">
        <h3 class="text-subtitle-2 mt-4 mb-1">{{ t('fileTemplates.fromDepartment') }}</h3>
        <ul class="tpl-list">
          <li v-for="x in inherited" :key="x.id" class="tpl-row" data-testid="file-template-inherited">
            <v-icon :icon="ICONS[x.format] ?? 'mdi-file-outline'" size="22" class="tpl-row__icon" aria-hidden="true" />
            <div class="tpl-row__main">
              <div class="font-weight-medium">{{ x.name }} <code class="text-caption">{{ x.key }}</code></div>
              <div v-if="x.description" class="text-body-2 text-medium-emphasis tpl-row__desc">{{ x.description }}</div>
            </div>
            <div class="tpl-row__actions">
              <v-btn variant="text" size="small" prepend-icon="mdi-download" @click="download(x)">{{ t('fileTemplates.download') }}</v-btn>
            </div>
          </li>
        </ul>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('fileTemplates.overrideHint') }}</p>
      </template>
    </div>

    <AppDialog v-model="open" size="form" :busy="busy" :title="editing ? t('fileTemplates.editTitle') : t('fileTemplates.addTitle')" data-testid="file-template-dialog">
      <v-alert v-if="formError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="file-template-error">{{ formError }}</v-alert>
      <v-file-input
        :label="editing ? t('fileTemplates.replaceFile') : t('fileTemplates.file')"
        :hint="t('fileTemplates.fileHint')"
        persistent-hint
        :accept="accept"
        prepend-icon=""
        prepend-inner-icon="mdi-paperclip"
        show-size
        class="mb-2"
        data-testid="file-template-file"
        @update:model-value="pick"
      />
      <v-text-field v-model="form.name" :label="t('fileTemplates.name')" maxlength="100" class="mb-2" data-testid="file-template-name" />
      <v-text-field
        v-model="form.key"
        :label="t('fileTemplates.key')"
        :hint="editing ? t('fileTemplates.keyFixed') : t('fileTemplates.keyHint')"
        persistent-hint
        :disabled="!!editing"
        :error="!!form.key && !keyValid"
        maxlength="40"
        class="mb-2"
        data-testid="file-template-key"
      />
      <v-textarea v-model="form.description" :label="t('fileTemplates.description')" :hint="t('fileTemplates.descriptionHint')" persistent-hint rows="2" auto-grow maxlength="1000" data-testid="file-template-description" />
      <v-checkbox v-model="form.noAi" :label="t('fileTemplates.noAi')" :hint="t('fileTemplates.noAiHint')" persistent-hint density="compact" class="mt-2" data-testid="file-template-no-ai-box" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!canSave" data-testid="file-template-save" @click="save">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      :model-value="!!archiving"
      :title="t('fileTemplates.archiveTitle')"
      :text="t('fileTemplates.archiveMessage', { name: archiving?.name ?? '' })"
      :confirm-label="t('fileTemplates.archive')"
      destructive
      @update:model-value="(v: boolean) => { if (!v) archiving = null }"
      @confirm="archive"
    />
  </v-card>
</template>

<style scoped>
.tpl-list { list-style: none; padding: 0; margin: 0; }
.tpl-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px 12px; padding: 10px 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.tpl-row:first-child { border-top: 0; }
.tpl-row__icon { margin-top: 3px; color: rgb(var(--v-theme-primary)); }
.tpl-row__main { flex: 1 1 240px; min-width: 0; }
.tpl-row__desc { overflow-wrap: anywhere; }
.tpl-row__actions { display: flex; flex-wrap: wrap; gap: 2px; }
</style>
