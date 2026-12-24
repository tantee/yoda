<script setup lang="ts">
import type { Bulletin, BulletinAcks } from '@yoda/shared'
import { computed, ref, useApi, useDateFormat, useI18n, watch } from '#imports'
import { errorKey } from '~/utils/errors'
import { initials } from '~/utils/nav'
import MarkdownView from '../MarkdownView.vue'

/**
 * One post of the bulletin board: its author, text (a long one folded) and the reader's acknowledgement. The count opens
 * the names: who has acknowledged, and for the author, the PMs and admins who has not. `busy`: a change is in progress.
 */
const props = defineProps<{ bulletin: Bulletin; busy?: boolean }>()
const emit = defineEmits<{ ack: []; edit: []; pin: []; remove: [] }>()
const { t } = useI18n()
const { relative, dateTime } = useDateFormat()
const api = useApi()

/** The board sits above the project's status: a long post shows its beginning until opened. */
const long = computed(() => props.bulletin.body.length > 400 || props.bulletin.body.split('\n').length > 6)
const unfolded = ref(false)
const textId = computed(() => `bulletin-text-${props.bulletin.id}`)

const namesOpen = ref(false)
const names = ref<BulletinAcks | null>(null)
const namesError = ref('')
let seq = 0
async function loadNames() {
  const mine = ++seq
  try {
    const r = await api<BulletinAcks>(`/projects/${props.bulletin.projectId}/bulletins/${props.bulletin.id}/acks`)
    if (mine !== seq) return
    names.value = r
    namesError.value = ''
  } catch (e) {
    if (mine === seq) namesError.value = t(errorKey(e))
  }
}
watch(namesOpen, (open) => {
  if (open) void loadNames()
})
watch(() => `${props.bulletin.ackedCount}/${props.bulletin.audienceCount}`, () => {
  if (namesOpen.value) void loadNames()
})
const panelId = computed(() => `bulletin-names-${props.bulletin.id}`)
</script>

<template>
  <article class="bulletin" :class="{ 'bulletin--pinned': bulletin.pinned }" :aria-labelledby="`bulletin-title-${bulletin.id}`" data-testid="bulletin">
    <header class="bulletin__head">
      <v-avatar size="36" color="primary-soft" class="bulletin__avatar" aria-hidden="true">{{ initials(bulletin.author.name) }}</v-avatar>
      <div class="bulletin__by">
        <div class="text-body-2 font-weight-medium" data-testid="bulletin-author">{{ bulletin.author.name }}</div>
        <div class="text-caption text-medium-emphasis">
          <span v-if="bulletin.pinned" class="bulletin__pin" data-testid="bulletin-pinned"><v-icon icon="mdi-pin" size="14" aria-hidden="true" /> {{ t('bulletin.pinned') }} · </span>
          <time :datetime="bulletin.createdAt" :title="dateTime(bulletin.createdAt)">{{ relative(bulletin.createdAt) }}</time>
          <span v-if="bulletin.editedAt" data-testid="bulletin-edited"> · {{ t('bulletin.edited', { at: dateTime(bulletin.editedAt) }) }}</span>
        </div>
      </div>
      <div v-if="bulletin.canPin || bulletin.canEdit || bulletin.canDelete" class="bulletin__tools">
        <v-btn
          v-if="bulletin.canPin"
          :icon="bulletin.pinned ? 'mdi-pin-off-outline' : 'mdi-pin-outline'"
          variant="text"
          size="small"
          :disabled="busy"
          :title="t(bulletin.pinned ? 'bulletin.unpin' : 'bulletin.pin')"
          :aria-label="t(bulletin.pinned ? 'bulletin.unpin' : 'bulletin.pin')"
          data-testid="bulletin-pin"
          @click="emit('pin')"
        />
        <v-btn v-if="bulletin.canEdit" icon="mdi-pencil-outline" variant="text" size="small" :disabled="busy" :title="t('bulletin.edit')" :aria-label="t('bulletin.edit')" data-testid="bulletin-edit" @click="emit('edit')" />
        <v-btn v-if="bulletin.canDelete" icon="mdi-delete-outline" variant="text" size="small" :disabled="busy" :title="t('bulletin.delete')" :aria-label="t('bulletin.delete')" data-testid="bulletin-delete" @click="emit('remove')" />
      </div>
    </header>

    <div class="bulletin__text">
      <h3 :id="`bulletin-title-${bulletin.id}`" class="bulletin__title" data-testid="bulletin-title">{{ bulletin.title }}</h3>
      <div :id="textId" :class="{ 'bulletin__fold': long && !unfolded }" data-testid="bulletin-text"><MarkdownView :source="bulletin.body" /></div>
      <v-btn v-if="long" variant="text" color="primary" size="small" class="ml-n3" :aria-expanded="unfolded" :aria-controls="textId" data-testid="bulletin-unfold" @click="unfolded = !unfolded">{{ t(unfolded ? 'bulletin.fold' : 'bulletin.unfold') }}</v-btn>
    </div>

    <footer class="bulletin__foot">
      <v-btn v-if="bulletin.needsAck" color="primary" variant="flat" prepend-icon="mdi-check" class="bulletin__ack" :loading="busy" data-testid="bulletin-ack" @click="emit('ack')">{{ t('bulletin.ack') }}</v-btn>
      <span v-else-if="bulletin.ackedAt" class="bulletin__acked text-body-2" data-testid="bulletin-acked">
        <v-icon icon="mdi-check-circle" color="success" size="18" aria-hidden="true" />{{ t('bulletin.ackedAt', { at: dateTime(bulletin.ackedAt) }) }}
      </span>
      <v-spacer />
      <v-btn
        v-if="bulletin.audienceCount"
        variant="text"
        size="small"
        :append-icon="namesOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'"
        :aria-expanded="namesOpen"
        :aria-controls="panelId"
        class="tabular-nums"
        data-testid="bulletin-count"
        @click="namesOpen = !namesOpen"
      >{{ t('bulletin.ackCount', { n: bulletin.ackedCount, total: bulletin.audienceCount }) }}</v-btn>
    </footer>

    <div v-if="namesOpen" :id="panelId" class="bulletin__names" data-testid="bulletin-names">
      <v-alert v-if="namesError" type="error" variant="tonal" density="compact">{{ namesError }}</v-alert>
      <v-progress-linear v-else-if="!names" indeterminate color="primary" :aria-label="t('stateView.loading')" />
      <template v-else>
        <section v-if="names.pending" data-testid="bulletin-names-pending">
          <h4>{{ t('bulletin.pendingTitle', { n: names.pending.length }) }}</h4>
          <p v-if="!names.pending.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('bulletin.pendingNone') }}</p>
          <ul v-else>
            <li v-for="p in names.pending" :key="p.id">{{ p.name }}</li>
          </ul>
        </section>
        <section data-testid="bulletin-names-acked">
          <h4>{{ t('bulletin.ackedTitle', { n: names.acked.length }) }}</h4>
          <p v-if="!names.acked.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('bulletin.ackedNone') }}</p>
          <ul v-else>
            <li v-for="p in names.acked" :key="p.id">{{ p.name }} <span class="text-caption text-medium-emphasis">{{ dateTime(p.at) }}</span></li>
          </ul>
        </section>
      </template>
    </div>
  </article>
</template>

<style scoped>
.bulletin { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.bulletin--pinned { box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.bulletin__pin { color: rgb(var(--v-theme-primary)); font-weight: 500; }
.bulletin__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 16px 0; }
.bulletin__avatar { flex: none; font-size: .75rem; font-weight: 600; color: rgb(var(--v-theme-on-primary-soft)); }
.bulletin__by { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
.bulletin__tools { display: flex; flex: none; margin-right: -8px; }
.bulletin__text { padding: 12px 16px 0; max-width: 80ch; }
.bulletin__title { margin: 0 0 4px; font-size: 1.0625rem; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.bulletin__fold { max-height: 9rem; overflow: hidden; -webkit-mask-image: linear-gradient(#000 60%, transparent); mask-image: linear-gradient(#000 60%, transparent); }
.bulletin__foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px 16px 12px; }
.bulletin__acked { display: inline-flex; align-items: center; gap: 6px; }
.bulletin__names { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; padding: 12px 16px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.bulletin__names h4 { margin: 0 0 4px; font-size: .875rem; font-weight: 600; }
.bulletin__names ul { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow-y: auto; font-size: .875rem; line-height: 1.8; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .bulletin__ack { flex: 1 1 100%; min-height: 44px; }
}
</style>
