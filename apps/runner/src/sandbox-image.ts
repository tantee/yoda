import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess } from './executors/process.js'

/**
 * 1.80.0: the check image is on this machine before the agent needs it (docs/design/runner-supervised-approvals.md).
 *
 * T-HIS round 8: the agent's first `yoda-check install` ended with exit 127 and a line the agent could not act on.
 * Docker had to pull `eclipse-temurin:21-jdk@sha256:…` and asked the credential helper the owner's
 * `~/.docker/config.json` names (`credsStore: osxkeychain`), which is not installed: `docker: error getting
 * credentials - err: exec: "docker-credential-osxkeychain": executable file not found in $PATH`. A public image needs
 * no credentials at all.
 *
 * Now the runner pulls the image when the run starts. If the pull fails on the credential helper, it pulls again with
 * a configuration of its own that keeps the engine's context (which daemon) and names no credentials, which is enough
 * for a public image. If the image still cannot be had, the agent gets no `yoda-check` and the task says why, in
 * plain words, instead of an exit code.
 */

export type ImageReady = { ok: true; env: Record<string, string>; pulled: boolean; cleanup: () => Promise<void> } | { ok: false; why: string }

const CREDENTIAL_ERROR = /error getting credentials|docker-credential-[\w-]+|credential helper/i

/** The engine's own config folder (`DOCKER_CONFIG` or `~/.docker`). */
const dockerConfigDir = (env: NodeJS.ProcessEnv) => env.DOCKER_CONFIG || join(env.HOME || homedir(), '.docker')

/**
 * A docker config of the runner's own: the engine's current context (so the same daemon is used: Docker Desktop,
 * OrbStack, colima) and its contexts, but no credential store or helpers.
 */
async function anonymousDockerConfig(env: NodeJS.ProcessEnv): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-docker-'))
  await chmod(dir, 0o700)
  const own = dockerConfigDir(env)
  let currentContext: string | undefined
  try {
    const c = JSON.parse(readFileSync(join(own, 'config.json'), 'utf8')) as { currentContext?: unknown }
    if (typeof c.currentContext === 'string') currentContext = c.currentContext
  } catch {
    /* no config: the default context */
  }
  await writeFile(join(dir, 'config.json'), JSON.stringify(currentContext ? { currentContext } : {}), { mode: 0o600 })
  if (existsSync(join(own, 'contexts'))) await symlink(join(own, 'contexts'), join(dir, 'contexts')).catch(() => undefined)
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** The engine's words, one line, without anything that looks like a secret. */
export const firstError = (text: string) =>
  (text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /error|denied|not found|unauthorized|cannot|failed/i.test(l)) ?? text.trim().split('\n').pop() ?? '')
    // Security review L8: credentials in any form an engine may echo (key=value, an Authorization header, URL userinfo).
    .replace(/(token|password|secret|auth)=\S+/gi, '$1=…')
    .replace(/\b(authorization:?\s*(bearer|basic)?|bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 …')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1…@')
    .slice(0, 300)

/**
 * Makes sure `image` is on this machine for `engine`: present, pulled, or pulled without credentials when the
 * engine's credential helper is what failed (`env` then holds the config to use with it). `ok: false` with why not.
 */
export async function ensureImage(engine: 'docker' | 'podman', image: string, env: NodeJS.ProcessEnv, opts: { timeoutMs?: number; noPull?: boolean } = {}): Promise<ImageReady> {
  const run = (args: string[], extra: Record<string, string> = {}, timeoutMs = 60_000) => runProcess(engine, args, { cwd: tmpdir(), env: { ...env, ...extra }, stdin: '', timeoutMs })
  const inspect = await run(['image', 'inspect', '--format', '{{.Id}}', image])
  if (inspect.spawnError) return { ok: false, why: `${engine} could not be started (${inspect.spawnError}): is it on the runner's PATH?` }
  if (inspect.code === 0) return { ok: true, env: {}, pulled: false, cleanup: async () => undefined }
  // 1.99.0 (security review of PR #194, M2): `yoda-runner tools` and the upgrade only look; nothing is downloaded.
  if (opts.noPull) return { ok: false, why: `${image} is not on this machine yet (not downloaded: run yoda-runner tools detect)` }
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000
  const pull = await run(['pull', image], {}, timeoutMs)
  if (pull.code === 0) return { ok: true, env: {}, pulled: true, cleanup: async () => undefined }
  const text = `${pull.stderr}\n${pull.stdout}`
  if (engine === 'docker' && CREDENTIAL_ERROR.test(text)) {
    const anon = await anonymousDockerConfig(env)
    const again = await run(['pull', image], { DOCKER_CONFIG: anon.dir }, timeoutMs)
    if (again.code === 0) return { ok: true, env: { DOCKER_CONFIG: anon.dir }, pulled: true, cleanup: anon.cleanup }
    await anon.cleanup()
    return { ok: false, why: `${engine} could not pull ${image}: ${explainEngineError(`${again.stderr}\n${again.stdout}`, image) ?? firstError(`${again.stderr}\n${again.stdout}`)}` }
  }
  if (pull.timedOut) return { ok: false, why: `${engine} could not pull ${image} within ${Math.round(timeoutMs / 60_000)} min` }
  return { ok: false, why: `${engine} could not pull ${image}: ${explainEngineError(text, image) ?? firstError(text)}` }
}

/** The container engine's own failures, in plain words (null when the text shows none of them). */
export function explainEngineError(text: string, image: string): string | null {
  const helper = /docker-credential-([\w-]+)/.exec(text)?.[0]
  if (CREDENTIAL_ERROR.test(text)) return `its credential helper${helper ? ` (${helper})` : ''} is not installed or failed. A public image needs none: remove "credsStore" from ~/.docker/config.json or install the helper, or pull once by hand: docker pull ${image}`
  if (/Cannot connect to the Docker daemon|error during connect|Is the docker daemon running/i.test(text)) return 'the container engine is not running (start Docker Desktop, OrbStack or the docker service)'
  if (/pull access denied|repository does not exist|manifest unknown|not found: manifest|manifest for .* not found/i.test(text)) return `the registry has no such image (${image}), or it needs a login`
  if (/no space left on device/i.test(text)) return 'the disk is full'
  if (/TLS handshake timeout|i\/o timeout|no such host|dial tcp|connection refused/i.test(text)) return 'the registry could not be reached (network)'
  return null
}
