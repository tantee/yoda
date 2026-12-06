<script setup lang="ts">
import { computed, onMounted, ref, useApi, useI18n, useMe } from '#imports'
import type { TaskKudos, TaskKudosList } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * The ทำได้ดี and ขอบคุณทีม on a task (task views §6.2): the server sends only those the viewer may read (their own as
 * receiver or giver; a PM sees the project's). Nothing shows when there are none.
 */
const props = defineProps<{ taskId: string; /** Mockups and tests: the list as given. */ kudos?: TaskKudos[] }>()
const { t, locale } = useI18n()
const { me } = useMe()
const api = useApi()
const loaded = ref<TaskKudos[]>([])
const list = computed(() => props.kudos ?? loaded.value)

onMounted(async () => {
  if (props.kudos) return
  try {
    loaded.value = (await api<TaskKudosList>(`/tasks/${props.taskId}/kudos`))?.kudos ?? []
  }
  catch {
    loaded.value = []
  }
})
const whose = (k: TaskKudos) => {
  const myId = (me.value as { id?: string } | null)?.id
  if (k.receiver.id === myId) return t(`motivation.kudos.fromTo.${k.kind}`, { giver: k.giver.displayName })
  if (k.giver.id === myId) return t(`motivation.kudos.youGave.${k.kind}`, { receiver: k.receiver.displayName })
  return t(`motivation.kudos.between.${k.kind}`, { giver: k.giver.displayName, receiver: k.receiver.displayName })
}
</script>

<template>
  <section v-if="list.length" class="kl" data-testid="kudos-list" :aria-label="t('motivation.kudos.listLabel')">
    <article v-for="k in list" :key="k.id" class="kl__item" data-testid="kudos-item">
      <v-icon :icon="k.kind === 'thanks' ? 'mdi-hand-heart-outline' : 'mdi-star-circle-outline'" color="success" size="22" aria-hidden="true" />
      <div class="kl__body">
        <div class="kl__who">{{ whose(k) }}</div>
        <div v-if="localized(k.taskTitle, locale)" class="kl__task">{{ localized(k.taskTitle, locale) }}</div>
        <div v-if="k.tags.length" class="kl__tags">
          <v-chip v-for="tag in k.tags" :key="tag" size="x-small" color="success" variant="tonal">{{ t(`motivation.tag.${tag}`) }}</v-chip>
        </div>
        <p v-if="k.note" class="kl__note">{{ k.note }}</p>
      </div>
    </article>
  </section>
</template>

<style scoped>
.kl { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.kl__item { display: flex; gap: 10px; padding: 10px 12px; border-radius: 8px; background: rgba(var(--v-theme-success), .06); border: 1px solid rgba(var(--v-theme-success), .25); }
.kl__body { min-width: 0; flex: 1; }
.kl__who { font-size: .875rem; font-weight: 600; }
.kl__task { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.kl__tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.kl__note { margin: 6px 0 0; font-size: .875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
