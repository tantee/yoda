# Keeping knowledge in step with the code

Linking a repository drafted knowledge once, and nothing compared it with the code again unless an entry came due. Since
1.118.0 a person can start a read at any time, choose what it looks for, and decide on many results together.

## One read

`POST /projects/:id/knowledge/onboarding` takes `{ repoIds?, topics?, review?, note? }`. An empty body reads every linked
repository (at most ten) for the overview and checks existing knowledge.

- **One live read per project.** It is still the `codebase-onboarding` task, so runners need no upgrade. A queued read takes
  another request in. A running one refuses what it does not cover (409 `knowledge_read_running`).
- **Per repository.** `knowledge_onboardings` keeps the topics, whether existing knowledge is checked, the commit the
  branch was at when the run got its brief, and when the read was handed in. `GET /projects/:id/knowledge/repos` compares
  that commit with the branch now: `never`, `current`, `moved`, or `unknown` when the code host does not answer.
- **Time and cost.** A read has no time limit of its own: like every agent task it stops after 60 minutes with no output
  and no tool call, or after 8 hours. The cost guide is $2 for one topic and $1 more for each further one. The agent is
  told the amount; it does not stop a run.

Topics: overview, design system, API, data model, conventions. Left out until they can be done well: security and
permissions, infrastructure and deployment, tests and quality, business glossary. The first two need live systems to be
trusted, and the others mostly repeat the overview.

## What it checks

The brief lists entries to check, at most 60 per read: live project facts and documents that
cite a chosen repository. Entries without a source are checked only when every repository is read. It never includes
decisions (people's, not the code's), shared memory, uploads, "do not send to AI" entries, or an entry whose proposal from
elsewhere still waits.

Entries that came due since a read last had them go first, then those longest without a check or a read. An entry a read
left open goes behind the ones that waited, so the next read takes what this one had no room for. The number left is kept
on the task (`knowledgeLeft`), told to the agent, and shown on the *Knowledge from code* card.

| The agent finds | What happens |
|---|---|
| still correct | marked as checked; nobody is asked anything |
| something changed | a proposed version beside the entry, with the reason and sources |
| no longer true | a proposal to take it out of use, with the reason |
| something new | a draft |

A confirmed entry stays in force until a person accepts. Only a draft that an earlier read wrote and nobody confirmed is
rewritten in place; an edit by a person confirms it, so it is never overwritten. New text with the title of an
existing entry becomes a change of that entry instead of a second copy.

An entry taken out of use keeps its history, is not listed or searched, and can be restored.

## Deciding together

`POST /projects/:id/knowledge/decide` takes `{ action: 'confirm' | 'discard', ids, kinds }`, at most 100 ids. Each entry is
decided in its own transaction through the same functions, permissions and events as one at a time.

- `kinds` defaults to `['new']`. Replacing confirmed text (`changed`) or taking an entry out of use (`retired`) has to be
  named; the portal asks for each with its own unticked checkbox.
- An id stands for the exact text the person saw, because every rewrite has a new id.
- The answer lists what was done and what was skipped, with why: `already`, `changed`, `conflict`, `not_chosen`,
  `not_allowed`, `not_found` or `refused`. Repeating a call changes nothing.

## The design document

One per project; its structure is in [design system structure](design-system-structure.md). A read of some repositories
keeps the apps of the others. Yoda never commits the file to a repository; people download it.
