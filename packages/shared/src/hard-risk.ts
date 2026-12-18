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
  const body = interpreterHeredocBody(text)
  const bodies = body ? [body] : []
  const inBody = (at: number) => bodies.some(([s, e]) => at >= s && at < e)
  const shellText = bodies.length ? bodies.reduce((t, [s, e]) => t.slice(0, s) + t.slice(s, e).replace(/[^\n]/g, ' ') + t.slice(e), text) : text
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
  if (/(^|[;&|(`{}\n!]|\$\()\s*((\w+=\S*|nice|timeout|gtimeout|caffeinate|stdbuf|env|setsid|nohup|time|command|exec|builtin|sudo|doas|ionice|taskset|chrt|unbuffer|chronic|flock|xargs|unshare|chroot|arch|-\S+|\d+[smhd]?)\s+)*(\S*\/)?((ba|z|da|k|fi|tc|c|mk|a|ya|r|pdk|lk|ok)?sh|busybox|toybox|script|expect|tclsh|wish|fish|nu|xonsh|elvish|pwsh|powershell)(?=$|[\s;&|)<>])/m.test(shellText)) return 'shell'
  if (/`[^`]*#\{|%x[{(\[<|]|\bqx\b|\bIO\.popen|\bKernel\.(system|exec|spawn|`)|\bOpen3\b/.test(text)) return 'shell'
  if (/\|\s*(sudo\s+)?(ba|z|da|k|fi)?sh\b|\beval\b|\bexec\s*\(|(^|[\s;&|(`])\.\s+\S|\b(ba|z|da|k|fi)?sh\s+-c\b|\b(python3?|node|ruby|perl|php|deno|bun)\s+(-\w+\s+)*(-c|-e|--eval)\b/.test(text)) return 'shell'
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
  // A command named by a value (`$(printf '\x63url') …`, `"$c" …`, `` `x` … ``). 1.95.2: read on the shell's own
  // text, not in the body of a quoted heredoc (`python3 - <<'EOF'`), which the shell never expands or runs: there
  // `when(x.get("$paymentMethod"))` is a program's string, not a command.
  if (new RegExp(`(^|[;&|(\`{}\\n!]|\\$\\(|\\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env|exec)\\s)\\s*(\\w+=\\S*\\s+)*["']?(\\$|\`)`, 'm').test(shellText)) return 'shell'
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
    // 1.95.2: in a quoted heredoc's body (a program's text, never the shell's), a comment's `//` or `/**` and an XML
    // closing tag (`</groupId>`) are not paths. Any other absolute, ~ or .. path there still counts.
    const at = m.index + m[1]!.length
    if (inBody(at) && ((/^\s$/.test(m[1]!) && /^\/[/*]+$/.test(p)) || (m[1] === '<' && /^\/[A-Za-z][\w.:-]*$/.test(p) && text[at + p.length] === '>'))) continue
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

/** 1.95.2: the programs whose heredoc body is a script they read, never a shell's: `python3 -`, `python -`, `node -`. */
const STDIN_SCRIPT = new Set(['python3', 'python', 'node'])
const HEREDOC_MARK = '__yoda_heredoc__'

/**
 * 1.95.2: the body of the one heredoc in a command, as [start, end) offsets into the text, when the command has exactly
 * the shape `<commands> python3 - <<'EOF'` / body / `EOF` / `<commands>` and the shell's reading of it is certain.
 * Security review of PR #188 (B1, B2): only then is the body a program's text that bash never expands or runs.
 *
 * - The first line with `<<` holds exactly one, `<<'WORD'` or `<<"WORD"` (a quoted delimiter, no `<<-`).
 * - Everything but the body, the heredoc written as a plain `<` redirect, is read by `readCommand`, the strict reader:
 *   the lines up to the opening one, and the lines after the delimiter line, each read whole. It refuses every `$`
 *   (so `$'…'`, `${…}`, `$(…)`), backquotes, `(`/`)` (so `case x)`, subshells, `((`), braces, globs and another heredoc,
 *   and an unclosed quote or a trailing backslash. Quotes balance the same with and without the heredoc word, so the
 *   `<` comes out as a redirect only where bash reads `<<` as a heredoc.
 * - That redirect is on the opening line's last command, which is exactly `python3 -`, `python -` or `node -`: no
 *   wrapper, variable, other redirect, or pipe into it. Not a shell, not `cat`, not anything that passes the body on.
 *
 * Null otherwise: the whole text is judged as it is.
 */
export function interpreterHeredocBody(text: string): [number, number] | null {
  return interpreterHeredoc(text)?.body ?? null
}

/** `interpreterHeredocBody`, with the program (`python3`, `python`, `node`) and where its `<<'WORD'` is. */
export function interpreterHeredoc(text: string): { body: [number, number]; op: [number, number]; interpreter: string } | null {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => l.includes('<<'))
  if (i < 0) return null
  const m = /^(.*?)<<[ \t]*(['"])(\w+)\2(.*)$/.exec(lines[i]!)
  if (!m || m[1]!.includes('<<') || m[4]!.includes('<<') || m[1]!.includes(HEREDOC_MARK) || m[4]!.includes(HEREDOC_MARK)) return null
  const word = m[3]!
  const j = lines.findIndex((l, n) => n > i && l === word)
  if (j < 0) return null
  const head = readCommand([...lines.slice(0, i), `${m[1]}<${HEREDOC_MARK}${m[4]}`].join('\n'))
  if (!head.ok) return null
  const tail = lines.slice(j + 1).join('\n')
  if (tail.trim() && !readCommand(tail).ok) return null
  const marked = head.segments.filter((seg) => seg.redirects.some((r) => r.target === HEREDOC_MARK))
  const last = head.segments[head.segments.length - 1]!
  if (marked.length !== 1 || marked[0] !== last || head.operators.length !== head.segments.length - 1) return null
  if (last.assigns.length || last.redirects.length !== 1 || last.redirects[0]!.op !== '<') return null
  if (last.argv.length !== 2 || !STDIN_SCRIPT.has(last.argv[0]!) || last.argv[1] !== '-') return null
  const op = head.operators[head.operators.length - 1]
  if (op === '|' || op === '&') return null
  let lineStart = 0
  for (let n = 0; n < i; n++) lineStart += lines[n]!.length + 1
  const opStart = lineStart + m[1]!.length
  const opEnd = lineStart + lines[i]!.length - m[4]!.length
  const start = lineStart + lines[i]!.length + 1
  let end = start
  for (let n = i + 1; n < j; n++) end += lines[n]!.length + 1
  return { body: [start, end], op: [opStart, opEnd], interpreter: last.argv[0]! }
}

/**
 * Security re-review of PR #188 (N2): with `envFree` sent, an interpreter's script rests on what the rules can see in
 * it, and no list of names can hold every way a script reaches a shell, a link or a place outside (`import os as q`,
 * `sys.modules['o'+'s']`, `pydoc.pipepager`, `process.getBuiltinModule(…)`). So it is the other way round:
 * - A program that reads its script from stdin (a heredoc, a here-string, `<`, a pipe into it) is a person's call,
 *   unless it is the one form `interpreterHeredoc` reads with certainty, run by `python3 -` / `python -`, and its body
 *   is plain file editing (`pythonPlainEdit`). `node -` is a person's call: the agent has the Edit and Write tools.
 * - Otherwise nothing changes here: what the other rules let through goes to the AI.
 */
function scriptRisk(text: string): string | null {
  const here = interpreterHeredoc(text)
  let t = text
  if (here) {
    if (here.interpreter === 'node') return 'script'
    if (!pythonPlainEdit(text.slice(here.body[0], here.body[1]))) return 'script'
    const blank = (x: string, [a, b]: [number, number]) => x.slice(0, a) + x.slice(a, b).replace(/[^\n]/g, ' ') + x.slice(b)
    t = blank(blank(t, here.body), here.op)
  }
  t = withoutWrittenHeredocs(t)
  const names = String.raw`python[\d.]*|pypy\d*|node|nodejs|ruby|irb|perl|php|deno|bun|tsx|ts-node|lua|luajit|Rscript|julia|swift|jshell|groovy|scala|kotlin|osascript|tclsh|wish|guile|racket|sbcl|ghci|runghc|elixir|erl`
  const word = new RegExp(String.raw`(^|[;&|(\`{}\n!]|\$\(|\b(then|do|else|elif|if|while|until|time|xargs|nohup|command|env|exec|timeout|nice)\s)\s*(\w+=\S*\s+)*(\S*/)?(${names})(?=$|[\s;&|)<])`, 'm')
  if (word.test(t) && /</.test(t.replace(/'[^'\n]*'|"[^"\n]*"/g, "''"))) return 'script'
  if (new RegExp(String.raw`\|\s*(\w+=\S*\s+)*(\S*/)?(${names})(?=$|[\s;&|)<])`).test(t)) return 'script'
  return null
}

/** What a plain editing script may import, and use of each module (`re.sub`, `json.loads`, `Path`, …). */
const PY_MODULES: Record<string, readonly string[]> = {
  re: ['sub', 'subn', 'search', 'match', 'fullmatch', 'findall', 'finditer', 'split', 'compile', 'escape', 'I', 'IGNORECASE', 'M', 'MULTILINE', 'S', 'DOTALL', 'X', 'VERBOSE', 'A', 'ASCII'],
  json: ['load', 'loads', 'dump', 'dumps', 'JSONDecodeError'],
  pathlib: ['Path'],
  textwrap: ['dedent', 'indent', 'fill', 'wrap', 'shorten'],
  difflib: ['unified_diff', 'ndiff', 'context_diff', 'SequenceMatcher', 'get_close_matches'],
}
/** Names a plain editing script never uses: a way to a shell, another module, a link, a place outside, computed code. */
const PY_BANNED = /\b(os|sys|posix|nt|subprocess|ctypes|pydoc|zipfile|tarfile|shutil|importlib|runpy|builtins|codecs|socket|pty|signal|pickle|marshal|shelve|tempfile|getattr|setattr|delattr|hasattr|eval|exec|globals|locals|vars|breakpoint|help|input|opener|chr|fromhex|to_bytes|bytes|bytearray|memoryview|translate|maketrans|home|cwd|expanduser|expandvars|resolve|absolute|readlink|symlink|symlink_to|hardlink_to|link_to|joinpath|with_segments|chmod|lchmod|chown|owner|rename|copy|copy_into|move|move_into|parent|parents|unlink|rmdir)\b/

/**
 * Security re-review of PR #188 (N2): a python script that only reads and rewrites files in the worktree, by an
 * allowlist on its code (its strings and comments set aside, f-strings kept as code):
 * - `import` / `from … import` only of `re`, `json`, `pathlib`, `textwrap`, `difflib` (no `as`), each module used only
 *   by the names in `PY_MODULES`;
 * - no dunder or `._private` name, none of `PY_BANNED`, no `compile(`/`exec(` and the like;
 * - `open(…)` and `Path(…)` only of a literal relative path without `..`, or of a name every assignment of which is
 *   such a literal;
 * - `/` (a Path join) only with such a literal on its right, and no one-argument `.replace(…)` (Path's move);
 * - no string literal that is only dots, slashes or `~`, none built by `%c` or `{:c}`, and no `\x`, `\u`, `\N{…}`
 *   or octal escape outside a raw string.
 * Anything else, or text it cannot lex (an unclosed string), is not plain editing.
 */
export function pythonPlainEdit(body: string): boolean {
  const lexed = lexPython(body)
  if (!lexed) return false
  const { code, literals } = lexed
  for (const v of literals) {
    if (/^[./~\s]*$/.test(v) && v.trim() !== '') return false
    if (/%c|\{[^}]*:c\}|!c\b/.test(v)) return false
  }
  if (/__|\._/.test(code) || PY_BANNED.test(code) || /(?<![.\w])compile\b/.test(code)) return false
  // Imports: whole lines only, of the allowed modules and names.
  const imported = new Set<string>()
  for (const line of code.split('\n')) {
    if (!/\b(import|from)\b/.test(line)) continue
    const im = /^\s*import\s+(\w+(?:\s*,\s*\w+)*)\s*;?\s*$/.exec(line)
    const fr = /^\s*from\s+(\w+)\s+import\s+\(?\s*(\w+(?:\s*,\s*\w+)*)\s*,?\s*\)?\s*;?\s*$/.exec(line)
    if (im) {
      for (const mod of im[1]!.split(',').map((x) => x.trim())) {
        if (!Object.hasOwn(PY_MODULES, mod)) return false
        imported.add(mod)
      }
    } else if (fr) {
      const mod = fr[1]!
      if (!Object.hasOwn(PY_MODULES, mod)) return false
      if (fr[2]!.split(',').some((n) => !PY_MODULES[mod]!.includes(n.trim()))) return false
    } else if (/\bimport\b/.test(line) || /^\s*from\b/.test(line)) return false
  }
  // A module only by its allowed names (`re.sub`), never passed on (`q = re`).
  for (const mod of imported) {
    for (const m of code.matchAll(new RegExp(String.raw`(?<![.\w])${mod}\b(\s*\.\s*(\w+))?`, 'g'))) {
      if (/^\s*import\b/.test(code.slice(code.lastIndexOf('\n', m.index) + 1))) continue
      if (!m[2] || !PY_MODULES[mod]!.includes(m[2])) return false
    }
  }
  // open(…) and Path(…): a literal relative path inside the folder, or a name only ever set to one.
  const lit = (n: string) => {
    const v = literals[Number(n)]
    return v !== undefined && v !== '' && !/^[/~]/.test(v) && !/(^|\/)\.\.(\/|$)/.test(v) && !v.includes('\\')
  }
  const literalName = (name: string) => {
    const lines = code.split('\n')
    const set = lines.filter((l) => new RegExp(String.raw`^\s*${name}\s*=\s*\u00ab(\d+)\u00bb\s*;?\s*$`).test(l))
    if (!set.length || !set.every((l) => lit(/\u00ab(\d+)\u00bb/.exec(l)![1]!))) return false
    const other = lines.filter((l) => !set.includes(l))
    return !other.some((l) =>
      new RegExp(String.raw`^[^=(\n]*(?<![.\w])${name}\b[^=\n]*?(?<![=!<>])(?:[-+*/%&|^@:]|//|\*\*|<<|>>)?=(?!=)`).test(l) ||
      new RegExp(String.raw`\bfor\b[^\n]*(?<![.\w])${name}\b[^\n]*\bin\b|\bas\s*\(?[^\n:]*(?<![.\w])${name}\b|\b(def\s+\w+|lambda|global|nonlocal|del)\b[^\n:]*(?<![.\w])${name}\b|(?<![.\w])${name}\s*:=`).test(l))
  }
  for (const m of code.matchAll(/\/(?!\s*(?:\u00ab\d+\u00bb|\d))|\/\s*\u00ab(\d+)\u00bb/g)) {
    if (m[1] === undefined || !lit(m[1])) return false
  }
  for (const m of code.matchAll(/\.\s*replace\s*\(/g)) {
    if (topLevelArgs(code, m.index + m[0].length) !== 2 && topLevelArgs(code, m.index + m[0].length) !== 3) return false
  }
  // Text decoded only as plain text (`unicode_escape` builds any character); no `format(47, 'c')`.
  if (/(?<![.\w])format\s*\(/.test(code)) return false
  for (const m of code.matchAll(/\bdecode\b(\s*\(\s*(?:\u00ab(\d+)\u00bb)?\s*\))?/g)) {
    if (!m[1] || (m[2] !== undefined && !['utf8', 'utf-8', 'ascii', 'latin-1'].includes(literals[Number(m[2])]!.toLowerCase()))) return false
  }
  for (const m of code.matchAll(/(?<![.\w])(open)\s*\(|(?<!\w)(Path)\s*\(/g)) {
    const rest = code.slice(m.index + m[0].length)
    const a = /^\s*(?:\u00ab(\d+)\u00bb|([A-Za-z_]\w*))\s*([,)])/.exec(rest)
    if (!a) return false
    if (m[2] === 'Path' && a[3] !== ')') return false
    if (a[1] !== undefined ? !lit(a[1]) : !literalName(a[2]!)) return false
  }
  return true
}

/** How many arguments a call has from just after its `(` (-1 when its `)` is not found). */
function topLevelArgs(code: string, from: number): number {
  let depth = 0
  let args = 0
  let any = false
  for (let i = from; i < code.length; i++) {
    const c = code[i]!
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) {
      if (depth === 0) return any ? args + 1 : 0
      depth--
    } else if (c === ',' && depth === 0) args++
    if (!/\s/.test(c)) any = true
  }
  return -1
}

/**
 * Python's code with each plain string literal replaced by «n» (its text in `literals`) and comments dropped. f-strings
 * stay as code (what they evaluate is code). Null when a string does not close, or holds a `\x`, `\u`, `\U`, `\N{…}`
 * or octal escape outside a raw string (a character nobody wrote out).
 */
function lexPython(src: string): { code: string; literals: string[] } | null {
  const literals: string[] = []
  let code = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    const pre = /^([rRbBuUfF]{0,2})(['"])/.exec(src.slice(i))
    if (pre && (i === 0 || !/\w/.test(src[i - 1]!)) && (pre[1] === '' || /^(r|b|u|f|rb|br|fr|rf)$/i.test(pre[1]!))) {
      const q = pre[2]!
      const triple = src.startsWith(q.repeat(3), i + pre[1]!.length)
      const close = triple ? q.repeat(3) : q
      let j = i + pre[1]!.length + close.length
      let text = ''
      for (;;) {
        if (j >= src.length) return null
        if (src[j] === '\\') {
          if (!/r/i.test(pre[1]!) && /^[xuUN0-7]$/.test(src[j + 1] ?? '')) return null
          text += src.slice(j, j + 2)
          j += 2
          continue
        }
        if (!triple && src[j] === '\n') return null
        if (src.startsWith(close, j)) break
        text += src[j]
        j++
      }
      j += close.length
      if (/f/i.test(pre[1]!)) code += src.slice(i, j)
      else {
        code += `\u00ab${literals.length}\u00bb`
        literals.push(text)
      }
      i = j
      continue
    }
    code += c
    i++
  }
  return { code, literals }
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
