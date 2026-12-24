<script setup lang="ts">
import { BULLETIN_BODY_MAX, BULLETIN_TITLE_MAX, type Bulletin, type BulletinFilter, type BulletinList, type BulletinSummary } from '@yoda/shared'
import { computed, onMounted, ref, useApi, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import AppDialog from '../AppDialog.vue'
import ConfirmDialog from '../ConfirmDialog.vue'
import ErrorState from '../ErrorState.vue'
import BulletinPost from './BulletinPost.vue'

/**
 * The project's bulletin board (ประกาศ): updates a member posts for the others to read and acknowledge. Not work: no
 * workflow, assignee or due date. It sits at the top of the project's status, so it starts with the first few. What the
 * reader may do comes with the list. `counts` keeps the page's count in step; `reload` is called on bulletin events.
 */
const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ counts: [BulletinSummary] }>()
const { t } = useI18n()
const api = useApi()
const FIRST = 3
const MORE = 10

const list = ref<BulletinList | null>(null)
const loadError = ref<unknown>(null)
const filter = ref<BulletinFilter>('all')
const limit = ref(FIRST)
const loadingMore = ref(false)
/** A change that failed on a card (the dialogs show their own). */
const error = ref('')
const busyId = ref<string | null>(null)
const base = () => `/projects/${props.projectId}/bulletins`

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const r = await api<BulletinList>(base(), { query: { filter: filter.value, limit: limit.value } })
    if (mine !== seq) return
    list.value = r
    loadError.value = null
    emit('counts', { total: r.total, unacked: r.unacked })
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
watch(filter, () => {
  limit.value = FIRST
  void load()
})
async function show(n: number) {
  loadingMore.value = true
  limit.value = n
  await load()
  loadingMore.value = false
}
const hasMore = computed(() => !!list.value && list.value.items.length < list.value.matching)
/** An archived project that never had a post has nothing to show or to write. */
const hidden = computed(() => !!list.value && !list.value.total && !list.value.canPost)

async function change(b: Bulletin, run: () => Promise<unknown>) {
  if (busyId.value) return
  busyId.value = b.id
  error.value = ''
  try {
    await run()
  } catch (e) {
    error.value = t(errorKey(e))
  }
  await load()
  busyId.value = null
}
const acknowledge = (b: Bulletin) => change(b, () => api(`${base()}/${b.id}/ack`, { method: 'POST' }))
const togglePin = (b: Bulletin) => change(b, () => api(`${base()}/${b.id}/pin`, { method: 'PUT', body: { pinned: !b.pinned } }))

const formOpen = ref(false)
const editing = ref<Bulletin | null>(null)
const title = ref('')
const body = ref('')
const pinned = ref(false)
const saving = ref(false)
const formError = ref('')
const complete = computed(() => !!title.value.trim() && !!body.value.trim())
const dirty = computed(() => title.value !== (editing.value?.title ?? '') || body.value !== (editing.value?.body ?? ''))
function openForm(b: Bulletin | null) {
  editing.value = b
  title.value = b?.title ?? ''
  body.value = b?.body ?? ''
  pinned.value = false
  formError.value = ''
  formOpen.value = true
}
async function save() {
  if (!complete.value || saving.value) return
  saving.value = true
  formError.value = ''
  const text = { title: title.value.trim(), body: body.value.trim() }
  try {
    if (editing.value) await api(`${base()}/${editing.value.id}`, { method: 'PATCH', body: text })
    else {
      await api(base(), { method: 'POST', body: pinned.value ? { ...text, pinned: true } : text })
      // One's own post is never among the unacknowledged ones: show it.
      filter.value = 'all'
    }
    formOpen.value = false
    await load()
  } catch (e) {
    formError.value = t(errorKey(e))
  } finally {
    saving.value = false
  }
}

const removing = ref<Bulletin | null>(null)
const removeBusy = ref(false)
const removeError = ref('')
function askRemove(b: Bulletin) {
  removeError.value = ''
  removing.value = b
}
async function remove() {
  if (!removing.value || removeBusy.value) return
  removeBusy.value = true
  removeError.value = ''
  try {
    await api(`${base()}/${removing.value.id}`, { method: 'DELETE' })
    removing.value = null
    await load()
  } catch (e) {
    removeError.value = t(errorKey(e))
  } finally {
    removeBusy.value = false
  }
}

onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <v-card v-if="!hidden" data-testid="bulletin-panel">
    <div class="card-head">
      <h2 class="d-flex align-center">{{ t('bulletin.title') }}<span v-if="list?.unacked" class="count-pill ml-2" :title="t('bulletin.filter.unacked')" data-testid="bulletin-unacked">{{ list.unacked }}</span></h2>
      <div class="bulletins__tools">
        <v-btn-toggle v-if="list && (list.total > 1 || filter !== 'all')" v-model="filter" mandatory density="compact" variant="outlined" divided color="primary" :aria-label="t('bulletin.filter.label')" data-testid="bulletin-filter">
          <v-btn value="all" size="small" data-testid="bulletin-filter-all">{{ t('bulletin.filter.all') }}</v-btn>
          <v-btn value="unacked" size="small" data-testid="bulletin-filter-unacked">{{ t('bulletin.filter.unacked') }}</v-btn>
        </v-btn-toggle>
        <v-btn v-if="list?.canPost" color="primary" variant="tonal" size="small" prepend-icon="mdi-bullhorn-outline" data-testid="bulletin-new" @click="openForm(null)">{{ t('bulletin.new') }}</v-btn>
      </div>
    </div>

    <v-alert v-if="error || (loadError && list)" type="error" variant="tonal" density="compact" class="ma-4" data-testid="bulletin-error">{{ error || t(errorKey(loadError)) }}</v-alert>
    <ErrorState v-if="loadError && !list" compact :error="loadError" data-testid="bulletin-load-error" @retry="load" />
    <v-skeleton-loader v-else-if="!list" type="list-item-avatar-two-line" :aria-label="t('stateView.loading')" />
    <p v-else-if="!list.total" class="card-body text-body-2 text-medium-emphasis mb-0" data-testid="bulletin-empty">{{ t('bulletin.empty') }}</p>
    <p v-else-if="!list.items.length" class="card-body text-body-2 text-medium-emphasis mb-0" data-testid="bulletin-all-acked">{{ t('bulletin.allAcked') }}</p>
    <div v-else class="bulletins__list" data-testid="bulletin-list">
      <BulletinPost
        v-for="b in list.items"
        :key="b.id"
        :bulletin="b"
        :busy="busyId === b.id"
        @ack="acknowledge(b)"
        @pin="togglePin(b)"
        @edit="openForm(b)"
        @remove="askRemove(b)"
      />
      <div v-if="hasMore || limit > FIRST" class="bulletins__more">
        <v-btn v-if="hasMore" variant="text" color="primary" size="small" :loading="loadingMore" data-testid="bulletin-more" @click="show(limit + MORE)">{{ t('bulletin.more', { n: list.matching - list.items.length }) }}</v-btn>
        <v-btn v-if="limit > FIRST" variant="text" size="small" data-testid="bulletin-less" @click="show(FIRST)">{{ t('bulletin.less') }}</v-btn>
      </div>
    </div>

    <AppDialog v-model="formOpen" :title="t(editing ? 'bulletin.editTitle' : 'bulletin.newTitle')" size="form" :busy="saving" :dirty="dirty" data-testid="bulletin-form">
      <v-alert v-if="formError" type="error" variant="tonal" density="compact" class="mb-4" data-testid="bulletin-form-error">{{ formError }}</v-alert>
      <v-text-field v-model="title" :label="t('bulletin.titleLabel')" :maxlength="BULLETIN_TITLE_MAX" autofocus data-testid="bulletin-form-title" />
      <v-textarea v-model="body" :label="t('bulletin.bodyLabel')" :hint="t(editing ? 'bulletin.editHint' : 'bulletin.bodyHint')" persistent-hint :maxlength="BULLETIN_BODY_MAX" rows="6" max-rows="16" auto-grow data-testid="bulletin-form-body" />
      <v-switch v-if="!editing && list?.canPin" v-model="pinned" color="primary" inset density="compact" :label="t('bulletin.pinLabel')" class="mt-3" data-testid="bulletin-form-pin" />
      <template #actions>
        <v-btn variant="text" :disabled="saving" data-testid="bulletin-form-cancel" @click="formOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!complete || (!!editing && !dirty)" :loading="saving" data-testid="bulletin-form-save" @click="save">{{ t(editing ? 'common.save' : 'bulletin.post') }}</v-btn>
      </template>
    </AppDialog>

    <ConfirmDialog
      :model-value="!!removing"
      :title="t('bulletin.deleteTitle', { title: removing?.title ?? '' })"
      :text="t('bulletin.deleteText')"
      :confirm-label="t('common.delete')"
      destructive
      :busy="removeBusy"
      :error="removeError"
      confirm-testid="bulletin-delete-ok"
      cancel-testid="bulletin-delete-keep"
      @update:model-value="(v) => { if (!v) removing = null }"
      @confirm="remove"
    />
  </v-card>
</template>

<style scoped>
.bulletins__tools { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.bulletins__list > :first-child { border-top: 0; }
.bulletins__more { display: flex; justify-content: center; flex-wrap: wrap; gap: 8px; padding: 8px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
</style>
