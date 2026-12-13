import { redactSecrets } from './run-session.js'

// (Apart from give-back.ts: runners.ts imports that one, and run-session.ts imports runners.ts.)

/**
 * A give-back message as it may be stored and shown: one line, secrets cut out (`redactSecrets`), every host in a
 * URL or an scp-style remote (`git@host:`) replaced by `[host]`, at most 300 characters.
 */
/** A file name's extension: kept (`src/app.test.ts`), unlike a host name. */
const FILE_EXT = /\.(?:[cm]?[jt]sx?|json|md|txt|db|git|lock|ya?ml|xml|java|kt|py|go|rs|rb|php|html?|css|scss|sh|log|toml|properties|gradle|swift|cs|c|h|cpp|sql|vue|svelte|map|png|jpe?g|svg|pdf|zip|gz|tgz|jar|war|class|d)$/i

export function redactGiveBack(text: string): string {
  const one = redactSecrets(text)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s@]*@)?[^/\s:'"]+(:\d+)?/gi, '$1[host]$2')
    .replace(/\b[\w.-]+@[\w.-]+:(?!\/\/)/g, '[host]:')
    // Security review of 1.81.0 (L1): any name after "host" (git's and ssh's wording), IP addresses, home folders.
    .replace(/\b(hosts?(?:name)?)(\s*[:=]?\s+|:\s*)'?[^\s',;)]+'?/gi, '$1$2[host]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/\[?\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b\]?/gi, (m) => (/[0-9a-f]{1,4}:[0-9a-f]{0,4}:/i.test(m) ? '[ip]' : m))
    .replace(/(\/(?:Users|home)\/)[^/\s'"]+/g, '$1[user]')
    .replace(/([A-Za-z]:\\Users\\)[^\\\s'"]+/g, '$1[user]')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|th|ac\.th|co\.th|local|internal|lan|cloud|int|corp|intra|uk|jp|de|edu|gov)\b/gi, '[host]')
    // Security re-review of 1.81.0 (L1): whatever the suffix: the name git and curl report it could not reach (`Failed
    // to connect to <name> port 443`, `Could not resolve host`, `To <remote>`), an scp-style remote with no user
    // (`gitlab-01:grp/r.git`), a name with a port, and any name of three or more parts that is not a file name.
    .replace(/\b(Failed to connect to|Could not resolve(?: proxy| host)?:?|Connection to|connect to(?! host\b)) +'?[^\s',;)]+'?/gi, '$1 [host]')
    .replace(/^(\s*)(To|From) +(?!\[host\])\S+/gm, '$1$2 [host]')
    .replace(/\b[\w-]+(?:\.[\w-]+)*:(?!\/\/)[\w~./-]*\.git\b/g, '[host]:[repo]')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*(?=:\d+\b| port \d)/gi, '[host]')
    // Re-review 2 (L1): a one-word name before a path with no `.git` (`gitlab-01:grp/r`), and in parentheses after
    // what a connection said (`Connection reset by peer (gitlab-01)`).
    .replace(/(^|[\s'"(])[a-z][\w.-]*:(?!\/\/)(?=[\w~.-]+\/)/gim, '$1[host]:')
    .replace(/\b(by peer|closed by|from|to) \((?!\[)[^)\s]+\)/gi, '$1 ([host])')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+){2,}\b/gi, (m) => (FILE_EXT.test(m) ? m : '[host]'))
    .replace(/\s+/g, ' ')
    .trim()
  return (one || 'runner error').slice(0, 300)
}
