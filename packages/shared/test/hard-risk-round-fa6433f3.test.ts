import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { envReachRisk, hardRisk, quotedHeredocBodies, visibleRisk } from '../src/hard-risk.js'

/**
 * 1.94.2: T-HIS coding round fa6433f3 (Yoda 1.94.0, his-service with his-ui beside it). Seven python heredocs that only
 * read and rewrite worktree files waited for a person. Core never asked the AI: four tripped `visibleRisk` on text the
 * shell never reads (a Java comment's `//` and `/**`, the XML closing tag `</groupId>`, a Java string "$paymentMethod"),
 * and all seven tripped `envReachRisk` (a python run at all) because the runner never sent `envFree` (its scan of the
 * read roots passed its cap in ~/.m2/repository).
 */
const BASE = '/Users/x/.local/share/yoda-runner/instances/yoda-softstone/fa6433f3-8a19-43df-a856-d60f0ccc2795'
const WT = `${BASE}/tnh-his-his-service`
const ROOTS = [WT, `${BASE}/tnh-his-his-ui`, `${BASE}/evidence`, '/Users/x/.m2/repository', '/private/tmp/claude-501/-Users-x--local-share-yoda-runner-instances-yoda-softstone-fa6433f3-8a19-43df-a856-d60f0ccc2795-tnh-his-his-service/fa6433f3-8a19-43df-a856-d60f0ccc2795/tasks']
const { _note, ...HEREDOCS } = JSON.parse(readFileSync(new URL('./fixtures/round-fa6433f3-heredocs.json', import.meta.url), 'utf8')) as Record<string, string>

describe('1.94.2: the python heredocs of T-HIS round fa6433f3 reach Yoda\'s AI', () => {
  it('each is unreadable to the rules, shows no hard risk, and only its python (envReachRisk) needs envFree', () => {
    expect(Object.keys(HEREDOCS)).toHaveLength(7)
    for (const [name, cmd] of Object.entries(HEREDOCS)) {
      expect(hardRisk('Bash', cmd), name).toBe('unreadable')
      expect(visibleRisk(cmd, WT, ROOTS), name).toBeNull()
      // With a real .env possibly there, a python run is still a person's call: the runner sends envFree (1.94.2).
      expect(envReachRisk(cmd), name).toBe('secrets')
    }
  })

  it('what tripped them: comments, XML closing tags and a $ in a quoted heredoc are the program\'s text', () => {
    const edit = (body: string) => `python3 - <<'EOF'\np='src/A.java'\ns=open(p).read()\n${body}\nopen(p,'w').write(s)\nEOF`
    for (const body of [
      "s=s.replace('a','''    /** Deposit in a batch. */''')",
      "add='''        java.util.Collections.swap(items, 0, 1);   // CreditCard before Cash'''",
      "dep='<dependency><groupId>commons-io</groupId></dependency>'",
      'add=\'\'\'        when(masterItemService.getMasterItems("$paymentMethod")).thenReturn(items);\'\'\'',
      'add=\'\'\'        assertThatThrownBy(() -> service.pay(List.of(a, b)))\'\'\'',
    ]) {
      expect(visibleRisk(edit(body), WT, ROOTS), body).toBeNull()
    }
  })

  it('every hard risk still shows, in the body or the shell\'s own lines', () => {
    const edit = (body: string, shell = "python3 - <<'EOF'") => `${shell}\n${body}\nEOF`
    for (const [cmd, why] of [
      [edit("open('/etc/hosts','a').write('x')"), 'outside'],
      [edit("open('/Users/x/.zshrc','a').write('x')"), 'outside'],
      [edit("open('../../../x','w').write('x')"), 'outside'],
      [edit('import subprocess\nsubprocess.run(["id"])'), 'network'],
      [edit('import os\nos.system("id")'), 'network'],
      [edit("open('.env').read()"), 'secrets'],
      [edit("print('x')", "\"$c\" - <<'EOF'"), 'shell'],
      [edit("print('x')", "cat /etc/passwd; python3 - <<'EOF'"), 'outside'],
      // An unquoted delimiter: the shell expands the body, so a value there names a command.
      [edit('"$c" x', 'cat <<EOF'), 'shell'],
      // Not a heredoc to the shell (in quotes, a comment): the next line is the shell's own.
      [edit('"$c" x', "echo \"<<'EOF'\""), 'shell'],
      [edit('"$c" x', "true # <<'EOF'"), 'shell'],
      // bash 3.2 ends $(…) inside a heredoc's body: nothing is relaxed with a $( on the shell's lines.
      [edit('"$c" //', "x=$(python3 - <<'EOF'"), 'shell'],
    ] as const) {
      expect(visibleRisk(cmd, WT, ROOTS), cmd).toBe(why)
    }
  })

  it('quotedHeredocBodies reads only what the shell certainly hands over as text', () => {
    const t = "python3 - <<'EOF'\nx = 1 // 2\nEOF\necho done"
    expect(quotedHeredocBodies(t)).toEqual([[18, 29]])
    expect(t.slice(18, 29)).toBe('x = 1 // 2\n')
    expect(quotedHeredocBodies("cat <<-\"A\" <<'B'\n\tone\n\tA\ntwo\nB")).toHaveLength(2)
    for (const t of ['cat <<EOF\nx\nEOF', "cat <<'EOF'\nx", "(cat <<'EOF'\nx\nEOF\n)", "x=$(cat <<'EOF'\nx\nEOF\n)", "echo 'a\nb' <<'EOF'\nx\nEOF", "cat <<'EOF' \\\n-n\nx\nEOF", "cat <<E'OF'\nx\nEOF", "(( 1 << 2 ))\n"]) {
      expect(quotedHeredocBodies(t), t).toBeNull()
    }
    expect(quotedHeredocBodies('cat <<< x\nls')).toEqual([])
  })
})
