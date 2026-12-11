// @vitest-environment happy-dom
import type { ProjectBotView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from './support/imports'
import { errorKey } from '../app/utils/errors'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import BotTab from '../app/components/project/BotTab.vue'

/** 1.72.0: the project bot tab, with the Telegram channels. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const PROJECT = '00000000-0000-4000-8000-0000000000b1'
const view = (over: Partial<ProjectBotView> = {}): ProjectBotView => ({
  projectId: PROJECT,
  projectName: 'ระบบแล็บ',
  enabled: true,
  name: 'น้องแล็บ',
  displayName: 'น้องแล็บ',
  greeting: null,
  avatarUrl: null,
  channels: { web: true, lineGroups: true, lineOa: false, telegramGroups: true, telegramBot: true },
  noAi: false,
  archived: false,
  canChat: true,
  canManage: true,
  canSetCredentials: true,
  lineAvailable: true,
  telegramAvailable: true,
  telegramUsername: 'yoda_test_bot',
  groups: [
    { groupId: 'C0000000000000000000000000000grp', channel: 'line', kind: 'group', name: 'ทีมแล็บ LINE', boundBy: 'PM', boundAt: '2026-12-10T00:00:00.000Z' },
    { groupId: '-100777', channel: 'telegram', kind: 'group', name: 'ทีมแล็บ Telegram', boundBy: 'PM', boundAt: '2026-12-10T00:00:00.000Z' },
  ],
  oa: { enabled: false, secretSet: false, tokenSet: false, webhookUrl: null, basicId: null, displayName: null, checkedAt: null, checkResult: null, unreadable: false },
  telegram: { enabled: true, tokenSet: true, username: 'lab_project_bot', name: 'Lab', checkedAt: '2026-12-10T00:00:00.000Z', checkResult: 'ok', unreadable: false },
  ...over,
})

function stubApi(handler: (url: string, opts?: { method?: string; body?: unknown }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useDateFormat', () => ({ dateTime: (s: string) => s }))
  vi.stubGlobal('useRouter', () => ({ push: vi.fn() }))
  for (const [k, v] of Object.entries({ ref, reactive, computed, watch, onMounted, useI18n, errorKey })) vi.stubGlobal(k, v)
  return api
}

const CheckRow = {
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template: '<label><input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)"><slot /><slot name="description" /></label>',
}
const mountIt = () =>
  mount(BotTab as never, {
    props: { projectId: PROJECT },
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: { ErrorState: true, SkeletonDetail: true, ProjectBotAvatar: true, SettingsCopyField: true, ConfirmDialog: true, SettingsReauthDialog: true, CheckRow, 'i18n-t': { template: '<span><slot name="cmd" /><slot name="bot" /></span>' } },
    },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('project bot tab: Telegram', () => {
  it('shows both group kinds with their channel, the Telegram steps and the own bot status', async () => {
    stubApi(() => view())
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="bot-groups"] h2').text()).toBe('bot.groups.titleBoth')
    expect(w.find('[data-testid="bot-group-channel-line"]').exists()).toBe(true)
    expect(w.find('[data-testid="bot-group-channel-telegram"]').exists()).toBe(true)
    expect(w.get('[data-testid="bot-telegram-steps"]').text()).toContain('@yoda_test_bot')
    expect(w.get('[data-testid="bot-telegram-check"]').text()).toBe('bot.telegram.check.ok(name=Lab,username=lab_project_bot,code=ok)')
    expect(w.get('[data-testid="bot-telegram-link"]').attributes('href')).toBe('https://t.me/lab_project_bot')
    // The token is write-only: the field starts empty.
    expect((w.get('[data-testid="bot-telegram-token"] input').element as HTMLInputElement).value).toBe('')
  })

  it('saves the token, registers again, and says why Telegram refused one', async () => {
    let refuse = false
    const api = stubApi((url, opts) => {
      if (url.endsWith('/bot/telegram') && opts?.method === 'PUT' && refuse) throw Object.assign(new Error('x'), { data: { error: 'bad_request', reason: 'telegram_auth_rejected' } })
      return view()
    })
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="bot-telegram-token"] input').setValue('123456:test-token-not-real-xxxxxxxxxxxxxxxx')
    await w.get('[data-testid="bot-telegram-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/bot/telegram`, { method: 'PUT', body: { botToken: '123456:test-token-not-real-xxxxxxxxxxxxxxxx' } })
    expect((w.get('[data-testid="bot-telegram-token"] input').element as HTMLInputElement).value).toBe('')
    await w.get('[data-testid="bot-telegram-recheck"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/bot/telegram/check`, { method: 'POST' })

    refuse = true
    await w.get('[data-testid="bot-telegram-token"] input').setValue('123456:test-wrong-token-not-real-xxxxxxxxxx')
    await w.get('[data-testid="bot-telegram-save"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="bot-error"]').text()).toContain('bot.telegram.check.auth_rejected')
  })

  it('a PM sees the own accounts\' status but not their credential fields (administrators only), and can check again', async () => {
    const api = stubApi(() => view({ canSetCredentials: false, channels: { web: true, lineGroups: true, lineOa: true, telegramGroups: true, telegramBot: true } }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="bot-telegram-admin-only"]').text()).toBe('bot.telegram.adminOnly')
    expect(w.find('[data-testid="bot-telegram-token"]').exists()).toBe(false)
    expect(w.find('[data-testid="bot-telegram-save"]').exists()).toBe(false)
    expect(w.find('[data-testid="bot-telegram-clear"]').exists()).toBe(false)
    expect(w.get('[data-testid="bot-telegram-check"]').text()).toContain('bot.telegram.check.ok')
    expect(w.find('[data-testid="bot-oa-admin-only"]').text()).toBe('bot.oa.adminOnly')
    expect(w.find('[data-testid="bot-oa-secret"]').exists()).toBe(false)
    expect(w.find('[data-testid="bot-oa-save"]').exists()).toBe(false)
    await w.get('[data-testid="bot-telegram-recheck"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/bot/telegram/check`, { method: 'POST' })
  })

  it('says when the token is the main Yoda bot\'s or another project\'s', async () => {
    let reason = 'telegram_main_bot'
    stubApi((url, opts) => {
      if (url.endsWith('/bot/telegram') && opts?.method === 'PUT') throw Object.assign(new Error('x'), { data: { error: 'bad_request', reason } })
      return view()
    })
    const w = mountIt()
    await flushPromises()
    for (const [r, key] of [['telegram_main_bot', 'main_bot'], ['telegram_in_use', 'in_use']]) {
      reason = r!
      await w.get('[data-testid="bot-telegram-token"] input').setValue('123456:test-token-not-real-xxxxxxxxxxxxxxxx')
      await w.get('[data-testid="bot-telegram-save"]').trigger('click')
      await flushPromises()
      expect(w.get('[data-testid="bot-error"]').text()).toContain(`bot.telegram.check.${key}`)
    }
  })

  it('sends the Telegram switches with the settings; the own bot card shows only when it is on', async () => {
    const api = stubApi(() => view({ channels: { web: true, lineGroups: true, lineOa: false, telegramGroups: false, telegramBot: false } }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="bot-telegram"]').exists()).toBe(false)
    expect(w.get('[data-testid="bot-groups"] h2').text()).toBe('bot.groups.title')
    await w.get('[data-testid="bot-telegram-bot"] input').setValue(true)
    expect(w.find('[data-testid="bot-telegram"]').exists()).toBe(true)
    await w.get('[data-testid="bot-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/projects/${PROJECT}/bot`, { method: 'PUT', body: expect.objectContaining({ telegramGroups: false, telegramBot: true }) })
  })
})
