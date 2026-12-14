import { controlsShell, isDynamic, readScript } from './shell-script.js'
import { readCommand, unwrapCommand, type ShellSegment } from './tool-approvals.js'
import { isTokenSaverName, type PinnedTokenSaver } from './token-savers.js'

/**
 * Hard risks: what Yoda's AI never decides, a person does (network, secrets, publishing, containers, root, the machine,
 * code from the worktree run on this machine, anything the reader cannot follow). Core's `requestToolApproval` uses it
 * (1.80.0); since 1.82.0 the runner's auto-mode gate too: a call with a hard risk is never left to Claude Code's auto
 * mode classifier, it goes to the supervisor and a person.
 */
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'socat', 'http', 'httpie', 'ping', 'dig', 'nslookup', 'host'])
const MACHINE = new Set(['sudo', 'su', 'doas', 'launchctl', 'systemctl', 'service', 'shutdown', 'reboot', 'kill', 'killall', 'pkill', 'crontab', 'osascript', 'open', 'defaults', 'security', 'chown', 'mount', 'umount', 'diskutil'])
const CONTAINERS = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'helm', 'terraform', 'ansible', 'ansible-playbook', 'vagrant'])
const SECRETS = new Set(['env', 'printenv', 'export', 'set', 'gh', 'glab', 'aws', 'gcloud', 'az', 'vault', 'op', 'pass', 'gpg', 'keychain', 'ssh-add', 'ssh-keygen'])
const INSTALL = new Set(['brew', 'apt', 'apt-get', 'yum', 'dnf', 'pip', 'pip3', 'pipx', 'npx', 'pnpx', 'bunx', 'uvx', 'gem', 'cargo-install', 'go-install'])
// (xargs is not one: hardRisk judges the command it runs, and only one that reads goes to the AI, 1.82.0.)
// 1.81.0: a token saver (rtk) is taken off only when it is the one the runner pinned (unwrapCommand, `pinned`).
const WRAPPERS = new Set(['command', 'exec', 'nohup', 'time', 'env', 'nice', 'timeout', 'caffeinate'])
/**
 * Security review of PR #161, M3: programs that run code from the worktree (the agent wrote it) or load its config
 * and plugins: build tools, test runners, compilers, linters, formatters, task runners. A person decides them.
 */
const REPO_CODE = new Set([
  'make', 'gmake', 'cmake', 'ninja', 'just', 'task', 'rake', 'ant', 'mvn', 'mvnw', 'gradle', 'gradlew', 'sbt', 'lein', 'bazel', 'buck', 'npm', 'pnpm', 'yarn',
  'bun', 'deno', 'cargo', 'go', 'dotnet', 'swift', 'pytest', 'tox', 'nox', 'poetry', 'uv', 'pipenv', 'jest', 'vitest', 'mocha', 'karma', 'playwright', 'cypress',
  'eslint', 'prettier', 'tsc', 'tsx', 'ts-node', 'biome', 'oxlint', 'ruff', 'black', 'isort', 'flake8', 'mypy', 'pylint', 'rubocop', 'stylelint', 'webpack',
  'vite', 'rollup', 'esbuild', 'babel', 'swc', 'turbo', 'nx', 'lerna', 'gulp', 'grunt', 'jshint', 'tslint', 'php', 'composer', 'bundle', 'gem',
  // 1.82.0: sed stays (the runner itself lets a sed that only prints through), and chmod; awk with a program that only
  // prints, and xargs running a command that only reads, go to Yoda's AI (hardRisk reads both).
  'sed', 'gsed', 'chmod', 'ln', 'install', 'patch', 'git-lfs',
])
/** Shell words that start a construct: a command line with one is read as a program (readScript). */
const SHELL_WORDS = new Set(['for', 'while', 'until', 'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'case', 'esac', 'function', 'select'])
/** xargs options that take a value (the command it runs comes after them). */
const XARGS_VALUES = new Set(['-n', '-I', '-i', '-P', '-L', '-l', '-s', '-E', '-e', '-d', '-a', '--max-args', '--replace', '--max-procs', '--max-lines', '--max-chars', '--eof', '--delimiter', '--arg-file'])
/** 1.82.0: what xargs may run without a person: commands that only read (its words come from input nobody sees). */
const XARGS_READ = new Set(['grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'file', 'du', 'basename', 'dirname', 'echo', 'md5sum', 'sha256sum', 'shasum'])
/**
 * 1.82.0: an awk that only prints: its program given inline (no -f, no extension or include), and nothing in it that
 * runs a command, reads from one, writes a file or reads the environment (`>` and `|` anywhere count, comparisons too).
 */
function awkPrintsOnly(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-') && args[i] !== '--') {
    const a = args[i]!
    if (/^-(f|E|e|i|l)|^--(file|exec|include|load|source)/.test(a)) return false
    i += /^-[Fv]$/.test(a) ? 2 : 1
  }
  if (args[i] === '--') i++
  const program = args[i]
  return program !== undefined && !/system|getline|ENVIRON|PROCINFO|close|fflush|@load|@include|[|>]/.test(program)
}
const INTERPRETERS = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun', 'java', 'groovy', 'Rscript', 'lua', 'tclsh', 'pwsh'])
const PUBLISH = /\b(publish|deploy|release|upload|login|logout|adduser|token)\b/
const SECRET_PATH = /(^|[\s/'"=])(\.env(\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|ed25519|ecdsa)\w*|\.ssh|\.aws|\.kube|\.docker\/config\.json|credentials(\.json)?|secrets?\.(ya?ml|json))(\b|$)/i

/**
 * Calls that go to a person whatever the AI would say: they reach past the worktree (the network, the machine,
 * containers), touch secrets, or publish. `null` when none applies. Read word by word, wrappers off; a command the
 * reader cannot follow is a person's call too.
 */
export function hardRisk(tool: string, command: string, pinned: readonly PinnedTokenSaver[] = [], linksOut = false): string | null {
  if (tool !== 'Bash') return null
  if (SECRET_PATH.test(command)) return 'secrets'
  // 1.82.0: a small program (variables, $(…), loops, an if) is read too, and each of its commands judged; a value it
  // computes ($(…), a variable from outside) is not known to anyone, so a word holding one is a person's call.
  const read = readCommand(command)
  let segments: ShellSegment[]
  if (read.ok && !read.segments.some((seg) => !seg.argv.length || SHELL_WORDS.has(seg.argv[0]!))) segments = read.segments
  else {
    const script = readScript(command)
    if (!script.ok) return 'unreadable'
    if (script.assigned.some(controlsShell)) return 'environment'
    segments = script.commands
  }
  for (const seg of segments) {
    // Security review of PR #163, B3: `printf -v NAME` sets a variable (PATH, HOME) the reader never sees.
    if (seg.argv[0] === 'printf' && seg.argv.length > 1 && (isDynamic(seg.argv[1]!) || (seg.argv[1]!.startsWith('-') && seg.argv[1] !== '--'))) return 'environment'
    const printOnly = ['echo', 'printf'].includes(seg.argv[0] ?? '')
    if ([...(printOnly ? seg.argv.slice(0, 1) : seg.argv), ...seg.assigns, ...seg.redirects.map((r) => r.target)].some(isDynamic)) return 'unreadable'
    let argv = seg.argv
    let viaXargs = false
    // Wrappers that run another command (and their options): judge what they run. The runner's pinned token saver
    // (`<pinned> <cmd>`, `<pinned> proxy <cmd>`) is one; `command` too.
    for (let i = 0; i < 8; i++) {
      const before = argv.length
      argv = unwrapCommand(argv, pinned).argv
      if (argv.length > 1 && WRAPPERS.has(argv[0]!)) {
        argv = argv.slice(1)
        while (argv.length > 1 && (/^-/.test(argv[0]!) || /^\w+=/.test(argv[0]!) || /^\d+[smhd]?$/.test(argv[0]!))) argv = argv.slice(1)
      } else if (argv.length > 1 && argv[0] === 'xargs') {
        // 1.82.0: xargs runs the command after its options on words from its input: that command is judged.
        let i = 1
        while (i < argv.length && argv[i]!.startsWith('-')) i += XARGS_VALUES.has(argv[i]!) ? 2 : 1
        argv = argv.slice(i)
        if (!argv.length) argv = ['echo']
        viaXargs = true
      }
      if (argv.length === before) break
    }
    // Security re-review N1, 1.81.0: a token saver that is not the runner's pinned one (`./rtk`, an rtk by another
    // path, a bare rtk without a pinned one), or one of the saver's own commands (`rtk run`, `rtk err`): it runs
    // commands of its own, so a person decides.
    if (isTokenSaverName(argv[0] ?? '')) return 'token saver'
    const name = (argv[0] ?? '').replace(/^.*\//, '')
    const rest = argv.slice(1).join(' ')
    if (NETWORK.has(name)) return 'network'
    if (MACHINE.has(name)) return 'machine'
    if (CONTAINERS.has(name)) return 'containers'
    if (SECRETS.has(name)) return 'secrets'
    if (INSTALL.has(name)) return 'install'
    if (['bash', 'sh', 'zsh', 'eval', 'source', '.'].includes(name)) return 'shell'
    if (['python', 'python3', 'node', 'ruby', 'perl', 'php', 'deno', 'bun'].includes(name) && /(^|\s)(-c|-e|--eval)\b/.test(rest)) return 'shell'
    // A program by its path (./gradlew, scripts/gen.sh), an interpreter with a file: the worktree's code.
    if ((argv[0] ?? '').includes('/') || (INTERPRETERS.has(name) && argv.length > 1)) return 'repo code'
    if (name === 'cd' || name === 'pushd' || name === 'popd') return 'cd'
    // Redirects outside the worktree, or into git's own files.
    for (const r of seg.redirects) {
      if (!r.target.startsWith('&') && outsideOperand(r.target)) return 'outside'
    }
    if (name === 'git' && /\b(push|fetch|pull|clone|remote|config|credential|ls-remote|submodule)\b/.test(rest)) return 'network'
    if (['npm', 'pnpm', 'yarn', 'mvn', 'gradle', 'mvnw', 'gradlew', 'cargo', 'go', 'poetry', 'uv'].includes(name) && PUBLISH.test(rest)) return 'publish'
    if (['npm', 'pnpm', 'yarn'].includes(name) && /\b(install|add|i|ci|update|upgrade|dlx|exec)\b/.test(rest)) return 'install'
    if (name === 'rm' && /(^|\s)-\w*r\w*/.test(rest) && /(^|\s)(\/|~|\.\.?(\/)?(\s|$)|\*)/.test(rest)) return 'machine'
    // Security re-review 2, R2: an archive (in the worktree, so the agent's) can hold links, absolute names or ../
    // entries: extracting or syncing one can write anywhere, whatever its operands say.
    // Security re-review 3, S2: the list fails closed: a name that looks like an archiver or an extractor is one.
    if (isArchiver(name)) return 'archive'
    // A compressor writes beside its file; decompressing (or writing elsewhere) is an extractor's job.
    if (COMPRESS.has(name) && (/^un|cat$/.test(name) || /(^|\s)-[A-Za-z]*[cdo]|(^|\s)--(stdout|to-stdout|output|decompress|uncompress)/.test(rest))) return 'archive'
    if (REPO_CODE.has(name)) return 'repo code'
    if (viaXargs && !XARGS_READ.has(name)) return 'xargs'
    // Security review of PR #163, M2: with links out of the worktree, the names xargs reads may follow one.
    if (viaXargs && linksOut) return 'links out'
    if ((name === 'awk' || name === 'gawk' || name === 'mawk' || name === 'nawk') && !awkPrintsOnly(argv.slice(1))) return 'repo code'
    // Security re-review N3: core does not know where the worktree is, so any operand naming a place by an absolute
    // path, ~ or .., or inside .git, is a person's call (cp x /Users/…/LaunchAgents, dd of=/…, tee ../../.zshenv).
    if (argv.slice(1).some(outsideOperand)) return 'outside'
  }
  return null
}

const ARCHIVE = new Set([
  'tar', 'bsdtar', 'gtar', 'unzip', 'zip', 'cpio', 'bsdcpio', 'pax', '7z', '7za', '7zr', 'jar', 'ar', 'rsync', 'unrar', 'rar', 'ditto', 'unar', 'lsar',
  'dpkg', 'dpkg-deb', 'rpm', 'rpm2cpio', 'rpm2archive', 'cabextract', 'arj', 'unarj', 'lha', 'lhasa', 'hdiutil', 'pkgutil', 'xar', 'installer', 'shar', 'unshar',
  'mksquashfs', 'unsquashfs', 'bsdunzip', 'funzip', 'zipnote', 'zipsplit', 'unace', 'unalz', 'cpio-extract', 'atool', 'aunpack', 'dtrx', 'patool', 'innoextract',
])
const COMPRESS = new Set([
  'gzip', 'gunzip', 'pigz', 'unpigz', 'xz', 'unxz', 'lzma', 'unlzma', 'lzip', 'plzip', 'lunzip', 'zstd', 'unzstd', 'pzstd', 'bzip2', 'bunzip2', 'pbzip2', 'lbzip2',
  'lz4', 'unlz4', 'lzop', 'brotli', 'compress', 'uncompress', 'lrzip', 'lrunzip', 'zcat', 'xzcat', 'lzcat', 'bzcat', 'zstdcat', 'lz4cat',
])
/**
 * An archiver or extractor: the list, or a name that looks like one (`*zip`, `*rar`, `*tar`, `*cpio`, `*arc`, `*7z`,
 * `*deb`, `*rpm`, `*cab`, `*squash*`, `*extract*`, `*unpack*`, `*archive*`). A compressor alone is judged by its mode.
 */
function isArchiver(name: string): boolean {
  if (ARCHIVE.has(name)) return true
  if (COMPRESS.has(name)) return false
  return /(zip|rar|tar|cpio|arc|7z|deb|rpm|cab|lha|lzh|arj|squash|extract|unpack|archive|xar)/i.test(name)
}

/**
 * A word that names a place outside the worktree, or git's own files: the word itself, the value of `--opt=` /
 * `key=`, and (security re-review 2, R2) the value of an attached short option (`cp -t/abs`, `tar -C/abs`,
 * `unzip -d/abs`): whatever an option's value is, a path outside is a person's call.
 */
function outsideOperand(word: string): boolean {
  const values = [word, word.replace(/^(--?[A-Za-z][\w-]*=|[A-Za-z_]+=)/, '')]
  const short = /^-[A-Za-z]+([^A-Za-z].*)$/.exec(word)
  if (short) values.push(short[1]!.replace(/^=/, ''))
  return values.some((v) => v !== '/dev/null' && v !== '-' && (/^(\/|~)|(^|\/)\.\.(\/|$)/.test(v) || /(^|\/)\.git(\/|$)/i.test(v)))
}
