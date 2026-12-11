<script setup lang="ts">
import type { Conversation, MyProjectBot } from '@yoda/shared'
import { capCount } from '~/utils/nav'
import { isOwnKind, threadIcon } from '~/utils/chat'

/**
 * The conversation list: the person's own conversations with the assistant (new, search, pin, rename, archive),
 * then the team threads they can see. Archived conversations show only in the archive view or when searching.
 */
const props = defineProps<{
  conversations: Conversation[]
  selectedId: string | null
  /** The list shows archived conversations (the archive view). */
  archived?: boolean
  search?: string
  busy?: boolean
  /** The project bots the person can chat with (1.72.0): their own section, above the person's conversations. */
  bots?: MyProjectBot[]
  /** The project whose bot the open conversation is with. */
  activeBot?: string | null
}>()
const emit = defineEmits<{
  select: [id: string]
  create: []
  rename: [c: Conversation]
  pin: [c: Conversation, pinned: boolean]
  archive: [c: Conversation, archived: boolean]
  'update:search': [q: string]
  'update:archived': [archived: boolean]
  bot: [projectId: string]
}>()
const { t } = useI18n()
const { relative, dateTime } = useDateFormat()

// A project bot's conversations are listed under the bot (one entry per project), not among the person's own.
const own = computed(() => props.conversations.filter(c => isOwnKind(c.kind) && !c.bot))
const botList = computed(() => (props.archived || searching.value ? [] : (props.bots ?? [])))
const team = computed(() => props.conversations.filter(c => !isOwnKind(c.kind)))
const searching = computed(() => !!props.search?.trim())

function subtitle(c: Conversation): string {
  const parts = [c.focusProject?.name ?? (isOwnKind(c.kind) ? '' : t(`chat.kind.${c.kind}`))].filter(Boolean)
  if (c.lastMessageAt) parts.push(relative(c.lastMessageAt))
  return parts.join(' · ')
}
</script>

<template>
  <nav class="thread-list" :aria-label="t('chat.threads')" data-testid="thread-list">
    <div class="thread-list__top">
      <h2 class="thread-list__head text-subtitle-2">{{ archived ? t('chat.list.archived') : t('chat.threads') }}</h2>
      <v-btn
        v-if="!archived"
        color="primary"
        variant="flat"
        size="small"
        prepend-icon="mdi-plus"
        :loading="busy"
        data-testid="conversation-new"
        @click="emit('create')"
      >{{ t('chat.list.new') }}</v-btn>
      <v-btn v-else variant="text" size="small" prepend-icon="mdi-arrow-left" data-testid="conversation-archive-back" @click="emit('update:archived', false)">{{ t('chat.list.back') }}</v-btn>
    </div>
    <div class="px-3 pb-2">
      <v-text-field
        :model-value="search ?? ''"
        density="compact"
        variant="outlined"
        hide-details
        clearable
        prepend-inner-icon="mdi-magnify"
        :placeholder="t('chat.list.search')"
        :aria-label="t('chat.list.search')"
        data-testid="conversation-search"
        @update:model-value="v => emit('update:search', v ?? '')"
      />
    </div>
    <template v-if="botList.length">
      <div class="thread-list__section text-overline" data-testid="thread-section-bots">{{ t('chat.list.bots') }}</div>
      <v-list density="compact" class="py-0" bg-color="transparent">
        <v-list-item
          v-for="b in botList"
          :key="b.projectId"
          :active="b.projectId === activeBot"
          color="primary"
          rounded="lg"
          class="thread-item mx-2 mb-1"
          lines="two"
          data-testid="bot-item"
          @click="emit('bot', b.projectId)"
        >
          <template #prepend>
            <ProjectBotAvatar :name="b.name" :url="b.avatarUrl" :size="28" class="mr-3" />
          </template>
          <v-list-item-title class="thread-item__title" :class="{ 'font-weight-bold': b.unread > 0 }">{{ b.name }}</v-list-item-title>
          <v-list-item-subtitle class="tabular-nums">{{ [b.name !== b.projectName ? b.projectName : t('chat.list.botOf'), b.lastMessageAt ? relative(b.lastMessageAt) : ''].filter(Boolean).join(' · ') }}</v-list-item-subtitle>
          <template #append>
            <span v-if="b.unread > 0" class="thread-unread tabular-nums" :aria-label="t('chat.unread', { n: b.unread })">{{ capCount(b.unread) }}</span>
          </template>
        </v-list-item>
      </v-list>
    </template>
    <p v-if="!conversations.length" class="px-4 py-2 text-body-2 text-medium-emphasis" data-testid="conversation-none">
      {{ searching ? t('chat.list.noMatch') : archived ? t('chat.list.noArchived') : t('chat.list.none') }}
    </p>
    <template v-for="section in [{ key: 'own', items: own }, { key: 'team', items: team }]" :key="section.key">
      <div v-if="section.items.length" class="thread-list__section text-overline" :data-testid="`thread-section-${section.key}`">
        {{ section.key === 'own' ? t('chat.list.mine') : t('chat.list.team') }}
      </div>
      <v-list v-if="section.items.length" density="compact" class="py-0" bg-color="transparent">
        <v-list-item
          v-for="c in section.items"
          :key="c.id"
          :active="c.id === selectedId"
          color="primary"
          rounded="lg"
          class="thread-item mx-2 mb-1"
          lines="two"
          data-testid="thread-item"
          @click="emit('select', c.id)"
        >
          <template #prepend>
            <v-icon :icon="threadIcon(c.kind)" size="20" aria-hidden="true" />
          </template>
          <v-list-item-title class="thread-item__title" :class="{ 'font-weight-bold': c.unread > 0 }">
            <v-icon v-if="c.pinned" icon="mdi-pin" size="14" class="mr-1" :aria-label="t('chat.list.pinned')" data-testid="thread-pinned" />{{ c.title }}
          </v-list-item-title>
          <v-list-item-subtitle class="tabular-nums" :title="c.lastMessageAt ? dateTime(c.lastMessageAt) : undefined">
            <v-icon v-if="c.archived" icon="mdi-archive-outline" size="12" class="mr-1" aria-hidden="true" />{{ subtitle(c) || t(`chat.kind.${c.kind}`) }}
          </v-list-item-subtitle>
          <template #append>
            <span v-if="c.unread > 0" class="thread-unread tabular-nums" :aria-label="t('chat.unread', { n: c.unread })" data-testid="thread-unread">{{ capCount(c.unread) }}</span>
            <v-menu v-if="isOwnKind(c.kind)" location="bottom end">
              <template #activator="{ props: menu }">
                <v-btn
                  v-bind="menu"
                  icon="mdi-dots-vertical"
                  variant="text"
                  size="small"
                  density="comfortable"
                  :aria-label="t('chat.list.actions', { title: c.title })"
                  data-testid="thread-menu"
                  @click.stop
                />
              </template>
              <v-list density="compact">
                <v-list-item prepend-icon="mdi-pencil-outline" :title="t('chat.list.rename')" data-testid="thread-rename" @click="emit('rename', c)" />
                <v-list-item
                  :prepend-icon="c.pinned ? 'mdi-pin-off-outline' : 'mdi-pin-outline'"
                  :title="c.pinned ? t('chat.list.unpin') : t('chat.list.pin')"
                  data-testid="thread-pin"
                  @click="emit('pin', c, !c.pinned)"
                />
                <v-list-item
                  :prepend-icon="c.archived ? 'mdi-archive-arrow-up-outline' : 'mdi-archive-outline'"
                  :title="c.archived ? t('chat.list.unarchive') : t('chat.list.archive')"
                  data-testid="thread-archive"
                  @click="emit('archive', c, !c.archived)"
                />
              </v-list>
            </v-menu>
          </template>
        </v-list-item>
      </v-list>
    </template>
    <div v-if="!archived" class="px-4 py-2">
      <v-btn variant="text" size="small" prepend-icon="mdi-archive-outline" data-testid="conversation-archive-open" @click="emit('update:archived', true)">{{ t('chat.list.showArchived') }}</v-btn>
    </div>
  </nav>
</template>

<style scoped>
.thread-list__top { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 12px 8px 16px; }
.thread-list__head { margin: 0; font-weight: 600; }
.thread-list__section { padding: 8px 16px 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); line-height: 1.6; }
.thread-item__title { white-space: normal !important; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; line-height: 1.35; }
.thread-item :deep(.v-list-item__prepend) { align-self: flex-start; padding-top: 2px; }
.thread-item :deep(.v-list-item__append) { gap: 2px; }
.thread-unread {
  min-width: 22px; height: 20px; padding: 0 6px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center;
  font-size: .75rem; font-weight: 600; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary));
}
</style>
