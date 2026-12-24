import { computed, onMounted, ref, type Ref } from '#imports'

export const CHAT_LAYOUTS = ['side', 'wide', 'bottom', 'hidden'] as const
export type ChatLayout = (typeof CHAT_LAYOUTS)[number]

const KEY = 'yoda.workspace.chatLayout'

/**
 * 1.117.18: where the workspace chat sits on a desktop: beside the work, wide beside it, below it, or hidden. Remembered
 * on this browser for both workspaces. It does not apply on a phone (the chat is a tab) or when there is no chat.
 */
export function useChatLayout(phone: Ref<boolean>, noChat: Ref<boolean>) {
  const chosen = ref<ChatLayout>('side')
  /** Where "Show chat" puts a hidden chat back. */
  let lastShown: ChatLayout = 'side'
  onMounted(() => {
    try {
      const kept = CHAT_LAYOUTS.find((l) => l === window.localStorage.getItem(KEY))
      if (kept) chosen.value = kept
    } catch {
      // No storage: beside the work.
    }
  })
  function setLayout(l: ChatLayout) {
    if (l === 'hidden' && chosen.value !== 'hidden') lastShown = chosen.value
    chosen.value = l
    try {
      window.localStorage.setItem(KEY, l)
    } catch {
      // Not remembered.
    }
  }
  const canLayout = computed(() => !phone.value && !noChat.value)
  const layout = computed<ChatLayout>(() => (canLayout.value ? chosen.value : 'side'))
  return { canLayout, layout, setLayout, showChat: () => setLayout(lastShown) }
}
