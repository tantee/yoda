import type { Task, WorkItemDetail } from '@yoda/shared'
import { renderToString } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import WorkspacesPanel from '../app/components/workItem/WorkspacesPanel.vue'

// 1.95.1: the work item page says where the design workspace is, or why there is none.

type Ws = NonNullable<WorkItemDetail['workspaces']>
const sa = { key: 'sa', name: { th: 'ออกแบบระบบ', en: 'System design' }, current: true }
const task = (o: Partial<Task>): Task => ({ id: 't1', stepKey: 'sa', type: 'review', state: 'open', title: { th: 'ตรวจความเป็นไปได้', en: 'Review feasibility' }, ...o }) as Task
const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
const render = (workspaces: Ws, tasks: Task[] = []) =>
  renderToString(WorkspacesPanel, { props: { workspaces, tasks }, global: { plugins: [createVuetify({ components })], components: { NuxtLink } } })

describe('WorkItemWorkspacesPanel', () => {
  it('opens each workspace there is', async () => {
    const html = await render({ requirements: 'r1', design: 'd1', designMode: 'workspace', designStep: sa })
    // (v-btn's `to` needs the router to render an address; the buttons are there.)
    expect(html).toContain('side-ws-requirements-open')
    expect(html).toContain('side-ws-design-open')
    expect(html).not.toContain('side-ws-design-note')
  })

  it('a new item: the design opens at the SA step', async () => {
    const html = await render({ requirements: null, design: null, designMode: 'workspace', designStep: { ...sa, current: false } })
    expect(html).toContain('workItems.workspaces.designLater(step=ออกแบบระบบ)')
    expect(html).toContain('workItems.workspaces.noRequirements')
  })

  it('an item started before 1.92.0 at its SA step: turned on from the step, with a link to its open task', async () => {
    const html = await render({ requirements: 'r1', design: null, designMode: 'enable', designStep: sa }, [task({ id: 'ai', type: 'ai', state: 'accepted' }), task({ id: 'rv' })])
    expect(html).toContain('workItems.workspaces.designEnable(step=ออกแบบระบบ)')
    expect(html).toContain('href="/todo/rv"')
    const later = await render({ requirements: 'r1', design: null, designMode: 'enable', designStep: { ...sa, current: false } })
    expect(later).toContain('workItems.workspaces.designEnableLater')
    expect(later).not.toContain('side-ws-design-step')
  })

  it('a workflow with no design step says so', async () => {
    const html = await render({ requirements: null, design: null, designMode: 'none', designStep: null })
    expect(html).toContain('workItems.workspaces.designNone')
    expect(html).toContain('data-mode="none"')
  })
})
