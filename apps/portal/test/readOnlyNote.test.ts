// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ReadOnlyNote from '../app/components/workspace/ReadOnlyNote.vue'
import { chatClosedKey, handErrorKey, workspaceErrorKey } from '../app/utils/workspace'

// 1.116.2: a finished or cancelled item's workspace (or an archived project's) is read only, and the page says why.

const note = (props: Record<string, unknown>) => mount(ReadOnlyNote as never, { props, global: { plugins: [createVuetify({ components, directives })] } })

describe('the read-only note', () => {
  it('says why core gives no edit right; nothing for an editor', () => {
    expect(note({ canEdit: true, readOnly: null }).find('[data-testid="ws-read-only"]').exists()).toBe(false)
    for (const reason of ['item_done', 'item_cancelled', 'project_archived', 'not_editor']) {
      const w = note({ canEdit: false, readOnly: reason })
      expect(w.find('[data-testid="ws-read-only"]').attributes('data-reason')).toBe(reason)
      expect(w.text()).toContain(`workspace.readOnly.${reason}`)
    }
    // An older core (no reason): the viewer is not an editor.
    expect(note({ canEdit: false }).find('[data-testid="ws-read-only"]').attributes('data-reason')).toBe('not_editor')
  })

  it("core's refusals on a closed workspace read as the same note", () => {
    expect(workspaceErrorKey('item_done', 409)).toBe('workspace.readOnly.item_done')
    expect(workspaceErrorKey('item_cancelled', 409)).toBe('workspace.readOnly.item_cancelled')
    expect(workspaceErrorKey('project_archived', 409)).toBe('workspace.readOnly.project_archived')
    expect(handErrorKey('item_done', 409)).toBe('workspace.readOnly.item_done')
    // The chat column says the same, not "only editors" (an admin on a finished item is one).
    expect(chatClosedKey({ available: false, reason: 'item_done', turnsLeft: 0 })).toBe('workspace.readOnly.item_done')
    expect(chatClosedKey({ available: false, reason: 'not_editor', turnsLeft: 0 })).toBe('workspace.chat.closed.readOnly')
  })
})
