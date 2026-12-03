import type { SavedFile } from './reports'

/**
 * Standalone mode's GitLab settings and its optional direct issue creation. The project URL and the personal access
 * token are what the tester typed: kept in chrome.storage.local (this browser only, never synced), never in the
 * package. Without a token the tester opens GitLab's new-issue page and drags the files in.
 */
export type GitlabSettings = { projectUrl: string; token: string }
const KEY = 'standalone.gitlab'

export async function gitlabSettings(): Promise<GitlabSettings> {
  const v = (await chrome.storage.local.get(KEY))[KEY] as Partial<GitlabSettings> | undefined
  return { projectUrl: typeof v?.projectUrl === 'string' ? v.projectUrl : '', token: typeof v?.token === 'string' ? v.token : '' }
}

export async function saveGitlabSettings(s: GitlabSettings): Promise<void> {
  await chrome.storage.local.set({ [KEY]: { projectUrl: s.projectUrl.trim(), token: s.token.trim() } })
}

export type GitlabDeps = { fetch: typeof fetch }
export type GitlabResult = { ok: true; url: string; iid: number } | { ok: false; error: 'unauthorized' | 'not_found' | 'too_large' | 'network' | 'failed'; status?: number }

/**
 * Creates the issue through GitLab's API: each file goes to /uploads first, then the issue with the description
 * and the upload links. Needs a token with the `api` scope.
 */
export async function createGitlabIssue(
  project: { origin: string; path: string },
  token: string,
  issue: { title: string; description: (links: Record<string, string>) => string },
  files: SavedFile[],
  deps: GitlabDeps = { fetch: (...a) => fetch(...a) },
): Promise<GitlabResult> {
  const api = `${project.origin}/api/v4/projects/${encodeURIComponent(project.path)}`
  const headers = { 'PRIVATE-TOKEN': token }
  const fail = (status: number): GitlabResult => ({ ok: false, error: status === 401 || status === 403 ? 'unauthorized' : status === 404 ? 'not_found' : status === 413 ? 'too_large' : 'failed', status })
  const links: Record<string, string> = {}
  try {
    for (const f of files) {
      const body = new FormData()
      body.append('file', new File([f.blob], f.name, { type: f.type }))
      const res = await deps.fetch(`${api}/uploads`, { method: 'POST', headers, body })
      if (!res.ok) return fail(res.status)
      const up = (await res.json()) as { markdown?: string }
      if (typeof up.markdown === 'string') links[f.id] = up.markdown
    }
    const res = await deps.fetch(`${api}/issues`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: issue.title, description: issue.description(links) }),
    })
    if (!res.ok) return fail(res.status)
    const created = (await res.json()) as { web_url?: string; iid?: number }
    return { ok: true, url: String(created.web_url ?? ''), iid: Number(created.iid ?? 0) }
  } catch {
    return { ok: false, error: 'network' }
  }
}
