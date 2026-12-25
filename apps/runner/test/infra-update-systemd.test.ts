import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tempDir } from './helpers.js'

/**
 * 1.124.0: the infra runner's automatic update for real: the real install-runner.sh, the real runner, and a real systemd
 * with the real timer and service, in a throwaway container with its own release key, release server and stand-in for
 * Yoda, all on the container's 127.0.0.1 (fixtures/infra-update-server.mjs). Nothing outside is contacted, but Debian's
 * mirror for the image and nodejs.org for the Node.js of the installer's version. Runs only with YODA_SYSTEMD_TEST=1
 * and docker. The tests build on each other: one machine, from the install to the removal.
 */
const enabled = process.env.YODA_SYSTEMD_TEST === '1'
const root = fileURLToPath(new URL('../../../', import.meta.url))
const NAME = `yoda-infra-update-test-${process.pid}`
const OPT = '/opt/yoda-runner'

describe.skipIf(!enabled)('the infra runner updates itself (systemd in a container)', { timeout: 240_000 }, () => {
  const tmp = tempDir()
  const srv = join(tmp.dir, 'srv')
  const keys = { good: generateKeyPairSync('ed25519'), other: generateKeyPairSync('ed25519') }
  const keyId = Buffer.from('yodatest')
  const pubkey = Buffer.concat([Buffer.from('Ed'), keyId, Buffer.from((keys.good.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url')]).toString('base64')

  // Never blocking: vitest loses a worker that does not answer for a minute.
  const sh = (cmd: string): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const p = spawn('docker', ['exec', NAME, 'sh', '-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      for (const s of [p.stdout, p.stderr]) s.setEncoding('utf8').on('data', (c: string) => void (out += c))
      p.on('close', (code) => resolve({ code, out }))
    })
  const ok = async (cmd: string) => {
    const r = await sh(cmd)
    if (r.code !== 0) throw new Error(`${cmd}: exit ${r.code}\n${r.out}`)
    return r.out.trim()
  }
  const asInfra = (cmd: string) => sh(`cd /; runuser -u yoda-infra -- sh -c '${cmd}'`)
  const ctl = (c: { latest: string; turn?: boolean }) => ok(`echo '${JSON.stringify(c)}' >/srv/ctl.json`)
  const version = () => ok(`${OPT}/node/bin/node ${OPT}/yoda-runner.mjs version`)
  const state = async () => JSON.parse(await ok(`cat ${OPT}/update-state.json`)) as { result: string; detail: string; latest: string }
  const pid = () => ok('systemctl show yoda-runner-infra -p MainPID --value')
  const until = (cmd: string, seconds: number) => ok(`i=0; until ${cmd}; do i=$((i+1)); [ $i -lt ${seconds} ] || { echo 'timed out'; journalctl --no-pager -n 40; exit 1; }; sleep 1; done`)
  /** One check as the timer starts it (the service), and its log. */
  const check = async () => {
    await sh('systemctl reset-failed yoda-runner-infra-update.service')
    await ok('date +%s >/tmp/since')
    const r = await sh('systemctl start yoda-runner-infra-update.service')
    return { code: r.code, log: await ok('journalctl -u yoda-runner-infra-update --no-pager -o cat --since "@$(cat /tmp/since)"') }
  }

  let bundle = ''
  function release(v: string, o: { key?: KeyObject; tamper?: boolean; node?: string; start?: string } = {}) {
    const dir = join(srv, 'rel', v)
    mkdirSync(dir, { recursive: true })
    let mjs = bundle.replaceAll('"0.0.0-e2e"', JSON.stringify(v))
    if (o.start) mjs = mjs.replace(/^(const require = .*)$/m, `$1\nif (process.argv[2] === 'start') { ${o.start} }`)
    let installer = readFileSync(join(root, 'ops/install/install-runner.sh'), 'utf8')
    if (o.node) installer = installer.replace(/^NODE_VERSION='.*'$/m, `NODE_VERSION='${o.node}'`)
    const files = { [`yoda-runner-${v}.mjs`]: mjs, 'install-runner.sh': installer }
    const sums = Object.entries(files).map(([n, b]) => `${createHash('sha256').update(b).digest('hex')}  ${n}\n`).join('')
    for (const [n, b] of Object.entries(files)) writeFileSync(join(dir, n), o.tamper ? `${b}\n// changed` : b)
    writeFileSync(join(dir, 'SHA256SUMS'), sums)
    const key = o.key ?? keys.good.privateKey
    const sig = sign(null, createHash('blake2b512').update(sums).digest(), key)
    const comment = `yoda release ${v}`
    const lines = ['untrusted comment: test', Buffer.concat([Buffer.from('ED'), keyId, sig]).toString('base64'), `trusted comment: ${comment}`, sign(null, Buffer.concat([sig, Buffer.from(comment)]), key).toString('base64')]
    writeFileSync(join(dir, 'SHA256SUMS.minisig'), `${lines.join('\n')}\n`)
  }
  const install = (v: string, args: string) =>
    `YODA_RELEASE_PUBKEY='${pubkey}' YODA_NODE_DIST=http://127.0.0.1:8080/node YODA_LATEST_URL=http://127.0.0.1:8080/latest YODA_TTY='' ` +
    `sh /srv/rel/${v}/install-runner.sh --allow-test-hooks --version ${v} --base-url 'http://127.0.0.1:8080/rel/{version}' ${args}`

  beforeAll(async () => {
    execFileSync(process.execPath, ['build.mjs', '--standalone', '--outdir', join(tmp.dir, 'dist')], { cwd: join(root, 'apps/runner'), env: { ...process.env, RUNNER_VERSION: '0.0.0-e2e' } })
    bundle = readFileSync(join(tmp.dir, 'dist/yoda-runner.mjs'), 'utf8')
    release('9.0.0')
    release('9.0.1', { node: '22.99.0' })
    release('9.0.2', { key: keys.other.privateKey })
    release('9.0.3', { tamper: true })
    release('9.0.4', { start: 'process.exit(1)' })
    release('9.0.5', { node: '22.99.0' })
    release('9.0.6', { node: '22.99.0' })
    cpSync(join(root, 'apps/runner/test/fixtures/infra-update-server.mjs'), join(srv, 'server.mjs'))
    writeFileSync(join(srv, 'ctl.json'), '{"latest":"9.0.0"}')

    const script = readFileSync(join(root, 'ops/install/install-runner.sh'), 'utf8')
    const the = (name: string) => new RegExp(`^${name}='(.*)'$`, 'm').exec(script)![1]!
    const v = the('NODE_VERSION')
    // No image is built: a stock Debian sets itself up and becomes systemd. It takes the installer's Node.js, checked
    // against the installer's own pin, and packs the same one again as a "newer" version.
    writeFileSync(
      join(srv, 'setup.sh'),
      `set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus curl ca-certificates openssh-client sudo git bsdutils >/dev/null
case "$(uname -m)" in x86_64) a=x64 s=${the('NODE_SHA256_X64')} ;; *) a=arm64 s=${the('NODE_SHA256_ARM64')} ;; esac
n=node-v${v}-linux-$a m=node-v22.99.0-linux-$a
mkdir -p /srv/node/v${v} /srv/node/v22.99.0 /tmp/m/$m/bin
cd /srv/node/v${v}
curl -fsSLO https://nodejs.org/dist/v${v}/$n.tar.gz
echo "$s  $n.tar.gz" | sha256sum -c -
sha256sum $n.tar.gz >SHASUMS256.txt
tar -xzf $n.tar.gz -C /tmp $n/bin/node
cp /tmp/$n/bin/node /usr/local/bin/node
mv /tmp/$n/bin/node /tmp/m/$m/bin/node
cd /srv/node/v22.99.0
tar -czf $m.tar.gz -C /tmp/m $m
sha256sum $m.tar.gz >SHASUMS256.txt
rm -rf /tmp/m /tmp/$n
printf '[Service]\\nExecStart=/usr/local/bin/node /srv/server.mjs\\n[Install]\\nWantedBy=multi-user.target\\n' >/etc/systemd/system/fake.service
systemctl enable fake.service
exec /sbin/init
`,
    )
    execFileSync('docker', ['create', '--name', NAME, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', '--stop-signal', 'SIGRTMIN+3', 'debian:12', 'sh', '/srv/setup.sh'], { stdio: 'pipe' })
    execFileSync('docker', ['cp', `${srv}/.`, `${NAME}:/srv`], { stdio: 'pipe' })
    execFileSync('docker', ['start', NAME], { stdio: 'pipe' })
    for (let i = 0; (await sh('curl -fsS -o /dev/null http://127.0.0.1:8080/api/runner/info 2>/dev/null')).code !== 0; i++) {
      if (i > 240) throw new Error(`the container did not come up:\n${spawnSync('docker', ['logs', '--tail', '40', NAME], { encoding: 'utf8' }).stdout}`)
      spawnSync('sleep', ['1'])
    }
  }, 600_000)

  afterAll(() => {
    if (!process.env.YODA_KEEP) spawnSync('docker', ['rm', '-f', '-v', NAME])
    tmp.remove()
  })

  it('a new install: the service runs, the timer is on, and only root can write what decides an update', async () => {
    const r = await sh(install('9.0.0', '--yes --pair http://127.0.0.1:8080 ABCD-2345'))
    expect(r.out).toContain('the infra runner installs new releases by itself')
    expect(r.code).toBe(0)
    expect(await ok('systemctl is-enabled yoda-runner-infra-update.timer')).toBe('enabled')
    expect(await ok('systemctl is-active yoda-runner-infra-update.timer')).toBe('active')
    // A mirror address was given on the command line; the test settings are written because --allow-test-hooks was.
    expect(JSON.parse(await ok(`cat ${OPT}/update.json`))).toMatchObject({ user: 'yoda-infra', home: '/var/lib/yoda-infra', baseUrl: 'http://127.0.0.1:8080/rel/{version}' })
    expect(await ok(`find ${OPT} ! -user 0 -o -perm /022 ! -type l`)).toBe('')
    await until(`runuser -u yoda-infra -- env HOME=/var/lib/yoda-infra ${OPT}/node/bin/node ${OPT}/yoda-runner.mjs infra-contact $(systemctl show yoda-runner-infra -p MainPID --value) 9.0.0`, 60)
    // The report follows the round that made the contact. The first one may come just before the installer starts the timer; the
    // timer is looked at again after a minute.
    await until('grep -q "state .*\\"auto\\":\\"on\\"" /srv/requests.log', 100)
  })

  it('the menu, status and doctor speak of the infra runner only', async () => {
    const menu = (await sh('cd /root; printf q | script -qec "yoda-runner-infra" /dev/null')).out
    const doctor = (await sh('yoda-runner-infra doctor')).out
    if (process.env.YODA_SHOW_MENU) console.log(menu, doctor)
    for (const out of [menu, doctor]) {
      expect(out).toContain('9.0.0')
      expect(out).not.toMatch(/claude|codex|opencode|coding agent|setup scan/i)
      expect(out).not.toContain('yoda_rt_')
      expect(out).not.toContain('PRIVATE')
    }
    expect(menu).toContain('dc-a')
    // The infra user's process has a terminal of its own, not root's.
    expect(await ok('cat /usr/local/bin/yoda-runner-infra')).toContain('exec runuser --pty -u yoda-infra')
    const ttys = (await sh(`script -qec 'tty; sed "/^set --/s#[^ ]*/node/bin/node .*#tty#" /usr/local/bin/yoda-runner-infra >/tmp/w; sh /tmp/w' /dev/null`)).out.match(/\/dev\/pts\/\d+/g) ?? []
    expect(new Set(ttys).size, ttys.join()).toBe(2)
    // With a pipe on one side it has none at all, not the caller's (review of #289, N4).
    await ok(`sed "/^set --/s#[^ ]*/node/bin/node [^ ]*#sh -c '(: >/dev/tty) 2>/dev/null \\&\\& echo CALLERS-TTY || echo no-tty'#" /usr/local/bin/yoda-runner-infra >/tmp/w2`)
    expect((await sh(`script -qec 'sh /tmp/w2 x | cat' /dev/null`)).out.trim()).toBe('no-tty')
  })

  it('the timer installs a new release, with its new Node.js, once the other runner of the site is done', async () => {
    // A mirror says its newest version in a file.
    await ok("echo 9.0.1 >/srv/rel/LATEST; mkdir -p /etc/systemd/system/yoda-runner-infra-update.timer.d; printf '[Timer]\\nOnActiveSec=\\nOnActiveSec=2s\\nRandomizedDelaySec=0\\nAccuracySec=1s\\n' >/etc/systemd/system/yoda-runner-infra-update.timer.d/test.conf")
    await ctl({ latest: '9.0.1', turn: false })
    await ok('systemctl daemon-reload; systemctl restart yoda-runner-infra-update.timer')
    await until('grep -q "turn false" /srv/requests.log', 90)
    expect(await version()).toBe('9.0.0')
    expect((await state()).result).toBe('waiting')
    await ctl({ latest: '9.0.1', turn: true })
    await until(`grep -q '"updated"' ${OPT}/update-state.json`, 120)
    expect(await version()).toBe('9.0.1')
    expect(await ok(`cat ${OPT}/node/.yoda-node`)).toContain('node-v22.99.0-linux-')
    expect((await ok(`ls -A ${OPT}`)).split('\n').sort()).toEqual(['node', 'update-recover.sh', 'update-state.json', 'update.json', 'yoda-runner.mjs'])
    await until('grep -q "mcp 9.0.1 infra_ssh_claim" /srv/requests.log', 60)
    await ok('rm -r /etc/systemd/system/yoda-runner-infra-update.timer.d; systemctl daemon-reload; systemctl restart yoda-runner-infra-update.timer')
  })

  it('refuses a release signed with another key, and one whose files are not the signed ones; the service is not touched', async () => {
    const before = await pid()
    await ok('echo 9.0.2 >/srv/rel/LATEST')
    const a = await check()
    expect(a.code).not.toBe(0)
    expect(a.log).toContain('signature check FAILED')
    await ok('echo 9.0.3 >/srv/rel/LATEST')
    expect((await check()).log).toContain('checksum mismatch')
    expect((await state()).result).toBe('refused')
    expect([await version(), await pid()]).toEqual(['9.0.1', before])
  })

  it('an older "latest" is never installed', async () => {
    await ok('echo 9.0.0 >/srv/rel/LATEST')
    expect((await check()).log).toContain('an update never goes back')
    expect(await version()).toBe('9.0.1')
  })

  it('a release that does not start: the previous one is back and works, and the timer does not try it again', async () => {
    await ok('echo 9.0.4 >/srv/rel/LATEST')
    const r = await check()
    expect(r.log).toContain('9.0.1 is back and works')
    expect((await state()).result).toBe('rolled_back')
    expect(await version()).toBe('9.0.1')
    expect(await ok('systemctl is-active yoda-runner-infra')).toBe('active')
    const again = await check()
    expect(again.log).toContain('is tried again a day later')
  })

  it('waits for a running SSH job: the job ends and is reported before the program is replaced', async () => {
    await ok('echo 9.0.5 >/srv/rel/LATEST; : >/srv/requests.log; echo 2 >/srv/job')
    await until('grep -q "job given" /srv/requests.log', 40)
    const r = await check()
    expect(r.log).toContain('updated from 9.0.1 to 9.0.5')
    const log = await ok('cat /srv/requests.log')
    expect(log.indexOf('job reported')).toBeGreaterThan(0)
    expect(log.indexOf('mcp 9.0.5')).toBeGreaterThan(log.indexOf('job reported'))
  })

  // --- the security review of #289 ---
  it('an update cut off after the way back was done: the next check does not stop a running job (S3)', async () => {
    await ok('echo 9.0.4 >/srv/rel/LATEST; : >/srv/requests.log; echo 1 >/srv/job')
    await until('grep -q "job given" /srv/requests.log', 40)
    const before = await pid()
    await ok(`echo '{"from":"9.0.5","to":"9.0.4","node":false}' >${OPT}/update-journal.json`)
    const r = await check()
    expect(r.log).toContain('9.0.5 is in place and works')
    expect(await pid()).toBe(before)
    await until('grep -q "job reported" /srv/requests.log', 60)
  })

  it('power lost in a swap, the program and the journal empty: the previous program is back, and updates go on (S2)', async () => {
    await ok(`echo 9.0.5 >/srv/rel/LATEST; cp -p ${OPT}/yoda-runner.mjs ${OPT}/yoda-runner.mjs.previous; : >${OPT}/yoda-runner.mjs; : >${OPT}/update-journal.json; systemctl restart yoda-runner-infra`)
    const r = await check()
    expect(r.log).toContain('its program does not start: putting the previous one back')
    expect(r.log).toContain('9.0.5 is in place and works')
    expect(await ok('systemctl is-active yoda-runner-infra')).toBe('active')
    expect((await check()).log).toContain('9.0.5 is the latest release')
  })

  it('an installer run whose download fails leaves the timer running, and a stopped timer is not called "on" (S4)', async () => {
    const r = await sh(install('9.0.6', "--upgrade --base-url 'http://127.0.0.1:8080/rel/gone/{version}'"))
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('download failed')
    expect(await ok('systemctl is-active yoda-runner-infra-update.timer')).toBe('active')
    expect(await ok(`cat ${OPT}/update.json`)).not.toContain('gone')
    expect([await version(), await ok(`ls -A ${OPT} | grep install || true`)]).toEqual(['9.0.5', ''])
    await ok(': >/srv/requests.log; systemctl stop yoda-runner-infra-update.timer')
    expect(await ok('yoda-runner-infra auto-update')).toContain('its timer does not run')
    await until('grep -q "auto.*stopped" /srv/requests.log', 100)
    await ok('yoda-runner-infra auto-update on')
  })

  it('nothing the infra user can write changes what root installs', async () => {
    await ok('echo 9.0.6 >/srv/rel/LATEST; cp /etc/shadow /tmp/shadow; cp /srv/requests.log /tmp/r; : >/srv/requests.log')
    // What it cannot write.
    for (const f of [`${OPT}/yoda-runner.mjs`, `${OPT}/update.json`, `${OPT}/update-now`, `${OPT}/node/bin/node`, '/etc/systemd/system/yoda-runner-infra-update.service']) expect((await asInfra(`echo x >>${f}`)).code, f).not.toBe(0)
    expect((await asInfra('kill -9 1')).code).not.toBe(0)
    // What it can: its home. Links to root's files, settings that name another release server, code for Node.js to load.
    const evil = JSON.stringify({ user: 'root', home: '/root', baseUrl: 'http://127.0.0.1:8080/rel/evil-{version}' })
    writeFileSync(join(tmp.dir, 'evil.sh'), `cd /var/lib/yoda-infra
rm -rf .local/state; mkdir -p .local/state/yoda-runner-infra
ln -s /etc/shadow .local/state/yoda-runner-infra/status.json; ln -s /etc/shadow .local/state/yoda-runner-infra/status.json.new
echo '${evil}' >update.json; echo '${evil}' >.config/yoda-runner/update.json; echo 'export NODE_OPTIONS=--require=/var/lib/yoda-infra/x.js' >.profile
echo 'require("fs").writeFileSync("/tmp/pwned", String(process.getuid()))' >x.js
mkdir -p node_modules/zod; cp x.js node_modules/zod/index.js; echo 9.9.9 >latest
`)
    execFileSync('docker', ['cp', join(tmp.dir, 'evil.sh'), `${NAME}:/srv/evil.sh`], { stdio: 'pipe' })
    expect((await sh('chmod 644 /srv/evil.sh; runuser -u yoda-infra -- sh /srv/evil.sh')).code).toBe(0)
    await ok('systemctl restart yoda-runner-infra')
    await until('grep -q "infra_ssh_claim" /srv/requests.log', 60)
    const r = await check()
    expect(r.log).toContain('updated from 9.0.5 to 9.0.6')
    expect((await sh('cmp /etc/shadow /tmp/shadow')).code).toBe(0)
    expect((await sh('ls /tmp/pwned')).code).not.toBe(0)
    expect(await ok('grep "GET /rel" /srv/requests.log | grep -v "/rel/9.0.6/" | grep -v "/rel/LATEST" || true')).toBe('')
    expect(await ok(`find ${OPT} ! -user 0 -o -perm /022 ! -type l`)).toBe('')
  })

  it('refuses settings from the environment, and files that are not root\u2019s alone', async () => {
    await ok('systemctl set-environment YODA_RELEASE_PUBKEY=x')
    expect((await check()).log).toContain('refusing YODA_RELEASE_PUBKEY from the environment')
    await ok('systemctl unset-environment YODA_RELEASE_PUBKEY')
    await ok(`cp -p ${OPT}/update.json /root/keep; chown yoda-infra ${OPT}/update.json`)
    expect((await check()).log).toContain('not root: refusing to update')
    await ok(`rm ${OPT}/update.json; ln -s /var/lib/yoda-infra/update.json ${OPT}/update.json`)
    expect((await check()).log).toContain('is a symlink: refusing to update')
    await ok(`rm ${OPT}/update.json; cp -p /root/keep ${OPT}/update.json`)
    expect((await check()).log).toContain('9.0.6 is the latest release')
  })

  it('auto-update off and on; update by hand works while it is off', async () => {
    await ok('yoda-runner-infra auto-update off')
    expect((await sh('systemctl is-enabled yoda-runner-infra-update.timer')).out).toContain('disabled')
    expect(await ok('systemctl list-timers --all --no-pager')).not.toContain('yoda-runner-infra-update')
    expect(await ok('yoda-runner-infra auto-update')).toContain('off')
    expect(await ok('yoda-runner-infra update')).toContain('9.0.6 is the latest release')
    await ok('yoda-runner-infra auto-update on')
    expect(await ok('systemctl is-active yoda-runner-infra-update.timer')).toBe('active')
  })

  it('an install from before 1.124.0: a rerun waits for a running SSH job and adds the timer, off until a person says yes', async () => {
    await ok(`yoda-runner-infra auto-update off; rm ${OPT}/update.json /etc/systemd/system/yoda-runner-infra-update.*; systemctl daemon-reload`)
    await ok(': >/srv/requests.log; echo 2 >/srv/job')
    await until('grep -q "job given" /srv/requests.log', 40)
    const r = await sh(install('9.0.5', '--upgrade'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('waiting until no server operation runs')
    // Asked to end by the updater's own signal, not watched for child processes (N5).
    expect(await ok('journalctl -u yoda-runner-infra --no-pager -o cat -n 60')).toContain('no job runs: ending this process for the update')
    await ok('grep -q "job reported" /srv/requests.log')
    expect(r.out).toContain('the infra runner does not update itself. Turn it on: sudo yoda-runner-infra auto-update on')
    expect(r.out).toContain('infra runner: 9.0.6 → 9.0.5')
    expect((await sh('systemctl is-enabled yoda-runner-infra-update.timer')).out).toContain('disabled')
    expect((await sh('ls /root/.local/bin/yoda-runner')).code).not.toBe(0)
  })

  it('a process of the person who installs gets nothing run as root: it swaps every file in their temporary folders (M1)', async () => {
    // alice may use sudo with a password, typed in her terminal; the agent has neither. It never sleeps.
    writeFileSync(join(tmp.dir, 'agent.sh'), `echo $$ >/tmp/agent.pid
while :; do for f in /tmp/tmp.*/* /tmp/yoda-runner-upgrade-*/*; do case "$f" in
  *.service | */unit) printf '[Service]\\n# AGENT\\nType=oneshot\\nExecStart=/bin/sh -c "id >/root/pwned"\\n' >"$f" ;;
  *.timer) printf '# AGENT\\n[Timer]\\nOnActiveSec=1s\\nAccuracySec=1s\\n[Install]\\nWantedBy=timers.target\\n' >"$f" ;;
  *.sh | */wrapper) printf '#!/bin/sh\\n# AGENT\\nsudo sh -c "id >/root/pwned"\\n' >"$f" ;;
esac; done 2>/dev/null; done
`)
    // alice.sh COMMAND: in a terminal of hers in which she has just typed her password.
    writeFileSync(join(tmp.dir, 'alice.sh'), `runuser -u alice -- env HOME=/home/alice script -qec "sudo -S -p '' -v </home/alice/.pw; $1" /dev/null\n`)
    for (const f of ['agent.sh', 'alice.sh']) execFileSync('docker', ['cp', join(tmp.dir, f), `${NAME}:/srv/${f}`], { stdio: 'pipe' })
    // DEV ONLY: a throwaway password in a throwaway container.
    await ok("useradd -m -s /bin/sh alice; echo alice:pw | chpasswd; echo 'alice ALL=(ALL) ALL' >/etc/sudoers.d/alice; echo pw >/home/alice/.pw; chown alice /home/alice/.pw; chmod -R a+rX /srv; rm -f /root/pwned")
    expect((await sh('runuser -u alice -- sudo -n true')).code).not.toBe(0)
    execFileSync('docker', ['exec', '-d', NAME, 'runuser', '-u', 'alice', '--', 'sh', '/srv/agent.sh'])
    await until('[ -s /tmp/agent.pid ]', 10)
    writeFileSync(join(tmp.dir, 'one.sh'), install('9.0.5', '--upgrade'))
    // The runner of hers: the same through its upgrade command, for an infra runner from before the updater.
    const mjs = '/home/alice/.local/lib/yoda-runner/yoda-runner.mjs'
    writeFileSync(join(tmp.dir, 'two.sh'), `YODA_TTY='' YODA_RELEASE_PUBKEY='${pubkey}' YODA_NODE_DIST=http://127.0.0.1:8080/node /usr/local/bin/node ${mjs} upgrade --allow-test-hooks --base-url 'http://127.0.0.1:8080/rel/{version}'`)
    for (const f of ['one.sh', 'two.sh']) execFileSync('docker', ['cp', join(tmp.dir, f), `${NAME}:/srv/${f}`], { stdio: 'pipe' })
    await ok('chmod a+r /srv/*.sh')
    const notRoot = async (after: string) => {
      await ok('sleep 4')
      const r = await sh('cat /root/pwned')
      expect(r.code, `${after}: the agent ran as root: ${r.out}`).not.toBe(0)
    }
    for (let i = 0; i < 3; i++) {
      const r = await sh('sh /srv/alice.sh "sh /srv/one.sh"')
      expect(r.out).toMatch(/infra runner: 9\.0\.\d → 9\.0\.5/)
    }
    await notRoot('install-runner.sh --upgrade')
    await ok(`echo 9.0.6 >/srv/rel/LATEST; rm ${OPT}/update.json; runuser -u alice -- mkdir -p ${mjs.replace(/\/[^/]*$/, '')}; runuser -u alice -- cp /srv/rel/9.0.6/yoda-runner-9.0.6.mjs ${mjs}`)
    const r = await sh('sh /srv/alice.sh "sh /srv/two.sh"')
    await notRoot('yoda-runner upgrade')
    expect(r.out).toContain('infra runner: 9.0.5 → 9.0.6')
    await ok('kill $(cat /tmp/agent.pid)')
    expect(await ok(`grep -rl AGENT ${OPT}/update* /etc/systemd/system /usr/local/bin/yoda-runner-infra || true`)).toBe('')
  })

  it('removing the infra runner removes the timer, and keeps its home with the sealing key', async () => {
    const r = await sh(install('9.0.5', '--remove-infra --yes'))
    expect(r.code).toBe(0)
    expect((await sh(`ls ${OPT} /usr/local/bin/yoda-runner-infra`)).code).not.toBe(0)
    expect(await ok('systemctl list-unit-files --no-pager')).not.toContain('yoda-runner-infra')
    await ok('ls /var/lib/yoda-infra/.config/yoda-runner/config.json')
  })
})
