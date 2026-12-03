/**
 * The Record click. `permissions.request` needs the click's user activation, so it is called first, with nothing
 * awaited before it (as in connect.ts); the worker never requests permissions. Then the worker starts the clip.
 */
export function onRecordClick<R>(start: () => Promise<R>): Promise<R | { ok: false; error: 'permission_needed' }> {
  const granted = chrome.permissions.request({ permissions: ['tabCapture'] })
  return granted.then((ok): Promise<R | { ok: false; error: 'permission_needed' }> => (ok ? start() : Promise.resolve({ ok: false, error: 'permission_needed' })))
}

/** The start errors the popup names (sw/offscreen.ts, sw/buffer.ts, sw/capture-errors.ts); any other is generic. */
export const START_ERRORS = ['permission_needed', 'production', 'busy', 'unknown_page', 'policy', 'not_mapped', 'not_invoked', 'already_captured', 'restricted_page', 'page_moved', 'stream_failed'] as const

/** The i18n key under popup.error for a failed clip or buffer start. */
export function startErrorKey(error: string | undefined): string {
  return (START_ERRORS as readonly string[]).includes(error ?? '') ? error! : 'capture_failed'
}
