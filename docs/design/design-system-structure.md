# Design system structure

A project has at most one design document (DESIGN.md), written by a read of the code with the topic *Design system* and
confirmed by a person (1.118.0). It has two halves in one text: Markdown for people, and typed values for other features.
This page describes the typed half. The code is [`packages/shared/src/design-system.ts`](../../packages/shared/src/design-system.ts).

## Where it lives

The document is a knowledge entry with `topic: 'design'`: versioned, reviewed and confirmed like any other. Its Markdown
ends with one fenced block:

````markdown
## Design tokens

```json design-system
{ "schema": 1, "apps": [ … ] }
```
````

That block is the only copy of the values. A person who edits the document, as text or in the *Design values* panel, edits
the values; a version whose block is missing or invalid is refused (422 `design_tokens_invalid: <where and why>`).

## Reading it

| From | Use |
|---|---|
| core | `projectDesignSystem(db, projectId)` in `apps/core/src/knowledge/reads.ts` → `ProjectDesignSystem` or null |
| the API | `GET /projects/:id/design-system` → the same, 404 without one |
| a Markdown text | `splitDesignDoc(markdown)` → `{ prose, design, error }`; never throws |

`ProjectDesignSystem` is `{ entryId, version, status, title, markdown, design, updatedAt, noAi, proposalId }`.

A consumer has to check three things:

1. **`status`.** `confirmed` is in force. `draft` means nobody has confirmed the first version yet.
2. **`noAi`.** When true, an AI feature must not use the document.
3. **`design`.** Null when the block can not be read.

`proposalId` names a newer version that waits for a person. Do not use it before it is accepted.

## The structure

`DesignSystem = { schema: 1, apps: DesignApp[] }`, one to five apps. An app is one user interface; a repository can hold
several, and one without an interface has none.

| `DesignApp` field | Holds |
|---|---|
| `repo`, `name` | `group/app` as linked to the project, and what people call the interface |
| `primary` | the project's main interface: at most one app. With none marked, take the first (mock screens keep a neutral look instead, and ask for one to be marked) |
| `designFile` | the design file it was read from first, or null when derived from the code |
| `modes` | `light`, `dark` or both |
| `library`, `icons` | `{ name, version }` of the component and icon libraries, or null |
| `colors[]` | `{ name, value, dark, role, use }`; `role` is one of the list below |
| `typography[]` | `{ name, family, size, weight, lineHeight, letterSpacing, use }`, each part or null |
| `spacing[]`, `radius[]`, `shadow[]` | `{ name, value, dark, use }` |
| `components[]` | `{ name, variants[], use }` |
| `patterns[]` | `{ kind, name, description }`; `kind` is `layout`, `navigation`, `form`, `table`, `dialog` or `other` |
| `wording` | `{ languages[], notes }` or null; the first language is the main one |
| `kit` | optional: how the real controls and the shell look (below) |

Colour roles: `background`, `surface`, `text`, `text-muted`, `primary`, `on-primary`, `secondary`, `accent`, `border`,
`success`, `warning`, `error`, `info`, `other`. Look colours up by role, not by name.

### Source and guess

Every item has `source: { repo, path, line? }` and `guess`. A guess is a value the code does not state. When a person
corrects a value, `guess` becomes false.

### The kit

`kit` holds what drawing a screen needs beyond named scales. Every group is optional, and so is every value in it.

| Group | Values |
|---|---|
| `text` | `h1`, `h2`, `h3`, `body`, `small`, each `{ size, weight, lineHeight }` |
| `button` | `height`, `radius`, `padX`, `size`, `weight`, `uppercase`, `primary`, `secondary` (`solid`, `outline`, `tonal`, `text`) |
| `field` | `height`, `radius`, `variant` (`outlined`, `filled`, `underlined`), `label` (`above`, `floating`, `left`) |
| `table` | `rowHeight`, `headBg`, `headText`, `headWeight`, `lines` (`rows`, `grid`, `none`), `striped` |
| `card` | `radius`, `padding`, `border`, `shadow` |
| `alert` | `radius`, `variant` (`tonal`, `solid`, `outline`) |
| `choice`, `chip`, `tabs`, `dialog` | `radius`, `height` |
| `shell` | `kind` (`sidebar`, `topbar`, `both`, `none`), `navWidth`, `barHeight`, `itemRadius`, `navBg`, `navText`, `activeBg`, `activeText`, `barBg`, `barText`, `brand`, `menu[]` (`{ label, icon }`) |
| `content` | `maxWidth`, `density` (`comfortable`, `compact`) |

A group has one `source` and one `guess` for all its values. `except` names the fields that differ:

```json
{
  "height": "40px",
  "radius": "6px",
  "source": { "repo": "group/app", "path": "src/theme.ts" },
  "guess": false,
  "except": { "height": { "guess": true } }
}
```

`kitSource(group, 'height')` returns the source and guess of one field.

## What a value may be

A value is one line of CSS as the code has it: at most 200 characters, brackets and quotes closed, and no `;`, `{`, `}`,
`<`, `>`, backslash, comment, `url()` or `expression()`. So it can not end a declaration, open a tag or load a file.

It can still mean nothing outside the project: `var(--brand)`, `calc(…)` or a keyword. A consumer that needs a colour or a
length has to parse it and fall back when it can not. `brand`, `menu` labels, names and notes are text: escape them.

## Changing the structure

Add optional fields freely; old documents stay valid. A change that breaks old documents needs a new `schema` number and
a reader for the old one. The instructions that tell the agent what to fill in are `KNOWLEDGE_TOPIC_GUIDE.design` in
[`packages/shared/src/knowledge-reads.ts`](../../packages/shared/src/knowledge-reads.ts); keep them in step.
