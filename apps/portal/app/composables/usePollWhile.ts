import { onScopeDispose, watch } from 'vue'

/** Calls `read` every `ms` while `on` holds (a page waiting for work that runs in core), until the component goes. */
export function usePollWhile(on: () => boolean, read: () => void, ms = 5000): void {
  let timer: ReturnType<typeof setInterval> | null = null
  const stop = () => {
    if (timer) clearInterval(timer)
    timer = null
  }
  watch(
    on,
    (now) => {
      stop()
      if (now) timer = setInterval(read, ms)
    },
    { immediate: true },
  )
  onScopeDispose(stop)
}
