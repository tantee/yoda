# Runner step files and the template library (1.30.0)

Before 1.30.0 a runner's workflow step saw a work item's files only as extracted text in the context pack. Agent
tasks (1.24.0) already copied their input files into `in/`. This change gives every runner-backed workflow step the
real files, adds a library of file templates the agent fills, and keeps old runners away from steps they cannot
serve.

## 1. Where files go

| Run | Working directory | `in/` and `out/` |
| --- | --- | --- |
| Workflow task run (analyze-repo, code-change, run-tests) | the worktree `<workRoot>/<runId>/<repo>` (or `<runId>/scratch`) | `<workRoot>/<runId>/in` and `<workRoot>/<runId>/out`, **outside the worktree**: nothing in them can be committed. Claude Code gets them with `--add-dir`, Codex as writable roots. The prompt names them by their path relative to the working directory (`../in/shot.png`). |
| Agent task, including a workflow agent step | the run directory | `in/` and `out/` in the run directory, as since 1.24.0. |

The runner removes `in/` and `out/` when the run ends, before the worktree is cleaned up.

## 2. Which files

For a workflow task (`stepFilesOfTask`), in this order:

1. The library template the step names (`fileTemplate` on the template task), under `in/templates/`.
2. The work item's own files: uploaded on the work item, Yoda Tester's screenshots, recordings and logs among them.
   Tester files are labelled by role ("Screenshot of the defect (Yoda Tester)").
3. The files of the earlier steps it depends on (`dependsOn`): files on the accepted, current task, and the kept
   files of workflow agent tasks anchored on it ("From the earlier step: <title>").

Left out: anything "do not send to AI", files removed by retention, everything in a "do not send to AI" project,
and the files of a sensitive defect (its template still goes). Limits (`packages/shared/src/file-templates.ts`): 20
files, 20 MB each, 100 MB in all; what does not fit is listed in the prompt as left out with the reason. Names are
made safe and unique (`notes.txt`, `notes (2).txt`); `templates` is reserved for the folder.

A workflow agent step's agent task gets the same attachments as its `attachmentIds` (and the template apart, as
`fileTemplateId`). An agent task from a preset gets its inputs and the preset's template.

The context pack keeps the extracted text as before; the prompt adds a "Files for this step" section listing every
file (label, path, type, size), asks the agent to look at every image and, for a template, to fill it keeping its
layout and save the result in `out/`.

**Logs.** A Tester console or network log passes `redactLog` whenever AI reads it (the bytes the runner copies and
the text `read_attachment` returns): every query and fragment value and every cookie value (names kept), session ids
(`JSESSIONID`, `;jsessionid=`, `sessionId`), then `redactSecrets` (tokens, keys, passwords, Thai ID and HN numbers).
Patient names cannot be found reliably: **test data must be mock data** (owner decision). The recording buffer is a
video and is sent as stored.

**Each file's own report.** Whatever task names a file, a file of a sensitive defect, or a Yoda Tester file of a
production-site defect, never goes (`withoutWithheldFiles`, by the file's own work item): in workflow steps, agent
task files (`agentTaskFiles`, `inputFiles`) and when a person picks inputs (`attachment_not_usable`).

**Folders.** A repository whose slug would be `in`, `out` or `scratch` (any case) gets `-repo` added, so a worktree
never shares a folder with the step files.

## 3. Template library

`file_templates`: department templates (`project_id` null; admins edit) and project templates (the project's PMs and
admins edit). A key (`^[a-z][a-z0-9-]{1,39}$`) is unique among live templates of its scope; a project template wins
over a department template of the same key. Formats are the artifact formats (md, html, svg, mermaid, csv, pdf,
docx, pptx, xlsx), up to 20 MB. Editing keeps the key; a new file bumps `version`. Archiving keeps the object. A
template marked **do not send to AI** (`no_ai`) is never copied to a runner: a step or preset naming it runs without
it.

- API: `GET|POST /admin/file-templates`, `PUT|DELETE /admin/file-templates/:id`, the same under
  `/projects/:id/file-templates[/:templateId]`, `GET /file-templates/:id/download`.
- Portal: **Admin → AI** (department) and **Project → Members** tab (project), Thai first.
- A workflow template task names one with `"fileTemplate": "<key>"` (only runner-backed AI tasks: a capability or an
  agent). An agent preset names one with `fileTemplate`; the preset then needs the `artifact` output, and the task's
  artifact format is the template's.
- The runner copies it to `in/templates/<file>`; the agent fills it and saves the result in `out/`. For a workflow
  task run the runner hands `out/` back with `attach_artifact` (at most 10 files): stored on the task with the run's
  id (`attachments.run_id`), kept when the run succeeds, deleted when it does not. Agent tasks keep their existing
  artifact flow. The built-in artifact templates are unchanged.

## 4. Old runners

Runners 1.30.0 and later send `files: true` with `list_available_tasks` and `claim_task`. Core does not offer a
workflow step with files to a runner that does not, and refuses its claim (`runner_no_files`): the step waits for a
capable runner. An agent task with input files keeps the 1.24.0 gate (the `tools` flag); one with a template needs
`files: true`.

The task card shows how many files go to the runner. When no runner of the project (its capability, not revoked, its
owner a member or an admin) is new enough, it warns "runner รุ่นนี้รับไฟล์ไม่ได้ อัปเกรดเป็น 1.30.0 ขึ้นไป" with
**รันแบบข้อความอย่างเดียว**: the project's PMs, admins and members in the task's role (an agent task: the people who
may cancel it) may choose to run it text only (`tasks.text_only`, `agent_tasks.text_only`; event `task.text_only`),
and undo that while it waits. A text-only step gets no files and any runner may take it.

## 5. Yoda Tester files (owner decision, 1.30.0)

Tester files may go to AI on every AI path, except a defect from a production site, a sensitive defect, a file or
project marked "do not send to AI". **Core decides "production site"**, never the extension alone: the tester's flag,
or core's production URL rules (application URLs marked production and production-tier environments of the report's
project and the reporter's projects) matching the page URL or a backend origin the report captured
(`reportIsProduction`). New files are `noAi = false` unless the defect is production or sensitive. People with the
right role (the uploader, the project's PMs, admins) may mark any file "do not send to AI"; clearing the flag on a
Tester file of a production-site or sensitive defect is refused (409 `defect_file_kept_from_ai`). Every change of the
flag is recorded (`attachment.no_ai`). Stored files: migration `0046_runner_step_files` leaves a one-time data step
(`pending_data_steps`) that core runs after migrating (`releaseStoredTesterFiles`): reports neither flagged nor
sensitive that match core's production rules now are marked production and keep their files from AI; the others'
Tester files become sendable. See extension-proposal §10.4.
