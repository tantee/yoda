declare const __RUNNER_VERSION__: string | undefined
/** The runner's version: build.mjs stamps it (a release's, or a dry run's placeholder); `dev` from source. */
export const RUNNER_VERSION = typeof __RUNNER_VERSION__ === 'string' ? __RUNNER_VERSION__ : 'dev'
/** The header the runner sends its version in, so the portal can say when it is older than core. */
export const RUNNER_VERSION_HEADER = 'x-yoda-runner-version'
