import { existsSync } from 'node:fs'
import { defaultSshKeyPath, resolveConfig, type RunnerConfig } from './config.js'
import { loadOrCreateRunnerKey } from './infra/ssh/keys.js'
import { addJoin, editPeers, makeInvite, peersPath, readPeers } from './infra/ssh/peers.js'

export const SSH_USAGE = `usage: yoda-runner ssh invite | join [-] | peers [list] | peers add|remove <SHA256:…>  [--instance NAME]
  invite      on a runner already in the site: a one-time invite for a new runner (30 minutes)
  join        on the new runner: paste the invite when asked, or pipe it in (… | yoda-runner ssh join -); never on the
              command line, where shell history and sudo's log keep it. Sent at the next SSH check
  peers       the runner keys this runner seals to besides its own; add or remove one by hand`

export type SshCliDeps = {
  env: NodeJS.ProcessEnv
  out: (l: string) => void
  say: (l: string) => void
  readStdin: () => Promise<string>
}

/** The SSH runner of this config: the named instance, or the only one with `infra.ssh`. */
function sshInstance(env: NodeJS.ProcessEnv, name: string | undefined): RunnerConfig {
  const all = resolveConfig(env).instances
  const ssh = all.filter((c) => c.infra?.ssh)
  const cfg = name ? all.find((c) => c.name === name) : ssh.length === 1 ? ssh[0] : undefined
  if (!cfg) throw new Error(name ? `no instance ${name} in the runner config` : ssh.length ? 'several SSH runners: name one with --instance' : 'no SSH runner here (infra.ssh is off); run this as the infra runner\'s user (sudo yoda-runner-infra …)')
  if (!cfg.infra?.ssh) throw new Error(`${cfg.name} does not run SSH jobs (infra.ssh is off)`)
  return cfg
}

async function ownKey(cfg: RunnerConfig) {
  const keyFile = cfg.infra!.sshKeyFile ?? defaultSshKeyPath(cfg.name)
  if (!existsSync(keyFile)) throw new Error(`no sealing key yet (${keyFile}): pair this runner first`)
  return { keyFile, key: (await loadOrCreateRunnerKey(keyFile)).key }
}

/** `yoda-runner ssh …` (1.116.0, the peer invite). */
export async function runSshCommand(args: string[], instance: string | undefined, d: SshCliDeps): Promise<number> {
  const [sub, a1, a2] = args
  try {
    const cfg = sshInstance(d.env, instance)
    const { keyFile, key } = await ownKey(cfg)
    const path = peersPath(keyFile, cfg.name)
    if (sub === 'invite' && !a1) {
      const { invite, expiresAt } = await makeInvite(path, key)
      d.say(`yoda-runner: a one-time invite from ${key.fingerprint}, valid until ${expiresAt}. Paste it on the new runner (install-runner.sh asks for it, or: yoda-runner ssh join -). Keep it to yourself: whoever has it can join once.`)
      d.out(invite)
      return 0
    }
    if (sub === 'join' && a1 && a1 !== '-') {
      // Security review of #234, L1: an invite as an argument is in shell history and sudo's log by now.
      d.say(
        a1.trim().startsWith('YODA-PEER-')
          ? 'yoda-runner: an invite is never taken from the command line: shell history and sudo\'s log keep it. Make a new invite on the other runner (this one is in this machine\'s logs now) and run yoda-runner ssh join, then paste it when asked (or pipe it in: … | yoda-runner ssh join -)'
          : SSH_USAGE,
      )
      return 1
    }
    if (sub === 'join' && !a2) {
      const text = await d.readStdin()
      const { inviter } = await addJoin(path, key, text)
      d.say(`yoda-runner: the invite of ${inviter} is kept; this runner (${key.fingerprint}) asks to join at its next SSH check. Its log says when it is in.`)
      return 0
    }
    if (sub === 'peers' && (!a1 || a1 === 'list') && !a2) {
      const f = readPeers(path)
      d.say(`yoda-runner: ${cfg.name} (${key.fingerprint}) seals to itself and to:`)
      if (!f.peers.length) d.say('  no peers (a site with one runner needs none)')
      for (const p of f.peers) d.out(`${p.fingerprint}\t${p.via}${p.by ? ` by ${p.by}` : ''}\t${p.addedAt}`)
      for (const i of f.invites.filter((x) => !x.usedBy && Date.parse(x.expiresAt) > Date.now())) d.say(`  open invite ${i.id} until ${i.expiresAt}`)
      for (const j of f.joins) d.say(`  waiting to join ${j.inviter} (invite ${j.inviteId}${j.sentAt ? ', asked' : ''})`)
      return 0
    }
    if (sub === 'peers' && (a1 === 'add' || a1 === 'remove') && a2) {
      const changed = await editPeers(path, a1, a2, key.fingerprint)
      d.say(`yoda-runner: ${changed ? (a1 === 'add' ? 'added' : 'removed') : a1 === 'add' ? 'already a peer:' : 'not a peer:'} ${a2}${changed ? ' (the running runner uses it from its next SSH check)' : ''}`)
      return 0
    }
    d.say(SSH_USAGE)
    return 1
  } catch (e) {
    d.say(`yoda-runner: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}
