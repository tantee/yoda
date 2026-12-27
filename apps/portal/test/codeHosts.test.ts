// @vitest-environment happy-dom
import type { CodeHostConnection, ProjectCodeHost, Repo } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from './support/imports'
import { errorKey } from '../app/utils/errors'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import DevProfileDialog from '../app/components/project/DevProfileDialog.vue'
import ReposTab from '../app/components/project/ReposTab.vue'
import CodeHosts from '../app/components/settings/CodeHosts.vue'
import { codeHostSlug, generateSecret, hostState, linkInput } from '../app/utils/codeHosts'

/** 1.9.0, code hosts phase 1: the Code hosts list and the Repository tab's connection picker. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const conn = (over: Partial<CodeHostConnection>): CodeHostConnection => ({
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'gitlab',
  name: 'GitLab',
  type: 'gitlab',
  baseUrl: 'https://gitlab.example.org',
  host: 'https://gitlab.example.org:443',
  credentialType: 'access_token',
  scopeLabel: null,
  isDefault: true,
  enabled: true,
  legacy: true,
  runnerCredentials: 'runner',
  tokenSet: true,
  webhookSecretSet: true,
  secretUnreadable: false,
  envLocked: [],
  botLogin: 'yoda-bot',
  lastWebhookAt: null,
  lastTestAt: null,
  lastTestOk: true,
  repoCount: 3,
  webhookPath: '/api/webhooks/gitlab/00000000-0000-4000-8000-000000000001',
  legacyWebhookPath: '/api/gitlab/webhook',
  appSlug: null,
  installations: [],
  version: 1,
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
})

const HOSTS = [
  conn({}),
  conn({ id: '00000000-0000-4000-8000-000000000002', slug: 'cloud', name: 'Cloud GitLab', baseUrl: 'https://code.example.com', legacy: false, isDefault: false, legacyWebhookPath: null, webhookPath: '/api/webhooks/gitlab/00000000-0000-4000-8000-000000000002', lastTestOk: null, repoCount: 0 }),
]

function stubApi(handler: (url: string, opts?: { method?: string; body?: unknown; query?: unknown }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown; query?: unknown }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useDateFormat', () => ({ relative: (s: string) => `rel(${s})`, dateTime: (s: string) => s }))
  vi.stubGlobal('useNuxtApp', () => ({ $keycloak: { login: vi.fn() } }))
  vi.stubGlobal('navigateTo', vi.fn())
  // ReposTab uses Nuxt's auto-imports (Vue's API, useI18n, utils) without importing them.
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, useI18n, errorKey })) vi.stubGlobal(k, v)
  return api
}

const mountIt = (comp: unknown, props: Record<string, unknown>) =>
  mount(comp as never, {
    props,
    global: { plugins: [createVuetify({ components, directives })], stubs: { ErrorState: true, SkeletonList: true } },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('code host utils', () => {
  it('makes slugs, secrets, states and link inputs', () => {
    expect(codeHostSlug('  Hospital GitLab (clinical)! ')).toBe('hospital-gitlab-clinical')
    expect(generateSecret()).toMatch(/^[\w-]{32}$/)
    expect(generateSecret()).not.toBe(generateSecret())
    expect(hostState({ enabled: false, secretUnreadable: false, baseUrl: 'x', tokenSet: true, lastTestOk: true })).toBe('disabled')
    expect(hostState({ enabled: true, secretUnreadable: true, baseUrl: 'x', tokenSet: true, lastTestOk: true })).toBe('secret_unreadable')
    expect(hostState({ enabled: true, secretUnreadable: false, baseUrl: null, tokenSet: false, lastTestOk: null })).toBe('not_set_up')
    expect(hostState({ enabled: true, secretUnreadable: false, baseUrl: 'x', tokenSet: true, lastTestOk: false })).toBe('failing')
    expect(hostState({ enabled: true, secretUnreadable: false, baseUrl: 'x', tokenSet: true, lastTestOk: null })).toBe('untested')
    expect(linkInput(' https://gitlab.example.org/team/app ')).toEqual({ url: 'https://gitlab.example.org/team/app' })
    expect(linkInput('/team/app.git/')).toEqual({ path: 'team/app' })
    expect(linkInput('app')).toBeNull()
    expect(linkInput('')).toBeNull()
  })
})

describe('System settings › Code hosts', () => {
  it('lists connections with their state, and shows a webhook URL and the 1.8 one for the first GitLab', async () => {
    const api = stubApi((url) => (url === '/admin/code-hosts' ? HOSTS : { action: 'gitlab', ok: true, checks: [] }))
    const w = mountIt(CodeHosts, { refresh: 0, webhookUrl: (p: string) => `https://portal.example.org${p}` })
    await flushPromises()
    const first = w.get('[data-testid="code-host-gitlab"]')
    expect(first.text()).toContain('GitLab')
    expect(first.text()).toContain('codeHosts.legacy')
    expect(first.get('[data-testid="code-host-state"]').text()).toBe('codeHosts.state.connected')
    expect(w.get('[data-testid="code-host-cloud"] [data-testid="code-host-state"]').text()).toBe('codeHosts.state.untested')
    // 1.128.5: repositories linked and no webhook ever: merges show late, and the page says so.
    const silent = HOSTS.filter((c) => c.enabled && !c.lastWebhookAt && c.repoCount > 0).map((c) => c.slug)
    for (const c of HOSTS) expect(w.find(`[data-testid="code-host-no-webhook-${c.slug}"]`).exists(), c.slug).toBe(silent.includes(c.slug))
    // The first GitLab is edited in the settings card below, never deleted.
    expect(w.find('[data-testid="code-host-edit-gitlab"]').exists()).toBe(false)
    expect(w.find('[data-testid="code-host-edit-cloud"]').exists()).toBe(true)

    await w.get('[data-testid="code-host-webhook-gitlab"]').trigger('click')
    const panel = w.get('[data-testid="code-host-webhook-panel-gitlab"]')
    expect((panel.get('[data-testid="code-host-webhook-url-gitlab"] input').element as HTMLInputElement).value).toBe(
      'https://portal.example.org/api/webhooks/gitlab/00000000-0000-4000-8000-000000000001',
    )
    expect(panel.text()).toContain('url=https://portal.example.org/api/gitlab/webhook')

    await w.get('[data-testid="code-host-test-cloud"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/code-hosts/test', { method: 'POST', body: { id: HOSTS[1]!.id } })
  })
})

describe('System settings › Code hosts: GitHub', () => {
  const app = conn({
    id: '00000000-0000-4000-8000-000000000003',
    slug: 'acme',
    name: 'GitHub (acme)',
    type: 'github',
    baseUrl: 'https://github.com',
    credentialType: 'app',
    appSlug: 'yoda-acme',
    legacy: false,
    isDefault: false,
    legacyWebhookPath: null,
    webhookPath: '/api/webhooks/github/00000000-0000-4000-8000-000000000003',
    installations: [
      { id: 77, accountLogin: 'acme', accountType: 'Organization', repositorySelection: 'selected', suspended: false },
      { id: 78, accountLogin: 'acme-labs', accountType: 'Organization', repositorySelection: 'all', suspended: true },
    ],
  })
  const pat = conn({ id: '00000000-0000-4000-8000-000000000004', slug: 'mine', name: 'GitHub (me)', type: 'github', baseUrl: 'https://github.com', credentialType: 'fine_grained_pat', legacy: false, isDefault: false, legacyWebhookPath: null, webhookPath: '/api/webhooks/github/00000000-0000-4000-8000-000000000004' })

  it('shows an App\'s installations with install and refresh, and the webhook steps per kind', async () => {
    const api = stubApi((url) => (url === '/admin/code-hosts' ? [HOSTS[0], app, pat] : {}))
    const w = mountIt(CodeHosts, { refresh: 0, webhookUrl: (p: string) => `https://portal.example.org${p}` })
    await flushPromises()
    expect(w.get('[data-testid="code-host-acme"] [data-testid="code-host-credential"]').text()).toBe('codeHosts.credential.app · yoda-acme')
    expect(w.get('[data-testid="code-host-mine"] [data-testid="code-host-credential"]').text()).toBe('codeHosts.credential.fine_grained_pat')
    const installs = w.get('[data-testid="code-host-installs-acme"]')
    expect(installs.text()).toContain('acme-labs')
    expect(installs.text()).toContain('codeHosts.installSuspended')
    expect(w.get('[data-testid="code-host-install-acme"]').attributes('href')).toBe('https://github.com/apps/yoda-acme/installations/new')
    await w.get('[data-testid="code-host-refresh-acme"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/admin/code-hosts/${app.id}/installations/refresh`, { method: 'POST' })
    await w.get('[data-testid="code-host-webhook-acme"]').trigger('click')
    expect(w.get('[data-testid="code-host-webhook-panel-acme"]').text()).toContain('codeHosts.appWebhook')
    await w.get('[data-testid="code-host-webhook-mine"]').trigger('click')
    expect(w.get('[data-testid="code-host-webhook-panel-mine"]').text()).toContain('codeHosts.githubSteps.2')
  })
})

describe('Project › Repository tab', () => {
  const PROJECT = '00000000-0000-4000-8000-0000000000aa'
  const projectHosts: ProjectCodeHost[] = HOSTS.map((h) => ({ id: h.id, slug: h.slug, name: h.name, type: 'gitlab', host: h.host, baseUrl: h.baseUrl, isDefault: h.isDefault, credentialType: 'access_token', connected: true }))
  const repo: Repo = {
    id: '00000000-0000-4000-8000-0000000000bb',
    projectId: PROJECT,
    externalId: 42,
    gitlabProjectId: 42,
    pathWithNamespace: 'team/app',
    webUrl: 'https://code.example.com/team/app',
    defaultBranch: 'main',
    connection: { id: HOSTS[1]!.id, slug: 'cloud', name: 'Cloud GitLab', type: 'gitlab' },
    createdAt: '2026-12-01T00:00:00.000Z',
  }

  it('shows each repo\'s connection, picks the default, and links a path through the chosen one or a URL by its host', async () => {
    const api = stubApi((url) => {
      if (url.endsWith('/repos')) return [repo]
      if (url.endsWith('/code-hosts')) return projectHosts
      if (url.endsWith('/repo-search')) return { items: [], more: false }
      return {}
    })
    const w = mountIt(ReposTab, { projectId: PROJECT, canManage: true })
    await flushPromises()
    expect(w.get('[data-testid="repo-host"]').text()).toContain('Cloud GitLab')
    expect(w.find('[data-testid="repo-host-select"]').exists()).toBe(true)

    const combo = w.findAllComponents(components.VCombobox).find((c) => c.attributes('data-testid') === 'repo-path')!
    combo.vm.$emit('update:modelValue', 'dept/lab-report')
    await flushPromises()
    await w.get('[data-testid="repo-link"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/repos`, { method: 'POST', body: { path: 'dept/lab-report', connectionId: HOSTS[0]!.id } })

    combo.vm.$emit('update:modelValue', 'https://code.example.com/team/api')
    await flushPromises()
    await w.get('[data-testid="repo-link"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/repos`, { method: 'POST', body: { url: 'https://code.example.com/team/api' } })
  })
})

describe('dev profile stored before 1.85.0 (security re-review 3, F1)', () => {
  const OLD_PROJECT = '00000000-0000-4000-8000-0000000000aa'
  const old: Repo = {
    id: '00000000-0000-4000-8000-0000000000cc',
    projectId: OLD_PROJECT,
    externalId: 43,
    gitlabProjectId: 43,
    pathWithNamespace: 'team/old',
    webUrl: 'https://code.example.com/team/old',
    defaultBranch: 'main',
    connection: null,
    devProfile: { install: 'pnpm i', test: 'pnpm test -- -t "\u0e17\u0e14\u0e2a\u0e2d\u0e1a"', typecheck: 'tsc     --noEmit' },
    devProfileNeedsFix: [
      { command: 'test', problem: 'not_plain_ascii' },
      { command: 'typecheck', problem: 'long_space_run' },
    ],
    role: null,
    createdAt: '2026-12-01T00:00:00.000Z',
  }

  it('the repository list marks the profile, and its page names the commands left out and says why beside each', async () => {
    stubApi((url) => {
      if (url.endsWith('/repos')) return [old]
      if (url.endsWith('/code-hosts')) return []
      return {}
    })
    const list = mountIt(ReposTab, { projectId: OLD_PROJECT, canManage: true })
    await flushPromises()
    expect(list.get('[data-testid="repo-dev-profile-needs-fix"]').attributes('title')).toBe('devProfile.toFix(n=2)')
    list.unmount()

    const page = mount(DevProfileDialog as never, {
      props: { projectId: OLD_PROJECT, repo: old, modelValue: false },
      global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog: { template: '<div><slot /><slot name="actions" /></div>' } } },
      attachTo: document.body,
    })
    await page.setProps({ modelValue: true })
    await flushPromises()
    expect(page.get('[data-testid="dev-profile-needs-fix"]').text()).toBe('devProfile.needsFix(commands=devProfile.test, devProfile.typecheck)')
    expect(page.get('[data-testid="dev-profile-test"]').text()).toContain('devProfile.problem.not_plain_ascii')
    expect(page.get('[data-testid="dev-profile-typecheck"]').text()).toContain('devProfile.problem.long_space_run')
    expect(page.get('[data-testid="dev-profile-install"]').text()).not.toContain('devProfile.problem')
  })
})
