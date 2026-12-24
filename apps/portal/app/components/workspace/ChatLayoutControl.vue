<script setup lang="ts">
import { computed, nextTick, ref, useI18n } from '#imports'
import { CHAT_LAYOUTS, type ChatLayout } from '~/composables/useChatLayout'

/**
 * 1.117.18: picks where the workspace chat sits. While it is hidden a "Show chat" button stands beside the choices and
 * says when the AI is at work or a turn failed.
 */
const props = defineProps<{ layout: ChatLayout; busy: boolean; error: boolean }>()
const emit = defineEmits<{ pick: [l: ChatLayout]; show: [] }>()
const { t } = useI18n()
const ICONS: Record<ChatLayout, string> = { side: 'mdi-dock-left', wide: 'mdi-arrow-expand-horizontal', bottom: 'mdi-dock-bottom', hidden: 'mdi-eye-off-outline' }
const LABELS: Record<ChatLayout, string> = { side: 'workspace.chat.layout.side', wide: 'workspace.chat.layout.wide', bottom: 'workspace.chat.layout.bottom', hidden: 'workspace.chat.layout.hidden' }
const status = computed(() => (props.busy ? t('workspace.chat.layout.working') : props.error ? t('workspace.chat.layout.failed') : ''))
const group = ref<HTMLElement | null>(null)
/** The pressed button goes away with the hidden state, so the focus moves to the layout it brought back. */
async function show() {
  emit('show')
  await nextTick()
  group.value?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
}
</script>

<template>
  <div class="ws-layout">
    <v-btn v-if="layout === 'hidden'" variant="tonal" color="primary" prepend-icon="mdi-creation-outline" data-testid="ws-chat-show" @click="show">
      {{ t('workspace.chat.layout.show') }}
      <span v-if="status" class="ws-layout__status" data-testid="ws-chat-show-status">
        <v-icon :icon="busy ? 'mdi-dots-horizontal' : 'mdi-alert-circle-outline'" size="16" aria-hidden="true" /> {{ status }}
      </span>
    </v-btn>
    <div ref="group" class="ws-layout__group" role="group" :aria-label="t('workspace.chat.layout.title')" data-testid="ws-chat-layout">
      <v-btn
        v-for="l in CHAT_LAYOUTS"
        :key="l"
        :icon="ICONS[l]"
        size="small"
        :variant="layout === l ? 'tonal' : 'text'"
        :color="layout === l ? 'primary' : undefined"
        :title="t(LABELS[l])"
        :aria-label="t(LABELS[l])"
        :aria-pressed="layout === l ? 'true' : 'false'"
        :data-testid="`ws-chat-layout-${l}`"
        @click="emit('pick', l)"
      />
    </div>
  </div>
</template>

<style scoped>
.ws-layout { display: flex; align-items: center; gap: 8px; }
.ws-layout__group { display: flex; gap: 2px; }
/* As tall as the text buttons on the same row. */
.ws-layout__group .v-btn { width: 36px; height: 36px; }
.ws-layout__status { display: inline-flex; align-items: center; gap: 4px; margin-left: 8px; font-weight: 400; }
</style>
