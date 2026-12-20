/**
 * Which live agent runs have read another project's shared knowledge (re-review N1 of PR #222): once one has, its
 * fetch_url reads only URLs its own searches returned (the secretary's taint, per run). A run is marked clean when
 * its context pack is built without such knowledge; any run not marked clean (another core instance built the pack,
 * core restarted, or the bounded map dropped it) counts as having read some, which only refuses more.
 */
const RUNS_MAX = 500
const clean = new Map<string, boolean>()

function set(runId: string, isClean: boolean) {
  clean.delete(runId)
  clean.set(runId, isClean)
  while (clean.size > RUNS_MAX) clean.delete(clean.keys().next().value!)
}

/** The run's context pack was built: clean unless it held another project's shared knowledge. */
export function runPackBuilt(runId: string, foreign: boolean) {
  if (foreign || clean.get(runId) === false) set(runId, false)
  else set(runId, true)
}

/** The run read another project's shared knowledge (a search hit with `sharedFrom`). */
export function runReadForeign(runId: string) {
  set(runId, false)
}

/** May the run's fetch_url still read a URL the model wrote? */
export function runIsClean(runId: string): boolean {
  return clean.get(runId) === true
}
