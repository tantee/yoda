# Knowledge from files: screening (1.122.0)

Owner's request: not every attached file should become knowledge; the AI should screen them and summarize, or it grows
too large over time.

## Before

A text file someone uploaded, or submitted with a task, became a confirmed `document` entry with its full text. Files
from workspaces and runners made no entry, but the Knowledge tab listed every file of the project in one flat list.

## How it works

`apps/core/src/knowledge/screen.ts`. A file is **undecided** while `attachments.knowledge_state` is null. There is no
queue table: the job asks for the undecided files, so new files and the backlog of an old project are the same work,
and a stopped run goes on where it was.

1. An arrival queues `knowledge-screen` for the project after 45 seconds, so files that come together are read
   together. `knowledge-screen-sweep` does it every 20 minutes for every active project with files left.
2. The job takes the files of one work item (or of the project itself), oldest first.
3. **Rules, no AI.** A file of a sensitive item is left out. A file whose entry a person edited, checked or shared is
   kept. An older round of a generated file and a file with the same text (SHA-256) as another are left out.
4. **One deep-AI call** for up to 12 of the rest (100,000 characters), with the summaries and other knowledge of the same
   item and the project's design document. Staff's own files go first, in calls of their own (see below). It answers per group of files: `summarize` (new, or into an existing summary) or `skip` with a reason.
5. The answer is applied in one transaction that locks the files again. A file marked *No AI*, or decided by a person,
   during the call drops whatever was written from it. The job queues itself again while files are left.

| State | Meaning |
| --- | --- |
| waiting | not decided yet; `ai_error` when the last try failed |
| summarized | in an AI summary (`knowledge_lineage_id`) |
| kept | its own full text is the entry |
| skipped | left out, by the AI, a rule or a person |
| raw | never screened: no text, a chat file, defect evidence, *No AI* |

`waiting` and `raw` are worked out when read, not stored.

## Decisions

Settled by the owner on 2026-12-25:

- **Confirmed or draft.** A high-confidence summary made only from staff's own files is confirmed without a person
  checking (and never marked as checked by one). Everything else stays a draft in *Needs review*.
- **Search.** A file's full text is not searchable unless someone keeps the file. Searching the summary is enough.

The rest follows from those and from the owner's request:

- **A person's work is not overwritten.** A summary only the AI wrote gets a new version. Once a person edited or
  confirmed it, new text is a proposed version.
- **Clean-up retires, never deletes.** Only an entry that is an unedited, unchecked, unshared copy of the file is
  retired, and only when its file was decided. Decisions, requirements and entries people wrote have no file and are
  never looked at.
- **When it cannot run** (archived, no-AI project, no AI set up, budget used up, 40 calls that day), nothing changes: no
  entries are made and the old ones stay. There is no fallback that adds full text.
- **A person's word is final.** Any member keeps or leaves out a file; the AI does not decide on it again. An entry
  shared beyond the project is taken out by a PM or admin only.
- **Text kept from AI stays kept.** Keeping a *No AI* or sensitive file by hand makes an entry marked *No AI*. Marking a
  file *No AI* later marks its summary too.
- **Exports are not knowledge.** Meeting slides (1.121.0) are kept outside `attachments`, so nothing screens them. The AI
  design review writes findings, not files.

## Staff's own files

`staffOwn` in `screen.ts` is a list of what counts, so a new way to make files does not count until someone adds it.

| Source | Confirmed without a person |
| --- | --- |
| Uploaded to the project, a work item, a task or a topic in Yoda, by an account that is staff | yes, at high confidence |
| Uploaded by a requester | no |
| Result drop box or link of work done outside Yoda (`origin = 'outside'`) | no |
| Copy of a request's file (`origin = 'request'`) | no |
| Made by a workspace, a step's run or an agent task, and test evidence, although a staff member's name is on it | no |
| Chat files | never read |

Three more rules keep other text from getting in sideways:

- A call reads staff's own files only, or it can not confirm anything. A draft written from other files is not shown in
  the first kind of call and can not be its target. The entry's `source_ref` says which kind wrote it
  (`screen:staff:…` or `screen:…`).
- A new version that waits for a person, written from others' files, is not lost when a staff file updates the summary:
  those files are read again onto the new text.
- A file whose text, name or title speaks to the AI about its instructions or its rating (`givesOrders`, English and
  Thai) is treated as not staff's own. This is best effort: a staff member may upload a text someone else wrote, and no
  pattern finds every wording. The source rule does not depend on it.

## Beside repository reads and bulk decisions (1.118.0)

- Screening writes only to entries it made. An entry of a repository read, the design document (`topic = 'design'`)
  and an entry that rests on a repository's file are never replaced, retired, confirmed or proposed over.
- A read may propose a change to a screening summary. While that waits, or once it is accepted, screening leaves the
  summary's text alone and puts its own version beside it.
- Drafts from files are ordinary drafts in the review list, marked *From files*. Confirming keeps the link to the files.
  Discarding one, or accepting *no longer true*, marks its files left out by that person; restoring brings them back.
  Dropping a proposed new version changes nothing for the entry in force or its files.
