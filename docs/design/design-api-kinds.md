# The design's API kinds (1.100.0)

The design workspace ([requirements-workspace.md](requirements-workspace.md) §3.2, §5.1) modelled the API as REST
endpoints: a method, a path and three free-text fields. The T-HIS services are GraphQL (`his-service` keeps its schema
in `src/main/resources/graphql/*.graphqls`), so a design of their API had to be written around the model. Since
1.100.0 an API element says which style it is and is modelled the way that style is written.

## The model

An API element (`WsApi`, `packages/shared/src/design-model.ts`) keeps its REST fields and adds:

| Field | What it holds |
| --- | --- |
| `style` | `rest`, `graphql`, `grpc`, `event` or `websocket` |
| `apiKind` | what it is in that style: GraphQL `query`, `mutation`, `subscription`, `type`, `input`, `enum`; gRPC `rpc`, `message`, `enum`; event `event`, `type`; WebSocket `message`, `type`; none for REST (its method) |
| `name` | its name as the code writes it: a GraphQL field or type, `Service.Method`, a topic, a message type |
| `args` | arguments or REST parameters: name, type, required, description, and for REST where it goes (`path`, `query`, `header`, `body`) |
| `members` | a type's or input's fields, an enum's values, an event's payload, a REST response body; each marked new, changed, existing or removed |
| `returns` | the return or response type (`PatientAllergy!`, `[PatientAllergy!]!`) |
| `statuses` | REST status codes with what each means |
| `change` | against what the project has: `new`, `changed` or `reused` |
| `extends` | the schema file or type it extends or reuses |
| `consumers` | the components that consume an event or a message (`component` is its producer) |
| `example` | a made-up example (JSON or SDL), shown as code, never translated |

Every new field has a default, so a version stored before 1.100.0 parses as it was: `style: 'rest'`, its method and
path, its free-text request, response and errors (shown while they hold text). No migration.

What the input accepts (the 1.100.0 security review): a name, an argument's or a field's name and type, `returns` and
`extends` are code on one line, and one that looks like a secret is refused rather than masked. A type is a type
expression only (letters, digits, `[ ] ! < > , ? | ( ) - / *`: no braces, `;`, `=`, `#`, `:` or quotes), so it can never
close the block of the copied SDL, proto or YAML. A design holds at most 1,200 arguments and fields across its APIs
(`DESIGN_LIMITS.apiRowsTotal`). The document writes an example as an indented code block, and the design review view
(`designSections`) does not cut a design at a heading-like line inside a fenced code block, so nothing in an example or
a spec can land in another section. Types also refuse `/` and `*`, so a type cannot comment out the fields after it in
the copied proto.

The re-review added: line breaks are stored as `\n` only (a lone `\r` is a line break to Markdown), and the document
writer, `srsBlock` and `designSections` cut lines at `\r\n`, `\r` and `\n` alike. A design document Yoda wrote from a
workspace is cut only at its own `## ` headings (so `#### API-1 \`QUERY riskScore\`` stays on the API tab) and is shown
with links off; a design a person handed in keeps the heading-word heuristic and its links. `srsEscape` escapes a
leading `#` and a line of only `-` or `=`, so model prose never becomes a heading.

The second re-review added: the requirements and design documents carry no machine-note mark (`noNoteMarks` breaks
every `<!--` and `-->` in their Markdown with a zero-width space; a diagram keeps its `-->` arrows), and `MarkdownView`
does not strip notes from a workspace document (`notes: false` when `diagrams` is set), so an escaped `\<!--meta` in a
detail and a `-->` in an example can no longer remove the example's code indentation, or hide the rest of the document
when the note never closes. The task page shows a workspace document with links off, as the design review does.

A type, an input or an enum (and a gRPC message) serves stories through the operations that use it: the traceability
table, the self-check and the "API serves a story" bar count operations only.

## How the AI picks the style

The design turn's rules say the API follows what the project's code uses, never an assumed REST: the AI reads the
repositories (schema files, controllers or an OpenAPI file, `.proto` files, message listeners, WebSocket handlers)
before adding an API, and never asks the team which style. The prompt also carries a hint made by code
(`detectApiStyles`) from the exploration report and the design's impact list. Before adding an operation or a type,
the AI looks for an existing one: it reuses it (`reused`), extends it (`changed`, the new fields marked `new`,
`extends` naming the file or type), and adds one (`new`) only when nothing fits.

## Reading it

The API tab draws each element as a card (`components/workspace/design/ApiCard.vue`): the badge, the name or path with
its return type, the purpose, new / changed / reused, what it extends, the producer and consumers, and the arguments
and fields as tables, type names linked to the card that defines them. The spec is made by code from the model
(`apiSnippet`, `packages/shared/src/api-spec.ts`): GraphQL SDL, an OpenAPI paths fragment, Protobuf, or an AsyncAPI
channel. It opens highlighted (`highlightCode` returns tokens; the portal draws them as text, never HTML) with a copy
button. The tab filters by kind and by new, changed or reused, groups by style (the most used first), and copies every
shown spec at once.

The design document (`designParts`) lists the API by style, each element with its tables and its spec as a fenced code
block (a fence no backtick run in the content can close). The task's result is that document, so the dev hand-off and
the runner read the same.

## The chat and its language

The design and requirements chats draw the AI's reply as Markdown with links off; long words and paths wrap, code
blocks and tables scroll inside the message, and a step's long path is cut to its end (`shortStepLabel`) with the full
label on hover. Both turns now ask for the reply and summary in the team language (`teamLanguageRule`); the model's
texts stay in English. Translating the reply after the turn remains as the fallback.

## Screenshots

`docs/design/screenshots/design-api-kinds-1.100/`: `before-chat-overflow-th.png` and `before-api-tab-th.png` on
1.99.2; `after-chat-wraps-th.png`, `after-chat-steps-th.png`, `after-api-cards-th.png`, `after-api-card-sdl-th.png`,
`after-api-type-link-th.png` and `after-editor-graphql-th.png` on 1.100.0 (from `/_mockups/design/<view>` under
`nuxt dev`: `chat-long`, `api-graphql`, `edit-api`).
