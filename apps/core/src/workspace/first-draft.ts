import { forAi, NFR_CATEGORIES, shown, type WorkspaceModel } from '@yoda/shared'

/**
 * What the AI's first draft of the requirements must hold (1.94.0; the quality bar since 1.117.21): the request the
 * draft turn is given, the code check of what it left out, and the one follow-up that asks for exactly that.
 */

/** What Yoda asks the AI for when the BA step starts (the turn's message; the AI reads English). */
export const DRAFT_REQUEST = `The business analysis step of this work item just started. Draft the requirement from the work item, its request and what Yoda knows, as a first version the BA refines with you. It must be a real starting requirement, not an outline: the BA should correct and extend it, not write it again. Size it to the request (the numbers below are typical for a feature; a small change needs less, a big one more).

What the draft holds:
- goals: 2 to 4, each with the outcome in its detail and how one could tell it was reached. actors: every role that takes part, and the outside systems (system: true), each with what it does. features: 2 to 6, each under its goal.
- A story map: 3 to 6 activities in the order the work happens, each with 2 to 5 steps, and 1 or 2 release slices (the first release holds what the main journey cannot do without).
- stories: usually 5 to 12, more for a big request. Each has role, want, so (a real benefit, not the want again), a priority, its feature, and its activity, step and slice. Cover the whole journey: also the staff side, changing and cancelling, being told about it, and looking up what happened, where the request implies them.
- acceptance criteria: 2 to 4 for each story, each one something a tester could check: the condition, the action and the exact result ("When the slot was taken meanwhile, the page says so and shows the three nearest free slots"). Cover the usual case and the most likely exception or limit. Never "works correctly", "is fast" or "is user-friendly".
- rules: the business rules the work follows (who may, when, how many, what blocks it), each naming its stories.
- flows: REQUIRED, 1 to 3, one for each main journey from end to end. Each has a start, 5 to 12 steps in plain words, at least one decision with two or more ways out (the usual path and the main exception, each edge labelled), and an end for each way it can finish; every node has a lane (the actor who does it) and the flow names the stories it satisfies.
- screens: REQUIRED when people use the result on a screen, usually 3 to 8 and never more than 12: each with a title, its purpose (detail), the stories it shows (at least one), and the states those stories, rules or flows call for (such as empty, error, done). Together they carry a person through each flow. Only list them; Yoda draws the mockups of the main ones right after this draft. When the work has no screens for people (an integration, a batch job), add none and say why in "noScreens" when you hand in.
- nfrs: 3 to 6, each with a category (${NFR_CATEGORIES.join(', ')}) and something to measure or check: security and privacy (who may see which data), performance, usability and accessibility, and the audit trail when personal or business records change.
- entities with their attributes and relations when the request implies data that is kept; terms the team and the requester could read differently; and what is out of scope.

How to work: look up first what the request does not say. Then build it in several apply_ops calls, each at most 30 operations and complete: goals, actors, features, activities and slices; then the stories with their criteria; then rules, non-functional needs, entities, terms and out of scope; then the flows; then the screens. Read what comes back and send refused operations again, corrected.

What is not known: do not invent facts about the organisation (its numbers, policies, systems, names). Where usual practice gives a sensible proposal, write it, start that element's detail with "Assumption:", and add an open question that confirms it. For what nothing answers, add open questions for the requester (add_question, to: requester, with what they block) or for the team; keep each short and plain, answerable by someone outside IT. An open question never replaces the story, flow or screen it is about: draft that with your best proposal.`

/** Does a person work with this story (its role is not one of the model's outside systems)? */
function byPerson(m: WorkspaceModel, role: string): boolean {
  const plain = (s: string) => s.toLowerCase().replace(/^(the|an?)\s+/, '').trim()
  return !m.actors.some((a) => a.system && plain(forAi(a.title)) === plain(role))
}

export type DraftGaps = {
  /** The draft is not finished without these: the follow-up runs for them. */
  required: { what: 'flow' | 'screen'; ask: string }[]
  /** Thin parts worth filling while at it; alone they are no reason for another call. */
  thin: string[]
}

/**
 * What a first draft lacks, as the AI is told it. A draft without stories (a request too empty to draft from) has no
 * gaps: there is nothing to draw. `noScreens` is the AI's stated reason for work without a user interface.
 */
export function draftGaps(m: WorkspaceModel, noScreens = ''): DraftGaps {
  const required: DraftGaps['required'] = []
  const thin: string[] = []
  if (!m.stories.length) return { required, thin }
  const story = (id: string) => `${id} "${shown(m.stories.find((s) => s.id === id)!.title)}"`
  if (!m.flows.length) required.push({ what: 'flow', ask: 'There is no flow. Add 1 to 3 (kind flow), one for each main journey from end to end: a start, 5 to 12 steps, at least one decision with two or more labelled ways out (the usual path and the main exception), an end for each outcome, a lane (actor id) on every node, and the ids of the stories it satisfies.' })
  if (!m.screens.length && !noScreens.trim() && m.stories.some((s) => byPerson(m, forAi(s.role)))) {
    required.push({ what: 'screen', ask: 'There is no screen, and people use this. Add the main ones (kind screen, usually 3 to 8, never more than 12): title, purpose (detail), the ids of the stories each shows, and its states. Only when no person ever sees a screen of this work, add none and say why in "noScreens".' })
  }
  for (const f of m.flows) {
    if (!f.nodes.some((n) => n.type === 'decision')) thin.push(`${f.id} has no decision: show the main exception as a decision with labelled ways out.`)
    if (!f.stories.length) thin.push(`${f.id} names no story: give the ids of the stories it satisfies.`)
  }
  const few = m.stories.filter((s) => s.ac.length < 2).map((s) => story(s.id))
  if (few.length) thin.push(`Fewer than two acceptance criteria (each needs the usual case and the main exception, testable): ${few.join(', ')}.`)
  if (!m.activities.length) thin.push('There is no story map: add 3 to 6 activities with their steps and 1 or 2 release slices, and place every story on it.')
  if (!m.rules.length) thin.push('There is no business rule: add the ones the stories follow (who may, when, how many, what blocks it).')
  if (!m.nfrs.length) thin.push('There is no non-functional need: add security and privacy, performance, usability and accessibility, and audit where records change.')
  if (!m.goals.length) thin.push('There is no goal.')
  if (!m.actors.length) thin.push('There is no actor (and so no lane for the flows).')
  return { required, thin }
}

/** The follow-up's message: exactly what is missing, and how good it must be. */
export function completionRequest(gaps: DraftGaps): string {
  return [
    'Your first draft (the requirement shown above) is not complete yet. Add what is missing; keep everything that is there, and use its ids.',
    `Missing, and required:\n${gaps.required.map((x) => `- ${x.ask}`).join('\n')}`,
    gaps.thin.length ? `Also thin; fill these in where the request supports it:\n${gaps.thin.map((x) => `- ${x}`).join('\n')}` : '',
    'Write it as specifically as the stories: name the real steps, conditions and results of this work, nothing generic. In "reply" say in one or two sentences what you added.',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** What the BA reads when the draft still lacks its flows or screens (nothing is left out without saying so). */
export function incompleteNote(gaps: DraftGaps, lang: 'th' | 'en', why: 'budget' | 'time' | 'failed'): string {
  const th = lang === 'th'
  const words = { flow: 'flow', screen: th ? 'หน้าจอ' : 'screens' }
  const what = gaps.required.map((x) => words[x.what]).join(th ? ' และ ' : ' or ')
  const reason = {
    budget: th ? 'งบ AI ของโครงการไม่พอ' : 'the project’s AI budget does not cover it',
    time: th ? 'ใช้เวลาครบตามที่กำหนด' : 'the time for the draft ran out',
    failed: th ? 'AI ทำส่วนนี้ไม่สำเร็จ' : 'the AI could not finish that part',
  }[why]
  return th ? `ร่างนี้ยังไม่มี ${what} เพราะ${reason} พิมพ์ขอให้ AI เพิ่มในแชต หรือเพิ่มเองบนภาพได้` : `This draft has no ${what} yet: ${reason}. Ask the AI for it in the chat, or add it yourself.`
}
