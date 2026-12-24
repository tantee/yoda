// Test stand-in for Nuxt's `#imports`: Vue's API plus a `useI18n` that echoes keys with their named values,
// a plain `useState` store and a settable `useRoute`.
import { reactive, ref, type Ref } from 'vue'

export * from 'vue'

export function translate(key: string, named?: Record<string, unknown>): string {
  return named && Object.keys(named).length ? `${key}(${Object.entries(named).map(([k, v]) => `${k}=${String(v)}`).join(',')})` : key
}

export function useI18n() {
  return { t: translate, te: () => true, locale: { value: 'th' } }
}

const states = new Map<string, Ref<unknown>>()
export function useState<T>(key: string, init?: () => T): Ref<T> {
  if (!states.has(key)) states.set(key, ref(init ? init() : undefined))
  return states.get(key) as Ref<T>
}
/** `useMe` stand-in: the signed-in person lives in the `me` state, as in the app. */
export function useMe() {
  return { me: useState<{ isAdmin?: boolean; isStaff?: boolean } | null>('me', () => null), refresh: async () => undefined }
}
export function resetStates() {
  states.clear()
}

export const testRoute = reactive({ path: '/' })
export function useRoute() {
  return testRoute
}

/** `useApi` stand-in: records the calls a component makes, and answers them with `setApiResponder`'s function. */
export const apiCalls: { url: string; opts?: unknown }[] = []
let apiResponder: ((url: string, opts?: unknown) => unknown) | null = null
export function setApiResponder(fn: ((url: string, opts?: unknown) => unknown) | null): void {
  apiResponder = fn
}
export function useApi() {
  return async (url: string, opts?: unknown) => {
    apiCalls.push({ url, opts })
    return apiResponder ? apiResponder(url, opts) : undefined
  }
}

/** `useDateFormat` stand-in: ISO strings as they are. */
export function useDateFormat() {
  const same = (v: unknown) => String(v ?? '')
  return { dateTime: same, dateTimeLong: same, date: same, dateShort: same, relative: same }
}

/** Files: nothing is fetched in a server render (a gallery shows its file names); saved files are recorded. */
export const savedFiles: { path: string; name: string }[] = []
export function useUpload() {
  return {
    fetchBlob: async (_id: string): Promise<Blob> => { throw new Error('no files in tests') },
    downloadPath: async (path: string, name: string) => void savedFiles.push({ path, name }),
  }
}

/** Live events (the server-sent stream): nothing arrives in a string render. */
export function useLiveEvents(_fn: (e: unknown) => void, _reload?: () => void): void {}

export { usePollWhile } from '../../app/composables/usePollWhile'
