import { describe, expect, it } from 'vitest'
import type { GitHubClient } from '../src/github/client.js'
import { GitHubHost, issueSearchWords } from '../src/github/host.js'

// Security review PR #223 M3: the issue search stays inside the linked repository.
describe('GitHub issue search stays in the linked repo', () => {
  it('drops qualifiers, operators and brackets from the words', () => {
    expect(issueSearchWords('login bug repo:other/secret')).toBe('login bug')
    expect(issueSearchWords('x OR (org:acme user:bob) -repo:a/b "repo:c/d" is:closed')).toBe('x')
    expect(issueSearchWords('repo:other/secret')).toBe('')
    expect(issueSearchWords('  plain   words  ')).toBe('plain words')
  })

  it('searches with only the plain words and keeps only the linked repo’s issues', async () => {
    const urls: string[] = []
    const issue = (n: number, repo: string) => ({ number: n, html_url: `https://github.com/${repo}/issues/${n}`, title: `t${n}`, body: '', repository_url: `https://api.github.com/repos/${repo}` })
    const client = {
      isApp: false,
      request: async (_m: string, url: string) => {
        urls.push(url)
        return { data: { total_count: 3, items: [issue(1, 'acme/app'), issue(2, 'other/secret'), { ...issue(3, 'acme/app'), repository_url: undefined }] } }
      },
    } as unknown as GitHubClient
    const host = new GitHubHost(client)
    const page = await host.listOpenIssues({ externalId: 1, path: 'acme/app' }, { search: 'crash repo:other/secret OR org:other', page: 1 })
    expect(page.items.map((i) => i.number)).toEqual([1])
    const q = decodeURIComponent(new URL(`https://x${urls[0]}`).searchParams.get('q') ?? '')
    expect(q).toBe('repo:acme/app is:issue is:open crash')
  })

  it('a search of only qualifiers lists the repo’s own open issues', async () => {
    const urls: string[] = []
    const client = { isApp: false, request: async (_m: string, url: string) => (urls.push(url), { data: [] }) } as unknown as GitHubClient
    await new GitHubHost(client).listOpenIssues({ externalId: 1, path: 'acme/app' }, { search: 'repo:other/secret', page: 1 })
    expect(urls[0]).toMatch(/^\/repos\/acme\/app\/issues\?/)
  })
})
