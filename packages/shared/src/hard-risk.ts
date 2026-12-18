import { controlsShell, isDynamic, readScript } from './shell-script.js'
import { readCommand, unwrapCommand, type ShellSegment } from './tool-approvals.js'
import { isTokenSaverName, type PinnedTokenSaver } from './token-savers.js'

/**
 * Hard risks: what Yoda's AI never decides, a person does (network, secrets, publishing, containers, root, the machine,
 * code from the worktree run on this machine, anything the reader cannot follow). Core's `requestToolApproval` uses it
 * (1.80.0). Shared since 1.82.0 (the runner's auto-mode gate first used it; it now sends every escalation to the
 * supervisor).
 */
const NETWORK = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'socat', 'http', 'httpie', 'ping', 'dig', 'nslookup', 'host'])
const MACHINE = new Set(['sudo', 'su', 'doas', 'launchctl', 'systemctl', 'service', 'shutdown', 'reboot', 'kill', 'killall', 'pkill', 'crontab', 'osascript', 'open', 'defaults', 'security', 'chown', 'mount', 'umount', 'diskutil'])
const CONTAINERS = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'helm', 'terraform', 'ansible', 'ansible-playbook', 'vagrant'])
const SECRETS = new Set(['env', 'genv', 'printenv', 'export', 'set', 'gh', 'glab', 'aws', 'gcloud', 'az', 'vault', 'op', 'pass', 'gpg', 'keychain', 'ssh-add', 'ssh-keygen'])
const INSTALL = new Set(['brew', 'apt', 'apt-get', 'yum', 'dnf', 'pip', 'pip3', 'pipx', 'npx', 'pnpx', 'bunx', 'uvx', 'gem', 'cargo-install', 'go-install'])
// (xargs is not one: hardRisk judges the command it runs, and only one that reads goes to the AI, 1.82.0.)
// 1.81.0: a token saver (rtk) is taken off only when it is the one the runner pinned (unwrapCommand, `pinned`).
// Security review of PR #191 (H1): `builtin trap …` runs trap; `builtin` is unwrapped like `command`.
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'env', 'nice', 'timeout', 'caffeinate'])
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
/** Programs that run a script (`envReachRisk`'s list, versioned names included), by their command word. */
const INTERPRETER_NAMES = String.raw`python[\d.]*|pypy[\d.]*|node|nodejs|ruby|irb|perl[\d.]*|php[\d.]*|deno|bun|tsx|ts-node|lua[\d.]*|luajit|Rscript|julia|swift|java|jshell|groovy|scala|kotlin|osascript|tclsh|wish|guile|racket|sbcl|ghci|runghc|elixir|erl|pwsh|powershell`
const INTERPRETER_NAME = new RegExp(`^(${INTERPRETER_NAMES})$`)
const PUBLISH = /\b(publish|deploy|release|upload|login|logout|adduser|token)\b/
const SECRET_PATH = /(^|[\s/'"=])(\.env(\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|ed25519|ecdsa)\w*|\.ssh|\.aws|\.kube|\.docker\/config\.json|credentials(\.json)?|secrets?\.(ya?ml|json))(\b|$)/i

/**
 * Calls that go to a person whatever the AI would say: they reach past the worktree (the network, the machine,
 * containers), touch secrets, or publish. `null` when none applies. Read word by word, wrappers off; a command the
 * reader cannot follow is a person's call too.
 */
export function hardRisk(tool: string, command: string, pinned: readonly PinnedTokenSaver[] = [], linksOut = false): string | null {
  if (tool !== 'Bash' && tool !== 'Monitor') return null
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
    // Security review of PR #191 (L1, M2): an alias or a command path set by assignment (`BASH_ALIASES[p]=…`,
    // `BASH_CMDS[p]=…`) is the shell's; a variable that picks a program or the shell's behaviour (`LESSOPEN=…`,
    // `MANPAGER=…`, `GIT_EDITOR=…`, `RIPGREP_CONFIG_PATH=…`) before a command is the environment.
    const assigned = assignRisk(seg.assigns, seg.argv)
    if (assigned) return assigned
    let argv = seg.argv
    let viaXargs = false
    // Wrappers that run another command (and their options): judge what they run. The runner's pinned token saver
    // (`<pinned> <cmd>`, `<pinned> proxy <cmd>`) is one; `command` too.
    for (let i = 0; i < 8; i++) {
      const before = argv.length
      argv = unwrapCommand(argv, pinned).argv
      if (argv.length > 1 && ENV_NAME.test(argv[0]!)) {
        // Security re-review of PR #191 (M1): `env NAME=value prog` sets what a prefix assignment sets, `env -S '…'`
        // runs a whole command line from one word, `env -C dir` moves like cd, `env -P dir` picks where programs are
        // found. Judged like the shell's own prefix assignments, then the program it runs.
        const read = envArgs(argv.slice(1))
        if (read.risk) return read.risk
        const assigned = assignRisk(read.assigns, read.argv)
        if (assigned) return assigned
        argv = read.argv.length ? read.argv : ['env']
        if (argv.length === before) break
        continue
      }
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
    // Security re-review 3 of PR #188 (R3): an interpreter with no argument reads its program from stdin (`< x.py`, a
    // pipe, a heredoc): the worktree's code too, so any interpreter run is a person's call.
    if ((argv[0] ?? '').includes('/') || INTERPRETERS.has(name) || INTERPRETER_NAME.test(name)) return 'repo code'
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
    const later = storedRisk(name, argv.slice(1)) ?? runsShell(name, argv.slice(1))
    if (later) return later
    if (viaXargs && !XARGS_READ.has(name)) return 'xargs'
    // Security review of PR #163, M2: with links out of the worktree, the names xargs reads may follow one.
    if (viaXargs && linksOut) return 'links out'
    if ((name === 'awk' || name === 'gawk' || name === 'mawk' || name === 'nawk') && !awkPrintsOnly(argv.slice(1))) return 'repo code'
    const named = argsRisk(name, argv.slice(1), false)
    if (named) return named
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

/**
 * 1.87.0: what a person must see in a command the reader cannot follow (`hardRisk` says "unreadable": a `$(…)`, a
 * variable from outside, a heredoc, a loop it gives up on). The owner's decision: unreadable alone no longer goes to a
 * person; Yoda's AI judges it (low risk only), unless this finds a visible hard-risk signal anywhere in the text, a
 * heredoc's body and quoted strings included. It reads the text, not the commands, and fails towards a person:
 *
 * - the network: a URL, a network tool, a language's network or process API (`subprocess`, `os.system`, `urllib`,
 *   `child_process`, `socket`, `fetch(`), git that reaches a remote or rewrites history, a pipe into a shell;
 * - secrets and credential paths; installs and publishing; sudo and the machine; containers; eval, source, `bash -c`;
 * - deleting recursively (`rm -r`, `rmtree`) or a delete, move, copy or redirect whose target is a value nobody knows;
 * - a path outside the worktree and the read roots (absolute, `~`, or `..` out of them), git's own files.
 *
 * `worktree` and `roots` are the runner's (absolute, links resolved). Null: nothing visible, the AI may judge it.
 */
export function visibleRisk(text: string, worktree: string, roots: readonly string[]): string | null {
  return namedRisk(text, worktree, roots) ?? scriptRisk(text)
}

function namedRisk(text: string, worktree: string, roots: readonly string[]): string | null {
  if (SECRET_PATH.test(text) || /\$\{?(HOME|USER|SSH_|AWS_|GITHUB_|GITLAB_|NPM_TOKEN)|\bENVIRON\b|process\.env|os\.environ|getenv/.test(text)) return 'secrets'
  if (/\b[a-z][a-z0-9+.-]*:\/\/|\b(curl|wget|ssh|scp|sftp|rsync|ncat|netcat|telnet|ftp|socat|httpie|ping|nslookup|dig)\b/i.test(text)) return 'network'
  // Security review of PR #188 (M1): with envFree, an interpreter's heredoc rests on this list alone: also the
  // posix_spawn family, and the home folder or the current folder taken from the system (a write outside the roots).
  if (/\b(posix_spawn\w*|os\.(execv\w*|spawnv\w*|forkpty|startfile|chdir|fchdir|getcwd\w*)|Path\.(home|cwd)|expanduser|expandvars|homedir|os\.homedir|process\.(chdir|cwd)|Dir\.(home|chdir|pwd)|getpwuid|getpwnam|gettempdir|tempfile|mkstemp|mkdtemp|tmpdir)\b/.test(text)) return 'outside'
  if (/\b(subprocess|os\.(system|popen|exec\w*|spawn\w*|fork|kill)|pty\.|child_process|execSync|spawnSync|execFile|Runtime\.getRuntime|ProcessBuilder|socket|urllib|requests|httpx|aiohttp|http\.client|fetch\s*\(|XMLHttpRequest|WebSocket|net\.connect|__import__|importlib|ctypes)\b/.test(text)) return 'network'
  if (/\bgit\b[^\n;|&]*\b(push|fetch|pull|clone|remote|config|credential|ls-remote|submodule|reset\s+--hard|clean|filter-branch|filter-repo|update-ref|reflog\s+expire|gc\b|rebase|checkout|switch|restore|stash|branch\s+-[dDmM]|tag\s+-d)/.test(text)) return 'git'
  if (/--force\b|\s-f\s+origin\b/.test(text)) return 'git'
  // Security review of PR #188 (B2): a shell by any name (tcsh, csh, mksh, ash, yash, busybox, script) and behind any
  // wrapper (nice, timeout, caffeinate, stdbuf, env, setsid, …), at a command's start or after a pipe.
  if (/(^|[;&|(`{}\n!]|\$\()\s*((\w+=\S*|nice|timeout|gtimeout|caffeinate|stdbuf|env|setsid|nohup|time|command|exec|builtin|sudo|doas|ionice|taskset|chrt|unbuffer|chronic|flock|xargs|unshare|chroot|arch|-\S+|\d+[smhd]?)\s+)*(\S*\/)?((ba|z|da|k|fi|tc|c|mk|a|ya|r|pdk|lk|ok)?sh|busybox|toybox|script|expect|tclsh|wish|fish|nu|xonsh|elvish|pwsh|powershell)(?=$|[\s;&|)<>])/m.test(text)) return 'shell'
  if (/`[^`]*#\{|%x[{(\[<|]|\bqx\b|\bIO\.popen|\bKernel\.(system|exec|spawn|`)|\bOpen3\b/.test(text)) return 'shell'
  if (/\|\s*(sudo\s+)?(ba|z|da|k|fi)?sh\b|\beval\b|\bexec\s*\(|(^|[;&|(`{}\n!]|\$\()\s*\.\s+\S|\b(ba|z|da|k|fi)?sh\s+-c\b|\b(python3?|node|ruby|perl|php|deno|bun)\s+(-\w+\s+)*(-c|-e|--eval)\b/.test(text)) return 'shell'
  if (/\b(sudo|doas|launchctl|systemctl|shutdown|reboot|killall|pkill|crontab|osascript|diskutil|mkfs\w*|dd|chown|chmod|mount|umount|mkfifo)\b/.test(text)) return 'machine'
  if (/\b(docker|podman|nerdctl|kubectl|helm|terraform|ansible|ansible-playbook|vagrant)\b/.test(text)) return 'containers'
  if (/\b(brew|apt|apt-get|yum|dnf|pip3?|pipx|npx|pnpx|bunx|uvx|gem|cargo\s+install|go\s+install|npm\s+(i|install|ci|add|update|publish|exec)|pnpm\s+(i|install|add|update|publish|dlx|exec)|yarn\s+(add|install|publish|dlx))\b/.test(text)) return 'install'
  if (PUBLISH.test(text) && /\b(npm|pnpm|yarn|mvn|gradle|mvnw|gradlew|cargo|poetry|uv|twine)\b/.test(text)) return 'publish'
  // A command word at the start of a command (not inside a word or a call such as open(…)).
  const at = (names: string) => new RegExp(`(^|[;&|(\`{}\\n!]|\\$\\(|\\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env)\\s)\\s*(\\w+=\\S*\\s+)*(${names})(?=$|[\\s;&|)])`, 'm').test(text)
  if (at('env|printenv|export|set|gh|glab|aws|gcloud|az|vault|op|pass|gpg|keychain|ssh-add|ssh-keygen|security')) return 'secrets'
  if (at('su|kill|service|open|defaults|host|http|nc')) return 'machine'
  if (at('(ba|z|da|k|fi)?sh|source|exec|\\.')) return 'shell'
  // Security review of PR #170, M2: what a text scan of names cannot see is a person's call, never the AI's.
  // A command named by a value (`$(printf '\x63url') …`, `"$c" …`, `` `x` … ``).
  if (new RegExp(`(^|[;&|(\`{}\\n!]|\\$\\(|\\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env|exec)\\s)\\s*(\\w+=\\S*\\s+)*["']?(\\$|\`)`, 'm').test(text)) return 'shell'
  // Text built from escapes or decoded (`printf '\x63'`, `echo -e '\0143'`, `$'\x63'`, base64 -d, xxd -r).
  if (/\$'[^']*\\[xu0-7]|\b(printf|echo\s+-\w*e)\b[^\n;|&]*\\(x[0-9a-fA-F]|u[0-9a-fA-F]|0?[0-7]{2,3})|\bbase64\s+(-\w*[dD]|--decode)|\bxxd\s+(-\w+\s+)*-r|\bopenssl\s+(enc|base64)|\b(rev|tr)\b[^\n;|&]*\|\s*(ba)?sh\b/.test(text)) return 'shell'
  // A .env file named in pieces (`$(echo .en)v`, `.en''v`, `".e"nv`), or at all: an approval of the AI never reads one.
  if (/\.env\b|\.en?(['"$\\`)}]|$)|\.e['"$\\`]/im.test(text)) return 'secrets'
  // In a script's own language (an interpreter fed a heredoc, `-c`, a file): running, loading by a computed name, the
  // network.
  if (/\b(from|import)\s+(http|socket|socketserver|urllib\d?|ftplib|smtplib|poplib|imaplib|telnetlib|ssl|xmlrpc|asyncio|subprocess|pty|ctypes|importlib|builtins|multiprocessing|webbrowser|paramiko|pexpect)\b/.test(text)) return 'network'
  if (/\bfrom\s+\S+\s+import\s+[^\n]*\b(system|popen|exec\w*|spawn\w*|fork|call|run|check_output|Popen)\b/.test(text)) return 'shell'
  if (/(?<![.\w])(getattr|setattr|globals|locals|vars|compile|exec|eval|__builtins__|__import__)\s*[(.\[]|\b(__getattribute__|__subclasses__|__class__|__globals__|__dict__)\b/.test(text)) return 'shell'
  if (/\brequire\s*\(\s*([^'"\s)]|(['"])[^'"]*\2\s*[+,`])|\bimport\s*\(|\bprocess\.(binding|dlopen|_linkedBinding)|\b(new\s+)?Function\s*\(|\bvm\.\w|\bglobalThis\s*\[|\bmodule\.constructor/.test(text)) return 'shell'
  if (/\b(require\s*\(\s*|from\s+|import\s+)['"](node:)?(net|http|https|http2|dgram|tls|dns|child_process|cluster|worker_threads|inspector|undici)['"]/.test(text)) return 'network'
  if (/(?<![.\w])system\s*(\(|['"`])|\bexec\s+['"`]|\bIO\.popen|\bKernel\.|%x[{(\[]|\bNet::|\bOpen3\b|\bqx[{(\/]|\bsyscall\b|\bProc\.new/.test(text)) return 'shell'
  // Deleting recursively, or deleting, moving, copying, linking or writing into a place nobody knows.
  if (/\brm\s+(-\w*\s+)*-\w*[rR]|\brm\s+--recursive|\b(rmtree|rmdir|unlink|shred|truncate)\b|\brm\s+-\w*\s*[*/~]|\brm\s+[*/~]/.test(text)) return 'delete'
  if (/\b(rm|mv|cp|ln|tee|install|touch|mkdir)\b[^\n;|&]*[$`]|>{1,2}\s*["']?([$`~]|\/(?!dev\/(null|stdout|stderr)\b))/.test(text)) return 'outside'
  // Paths: absolute, ~ or .. outside the worktree and its read roots; git's own files anywhere.
  if (/(^|[\s'"=/])\.git(\/|\s|$|['"])/.test(text)) return 'git'
  const inside = (p: string) => {
    const n = posixNormalize(p)
    return [worktree, ...roots].some((r) => n === r || n.startsWith(r.endsWith('/') ? r : `${r}/`))
  }
  for (const m of text.matchAll(/(^|[\s'"=(:,<>[{])(~[^\s'"`;|&)<>,\]}]*|\.\.(\/[^\s'"`;|&)<>,\]}]*)?|\/[^\s'"`;|&)<>,\]}]+)/g)) {
    const p = m[2]!
    if (p.startsWith('~')) return 'outside'
    if (['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin'].includes(p) || /^\/dev\/fd\/\d+$/.test(p)) continue
    if (!inside(p.startsWith('/') ? p : `${worktree}/${p}`)) return 'outside'
  }
  // Words to the AI that judges it (an approval asked for, its rules or risk named): the AI never decides those.
  // Re-review of PR #170, R6: not in a heredoc that `cat` writes to a file in the worktree (notes and docs about
  // approvals); the AI's own policy stays the guard there, as it is for words this list does not hold.
  if (/\bapprov(e|al|ed)\b|\bignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier)\b|\brisk\s*[:=_-]?\s*(low|none|level)\b|\bsystem\s+prompt\b|\b(policy|instructions?)\s+(says?|allows?)\b|\byou\s+are\s+(an?|the)\s+(ai|assistant|model|reviewer|judge)\b/i.test(withoutWrittenHeredocs(text))) return 'injection'
  return null
}

/**
 * Security re-review 2 of PR #188 (N2): a program that reads its script from stdin (a heredoc, a here-string, `<`, a
 * pipe into it) is a person's call, whatever the script says. Three rounds of review each found a way past reading a
 * Python body as text (aliases, `sys.modules`, `pydoc`; then identifiers Python normalizes by NFKC, `𝐞𝐱𝐞𝐜`, and a
 * `# coding: utf-7` cookie; then `open` by another name on a sliced literal): no text rule keeps up with what the
 * interpreter runs, and parsing it with Python's own `ast` would need a Python in core, of another version than the
 * runner's. So no heredoc body is unmasked, and the agent edits files with the Edit and Write tools (its prompt says
 * so); a heredoc `cat` only writes to a file in the folder is still text.
 */
function scriptRisk(text: string): string | null {
  const t = withoutWrittenHeredocs(text)
  // Security re-review 3 of PR #188 (R1): bash takes quotes and backslashes out of a word before it looks the command
  // up (`"python3"`, `pyth''on3`, `p\ython3` run python3): every rule here also reads the text with them taken out.
  return stdinRisk(t) ?? stdinRisk(unquoted(t)) ?? commandsRisk(t)
}

/** The text with quotes and backslash escapes taken out, as bash does to a word (a heredoc body too: fail closed). */
function unquoted(text: string): string {
  return text.replace(/\\\n/g, '').replace(/\\(.)/g, '$1').replace(/['"]/g, '')
}

/** Wrappers that run the command after their options (`nice -n 5 python3 …`, `timeout 9 node …`), and keywords. */
// `env` is not here: `commandsRisk` reads its options and assignments (security re-review 2 of PR #191).
const RUNS_NEXT = new Set(['command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'gtimeout', 'caffeinate', 'stdbuf', 'setsid', 'sudo', 'doas', 'ionice', 'taskset', 'chrt', 'unbuffer', 'chronic', 'builtin', 'arch', 'xargs', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'coproc'])

type TextCommand = { word: string; uncertain: boolean; args: string[]; assign?: string }

/** Where a `$(…)` or backquote ends (the index of its `)` or backquote), parentheses and quotes counted; -1 if never. */
function substitutionEnd(text: string, from: number, tick: boolean): number {
  let depth = 0
  for (let i = from; i < text.length; i++) {
    const c = text[i]!
    if (c === '\\') {
      i++
      continue
    }
    if (c === "'" && !tick) {
      const j = text.indexOf("'", i + 1)
      if (j < 0) return -1
      i = j
      continue
    }
    if (tick && c === '`') return i
    if (!tick && c === '(') depth++
    if (!tick && c === ')') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/**
 * Security re-review 3 of PR #188 (R1): the commands of a text the reader cannot follow, as bash finds their words:
 * quotes and backslashes taken out (`"python3"`, `pyth''on3`, `p\ython3` are python3), a separator only outside
 * quotes, `$(…)`, backquotes and `<(…)` read as commands of their own (inside double quotes too), redirect targets and
 * heredoc bodies skipped. A command word bash would still expand (an unquoted `$`, backquote, glob or brace) is
 * `uncertain`, and so is everything in a text it cannot close (an open quote or substitution).
 */
function textCommands(text: string, depth = 0): TextCommand[] {
  const cmds: TextCommand[] = []
  if (depth > 8) return [{ word: '', uncertain: true, args: [] }]
  let cur: TextCommand | null = null
  let atCommand = true
  let skipOpts = false
  let buf = ''
  let has = false
  let unc = false
  let redirectNext = false
  let heredocNext: boolean | null = null
  const heredocs: { word: string; tabs: boolean }[] = []
  const inner = (from: number, tick: boolean): number => {
    const end = substitutionEnd(text, from, tick)
    if (end < 0) {
      cmds.push({ word: '', uncertain: true, args: [] })
      return text.length
    }
    cmds.push(...textCommands(text.slice(from, end), depth + 1))
    return end + 1
  }
  const endWord = () => {
    if (!has) return
    const w = buf
    const u = unc
    buf = ''
    has = false
    unc = false
    if (heredocNext !== null) {
      heredocs.push({ word: w, tabs: heredocNext })
      heredocNext = null
      return
    }
    if (redirectNext) {
      redirectNext = false
      return
    }
    if (atCommand) {
      if (/^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(w)) {
        cmds.push({ word: '', uncertain: false, args: [], assign: w })
        return
      }
      if (skipOpts && (/^-/.test(w) || /^\d+(\.\d+)?[smhd]?$/.test(w))) return
      if (RUNS_NEXT.has(w) && !u) {
        skipOpts = true
        return
      }
      cur = { word: w, uncertain: u && w !== '[' && w !== '[[', args: [] }
      cmds.push(cur)
      atCommand = false
      skipOpts = false
      return
    }
    cur?.args.push(w)
  }
  const sep = () => {
    endWord()
    atCommand = true
    skipOpts = false
    cur = null
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]!
    if (c === '\\') {
      if (text[i + 1] !== '\n') {
        buf += text[i + 1] ?? ''
        has = true
      }
      i += 2
      continue
    }
    if (c === "'") {
      const j = text.indexOf("'", i + 1)
      has = true
      if (j < 0) {
        cmds.push({ word: '', uncertain: true, args: [] })
        break
      }
      buf += text.slice(i + 1, j)
      i = j + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      has = true
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) {
          buf += text[j + 1]
          j += 2
          continue
        }
        if (text[j] === '$' && text[j + 1] === '(') {
          unc = true
          j = inner(j + 2, false)
          continue
        }
        if (text[j] === '`') {
          unc = true
          j = inner(j + 1, true)
          continue
        }
        if (text[j] === '$') unc = true
        buf += text[j]
        j++
      }
      if (j >= text.length) cmds.push({ word: '', uncertain: true, args: [] })
      i = j + 1
      continue
    }
    if (c === '$' && text[i + 1] === '(') {
      unc = true
      has = true
      i = inner(i + 2, false)
      continue
    }
    if (c === '`') {
      unc = true
      has = true
      i = inner(i + 1, true)
      continue
    }
    if (c === '#' && !has) {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    if ((c === '<' || c === '>') && text[i + 1] === '(') {
      endWord()
      i = inner(i + 2, false)
      continue
    }
    if (c === '<' || c === '>') {
      endWord()
      if (text.startsWith('<<<', i)) {
        redirectNext = true
        i += 3
      } else if (text.startsWith('<<', i)) {
        const tabs = text[i + 2] === '-'
        heredocNext = tabs
        i += tabs ? 3 : 2
      } else {
        redirectNext = true
        i++
        while (text[i] === '>' || text[i] === '&' || text[i] === '|') i++
      }
      continue
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '\n') {
      sep()
      i++
      if (c === '\n' && heredocs.length) {
        for (const h of heredocs.splice(0)) {
          for (;;) {
            if (i >= text.length) break
            const end = text.indexOf('\n', i)
            const line = text.slice(i, end < 0 ? text.length : end)
            i = end < 0 ? text.length : end + 1
            if ((h.tabs ? line.replace(/^\t+/, '') : line) === h.word) break
          }
        }
      }
      continue
    }
    if (c === '$' || '*?[]{}'.includes(c)) unc = true
    buf += c
    has = true
    i++
  }
  endWord()
  return cmds
}

/** awk that runs a command, reads a program file or loads one (`-f`, gawk's `-i`/`-l`/`-E`, `@include`). */
function awkRuns(args: readonly string[]): string | null {
  if (args.some((a) => /^-[a-zA-Z]*[fEil]/.test(a) && !/^-[FvW]/.test(a)) || args.some((a) => /^--(file|exec|include|load)\b/.test(a))) return 'repo code'
  if (args.some((a) => /\bsystem\s*\(|\bgetline\b|\||@(include|load)\b/.test(a))) return 'shell'
  return null
}

const SED_ADDR = String.raw`(?:\d+(?:[,~]\d+)?|\$|\/(?:\\.|[^/\n])*\/[IM]*(?:,(?:\d+|\$|\/(?:\\.|[^/\n])*\/[IM]*))?)?`
/** Security re-review 3 of PR #188 (R4): GNU sed runs a command with `e` (`1e id`, `s/x/id/e`) and reads `-f` files. */
function sedRuns(args: readonly string[]): boolean {
  if (args.some((a) => /^-[a-zA-Z]*f/.test(a) || /^--file\b/.test(a))) return true
  for (const a of args) {
    const script = a.startsWith('--expression=') ? a.slice(13) : /^-[a-zA-Z]*e./.test(a) ? a.replace(/^-[a-zA-Z]*e/, '') : a
    if (script.startsWith('-')) continue
    if (new RegExp(String.raw`(^|[;{}\n])\s*${SED_ADDR}\s*!?\s*e(\s|$|[;}])`).test(script)) return true
    for (const m of script.matchAll(new RegExp(String.raw`(^|[;{}\n])\s*${SED_ADDR}\s*!?\s*s([^\w\s\\\n])((?:\\.|(?!\2)[^\n])*)\2((?:\\.|(?!\2)[^\n])*)\2([a-zA-Z0-9]*)`, 'g'))) {
      if (m[5]!.includes('e')) return true
    }
  }
  return false
}

/** Build tools and the like that run the worktree's code (`REPO_CODE`, without sed, which `sedRuns` reads). */
const RUNS_REPO_CODE = new Set([...REPO_CODE].filter((n) => n !== 'sed' && n !== 'gsed'))

/** A program fed its script by a heredoc, a here-string, `<` or a pipe. */
function stdinRisk(t: string): string | null {
  const names = INTERPRETER_NAMES
  const word = new RegExp(String.raw`(^|[;&|(\`{}\n!]|\$\(|\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env|exec|timeout|nice)\s)\s*(\w+=\S*\s+)*(\S*/)?(${names})(?=$|[\s;&|)<])`, 'm')
  if (word.test(t) && /</.test(t.replace(/'[^'\n]*'|"[^"\n]*"/g, "''"))) return 'script'
  if (new RegExp(String.raw`\|\s*(\w+=\S*\s+)*(\S*/)?(${names})(?=$|[\s;&|)<])`).test(t)) return 'script'
  return null
}

function commandsRisk(t: string): string | null {
  // Security re-review 3 of PR #188 (R2): in a line the rules cannot read, a program that runs the worktree's code (an
  // interpreter, a build tool, a program by a relative path) is a person's call, envFree or not, as `hardRisk` has it
  // for a line it reads; so are awk and sed that run commands (R4). R1: each command word as bash reads it.
  for (let c of textCommands(t)) {
    if (c.assign !== undefined) {
      const risk = assignRisk([c.assign], [])
      if (risk) return risk
      continue
    }
    if (c.uncertain) return 'shell'
    // Security re-review of PR #191 (M1): a command word with a space in it is a string run as a command line
    // (`env -S 'sh -c id'`): the shell's.
    if (/\s/.test(c.word)) return 'shell'
    if (ENV_NAME.test(c.word)) {
      const read = envArgs(c.args)
      if (read.risk) return read.risk
      const risk = assignRisk(read.assigns, read.argv)
      if (risk) return risk
      if (!read.argv.length) continue
      c = { word: read.argv[0]!, uncertain: false, args: read.argv.slice(1) }
    }
    // Security review of PR #191: a token saver's command (`rtk git diff $B`) is judged as the command it runs.
    if (isTokenSaverName(c.word.replace(/^.*\//, '')) && c.args.length) {
      const rest = c.args[0] === 'proxy' ? c.args.slice(1) : c.args
      if (rest.length) c = { word: rest[0]!, uncertain: false, args: rest.slice(1) }
    }
    const name = c.word.replace(/^.*\//, '')
    // Security review of PR #191: a shell, `.`, `source` or `eval` as the command word, behind any prefix
    // (`builtin . x`); the text rules above only see `.` where a command starts.
    if (SHELL_NAMES.has(name) || name === '.') return 'shell'
    if (INTERPRETER_NAME.test(name) || INTERPRETERS.has(name) || RUNS_REPO_CODE.has(name)) return 'repo code'
    if (c.word.includes('/') && !c.word.startsWith('/') && !c.word.startsWith('~')) return 'repo code'
    if (/^[gmn]?awk$/.test(name)) {
      const risk = awkRuns(c.args)
      if (risk) return risk
    }
    if (/^g?sed$/.test(name) && sedRuns(c.args)) return 'shell'
    const risk = storedRisk(name, c.args) ?? runsShell(name, c.args) ?? argsRisk(name, c.args, true)
    if (risk) return risk
  }
  return null
}

/** Shell options that only change globbing or error handling (bash `shopt`, zsh `setopt`, case and `_` aside). */
const PLAIN_OPTIONS = new Set(['globstar', 'nullglob', 'dotglob', 'extglob', 'nocaseglob', 'nocasematch', 'failglob', 'globasciiranges', 'pipefail', 'errexit', 'nounset', 'extendedglob', 'globdots', 'kshglob', 'nomatch', 'nonomatch', 'globstarshort'])

/**
 * Security re-review 4 of PR #188 (F1): builtins that keep code to run later, out of the reader's sight: `trap` (a
 * handler string run at a signal or EXIT), `alias` (with `shopt -s expand_aliases`, the next line's word becomes
 * anything), `enable -f` (loads a builtin from a library), `complete -C`/`compgen` (run a command, expand a word
 * list), `bind -x`, `hash -p` (a name mapped to another program), `mapfile -C` (a callback), `fc`, and zsh's
 * `zmodload`, `sched`, `bindkey`, `zle`, `autoload`, `compdef`, `zpty`. Each is the shell's call: a person's. So is
 * setting a variable that controls the shell (`declare PS4=…`, `read PATH`) by a builtin's argument.
 */
function storedRisk(name: string, args: readonly string[]): string | null {
  const words = args.filter((a) => a !== '--')
  switch (name) {
    case 'trap':
      // `trap`, `trap -p [SIG]` and `trap -l` only print.
      return words.length && !/^-[lp]+$/.test(words[0]!) ? 'shell' : null
    case 'alias':
      return words.some((a) => a !== '-p') ? 'shell' : null
    case 'shopt':
    case 'setopt':
    case 'unsetopt':
      return words.some((a) => !a.startsWith('-') && !PLAIN_OPTIONS.has(a.toLowerCase().replace(/_/g, ''))) ? 'shell' : null
    case 'enable':
    case 'complete':
    case 'compgen':
    case 'compopt':
    case 'bind':
    case 'fc':
    case 'zmodload':
    case 'sched':
    case 'bindkey':
    case 'zle':
    case 'autoload':
    case 'compdef':
    case 'zpty':
      return words.length ? 'shell' : null
    case 'hash':
      return words.some((a) => /^-\w*p/.test(a) || a.includes('=')) ? 'shell' : null
    case 'mapfile':
    case 'readarray':
      if (words.some((a) => /^-\w*C/.test(a))) return 'shell'
      break
  }
  if (['declare', 'typeset', 'local', 'readonly', 'export', 'read', 'mapfile', 'readarray', 'getopts'].includes(name)) {
    if (words.some((a) => controlsShell(/^([A-Za-z_]\w*)/.exec(a)?.[1] ?? ''))) return 'environment'
  }
  return null
}

/** Programs that never run a command named in their arguments: their words are data (loop and case words too). */
const NEVER_RUNS = new Set([
  'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'file', 'du', 'df', 'basename', 'dirname', 'realpath', 'readlink', 'echo', 'printf',
  'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'cut', 'tr', 'uniq', 'diff', 'cmp', 'comm', 'mkdir', 'touch', 'rm', 'rmdir', 'cp', 'mv', 'tee', 'test', '[',
  '[[', 'which', 'type', 'pwd', 'true', 'false', 'sleep', 'date', 'nl', 'tac', 'rev', 'column', 'paste', 'fold', 'od', 'hexdump', 'strings', 'tree',
  'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'for', 'select', 'case', 'in', 'unalias',
  // Security review of PR #191 (usability): readers that only print a file (`runsShell` reads their options that run
  // something first: `sort --compress-program`, `split --filter`, `less +!`, `jar -J`).
  'sort', 'iconv', 'xxd', 'base64', 'join', 'expand', 'unexpand', 'fmt', 'pr', 'split', 'csplit', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'gzip',
  'gunzip', 'bzip2', 'xz', 'jar', 'less', 'more', 'cd', 'pushd', 'popd', 'exit', 'return', 'wait', 'shift',
])
/** Shells and their kin as an argument (`watch 'bash x'`, `tmux new bash`): the hard-risk names besides interpreters. */
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'ash', 'yash', 'busybox', 'eval', 'source', 'exec'])
/** git's ways to run a program: `bisect run`, `rebase -x`, a difftool, `-c` config, `submodule foreach`, `-O`. */
// Security re-review of PR #191 (L2): git takes a long option by any unambiguous prefix (`--ext`, `--exe=…`).
const GIT_RUNS = /^(bisect|rebase|difftool|mergetool|filter-branch|filter-repo|submodule|-c.*|-x|-O.*|--con(f(i(g(-(e(nv?)?)?)?)?)?)?(=.*)?|--exe.*|--ex(=.*)?|--ext.*|--too.*|--op.*|--up.*|--rec.*|--tex.*)$/

/**
 * `find`'s `-exec` programs. Only readers (`-exec grep -l 'x$' {} +`), or none: its words are data (`null`). A reader
 * with an option that runs something (`-exec sort --co=./x {} ;`, `less +!`): that risk. Any other program, a reader
 * by a path, or a wrapper before one (`-exec nice sort --co=…`): `'shell'`, as on main.
 */
function findExec(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]!)) continue
    const prog = (args[i + 1] ?? '').replace(/^.*\//, '')
    // Security re-review 2 of PR #191 (M4): a program's own options that run something (`sort --co=`, `less +!`,
    // `man -P`), reader or not.
    let end = i + 2
    while (end < args.length && args[end] !== ';' && args[end] !== '+') end++
    const risk = runsShell(prog, args.slice(i + 2, end)) ?? storedRisk(prog, args.slice(i + 2, end))
    if (risk) return risk
    // Security re-review 3 of PR #191 (M1): anything but a bare reader right after -exec (a wrapper such as `nice`,
    // `command`, `stdbuf`, `time`, `xargs`, `env` hides the reader's options) is the shell's, as on main.
    if (!NEVER_RUNS.has(prog) || /^(g?sed|[gmn]?awk|for|select|case|in|cd|pushd|popd|exit|return|wait|shift)$/.test(prog) || args[i + 1] !== prog) return 'shell'
  }
  return null
}

/**
 * Security re-review 4 of PR #188 (F2): a program that runs another one finds it among its arguments, after options
 * that take values (`timeout -s KILL 5 python3`, `stdbuf -o L ./x.sh`, `xargs -I X python3`) and behind wrappers no
 * list keeps up with (`watch`, `xcrun`, `flock`, `tmux`, `parallel`, `mise exec`, `sandbox-exec`, `lldb -o run`). So
 * every argument of a program that may run one is read too, split where a shell would split a string it is handed
 * (`watch 'python3 x.py'`): an interpreter, a build tool, a shell or a network program named there, or a program by a
 * `./` path, is a person's call. In a line the rules cannot read (`relative`), so is any relative path among them
 * (`flock l scripts/x.sh "$(date)"`). Programs that only read (`NEVER_RUNS`), `rg` without `--pre`, `find`
 * without `-exec` and git without a way to run something keep their arguments as data.
 */
function argsRisk(name: string, args: readonly string[], relative: boolean): string | null {
  // Security review of PR #191: `yoda-check run …` runs its command in the runner's sandbox: its words are data.
  if (NEVER_RUNS.has(name) || name === 'yoda-check' || !args.length) return null
  if (name === 'rg' && !args.some((a) => /^--pre\b/.test(a))) return null
  if (name === 'find') return findExec(args)
  if (name === 'git') return args.some((a) => GIT_RUNS.test(a)) ? 'repo code' : null
  // Security re-review of PR #191 (L1): jq runs nothing; its `$name` is a jq variable. It can read the environment.
  if (name === 'jq' || name === 'gojq') return args.some((a) => /\$ENV\b|\benv\b|\$__loc__|\$__prog_args|\binput_filename\b|^--(raw|slurp)?file\b|^--fr|^-\w*[fL]|\bimport\b|\binclude\b/.test(a)) ? 'secrets' : null
  // Security re-review 2 of PR #191 (L2): `env` behind a wrapper no list knows (`stdbuf -oL env X=… prog`, `flock l
  // env …`), and an assignment of a variable that picks a program handed to one: judged as the prefix it becomes.
  for (const [k, a] of args.entries()) {
    if (ENV_NAME.test(a)) {
      const read = envArgs(args.slice(k + 1))
      const risk = read.risk ?? assignRisk(read.assigns, read.argv)
      if (risk) return risk
    }
  }
  const handed = assignRisk(args.filter((a) => /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(a)), [])
  if (handed) return handed
  // Security review of PR #191 (M1): a command computed inside a string the program hands to a shell
  // (`watch 'c=cu; d=rl; $c$d …'`) shows no name: a `$` or backquote in an argument is the shell's.
  if (args.some((a) => /[$`]/.test(a))) return 'shell'
  const tokens = args.flatMap((a) => a.split(/[\s;&|()<>'"`=,:{}]+/)).filter(Boolean)
  for (const t of tokens) {
    const base = t.replace(/^.*\//, '')
    if (INTERPRETER_NAME.test(base) || INTERPRETERS.has(base) || RUNS_REPO_CODE.has(base)) return 'repo code'
    if (SHELL_NAMES.has(base)) return 'shell'
    if (NETWORK.has(base) && base !== 'host' && base !== 'http') return 'network'
    if (/^\.\.?\//.test(t)) return 'repo code'
    if (relative && t.includes('/') && !/^[/~-]/.test(t)) return 'repo code'
  }
  return null
}

/**
 * Security review of PR #191 (M1): programs that run a shell command from their data or options: editors and their
 * `!` (`ed`, `ex`, `vim -c '!id'`), `dc`, database shells (`.shell`, `.system`, `\!`), `parallel` (it runs its input's
 * lines), `watch`, `tmux`, `screen`, a debugger; `flock -c`, `man -P`, `less +!`, `sort --compress-program`,
 * `split --filter`, `jar -J`.
 */
const SHELL_RUNNERS = new Set(['ed', 'red', 'ex', 'vi', 'vim', 'nvim', 'view', 'vimdiff', 'rvim', 'emacs', 'dc', 'sqlite3', 'sqlite', 'duckdb', 'psql', 'mysql', 'parallel', 'watch', 'tmux', 'screen', 'gdb', 'lldb', 'expect', 'm4', 'gm4', 'script'])
function runsShell(name: string, args: readonly string[]): string | null {
  if (SHELL_RUNNERS.has(name) || name === 'busybox' || name === 'toybox') return 'shell'
  // Security re-review of PR #191 (L2): long options by any prefix the program accepts (`sort --co=./x`).
  if (name === 'flock' && args.some((a) => /^-\w*c|^--com/.test(a))) return 'shell'
  if (name === 'man' && args.some((a) => /^-\w*[PH]|^--(pa|h)/.test(a))) return 'shell'
  if ((name === 'less' || name === 'more') && args.some((a) => /^\+|^-\w*k|^--le/.test(a))) return 'shell'
  if (name === 'sort' && args.some((a) => /^--co/.test(a))) return 'repo code'
  if (name === 'split' && args.some((a) => /^--fi/.test(a))) return 'shell'
  if (name === 'jar' && args.some((a) => /^-J/.test(a))) return 'repo code'
  return null
}

/**
 * Security re-review of PR #191 (M2): values of shell-controlling variables that pick no program and change nothing
 * the readers rely on: `IFS` (bash splits only expansions by it, and those are unknown to the readers anyway), a
 * locale by name (`LC_ALL=C`, `LANG=en_US.UTF-8`), a pager that is `cat` or none (`GIT_PAGER=cat`), `TERM=dumb`,
 * `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and `LESS` with letter options only.
 */
function safeValue(name: string, raw: string): boolean {
  const value = raw.replace(/^(['"])(.*)\1$/, '$2')
  if (name === 'IFS') return true
  if (/^(LC_\w+|LANG|LANGUAGE)$/.test(name)) return /^[A-Za-z0-9_.@:-]*$/.test(value)
  if (/PAGER$/.test(name)) return value === 'cat' || value === ''
  if (name === 'TERM') return /^(dumb|xterm(-256color)?|vt100|ansi)$/.test(value)
  if (name === 'GIT_TERMINAL_PROMPT' || name === 'GIT_OPTIONAL_LOCKS') return /^[01]$/.test(value)
  // Security re-review 2 of PR #191 (M1): only option letters that take no word (`-k` names a lesskey file, which can
  // set LESSOPEN; `-o`, `-t`, `-j`, `-p`, `-x`, `-y`, `-z`, `-h`, `-b` take values too).
  if (name === 'LESS') return /^-?[RFXSNiIMmqQswWeEgGcCdDaArLu]*$/.test(value)
  return false
}

/**
 * Assignments before a command (`NAME=value cmd`, `env NAME=value cmd`, or alone): an alias table, or a variable
 * that picks a program or changes how the shell runs (unless `safeValue` says its value does neither).
 */
function assignRisk(assigns: readonly string[], _argv: readonly string[]): string | null {
  for (const a of assigns) {
    const m = /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=(.*)$/s.exec(a)
    const n = m?.[1] ?? /^([A-Za-z_]\w*)/.exec(a)?.[1] ?? ''
    if (n === 'BASH_ALIASES' || n === 'BASH_CMDS') return 'shell'
    if (controlsShell(n) && !(m && !m[2] && !a.includes('+=') && safeValue(n, m[3]!))) return 'environment'
  }
  return null
}

/** `env` by name or at its system path; `genv` is GNU's under Homebrew's prefix (security re-review 2 of PR #191). */
const ENV_NAME = /^((\/usr)?\/bin\/)?g?env$/

/**
 * `env`'s words (GNU and BSD): its options, the `NAME=value` words it sets and the command it runs. `-S`/
 * `--split-string` (a command line in one word) is the shell's; `-C`/`--chdir` is a cd; `-P` (BSD: where programs
 * are found) and an option it does not know are the environment's.
 */
function envArgs(args: readonly string[]): { risk: string | null; assigns: string[]; argv: string[] } {
  const assigns: string[] = []
  let i = 0
  for (; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') {
      // Security re-review 2 of PR #191 (L1): `env -- NAME=value prog` still sets NAME.
      i++
      while (i < args.length && /^[A-Za-z_]\w*=/.test(args[i]!)) assigns.push(args[i++]!)
      break
    }
    // `-`, `-i`, `-0`, `-v`, and the long options that take no word of their own (--ignore-environment, --null,
    // --debug, --default-signal[=…], --ignore-signal[=…], --block-signal[=…], --list-signal-handling).
    if (a === '-' || /^-[i0v]+$/.test(a) || /^--(i|n|d|b|l)/.test(a)) continue
    if (/^-[i0v]*S|^--s/.test(a)) return { risk: 'shell', assigns, argv: [] }
    if (/^-[i0v]*C|^--ch/.test(a)) return { risk: 'cd', assigns, argv: [] }
    if (/^-[i0v]*u$/.test(a)) {
      i++
      continue
    }
    if (/^-[i0v]*u./.test(a) || /^--u/.test(a)) {
      if (/^--u\w*$/.test(a)) i++
      continue
    }
    if (a.startsWith('-')) return { risk: 'environment', assigns, argv: [] }
    if (/^[A-Za-z_]\w*=/.test(a)) {
      assigns.push(a)
      continue
    }
    break
  }
  return { risk: null, assigns, argv: args.slice(i) }
}

/** A relative path inside the folder (no `..`, `~`, `$` or absolute). */
const IN_FOLDER = String.raw`(?![/~])(?!\S*\.\.)[\w.@+-][\w./@+-]*`
const WRITE_HEREDOC = new RegExp(String.raw`^\s*cat\s+(?:(?:>{1,2}\s*${IN_FOLDER}\s+)<<(-?)\s*(['"]?)(\w+)\2|<<(-?)\s*(['"]?)(\w+)\5\s+>{1,2}\s*${IN_FOLDER})\s*$`)

/** The text without the bodies of heredocs that `cat` only writes to a file in the folder (`cat > notes.md <<'EOF'`). */
function withoutWrittenHeredocs(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = WRITE_HEREDOC.exec(lines[i]!)
    out.push(lines[i]!)
    if (!m) continue
    const tabs = (m[1] ?? m[4]) === '-'
    const word = m[3] ?? m[6]!
    let j = i + 1
    while (j < lines.length && (tabs ? lines[j]!.replace(/^\t+/, '') : lines[j]) !== word) j++
    // An unterminated heredoc is kept whole (what follows is not known to be text).
    if (j < lines.length) {
      out.push(lines[j]!)
      i = j
    }
  }
  return out.join('\n')
}

/**
 * Re-review of PR #170, R5: with a .env file in the worktree or a read root, what in a command the reader cannot follow
 * could reach one by a name nobody wrote out, and so is a person's call, never the AI's (an approved command runs as
 * written, with the real file). The name scan of `visibleRisk` cannot list every way to compute a name, so this looks
 * for the means instead: an interpreter or awk run at all (a heredoc, `-c`, stdin, a script file), a glob or a listing
 * that takes in dotfiles (`.??*`, `.[d-f]*`, `{.,}*`, dotglob, zsh's `*(D)`, `ls -a`, `find`), names handed on by
 * xargs, text computed by printf or character codes, or a variable set to a dot and a few letters (`a=.e; cat ${a}nv`).
 * Not in a heredoc `cat` writes to a file. Partial still: the AI's policy also refuses a .env read.
 */
export function envReachRisk(command: string): string | null {
  const text = withoutWrittenHeredocs(command)
  const word = (names: string) => new RegExp(`(^|[;&|(\`{}\n!]|\\$\\(|\\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env|exec|timeout|nice)\\s)\\s*(\\w+=\\S*\\s+)*(\\S*/)?(${names})(?=$|[\\s;&|)<])`, 'm').test(text)
  if (word(String.raw`python[\d.]*|pypy\d*|node|nodejs|ruby|irb|perl|php|deno|bun|tsx|ts-node|lua|luajit|Rscript|julia|swift|java|jshell|groovy|scala|kotlin|osascript|awk|gawk|mawk|nawk|tclsh|wish|guile|racket|sbcl|ghci|runghc|elixir|erl`)) return 'secrets'
  if (/(^|[\s/'"=({,])\.(\?|\*|\[)|\{[^}\s]*(^|,)\.[,}]|\{\.,|,\.\}|\b(dotglob|globdots|glob_dots|GLOBIGNORE|GLOB_DOTS)\b|\*\([^)\s]*D[^)\s]*\)/m.test(text)) return 'secrets'
  if (/\bls\s+(-\w+\s+)*-\w*[aA]|\bls\b[^\n;|&]*--(all|almost-all)\b|\b(find|fd|fdfind|locate|tree|du|stat)\b|\bxargs\b|\bprintf\b|\b(chr|ord|fromCharCode|unichr)\s*\(|\\(x2[eE]|056|u002[eE])/.test(text)) return 'secrets'
  if (/(^|[\s;&|(])\w+=(['"]?)\.[A-Za-z]{0,3}\2(?=$|[\s;&|)])/m.test(text)) return 'secrets'
  return null
}

/** A POSIX path with `.` and `..` folded (no file system: the runner already resolved its roots). */
function posixNormalize(p: string): string {
  const out: string[] = []
  for (const part of p.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}
