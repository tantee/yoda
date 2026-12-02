# infra-control-panel: what Yoda needs (inventory API, dry run, audit)

Status: **requirements for the infra-control-panel repository** (infra assets proposal §9, decision D13, approved
2026-12-02). Yoda's side is built: the infra runner's `infra-panel` collector (`apps/runner/src/infra/collectors.ts`)
reads exactly the shape below. Items 2 and 3 are needed for phase C (changes to test environments), not before.

All three keep the panel's rule: **no credentials, file paths, environment values or container output** ever leave
the panel through these endpoints.

## 1. Inventory API with its own read-only token

### Token

- A new token kind, **inventory** (read only), separate from the CI tokens and the existing consumer token. The
  consumer token is not suitable: it returns connection details.
- Created and revoked by a panel admin, shown once, stored hashed (like the CI tokens). Several may exist (one per
  Yoda instance); each has a label and a last-used time.
- It can call `GET /api/inventory` and `GET /api/inventory/audit` (item 3) and nothing else. Any other endpoint
  answers 403 for it.
- Sent as `Authorization: Bearer <token>`.

### `GET /api/inventory`

Both services that hold instances (appctl and infractl) serve it, each about its own instances. Yoda's source
settings take either or both base URLs (`appctlUrl`, `infractlUrl`) and call `<base>/api/inventory` on each.

Answer `200`, `application/json`:

```json
{
  "version": 1,
  "generatedAt": "2026-12-02T03:00:00Z",
  "host": "docker-test-01",
  "templates": [
    { "name": "appt", "revision": 8 }
  ],
  "instances": [
    {
      "name": "appt-test",
      "environment": "test",
      "template": "appt",
      "revision": 7,
      "status": "running",
      "drift": "template-behind",
      "domains": ["appt.test.example.org"],
      "services": [
        { "name": "api", "image": "registry.example.org/appt/api:1.4.0", "memoryLimit": "1g", "cpuLimit": 1.5, "status": "running" },
        { "name": "db", "image": "postgres:16.4", "memoryLimit": "2g", "cpuLimit": 2, "status": "running" }
      ],
      "routes": [
        { "domain": "appt.test.example.org", "path": "/", "service": "api" }
      ],
      "snapshots": [
        { "name": "before-seed-2026-11-30", "createdAt": "2026-11-30T01:00:00Z" }
      ]
    }
  ],
  "tls": [
    { "domain": "appt.test.example.org", "issuer": "Internal CA", "notAfter": "2027-01-31T00:00:00Z" }
  ]
}
```

Fields (all required unless marked optional; unknown fields are ignored by Yoda, so more can be added later):

| Field | Type | Meaning |
|---|---|---|
| `version` | number | `1`. Bumped only for a breaking change. |
| `generatedAt` | ISO time | When the answer was made. |
| `host` | string, optional | The machine the panel manages (its host name, not an address). |
| `templates[].name`, `.revision` | string, number | Every template and its latest revision. |
| `instances[].name` | string | The instance name (unique on this panel). |
| `instances[].environment` | `"test"`, `"preview"`, `"dev"` or `"prod"`, optional | Default `"test"`. |
| `instances[].template`, `.revision` | string, number | The template and the revision the instance runs. |
| `instances[].status` | string | `running`, `stopped`, `failed`, `creating`, … (the panel's own words). |
| `instances[].drift` | string | `none`, or why the instance differs from its template (`template-behind`, `changed`, …). |
| `instances[].domains` | string[] | Domains routed to the instance. |
| `instances[].services[]` | object | `name`, `image` (with tag or digest), `memoryLimit` and `cpuLimit` (as configured; optional), `status`. |
| `instances[].routes[]` | object | `domain`, `path` (default `/`), `service` (the service name it reaches; optional). |
| `instances[].snapshots[]` | object | `name`, `createdAt`. Names only: no paths. |
| `tls[]` | object | `domain`, `issuer` (optional), `notAfter` (ISO date or time). |

Never in the answer: environment variables or `.env` values, seed or volume paths, compose file contents,
container logs or command output, connection strings, the consumer token's connection details, CI tokens.

Errors: `401` without a valid token, `403` for a token of another kind, `503` while the panel cannot read its own
state (Yoda then reports the run as failed and marks nothing missing).

Size: one answer for the whole panel; Yoda reads up to 8 MB and 5,000 items per source.

### How Yoda maps it

| Panel | Yoda asset |
|---|---|
| `host` | `host` (environment `shared`) |
| each instance | `stack` named after the instance, `runs_on` the host; attributes `panelInstance`, `template`, `templateRevision`, `latestRevision`, `status`, `panelDrift`, `domain`, `snapshots` (count), `lastSnapshotAt` |
| each service | `service` named `<instance>/<service>`, `part_of` the stack; `image`, `memoryLimit`, `cpuLimit`, `status` |
| each route | `endpoint` named `https://<domain><path>`, `secured_by` its TLS domain; the service it reaches is `exposed_by` it |
| each TLS domain | `certificate` named after the domain; `issuer`, `notAfter` (Yoda warns 30 and 7 days ahead) |

## 2. Dry run on the CI `PUT`

The CI endpoint that creates or updates an instance (`PUT` with a CI token, see `docs/ci-previews.md`) takes
`"dryRun": true` in its body:

- It validates the request exactly as a real call would (token scope, template, revision, images, seed choice,
  limits) and answers what **would** change, without pulling images, recreating containers, seeding or touching
  volumes.
- Answer `200`:

```json
{
  "dryRun": true,
  "instance": "appt-test",
  "action": "update",
  "changes": [
    { "field": "image", "service": "api", "from": "registry.example.org/appt/api:1.4.0", "to": "registry.example.org/appt/api:1.5.0" },
    { "field": "revision", "from": 7, "to": 8 },
    { "field": "seed", "from": null, "to": "anonymised-2026-11" }
  ],
  "warnings": ["the db service will be recreated (its image changed)"]
}
```

- `action`: `create`, `update` or `none`. A refused request answers the same error a real call would.
- A dry run is audited (item 3) with `dryRun: true`, and never counts as the instance's last deploy.

## 3. An audit entry per CI call, readable by the inventory token

- Every CI call (dry run or not) writes one entry: `at`, `token` (its label, never the token), `instance`,
  `action` (`create`, `update`, `delete`, `snapshot`, `restore`, …), `dryRun`, `outcome` (`ok`, `refused`,
  `failed`), and a short `reason` for a refusal or failure (no output, paths or env values).
- `GET /api/inventory/audit?since=<ISO time>&instance=<name>` (inventory token) returns the entries newest first,
  at most 500 per call, with `next` for the following page:

```json
{
  "entries": [
    { "at": "2026-12-02T03:10:00Z", "token": "yoda-ci", "instance": "appt-test", "action": "update", "dryRun": false, "outcome": "ok", "reason": null }
  ],
  "next": null
}
```

- Entries are kept at least 90 days.

Yoda's verify step (phase C) reads it to see what the panel actually did after a change.

## Acceptance checklist (for the panel's PR)

- [ ] An admin can create, list (label, last used) and revoke inventory tokens; a token is shown once and stored hashed.
- [ ] `GET /api/inventory` answers the shape above on appctl and on infractl; 401 without a token, 403 with a CI or consumer token.
- [ ] The inventory token gets 403 on every other endpoint.
- [ ] No env values, paths, compose contents, logs or connection details appear in the answer (a test that greps the answer for a seeded secret).
- [ ] `"dryRun": true` on the CI `PUT` changes nothing (no pull, no recreate, no seed) and lists the changes.
- [ ] Each CI call, dry run included, writes one audit entry; `GET /api/inventory/audit` returns them with `since`, `instance` and paging.
- [ ] `docs/ci-previews.md` (or a new doc) documents the inventory token, both endpoints and the dry run.
