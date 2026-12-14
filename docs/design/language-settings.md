# Language settings: the AI works in English, people read their own language (1.84.0)

Owner's request: "language talk to UI should be english for effectiveness, but post should translate to language team easier to read."

Before 1.84.0 there was no setting. Prompts told the AI to match the work item's language ("Write in Thai if the work item text is Thai…"). So runner agents, agentic steps and AI-to-AI hand-offs reasoned and wrote in Thai whenever the request was Thai. The portal UI already follows each reader's locale (th/en); this change is about the text the AI writes.

## 1. Three settings, a department default and a project override

| Setting | Key (System settings → AI → Language) | Default | Project override (`projects.language`) |
| --- | --- | --- | --- |
| Working language: prompts, agent instructions, tool descriptions, AI-to-AI hand-offs, agent sessions | `ai.workingLanguage` | `en` | `working` |
| Team language: what a person reads | `ai.teamLanguage` | `th` | `team` |
| Commit-message language | `ai.commitLanguage` | `en` (the usual convention) | `commit` |

A project field that is `null` or missing follows the department (`resolveLanguages` in `packages/shared/src/language.ts`). The PM or an admin sets the override on the project page (Members and settings → ภาษา), and each field can go back to "ตามหน่วยงาน" (department default). Merge request descriptions follow the team language. The admin settings page shows the department defaults as a new "ภาษา" section on the AI page, built from the settings registry like every other field. The settings have no environment variable.

## 2. Working language: what changed

- **Core prompts** carry `workingLanguageRule` (reason, plan and write AI-facing fields in the working language; read the material as it is; quote names and requirement text as written). They also carry `teamLanguageRule` for the parts people read. This covers the drafter (`draftSystemPrompt`, `viewPrompt`), the weekly summary, the agent-result mapping (`applySystemPrompt`), light agent tasks (`lightSystem`), decision briefs (`briefSystemPrompt`), knowledge capture (`captureSystem`), the closing summary (`summarySystem`), topic actions and decision records. The old constants (`SYSTEM_PROMPT`…) stay as the default-language rendering.
- **Runner prompts**: core sends the run's `language` with `get_context_pack`. The runner adds a "Language" block before the pack (`languageRules` in `apps/runner/src/prompt.ts`). L1: work in the working language. L2: what people read (progress notes, `ask_human` questions, details and options, file titles, and for an agent task the report and its summary) is written in the team language. L3: a code run's final summary is in the working language, and Yoda translates it. L4: commits are in the commit language, and product text keeps the project's own language. A core before 1.84 sends no `language`, so the runner adds no block and nothing changes.
- **AI-to-AI hand-offs stay in the working language.** A translated text keeps its original (§4). When stored text goes back into a context pack (`fence` in `knowledge/context-pack.ts`), the model reads the original (`forModel`), not the translation. So the next step, the phase coordinator and a follow-up run read the agent's own English words.
- **Requirement and design content stays faithful.** The agent reads Thai source text as written and quotes it. Only its reasoning and working notes change language.

Structured outputs that are already bilingual keep both fields: `reasonTh` / `reasonEn` in phase plans, workflow selection and adaptive steps. The coordinator's `reasonTh` stays Thai, as before.

## 3. Team-facing output: asked for directly, translated only as a safety net

The rule is to ask the model for the team-language text in the same call (one call). A second call translates only when text still arrives in another language:

| What people read | How it reaches the team language |
| --- | --- |
| Drafts, briefs, decision records, knowledge drafts, closing summaries, actions, weekly summary | Asked for in the team language in the same call |
| Agent-task report and summary, light-task answer, mapped results | Asked for in the team language. At the MCP boundary the summary, report, `partial` and `missing` are translated if they are not |
| Runner progress notes, `ask_human` question, details and options, file titles | Asked for in the team language (L2). Translated at the MCP boundary if they are not |
| A code run's final summary (the task result) | Written in English (L3), translated once in core, with the original kept |
| Merge request description | Translated at `open_merge_request`. The agent's original follows in a closed `<details>` section (GitLab and GitHub show no machine note) |
| Notices quoting runner text (the "AI ของคุณมีคำถาม" notice body) | They quote the already-translated question |
| Agent session view (the agent's own steps) | Stays in the working language. Any step can be translated on demand ("แปลเป็นภาษาของทีม"), cached |
| Secretary chat answers | Unchanged: the chat replies in the language the person writes in |

The translation is `toTeamLanguage` in `apps/core/src/ai/language.ts`:

- **The check (`needsTranslation`).** For a Thai team, a text needs translating when its prose has three or more English words and no Thai at all. Code fences, inline code, URLs, paths, file names and identifiers do not count. A text already in Thai, or code alone, costs nothing.
- **The call.** One fast-model call (`job: fast`, feature `translate:<where>`). Long texts are split at paragraph breaks, and a code fence is never split. The system prompt keeps Markdown, code, identifiers, commands, paths, URLs, references and log lines as they are, and treats the text as data.
- **The cache.** The cache is the `ai_translations` table, keyed by sha256 of the target language and text. A retry or a re-render costs nothing, and rows are pruned after 90 days by the nightly sweep.
- **Failures.** It never throws. With the AI off, over budget or failing, the original text goes through, and a warning is logged: people read English rather than nothing.
- **Machine notes** (`<!--yoda-result …-->` and the like) are taken out before the call and put back unchanged.
- **Runs outside the run's transaction.** The calls happen at the MCP handlers, so no row lock is held during a model call.

### The original behind a toggle

A translated stored text ends with `<!--yoda-original {"lang":"en","text":"…"}-->` (`withOriginal`). Every `>` in the JSON is escaped, so a `-->` in the text cannot end the note. The note is not one of the model notes, so server-side stripping keeps it. In the portal, `MarkdownView` shows a "แปลโดย AI · ดูต้นฉบับ" toggle under the text, and `renderMarkdown` never shows the note as text. Short fields with a hard length limit (a question, a title, a progress note, a summary) keep only the translation.

## 4. Knowledge: stored in the team language (recommended and implemented)

There were two options:

1. **Store English (better for retrieval) with a team-language rendering.** Every entry would hold two texts. People confirm and edit the rendering, so each edit would need a re-translation back to English. The two would drift, and a person would never confirm the text the AI actually reads.
2. **Store the team language** (recommended). The confirmed entry is the one text people read, edit, review and confirm. Retrieval does not suffer: the embedding model is multilingual, and the query side is often Thai anyway (people ask in Thai, and requirements are in Thai). Models read Thai entries well; only *writing* Thai costs more tokens, and knowledge is written far less often than it is read.

Yoda takes option 2. Knowledge capture, decision records and closing summaries are asked for in the team language. A runner's `write_knowledge` follows L2 (people read it). An entry made from a translated runner result also keeps the English original in its note. That note is embedded with the entry, so such entries get bilingual retrieval for free, and the context pack gives the model the original.

## 5. Budget

- Translation calls go through the AI gateway like any call. They count against the project's monthly AI budget and the coordinator's per-item cap (`ai_calls`, `feature = translate:<where>`). A project over budget gets no translation; it gets the original text.
- Translation is skipped when the text already is in the team language. With L2 most team-facing runner text arrives in Thai, so in the usual round the only call is the code run's final summary: one fast call of about 120 system + about 100 input + about 150 output tokens.

**Token saving from English working text (measured on a sample).** The sample is a code round's working text: plan, reasoning, progress note, final summary and an `ask_human` question, written once in English and once in Thai with the same content. It was counted with the `o200k_base` tokenizer as a proxy; Claude's tokenizer splits Thai into at least as many tokens, so the saving is a lower bound.

| Text | English | Thai | Saved |
| --- | ---: | ---: | ---: |
| plan | 72 | 105 | 31% |
| reasoning | 75 | 111 | 32% |
| progress | 22 | 30 | 27% |
| summary | 81 | 133 | 39% |
| ask_human | 26 | 37 | 30% |
| **total** | **276** | **416** | **34%** |

The language block adds about 180 tokens to a runner prompt, once per run (it is cached with the rest of the prompt). The agent's reasoning and notes are most of a round's output tokens, so working in English saves about a third of them. The live T-HIS round in the test plan measures the real figure from `ai_calls` and the runner's reported usage.

## 6. Not in this change

- **Tool approvals.** PR #163 is rewriting the supervisor and the approval card. After it merges, its `purpose` and the supervisor's `reason` shown to people go through the same `toTeamLanguage` (the reason for the agent stays in English).
- **Fixed notice texts.** They are Thai strings, as before; the portal words them per reader.
- **The agent session transcript.** It is not translated as a whole (on demand per step only), since translating every step would cost more than it helps.
