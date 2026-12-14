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
- **AI-to-AI hand-offs stay in the working language.** Core keeps the original of a text it translated (§3, the original behind a toggle). Every AI step that fences stored text (`fence()`: the context pack, briefings, knowledge capture, decks, topic actions, decision records, the weekly summary, hand-overs, agent tasks) reads that original in its place, but only for the exact text core translated, in the call's project. The AI gateway does the swap for every prompt (`withOriginals`), and for agentic runs (`chat()`) in the system prompt, the messages and every tool result (`withOriginalsDeep`: a fenced text, or a field that is itself one marked text); `buildContextPack` does it too, for the pack a runner reads. A model never sees a mark. So the next step and a follow-up run read the agent's own English words. Any other text, an edited one included, is read as shown.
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
| Tool approvals on the task page (the agent's purpose and why it stopped, Yoda's AI's reason and note) | Translated by the `approval-translate` job after the runner has its answer, kept beside the English (`tool_approvals.shown`), with a toggle to the original. The runner and the approval rules read the English |
| Notices quoting runner text (the "AI ของคุณมีคำถาม" notice body) | They quote the already-translated question |
| Agent session view (the agent's own steps) | Stays in the working language. Any step can be translated on demand ("แปลเป็นภาษาของทีม"), cached |
| Secretary chat answers | Unchanged: the chat replies in the language the person writes in |

The translation is `toTeamLanguage` in `apps/core/src/ai/language.ts`:

- **The check (`needsTranslation`).** For a Thai team, a text needs translating when its prose has three or more English words and no Thai at all. Code fences, inline code, URLs, paths, file names and identifiers do not count. A text already in Thai, or code alone, costs nothing.
- **What the model never sees (`maskForTranslation`).** Before the call, core replaces each of the following with an opaque placeholder (`⟦n⟧`): code fences, inline code, `YODA-*` marker lines, command lines (a `$ ` prompt, or a line starting with a common tool), commands inside a sentence (a listed tool followed by a flag or a verb that changes things), SQL lines and SQL inside a sentence, URLs, e-mail addresses, host names under a common top-level domain, paths and branch names, file names, identifiers, versions, and issue or merge request references. The reply is used only when every placeholder comes back exactly once and in the source's order, and when its prose has no code, URL, e-mail address, host name, command or SQL line, path or `YODA-` marker of its own (every real one was masked). For a Thai team, a reply line with English words and no Thai must be in the source word for word. The reply must also cover the source: as many Markdown blocks, each with the same placeholders and every number of its source block; each long block (80 letters or more) and the whole keep at least 40% of the source's prose, and each short block (12 letters or more) at least 25% (`coversSource`), because later AI steps read the whole original. Then the pieces are put back as they were. Any other reply is no translation, and people read the original. So code, commands and markers are protected in code, not only by the prompt.
- **Parse first, translate for display.** Core parses structured text from the runner's own words before anything is translated. A workflow `submit_result` passes the runner's text to `submitResult` (`YODA-NO-CHANGE:` is read there) and the translation only as the text people read. An agent result is split into its fields first.
- **The call.** One fast-model call (`job: fast`, feature `translate:<where>`). Long texts are split at paragraph breaks, and a code fence is never split. The text is data: the prompt says to translate any instruction in it and never follow it. HTML comments in the reply (a machine note, a mark) are dropped.
- **The cache.** The cache is the `ai_translations` table, keyed by sha256 of the prompt version, the project, the target language and the masked text. Being per project, it gives no cross-project lookup. A retry or a re-render costs nothing, and rows are pruned after 90 days by the nightly sweep.
- **Single flight and failures.** The first caller inserts a `pending` row. A concurrent caller gets the original instead of a second call. A reply that is not a translation is stored as `failed` and not tried again for an hour, so asking again costs nothing.
- **Caps.** At most `TRANSLATE_DAILY_CALLS` (600) model calls per project, or per department for work without a project, in 24 hours, whether or not a budget is set. Calls are reserved before they are made, two per part (the call and the gateway's one retry), under a lock per project, so a burst of concurrent texts cannot pass the cap together. One actor (a person asking on demand, or a runner) may use at most `TRANSLATE_ACTOR_SHARE` (200) of them, and all people together at most `TRANSLATE_PEOPLE_SHARE` (200, a third), so on-demand translation can never use up what runners write for people. A text refused for the cap is not cached as failed. On-demand session translation is also limited per person (20 a minute, 200 an hour) and per run (100 an hour). All these counts live in the database (`ai_translation_log`, kept two days), so every core process and a restart see the same limits.
- **Deadline.** One translation may take at most 20 seconds (`TRANSLATE_TIMEOUT_MS`). The fields of one tool call share that deadline and are translated in parallel, so a slow model cannot hold a progress note or a result past the run's lease.
- **Failures.** It never throws. With the AI off, over budget or the cap, slow or failing, the original text goes through and a warning is logged: people read English rather than nothing.
- **Machine notes** (`<!--yoda-result …-->` and the like) are taken out before the call and put back unchanged.
- **Only for the runner's own live run.** The MCP tools first check that the run belongs to the calling runner and is live (`requireAnyLiveRun`, no lock, no side effects). Any other run gets no translation, and the tool then refuses or answers as before.
- **Never for withheld work.** No text from work on a sensitive defect or a production-site Yoda Tester report (or a phase item of one) goes to the translator (`translationWithheld`). This covers the MCP tools and the session view. Other runner text does go to core's fast-model provider, which may differ from the runner's own model; the project's `noAi` still stops it.
- **Runs outside the run's transaction.** The calls happen at the MCP handlers, so no row lock is held during a model call.

### The original behind a toggle

Core keeps the original of a translated text in its own table, `ai_originals`, never in the text. People and agents can write the text, so a note in it could carry anything. Each translation gets its own row under a random id, and the row is insert-only: no later call can change an original once it is kept. The row records the project and the hash of the exact text shown (`shownText` drops HTML comments and collapses white space). The text ends with a mark that carries only the id: `<!--yoda-translated:ID-->`. A reader uses the original only when the id's row belongs to the same project and its hash matches the text as it is now. So a mark written by a person or an agent, an id copied onto other text, or a text edited since, finds nothing.

- **The portal.** For staff, `MarkdownView` sees the mark and asks `POST /translations/original` (staff only, limited per person). Core answers only when the row under the mark's id was kept for this exact text, in a project the reader sees as staff (department work: any staff). Otherwise the answer is `null` and no toggle shows. When there is an original, "แปลโดย AI · ดูต้นฉบับ" opens it under the text.
- **Models.** The gateway and the context pack read the original under the same check. An edit to the text breaks it, so the edited text is what the next AI step reads.
- **Elsewhere.** `stripMachineNotes` drops the mark, so GitLab, chat and the rendered Markdown never show it.
- **Never cut silently.** A translation longer than its field is not used: people read the original. Where a text must be cut (an approval's purpose, why or Yoda's reason over 500 characters, `ask_human` details over 4,000), it keeps its start and its end with " […] " where the middle was, so a closing warning stays.
- **Short fields.** Fields with a hard length limit (a title, a progress note, a summary, a question, an option) keep only the translation. For `ask_human`, when the question or options were translated, the runner's own question and options are shown in the details under a rule. They stay in the discussion's text and never become an original: the details' original is the runner's details alone.
- **Tool approvals.** What people read of an approval on the task page goes through the same `toTeamLanguage`: the agent's `purpose`, why it stopped for the approval (`await_approval`), and Yoda's AI's reason and note. A job (`approval-translate`) translates them after the runner has its answer, so a translation never holds an approval up. The translations are kept beside the texts as written (`tool_approvals.shown`, each with the text it translates), and the card has a toggle to the original. The columns themselves stay in English: the runner, the agent and the approval rules read those. Work on a sensitive or production-site defect is never translated, and the purpose of a call a hard rule sends to a person (network, secrets, the machine…) is never sent to the translator either, as it never goes to Yoda's AI; its policy reason is. A translation that is missing, refused or stale (the text changed since) is not shown: the card shows the text as written, with no toggle. The notice that asks a person keeps its bilingual wording; its quoted reason stays as written.
- **Retention.** Originals are not pruned: they belong to stored text.

## 4. Knowledge: stored in the team language (recommended and implemented)

There were two options:

1. **Store English (better for retrieval) with a team-language rendering.** Every entry would hold two texts. People confirm and edit the rendering, so each edit would need a re-translation back to English. The two would drift, and a person would never confirm the text the AI actually reads.
2. **Store the team language** (recommended). The confirmed entry is the one text people read, edit, review and confirm. Retrieval does not suffer: the embedding model is multilingual, and the query side is often Thai anyway (people ask in Thai, and requirements are in Thai). Models read Thai entries well; only *writing* Thai costs more tokens, and knowledge is written far less often than it is read.

Yoda takes option 2. Knowledge capture, decision records and closing summaries are asked for in the team language. A runner's `write_knowledge` follows L2 (people read it). An entry made from a translated runner text also has its English original kept by core. The context pack gives the model that original while the entry is unchanged; once a person edits it, the model reads the edited text.

## 5. Budget

- Translation calls go through the AI gateway like any call. They count against the project's monthly AI budget and the coordinator's per-item cap (`ai_calls`, `feature = translate:<where>`). A project over budget, or past the daily cap of 300 translation calls (§3), gets no translation; it gets the original text.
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

- **Fixed notice texts.** They are Thai strings, as before; the portal words them per reader.
- **The agent session transcript.** It is not translated as a whole (on demand per step only), since translating every step would cost more than it helps.

## 7. Security review of PR #166

| # | Finding | What changed |
| --- | --- | --- |
| 1 | A forged or stale `yoda-original` note fed hidden text to later AI steps | The original lives in `ai_originals`, bound to the project and the exact shown text. The text carries a data-free mark. Old notes are no longer read or hidden |
| 2 | MCP tools translated before checking the run | `requireAnyLiveRun` first; no translation for any other run |
| 3 | Failures were not cached; no rate limit | Failed and pending cache rows (single flight), a daily cap per project, and per-person and per-run limits on the session route |
| 4 | Structure protected only by the prompt; markers translated before parsing | Masking with placeholders checked in code; `submitResult` parses the runner's own text; `ask_human` keeps the original question and options |
| 5 | Notes in the translator's reply were kept | Every HTML comment is dropped from the reply |
| 6 | Sensitive-defect work went to the fast model | `translationWithheld` skips sensitive and production-site defect work |
| 7 | Global cache with no version | Key holds the prompt version and the project |
| 8 | The note leaked outside the portal; an unterminated note hid text | The mark is dropped by `stripMachineNotes`; old notes are plain text |
| 9 | Translation could outlast the run's lease | One 20-second deadline per tool call, fields in parallel |

### Re-review of `ca0c843e`

| # | Finding | What changed |
| --- | --- | --- |
| A | A runner could overwrite a kept original through `ask_human` | Originals are insert-only under a random id carried in the mark, and are checked against the project and the exact text. `ask_human` keeps the question and options in the discussion's text, never as an original |
| B | The cap was checked before the call; one person could use it up | Calls are reserved, in parts, under a lock per project before they are made; each actor gets at most 100 |
| C | Placeholder order and new code in the reply were not checked | Order is checked; code, URLs, command lines, paths and markers in the reply's prose are refused |
| D | `/translations/original` was open to non-staff and looked up by text across projects | Staff only, `staffSeesProject`, lookup by the mark's id, rate limited per person |
| E | The rate limiter was in memory | Limits are counted in `ai_translation_log` |
| F | Only the context pack read originals | The AI gateway swaps fenced stored texts for their originals in every prompt |

### Re-review 2 of `e20c4608`

| # | Finding | What changed |
| --- | --- | --- |
| C′ | The reply check missed e-mail links, SQL and unlisted commands | E-mail addresses, host names, SQL lines, `$ ` lines and more tools are masked in the source and refused in the reply; for a Thai team, a new English-only line is refused |
| G | A translation could drop part of the source while later AI steps read the whole original | `coversSource`: same number of blocks, at least 40% of each long block's prose and of the whole; otherwise people read the original |
| B′ | Three actors could use up a project's cap; retries were not reserved | People together get a third of the cap, so runners' writes keep the rest; each part reserves two calls |
| F′ | `chat()` did not apply `withOriginals` | Agentic runs resolve originals in the system prompt, the messages and every tool result; no mark reaches a model |

A person's approval does not yet make the approved translation the authority (the review's other suggestion for G); the coverage check makes an omission unlikely, and the original stays one click away.

### Re-review 3 of `5d545eaa`

| # | Finding | What changed |
| --- | --- | --- |
| 1a | Approval translations were cut silently to 500 characters | A translation longer than its field is not used (the original is shown). Approval translations have no limit; the texts as written are clipped with a visible " […] " that keeps the end; `ask_human` details too |
| C′ | Inline commands or SQL in a Thai sentence passed | Commands inside a sentence (a listed tool with a flag or a changing verb, `sudo`) and SQL inside a sentence are masked in the source and refused in a reply, for either team language |
| G | Short blocks were not checked | Each block keeps its placeholders and numbers; a short block keeps at least 25% of its prose |
| 1b | The card showed translations; hard-rule purposes went to the fast model | A missing or stale translation shows the text as written; a hard-rule call's purpose is not translated |
