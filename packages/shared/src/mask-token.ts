/**
 * `/cal/<token>.ics` (and `/api/cal/…`), the public hand-back link `/outside/handback/<token>` and the setup script's
 * short address `/s/<token>`, with the token and all after it masked in logs. Also with an escaped slash or first word,
 * or more slashes, which no link has. The built-in proxy's log has the same expression (ops/proxy/Caddyfile).
 */
export const maskFeedToken = (url: string) => url.replace(/((?:\/|%2f)(?:s|%73|(?:c|%63)(?:a|%61)(?:l|%6c)|outside(?:\/|%2f)+handback)(?:\/|%2f)+).+/i, '$1[redacted]')
