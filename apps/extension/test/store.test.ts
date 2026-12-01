import { generateKeyPairSync, createVerify } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CWS_SCOPE, cwsInReview, missing, operationId, publishChrome, publishEdge, StoreError, updatesXml, type Deps } from '../scripts/store'

const ID = 'hcnhkfonaflhcknbhcphbfgpdfmgmibm'
const STORE_ID = 'a'.repeat(32)
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA_KEY = JSON.stringify({ client_email: 'yoda-release@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' })
const zip = join(mkdtempSync(join(tmpdir(), 'store-')), 'yoda-reporter-1.12.0-store.zip')
writeFileSync(zip, 'PK-zip-bytes')

type Call = { url: string; init: RequestInit | undefined }
function fakeFetch(answers: ((call: Call) => Response)[]) {
  const calls: Call[] = []
  const f = (async (url: string, init?: RequestInit) => {
    const call = { url: String(url), init }
    calls.push(call)
    const next = answers.shift()
    if (!next) throw new Error(`unexpected request ${String(url)}`)
    return next(call)
  }) as typeof fetch
  return { f, calls }
}
const json = (status: number, b: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } })
const deps = (f: typeof fetch, log: string[] = []): Deps => ({ fetch: f, sleep: async () => {}, log: (l) => log.push(l), now: () => 1_800_000_000_000 })
const chromeEnv = { CWS_EXTENSION_ID: STORE_ID, CWS_PUBLISHER_ID: 'pub-123', CWS_SERVICE_ACCOUNT_KEY: SA_KEY }
const edgeEnv = { EDGE_PRODUCT_ID: 'd34f98f5-f9b7-42b1-bebb-98707202b21d', EDGE_CLIENT_ID: 'client-1', EDGE_API_KEY: 'edge-secret-key' }

describe('updatesXml', () => {
  it('names the official ID, the manifest version and the CRX', () => {
    const xml = updatesXml('1.12.0', 'https://github.com/tantee/yoda/releases/download/v1.12.0/yoda-reporter-1.12.0.crx')
    expect(xml).toContain(`<app appid='${ID}'>`)
    expect(xml).toContain("version='1.12.0.1000'")
    expect(xml).toContain("codebase='https://github.com/tantee/yoda/releases/download/v1.12.0/yoda-reporter-1.12.0.crx'")
    expect(() => updatesXml('1.12.0', 'http://example.org/x.crx')).toThrow(StoreError)
    expect(() => updatesXml('1.12.0', 'https://example.org/x.crx', null)).toThrow(StoreError)
  })
})

describe('missing', () => {
  it('lists unset or blank names only', () => {
    expect(missing({ A: 'x', B: ' ', C: undefined }, ['A', 'B', 'C'])).toEqual(['B', 'C'])
  })
})

describe('publishChrome', () => {
  it('skips cleanly, naming only the missing variables, when the store is not set up', async () => {
    const log: string[] = []
    const { f, calls } = fakeFetch([])
    expect(await publishChrome(zip, { CWS_EXTENSION_ID: STORE_ID, CWS_SERVICE_ACCOUNT_KEY: SA_KEY }, deps(f, log))).toBe('skipped')
    expect(calls).toHaveLength(0)
    expect(log.join('\n')).toMatch(/missing CWS_PUBLISHER_ID/)
    expect(log.join('\n')).not.toContain('PRIVATE KEY')
  })

  it('signs a JWT for the service account, uploads, waits, publishes', async () => {
    const log: string[] = []
    const { f, calls } = fakeFetch([
      () => json(200, { access_token: 'tok-1', expires_in: 3600 }),
      () => json(200, { uploadState: 'IN_PROGRESS' }),
      () => json(200, { lastAsyncUploadState: 'SUCCEEDED' }),
      () => json(200, { state: 'PENDING_REVIEW' }),
    ])
    expect(await publishChrome(zip, chromeEnv, deps(f, log))).toBe('published')
    // The token request: a JWT bearer grant signed by the service account's key, with the chromewebstore scope.
    const form = new URLSearchParams(String(calls[0]!.init!.body))
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const [h, c, s] = form.get('assertion')!.split('.')
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown>
    expect(claims).toMatchObject({ iss: 'yoda-release@example.iam.gserviceaccount.com', scope: CWS_SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: 1_800_000_000, exp: 1_800_003_600 })
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true)
    // v2 endpoints, the token as a bearer.
    expect(calls[1]!.url).toBe(`https://chromewebstore.googleapis.com/upload/v2/publishers/pub-123/items/${STORE_ID}:upload`)
    expect((calls[1]!.init!.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(calls[2]!.url).toBe(`https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/${STORE_ID}:fetchStatus`)
    expect(calls[3]!.url).toBe(`https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/${STORE_ID}:publish`)
    expect(JSON.parse(String(calls[3]!.init!.body))).toEqual({ publishType: 'DEFAULT_PUBLISH' })
    expect(log.join('\n')).toMatch(/PENDING_REVIEW/)
    expect(log.join('\n')).not.toContain('tok-1')
  })

  it('fails with the store message on a refused upload, a failed upload or a bad ID', async () => {
    const refused = fakeFetch([() => json(200, { access_token: 't' }), () => json(400, { error: { message: 'version must be higher' } })])
    await expect(publishChrome(zip, chromeEnv, deps(refused.f))).rejects.toThrow(/version must be higher/)
    const failed = fakeFetch([() => json(200, { access_token: 't' }), () => json(200, { uploadState: 'FAILED' })])
    await expect(publishChrome(zip, chromeEnv, deps(failed.f))).rejects.toThrow(/FAILED/)
    await expect(publishChrome(zip, { ...chromeEnv, CWS_EXTENSION_ID: 'nope' }, deps(fakeFetch([]).f))).rejects.toThrow(/CWS_EXTENSION_ID/)
    await expect(publishChrome(zip, { ...chromeEnv, CWS_SERVICE_ACCOUNT_KEY: 'not json' }, deps(fakeFetch([]).f))).rejects.toThrow(/not JSON/)
    const google = fakeFetch([() => json(401, { error: 'invalid_grant' })])
    await expect(publishChrome(zip, chromeEnv, deps(google.f))).rejects.toThrow(/refused the service account/)
  })
})

describe('a submission still in review', () => {
  // v1.15.0's stores job: the owner's first submission was in review, and Google answered 400 FAILED_PRECONDITION.
  const notUpdateable = () =>
    json(400, {
      error: {
        code: 400,
        message: 'You may not edit or publish an item that is in review.',
        status: 'FAILED_PRECONDITION',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'NOT_UPDATEABLE', domain: 'chromewebstore.googleapis.com' }],
      },
    })

  it('Chrome: a refused upload is a warning, not a failure', async () => {
    const log: string[] = []
    const warn: string[] = []
    const { f, calls } = fakeFetch([() => json(200, { access_token: 't' }), notUpdateable])
    expect(await publishChrome(zip, chromeEnv, { ...deps(f, log), warn: (l) => warn.push(l) })).toBe('in-review')
    expect(calls).toHaveLength(2)
    expect(warn.join('\n')).toMatch(/still in review.*Actions → Stores → Run workflow/)
  })

  it('Chrome: a refused publish after the upload is a warning too', async () => {
    const warn: string[] = []
    const { f } = fakeFetch([() => json(200, { access_token: 't' }), () => json(200, { uploadState: 'SUCCEEDED' }), notUpdateable])
    expect(await publishChrome(zip, chromeEnv, { ...deps(f), warn: (l) => warn.push(l) })).toBe('in-review')
    expect(warn.join('\n')).toMatch(/uploaded as a draft but not submitted/)
  })

  it('Chrome: without a warn hook the warning is a GitHub annotation in the log', async () => {
    const log: string[] = []
    const { f } = fakeFetch([() => json(200, { access_token: 't' }), notUpdateable])
    expect(await publishChrome(zip, chromeEnv, deps(f, log))).toBe('in-review')
    expect(log.join('\n')).toMatch(/^::warning::Chrome Web Store: an earlier submission/m)
  })

  it('Chrome: other 400s still fail', async () => {
    const { f } = fakeFetch([() => json(200, { access_token: 't' }), () => json(400, { error: { message: 'The manifest version must be higher', status: 'INVALID_ARGUMENT' } })])
    await expect(publishChrome(zip, chromeEnv, deps(f))).rejects.toThrow(/version must be higher/)
    expect(cwsInReview('{"error":{"status":"INVALID_ARGUMENT"}}')).toBe(false)
  })

  it('Edge: InProgressSubmission on upload or publish is a warning', async () => {
    const warn: string[] = []
    const refused = fakeFetch([() => json(409, { errorCode: 'InProgressSubmission', message: 'A submission is in progress' })])
    expect(await publishEdge(zip, edgeEnv, 'n', { ...deps(refused.f), warn: (l) => warn.push(l) })).toBe('in-review')
    const op = fakeFetch([
      () => new Response(null, { status: 202, headers: { location: 'op' } }),
      () => json(200, { status: 'Succeeded' }),
      () => new Response(null, { status: 202, headers: { location: 'op2' } }),
      () => json(200, { status: 'Failed', errorCode: 'InProgressSubmission' }),
    ])
    expect(await publishEdge(zip, edgeEnv, 'n', { ...deps(op.f), warn: (l) => warn.push(l) })).toBe('in-review')
    expect(warn).toHaveLength(2)
  })
})

describe('publishEdge', () => {
  it('skips cleanly when the store is not set up', async () => {
    const log: string[] = []
    expect(await publishEdge(zip, { EDGE_PRODUCT_ID: edgeEnv.EDGE_PRODUCT_ID }, 'n', deps(fakeFetch([]).f, log))).toBe('skipped')
    expect(log.join('\n')).toMatch(/missing EDGE_CLIENT_ID, EDGE_API_KEY/)
  })

  it('uploads the draft, waits, submits it with notes, waits', async () => {
    const log: string[] = []
    const base = `https://api.addons.microsoftedge.microsoft.com/v1/products/${edgeEnv.EDGE_PRODUCT_ID}/submissions`
    const { f, calls } = fakeFetch([
      () => new Response(null, { status: 202, headers: { location: 'op-up' } }),
      () => json(200, { status: 'InProgress' }),
      () => json(200, { status: 'Succeeded' }),
      () => new Response(null, { status: 202, headers: { location: `/v1/products/x/submissions/operations/op-pub` } }),
      () => json(200, { status: 'Succeeded', message: 'Successfully created submission' }),
    ])
    expect(await publishEdge(zip, edgeEnv, 'Yoda Reporter 1.12.0', deps(f, log))).toBe('published')
    expect(calls.map((c) => c.url)).toEqual([`${base}/draft/package`, `${base}/draft/package/operations/op-up`, `${base}/draft/package/operations/op-up`, base, `${base}/operations/op-pub`])
    const h = calls[0]!.init!.headers as Record<string, string>
    expect(h.authorization).toBe('ApiKey edge-secret-key')
    expect(h['x-clientid']).toBe('client-1')
    expect(h['content-type']).toBe('application/zip')
    expect(JSON.parse(String(calls[3]!.init!.body))).toEqual({ notes: 'Yoda Reporter 1.12.0' })
    expect(log.join('\n')).not.toContain('edge-secret-key')
  })

  it('fails with the error code of a failed operation, and explains a 401', async () => {
    const failed = fakeFetch([() => new Response(null, { status: 202, headers: { location: 'op' } }), () => json(200, { status: 'Failed', errorCode: 'InvalidPackage', errors: [{ message: 'bad manifest' }] })])
    await expect(publishEdge(zip, edgeEnv, 'n', deps(failed.f))).rejects.toThrow(/InvalidPackage.*bad manifest/)
    const expired = fakeFetch([() => json(401, { message: 'unauthorized' })])
    await expect(publishEdge(zip, edgeEnv, 'n', deps(expired.f))).rejects.toThrow(/expired API key/)
    await expect(publishEdge(zip, { ...edgeEnv, EDGE_PRODUCT_ID: 'x' }, 'n', deps(fakeFetch([]).f))).rejects.toThrow(/EDGE_PRODUCT_ID/)
  })
})

describe('operationId', () => {
  it('takes a bare ID or the last path segment', () => {
    expect(operationId('abc')).toBe('abc')
    expect(operationId('https://api.example.org/v1/products/p/submissions/operations/xyz')).toBe('xyz')
    expect(() => operationId(null)).toThrow(StoreError)
  })
})
