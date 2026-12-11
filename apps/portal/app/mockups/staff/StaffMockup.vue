<script setup lang="ts">
import MockShell from '~/mockups/task-views/MockShell.vue'
import PeoplePage from '~/pages/admin/people.vue'
import StaffMePage from '~/pages/staff/me.vue'
import StaffTeamPage from '~/pages/staff/team.vue'
import { hrNavOf } from '~/utils/nav'
import { hrMeFor, meFor, mockApiFor, type View } from './data'

/**
 * Staff directory screenshots (docs/design/staff-management-proposal.md, phase 1): the real pages with invented
 * sample data. Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/staff/<view>, where the view is `directory`,
 * `unlinked`, `units`, `grants`, `audit` (an HR admin on Admin → บุคลากร), `admin` (a Yoda administrator without an HR
 * role), `me`, `not-enrolled` or `team`. The page answers the API calls itself (utils/devMockApi).
 */
const route = useRoute()
const VIEWS: View[] = ['directory', 'unlinked', 'units', 'grants', 'audit', 'admin', 'me', 'team', 'not-enrolled']
const view = (VIEWS.includes(route.params.view as View) ? route.params.view : 'directory') as View
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApiFor(view)
const person = meFor(view)
useMe().me.value = person
const hr = hrMeFor(view)
useHr().hr.value = hr
useState('hrMeFor').value = person.id
// people.vue picks its tab from ?tab=.
if (['unlinked', 'units', 'grants', 'audit'].includes(view) && route.query.tab !== view) void navigateTo({ query: { tab: view } }, { replace: true })

const page = view === 'me' || view === 'not-enrolled' ? StaffMePage : view === 'team' ? StaffTeamPage : PeoplePage
const active = view === 'me' || view === 'not-enrolled' ? '/staff/me' : view === 'team' ? '/staff/team' : '/admin/people'
const title = view === 'me' || view === 'not-enrolled' ? 'ข้อมูลของฉัน' : view === 'team' ? 'ทีมของฉัน' : 'บุคลากร'
const crumbs = [{ label: title, to: active }]
useHead({ title: `${view} · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="active" :person="person" :hr="hrNavOf(hr)">
    <component :is="page" />
  </MockShell>
</template>
