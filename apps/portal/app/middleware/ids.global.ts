import { malformedIdParam } from '~/utils/nav'

/**
 * A detail URL whose id is not an id (a typo, a cut-off link) is a page that does not exist (1.62): the not-found
 * page, not a "load failed, try again" that retrying cannot fix. Every `[id]` / `[entryId]` page loads a uuid.
 */
export default defineNuxtRouteMiddleware((to) => {
  if (malformedIdParam(to.params)) return abortNavigation(createError({ statusCode: 404, statusMessage: 'Not found' }))
})
