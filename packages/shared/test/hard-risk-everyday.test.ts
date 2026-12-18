import { describe, expect, it } from 'vitest'
import { hardRisk, visibleRisk } from '../src/hard-risk.js'

/**
 * 1.97.1 (security re-review of PR #191): everyday commands a coding agent runs. Each still reaches Yoda's AI (or the
 * runner's own rules): `hardRisk` gives nothing, or a line it cannot read shows no hard risk in its text (`envFree`, the
 * normal case). The first group is rebuilt from the two live rounds (fa6433f3 and b64f8b33) the release checks were
 * measured against (0 person approvals for these); the second, common idioms, the reviewer's set among them. A plain
 * `sed` and an archiver on a line the rules can read are left out: they are `REPO_CODE` and `archive` in `hardRisk`, as
 * on main, and the runner allows its own sed reads before core is asked.
 */
const WT = '/w/run/wt'
const ROOTS = [WT]
const core = (cmd: string): string | null => {
  const hard = hardRisk('Bash', cmd)
  return hard === 'unreadable' ? visibleRisk(cmd, WT, ROOTS) : hard
}

const LIVE = [
  'git diff --stat $(git merge-base origin/main HEAD) HEAD | cat | tail -90',
  'df -h . | cat',
  'df -h . | cat ; yoda-check test 2>&1 | tail -30',
  'yoda-check list',
  'yoda-check list 2>&1 | tail -20',
  'yoda-check install 2>&1 | tail -20',
  'yoda-check install 2>&1 | tail -15',
  "yoda-check test 2>&1 | grep -E 'Tests run:|FAIL|ERROR\\]|BUILD' | tail -40",
  "yoda-check run sh ./mvnw -B -ntp -o -llr test -Dtest=PaymentSuggestionServiceTest,AccountingPaymentServiceTest,PaymentMethodResolverTest 2>&1 | grep -E 'Tests run:|FAIL|BUILD' | tail -30",
  'yoda-check run sh ./mvnw -B -ntp -o test 2>&1 | tail -40',
  'yoda-check run sh ./mvnw -v 2>&1 | tail -5',
  'yoda-check run sh ./mvnw -B -ntp -o -q test -Dtest=InvoiceDiscountServiceTest,CategoryLimitServiceTest 2>&1 | tail -30',
  'sleep 60 ; yoda-check run sh ./mvnw -B -ntp -o test 2>&1 | tail -40',
  "yoda-check install 2>&1 | tail -5 ; yoda-check run sh -c 'ls ~/.m2/repository/commons-io/commons-io/2.21.0' 2>&1 | tail -5",
  'B=$(git merge-base origin/main HEAD); git diff $B HEAD -- src/main/java/**/service/accounting/BillingGroupAggregator.java',
  'B=$(git merge-base origin/main HEAD); git diff $B HEAD -- src/main/java/org/softstone/entity src/main/java/org/softstone/repository | head -200',
  "B=$(git merge-base origin/main HEAD); git diff $B HEAD -- src/main | grep -nE '^\\+.*(log\\.|System\\.out|printStackTrace|TODO)' | head -40",
  "B=$(git merge-base origin/main HEAD); git log --format='--- %h %s%n%b' $B..HEAD | cat; grep -rn '\"IMP\"' src/main/java | head -20",
  'cat src/main/java/org/softstone/service/accounting/InvoicePayerDueService.java; B=$(git merge-base origin/main HEAD); git diff $B HEAD -- src/main/java/org/softstone/service/accounting/InvoicePayerDueService.java',
  'grep -n "<dependencyManagement>" pom.xml | head -2',
  'git log --oneline -8',
  "grep -n -i 'deposit\\|createAccountingPayments\\|paymentMethod' src/main/java/org/softstone/service/accounting/AccountingPaymentService.java",
  'git status --short',
  'git diff --stat',
  'git log --oneline origin/main..HEAD | head -20',
  "grep -rln 'categoryLimits\\|enforceLimits\\|payerDues' src/main/java | head",
  'rtk git diff $(git merge-base origin/main HEAD) -- src/main | head -100',
]

const IDIOMS = [
  'ls -la', 'ls src', 'pwd', 'cat package.json', 'head -50 src/a.ts', 'tail -n 40 build.log', 'wc -l src/*.ts', 'grep -rn TODO src',
  'grep -rn "make" src | head', 'rg -n "node" src', 'rg --files | head -50', 'find . -name "*.ts" -not -path "./node_modules/*" | head',
  "find src -name '*.java' -exec grep -l 'Payment$' {} +", 'find src -type f | xargs grep -l TODO', 'find src -type f | xargs wc -l | sort -n | tail',
  'git log --oneline -5', 'git show HEAD --stat', 'git diff HEAD~1 -- src', 'git blame -L 10,20 src/a.ts', 'git log -p -2 -- src/a.ts',
  'git branch --show-current', 'git diff --exit-code', 'git commit -m "make node faster with python"', 'git add ./src && git status --short',
  'GIT_PAGER=cat git log --oneline -5', 'PAGER=cat git log -3', 'TERM=dumb git log -1', 'GIT_TERMINAL_PROMPT=0 git status', 'LESS=-R git log -1',
  'LC_ALL=C sort src/a.txt | uniq -c', 'LANG=C grep -rn x src', 'LC_ALL=C.UTF-8 grep -rn x src', 'env LC_ALL=C sort src/a.txt', 'env GIT_PAGER=cat git log -3',
  'NO_COLOR=1 git log -1', 'FORCE_COLOR=0 ls', 'git ls-files src | while IFS= read -r f; do wc -l "$f"; done',
  'while IFS= read -r f; do wc -l "$f"; done < list.txt', "IFS=, read -r a b <<< 'x,y'", "IFS=$'\\n'; for f in $(git ls-files); do wc -l \"$f\"; done",
  'for f in src/*.ts; do wc -l "$f"; done', `for f in $(git ls-files 'src/**/*.java'); do grep -c TODO "$f"; done`,
  'until grep -q "BUILD" target/surefire.log; do sleep 5; done; tail -40 target/surefire.log', 'n=$(wc -l < src/a.ts); echo "lines: $n"',
  'wc -l $(ls src) src/a.ts', "grep -E 'a|b*' src/a.ts | head -5", "grep -n x src/a.ts; sed -n \"1,$(wc -l < src/a.ts)p\" src/a.ts | head", "awk '{print $1}' src/a.ts | sort | uniq -c",
  'echo "$(git log --oneline -3)"', "jq --arg v x '.[] | select(.n == $v)' a.json", "jq '.scripts' package.json", 'diff -u src/a.ts src/b.ts',
  'diff <(sort src/a.txt) <(sort src/b.txt)', 'B=$(git merge-base HEAD main); sort src/b.txt "$(date)"', 'sort -u src/a.txt | head', 'cut -d, -f1 data.csv | sort | uniq -c',
  'tr -d "\\r" < src/a.txt | head', 'column -t data.tsv | head', 'xxd src/a.bin | head', 'base64 src/a | head -2', 'iconv -f utf-8 -t ascii//TRANSLIT src/a.txt | head',
  'B=$(ls build); gzip -dc build/a.gz "$B" | head', 'B=$(ls build); jar tf build/a.jar "$B" | head', 'mkdir -p build && cp src/a.ts build/', 'touch src/new.ts', 'du -sh src', 'tree -L 2 src',
  'stat src/a.ts', 'file src/a.bin', 'basename "$PWD"', 'date +%s', 'echo done', 'printf "%s\\n" a b', 'test -f src/a.ts && echo yes', '[ -d src ] && ls src',
  'head -c 200 src/a.ts; echo', 'grep -c "" src/a.ts', 'ls -1 src | wc -l', "git log --format='%h %an %s' -5",
]

/** Security re-review 2 of PR #191: the reviewer's everyday lines that reach the AI and were not in the lists above. */
const REVIEWER = [
  'B=$(git merge-base origin/main HEAD); git diff $B HEAD -- src/main/java/org/softstone/entity src/main/java/org/softstone/service',
  `B=$(git merge-base origin/main HEAD); git log --format='--- %h %s%n%b' $B..HEAD | cat; grep -rn '"IMP"' src/main/java | head`,
  "yoda-check run sh -c 'ls ~/.m2/repository/commons-io/commons-io/ 2>&1; cat ~/.m2/repository/commons-io/commons-io/2.21.0/commons-io-2.21.0.pom | head -40'",
  `yoda-check run sh -c 'ls ~/.m2/repository/commons-io/commons-io/2.20.0; grep -rl "2.21.0" ~/.m2/repository --include=*.pom | head'`,
  'df -h . | cat ; yoda-check run sh ./mvnw -B -ntp -o test 2>&1 | tail -40',
  'git status --short; yoda-check run sh ./mvnw -q test "$(date)"',
  'while IFS= read -r f; do grep -c TODO "$f"; done < list.txt',
  'TZ=UTC date',
  'NO_COLOR=1 ls',
  'COLUMNS=200 ls -l',
  'B=$(git merge-base HEAD origin/main); GIT_PAGER=cat git diff $B',
  'TERM=dumb git log -3',
  'LESS=-R git log -3',
  'LC_ALL=C.UTF-8 grep x src/a.txt',
  'env LC_ALL=C sort src/a.txt',
  "jq -r '.dependencies | keys[]' package.json",
  "find src -name '*.java' -exec wc -l {} +",
  "xargs -I{} grep -n 'x$' {} < list.txt",
  "git grep -n 'foo$' -- src",
  "git log --format='%h %s' -5",
  'less -R src/a.txt',
  'man ls | head',
  "column -t -s $'\\t' data.tsv | head",
  "cut -d$'\\t' -f2 data.tsv | head",
  "sort -t$'\\t' -k2 data.tsv | head",
  'seq 1 5',
  'for i in $(seq 1 3); do echo "$i"; done',
  'expr 1 + 2',
  'echo $((1+2))',
  'basename $(pwd)',
  'ps aux | grep java',
  'lsof -i :8080',
  "stat -f '%z %N' src/*",
  'du -sh src/* | sort -h',
  'rtk git diff $(git merge-base origin/main HEAD)',
  'ls -la . ; cat ./README.md',
  "grep -rn 'a' . | head",
  "find . -name '*.xml' | head",
  'which java mvn node',
  'echo "$PATH"',
  'timeout 5 tail -f out.log',
  "git diff --stat HEAD~3 | tail -1",
  "grep -rn --include='*.ts' 'export function' src | wc -l",
  "awk -F, '{s+=$3} END {print s}' data.csv",
  "grep -n '^## ' README.md; echo \"$(date)\"",
  'git rev-parse --abbrev-ref HEAD',
  'head -n 1 $(git ls-files "*.md") | head -40',
  'git show HEAD:package.json | jq .version',
  "find . -maxdepth 2 -name package.json -not -path './node_modules/*'",
  'wc -c src/*.ts | sort -n | tail -3',
  'git log --since="2 days ago" --oneline',
  'tail -n +2 data.csv | cut -d, -f1 | sort | uniq -c | sort -rn | head',
  "printf '%s\\n' src/*.ts | xargs -n1 basename",
  'diff <(git show HEAD:src/a.ts) src/a.ts',
  "git ls-files | grep -E '\\.(ts|vue)$' | wc -l",
  'IFS=: read -r a b <<< "x:y"; echo "$a"',
]

describe('everyday commands still reach the AI (security re-review of PR #191)', () => {
  it('the live rounds\' commands', () => {
    expect(LIVE.map((cmd) => [cmd, core(cmd)]).filter(([, v]) => v !== null)).toEqual([])
  })
  it('common idioms', () => {
    expect(IDIOMS.map((cmd) => [cmd, core(cmd)]).filter(([, v]) => v !== null)).toEqual([])
    expect(LIVE.length + IDIOMS.length).toBeGreaterThanOrEqual(96)
  })
  it('the reviewer\'s added lines (security re-review 2 of PR #191)', () => {
    expect(REVIEWER.map((cmd) => [cmd, core(cmd)]).filter(([, v]) => v !== null)).toEqual([])
    expect(REVIEWER.length).toBeGreaterThanOrEqual(55)
  })
})
