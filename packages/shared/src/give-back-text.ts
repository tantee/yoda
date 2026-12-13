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
    .replace(/\b(?:host|hostname)\s+'?[\w.-]+\.[a-z]{2,}'?/gi, 'host [host]')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|th|ac\.th|co\.th|local|internal|lan|cloud)\b/gi, '[host]')
    .replace(/\s+/g, ' ')
    .trim()
  return (one || 'runner error').slice(0, 300)
}
