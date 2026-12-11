import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { noRedirectFetch } from '../src/ai/models.js'
import { endpointFingerprint, endpointProblem, hostAllowed, hostOf, isCloudModel, isLocalAddress } from '../src/staff/hr-ai.js'

/** HR AI's "self-hosted only" (D7, security review M1): the host and model, not only the provider type. */
describe('HR AI self-hosted check', () => {
  it('reads the host of a base URL', () => {
    expect(hostOf('http://192.168.1.20:11434/v1')).toBe('192.168.1.20')
    expect(hostOf('http://[::1]:8000/v1')).toBe('::1')
    expect(hostOf('https://API.Together.xyz/v1')).toBe('api.together.xyz')
    expect(hostOf(null)).toBeNull()
    expect(hostOf('not a url')).toBeNull()
  })

  it('counts loopback and private addresses only', () => {
    for (const h of ['localhost', '127.0.0.1', '127.9.9.9', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.10', '::1', 'fd12:3456::1', 'fc00::5', '::ffff:10.0.0.1']) {
      expect(isLocalAddress(h), h).toBe(true)
    }
    for (const h of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '169.254.1.1', '2001:db8::1', 'fe80::1', '::ffff:8.8.8.8', 'ollama', 'api.together.xyz', '10.0.0.1.nip.io', 'gpu.localhost', 'localhost.example.org', 'fd::1', 'fc0::1', 'fc:1::1']) {
      expect(isLocalAddress(h), h).toBe(false)
    }
  })

  it('allows a named host only when it is on the list (exactly)', () => {
    expect(hostAllowed('ollama', ['Ollama'])).toBe(true)
    expect(hostAllowed('ollama.evil.example', ['ollama'])).toBe(false)
    expect(hostAllowed('api.together.xyz', [])).toBe(false)
    expect(hostAllowed(null, ['ollama'])).toBe(false)
  })

  it('spots Ollama cloud models by their tag', () => {
    expect(isCloudModel('local:gpt-oss:120b-cloud')).toBe(true)
    expect(isCloudModel('local:deepseek-v3.1:671b-cloud')).toBe(true)
    expect(isCloudModel('local:kimi-k2:cloud')).toBe(true)
    expect(isCloudModel('local:qwen3:32b')).toBe(false)
    expect(isCloudModel('vllm:Qwen/Qwen3-32B')).toBe(false)
    expect(isCloudModel('local:cloudy-model')).toBe(false)
  })

  it('names the first problem: a cloud provider type, a cloud model, a public host', () => {
    const local = { provider: 'p', type: 'ollama' as const, url: 'http://10.0.0.5:11434/v1', selfHostedType: true, modelId: 'p:qwen3:32b' }
    expect(endpointProblem(local, [])).toBeNull()
    expect(endpointProblem({ ...local, type: 'openai', selfHostedType: false }, [])).toBe('cloud_provider')
    expect(endpointProblem({ ...local, modelId: 'p:gpt-oss:20b-cloud' }, [])).toBe('cloud_model')
    expect(endpointProblem({ ...local, url: 'https://api.together.xyz/v1' }, [])).toBe('public_host')
    expect(endpointProblem({ ...local, url: null }, [])).toBe('public_host')
    expect(endpointProblem({ ...local, url: 'http://ollama:11434/v1' }, ['ollama'])).toBeNull()
  })

  it('fingerprints provider, type, host and model, never anything else', () => {
    const ep = { provider: 'p', type: 'vllm' as const, url: 'http://10.0.0.5:8000/v1', selfHostedType: true, modelId: 'p:m' }
    expect(endpointFingerprint(ep)).toBe('{"provider":"p","type":"vllm","host":"10.0.0.5","model":"p:m"}')
    expect(endpointFingerprint({ ...ep, url: 'http://10.0.0.5:9000/other' })).toBe(endpointFingerprint(ep))
    expect(endpointFingerprint({ ...ep, url: 'http://10.0.0.6:8000/v1' })).not.toBe(endpointFingerprint(ep))
    expect(endpointFingerprint(null)).toBe('none')
  })

  it('N1: the HR AI client refuses redirects instead of following them to another host', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/v1/chat/completions') res.writeHead(307, { location: 'https://api.example.com/v1/chat/completions' }).end()
      else res.writeHead(200).end('ok')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      await expect(noRedirectFetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow()
      expect(await (await noRedirectFetch(`${base}/v1/models`)).text()).toBe('ok')
    } finally {
      server.close()
    }
  })
})
