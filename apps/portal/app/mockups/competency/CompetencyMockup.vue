<script setup lang="ts">
import MockShell from '~/mockups/task-views/MockShell.vue'
import PeoplePage from '~/pages/admin/people.vue'
import CataloguePage from '~/pages/staff/catalogue.vue'
import CyclesPage from '~/pages/staff/cycles.vue'
import SkillsPage from '~/pages/staff/skills.vue'
import { hrNavOf } from '~/utils/nav'
import { hrMeFor, meFor, mockApiFor, type View } from './data'

/**
 * Competency screenshots (docs/design/staff-management-proposal.md, phase 2): the real pages with invented sample
 * data. Registered by `nuxt dev` only (nuxt.config.ts): /_mockups/competency/<view>, where the view is `skills` (a
 * supervisor in the skill revision window), `skill` (the same, for opening a skill), `staff-skills` (a staff member),
 * `catalogue`, `rubrics`, `policies`, `cycles` (the HR admin) or `hr-ai` (a Yoda administrator on Admin → บุคลากร).
 */
const route = useRoute()
const VIEWS: View[] = ['skills', 'skill', 'staff-skills', 'catalogue', 'rubrics', 'policies', 'cycles', 'hr-ai']
const view = (VIEWS.includes(route.params.view as View) ? route.params.view : 'skills') as View
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = mockApiFor(view)
const person = meFor(view)
useMe().me.value = person
const hr = hrMeFor(view)
useHr().hr.value = hr
useState('hrMeFor').value = person.id
const tab = view === 'rubrics' || view === 'policies' ? view : view === 'hr-ai' ? 'grants' : null
if (tab && route.query.tab !== tab) void navigateTo({ query: { tab } }, { replace: true })

const isSkills = view === 'skills' || view === 'skill' || view === 'staff-skills'
const isCatalogue = view === 'catalogue' || view === 'rubrics' || view === 'policies'
const page = isSkills ? SkillsPage : isCatalogue ? CataloguePage : view === 'cycles' ? CyclesPage : PeoplePage
const active = isSkills ? '/staff/skills' : isCatalogue ? '/staff/catalogue' : view === 'cycles' ? '/staff/cycles' : '/admin/people'
const title = isSkills ? 'ทะเบียนทักษะ' : isCatalogue ? 'สมรรถนะและสายงาน' : view === 'cycles' ? 'รอบประเมิน' : 'บุคลากร'
const crumbs = [{ label: title, to: active }]
useHead({ title: `${view} · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="active" :person="person" :hr="hrNavOf(hr)">
    <component :is="page" />
  </MockShell>
</template>
