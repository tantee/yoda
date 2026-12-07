type Api = ReturnType<typeof $fetch.create>

/**
 * Design mockups only (`nuxt dev`, /_mockups/...): a page may answer the portal's API calls itself with sample data,
 * so the real pages render for screenshots without signing in or reading core. Always null in a build.
 */
export function devMockApi(): Api | null {
  if (!import.meta.dev || !import.meta.client) return null
  return (window as { __yodaMockApi?: Api }).__yodaMockApi ?? null
}
