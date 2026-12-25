/** Text from Yoda, a server or a log, safe on a terminal: no control characters (escape sequences), one line. */
export const plain = (s: string, max = 200) => {
  const t = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
/** The longest line of the runner's own output that holds such text. */
export const PLAIN_LINE = 4000
