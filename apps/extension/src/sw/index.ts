import { ExtensionSession } from '@yoda/shared'
import { accessToken, yodaFetch } from './api'
import { appendEntries, armTab, captureState, entries, nonceFor, onTabRemoved, onTabUpdated } from './capture-session'
import { purgeOldDrafts } from '../drafts/db'
import { TabChangedError } from '../capture/screenshot'
import { deleteClip, getClip, purgeClips } from '../drafts/clips'
import { clearStaleClip, endClip, jobs, onClipTabNavigated, startClip, stopClip } from './offscreen'
import { armBuffer, bufferState, disarmBuffer, onBufferDisarmed, onBufferTabNavigated, onBufferTabRemoved, saveBuffer } from './buffer'
import { injectCapture } from './inject'
import { editorTabOf, openDrafts, pageMetadata, startReport } from './report-start'
import { getDraft } from '../drafts/db'
import { reopenAfterUpdate } from '../update/check'
import { allRules, deleteMineRule, repoOf, resolveUrl, saveMineRule } from './rules'
import { pickRule } from '../rules/match'
import { onMessage } from './messages'
import { exchangeProfile, removeProfile, updateProfileSettings } from './profiles'
import { applyPolicy, readPolicy } from './policy'
import { initSecrets } from './secrets'
import { getProfile } from './store'

// The service worker keeps no state beyond in-flight promises (plan B3): everything lives in storage.
// Content scripts never read storage (TRUSTED_CONTEXTS), set before anything is written.
const ready = initSecrets()
// Drafts hold the unredacted capture: anything past its 24 hours goes whenever the worker starts.
const purge = () => {
  void purgeOldDrafts(Date.now()).catch(() => 0)
  // A clip is taken into a draft at once; one left behind (a crash in between) goes after an hour.
  void purgeClips(Date.now(), 3600_000).catch(() => 0)
}
purge()
// Managed policy: applied at start and whenever IT changes it.
const policy = () =>
  void readPolicy()
    .then(async ({ policy: p }) => {
      await applyPolicy(p)
      // Video or the buffer turned off: stop what records now (its video would be dropped at save anyway).
      if (!p.allowVideo || !p.allowBuffer) await disarmBuffer('user')
      if (!p.allowVideo) await stopClip()
    })
    .catch(() => {})
policy()
// Reloaded for an update from the popup: the reports that were open get their editors back.
void ready
  .then(() =>
    reopenAfterUpdate({
      storage: chrome.storage.local,
      exists: async (id) => !!(await getDraft(id)),
      isOpen: async (id) => !!(await editorTabOf(id)),
      open: async (id) => void (await chrome.tabs.create({ url: chrome.runtime.getURL(`src/editor/index.html?draft=${id}`), active: false })),
    }),
  )
  .catch(() => [])
chrome.storage.onChanged?.addListener((_changes, area) => area === 'managed' && policy())
chrome.runtime.onStartup?.addListener(() => {
  void initSecrets()
  purge()
})
chrome.runtime.onInstalled?.addListener(() => {
  void initSecrets()
  purge()
})

onMessage(async (m, { sender }) => {
  await ready
  switch (m.type) {
    case 'profile.exchange':
      return exchangeProfile(m) as Promise<{ ok: true } | { ok: false; error: string }>
    case 'profile.remove':
      await removeProfile(m.profileId)
      return { ok: true }
    case 'token.get': {
      // For the editor's upload (decision 14): the token stays in that page's memory only.
      const p = await getProfile(m.profileId)
      if (!p) return { ok: false, error: 'unknown_profile' }
      if (p.needsReconnect) return { ok: false, error: 'reconnect' }
      const token = await accessToken(m.profileId, { force: m.after401 })
      return token ? { ok: true, token, origin: p.url } : { ok: false, error: 'reconnect' }
    }
    case 'session.get': {
      const res = await yodaFetch(m.profileId, '/api/extension/session')
      if (!res.ok) return { ok: false, error: res.status === 401 ? 'reconnect' : `http_${res.status}` }
      return { ok: true, session: ExtensionSession.parse(await res.json()) }
    }
    case 'capture.arm': {
      const tab = await chrome.tabs.get(m.tabId)
      if (!tab.url) return { ok: false, error: 'no_access' }
      try {
        await armTab(m.tabId, tab.url, injectCapture)
      } catch {
        return { ok: false, error: 'injection_failed' }
      }
      return { ok: true, state: await captureState(m.tabId) }
    }
    case 'capture.collected':
      // Only from the tab's current injection: onMessage checked the sender and the nonce.
      if (sender.tab?.id !== undefined) await appendEntries(sender.tab.id, m.entries)
      return { ok: true }
    case 'capture.screenshot':
    case 'capture.region':
    case 'capture.fullPage':
    case 'capture.textOnly': {
      // No profile: standalone mode (no Yoda); the editor saves the report in the browser.
      const kind = ({ 'capture.fullPage': 'fullPage', 'capture.textOnly': 'textOnly', 'capture.region': 'region', 'capture.screenshot': 'screenshot' } as const)[m.type]
      const draftId = 'draftId' in m ? m.draftId : undefined
      try {
        const r = await startReport({ tabId: m.tabId, profileId: m.profileId ?? '', kind, projectId: m.projectId, attach: m.attach, ...(draftId ? { draftId } : {}) })
        return { ok: true, ...r }
      } catch (e) {
        if (e instanceof TabChangedError) return { ok: false, error: 'tab_changed' }
        if (e instanceof Error && (e.message === 'draft_full' || e.message === 'draft_missing')) return { ok: false, error: e.message }
        throw e
      }
    }
    case 'drafts.open':
      return { ok: true, drafts: await openDrafts() }
    case 'video.start':
      return startClip(m)
    case 'video.stop':
      await stopClip()
      return { ok: true }
    case 'video.state':
      await clearStaleClip()
      return { ok: true, clip: (await jobs()).clip ?? null }
    case 'video.failed':
      // The offscreen document could not store the clip: end the job so the next one is not refused as busy.
      await endClip()
      return { ok: true }
    case 'video.done': {
      const job = await endClip()
      const clip = await getClip(m.clipId)
      if (!job || !clip || job.tabId !== m.tabId) {
        await deleteClip(m.clipId)
        return { ok: false, error: 'unknown_clip' }
      }
      const r = await startReport({ tabId: job.tabId, profileId: job.profileId, kind: 'video', projectId: job.projectId, attach: job.attach, video: clip.blob, url: job.url, tainted: job.tainted, taintedBy: job.taintedBy, ...(job.draftId ? { draftId: job.draftId } : {}) })
      // Only once the draft holds it (or has discarded it).
      await deleteClip(m.clipId)
      return { ok: true, ...r }
    }
    case 'buffer.arm':
      // Shorter segments are for the e2e run only: a release build always records 30 s segments.
      return armBuffer({ ...m, segmentMs: import.meta.env.VITE_TARGET === 'e2e' ? m.segmentMs : undefined })
    case 'buffer.disarm':
      await disarmBuffer('user')
      return { ok: true }
    case 'buffer.save':
      return saveBuffer(m.draftId)
    case 'buffer.state':
      return { ok: true, buffer: await bufferState() }
    case 'buffer.disarmed':
      await onBufferDisarmed(m.reason)
      return { ok: true }
    case 'mapping.resolve': {
      const tab = await chrome.tabs.get(m.tabId)
      const url = tab.url ?? ''
      if (!/^https?:/i.test(url)) return { ok: true, resolved: null }
      const resolved = await resolveUrl(url, { refresh: m.refresh, readBuild: async () => repoOf(await pageMetadata(m.tabId)) })
      return { ok: true, resolved }
    }
    case 'mapping.forUrl': {
      if (!/^https?:/i.test(m.url)) return { ok: true, resolved: null }
      return { ok: true, resolved: await resolveUrl(m.url) }
    }
    case 'rules.list':
      return { ok: true, rules: await allRules({ refresh: m.refresh }) }
    case 'rules.saveMine': {
      const r = await saveMineRule(m.rule)
      return r.ok ? r : { ok: false, error: 'invalid', errors: r.errors }
    }
    case 'rules.deleteMine':
      return deleteMineRule(m.id)
    case 'policy.get':
      return { ok: true, ...(await readPolicy()) }
    case 'profile.update':
      return updateProfileSettings(m.profileId, m)
    case 'mapping.test': {
      // The options page's URL tester: the rules as they stand (no refresh), the winner and why.
      const picked = pickRule(m.url, await allRules())
      return { ok: true, picked }
    }
    case 'capture.state':
      return { ok: true, state: await captureState(m.tabId), counts: countsOf(await entries(m.tabId)) }
    default:
      return { ok: false, error: 'not_implemented' }
  }
}, { nonceFor })

const countsOf = (e: Awaited<ReturnType<typeof entries>>) => ({ console: e.console.length, errors: e.console.filter((c) => c.level === 'error' || c.level === 'exception' || c.level === 'rejection').length, failedRequests: e.network.filter((n) => n.failed).length })

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  void onTabUpdated(tabId, change, tab, injectCapture).catch(() => {})
  // A clip records across navigation: each new page is checked (onClipTabNavigated).
  if (change.status === 'loading' || change.url) {
    void onClipTabNavigated(tabId, change.url ?? tab.url).catch(() => {})
    // The buffer too: it runs only on a mapped page known not to be production.
    void onBufferTabNavigated(tabId, change.url ?? tab.url).catch(() => {})
  }
})
chrome.tabs.onRemoved.addListener((tabId) => {
  void onTabRemoved(tabId).catch(() => {})
  void onBufferTabRemoved(tabId).catch(() => {})
})
