import { redactSecrets } from './run-session.js'

// (Apart from give-back.ts: runners.ts imports that one, and run-session.ts imports runners.ts.)

/**
 * A give-back message as it may be stored and shown: one line, secrets cut out (`redactSecrets`), every host in a
 * URL or an scp-style remote (`git@host:`) replaced by `[host]`, at most 300 characters.
 */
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
    .replace(/\s+/g, ' ')
    .trim()
  return (one || 'runner error').slice(0, 300)
}
