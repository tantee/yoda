import { compareVersions, type ContractKind, type DirectoryCard, type RelationKind, type RelationView } from '@yoda/shared'

/** Work across projects phase A (1.105.0): helpers of the relations tab and the project directory. */

export const RELATION_KIND_ICON: Record<RelationKind, string> = {
  uses_library: 'mdi-package-variant-closed',
  calls_api: 'mdi-api',
  related: 'mdi-link-variant',
}

export const CONTRACT_KIND_LABEL: Record<ContractKind, string> = { graphql: 'GraphQL', openapi: 'REST (OpenAPI)', grpc: 'gRPC' }

/** The other project of a relation, seen from `projectId`. */
export function otherSide(v: Pick<RelationView, 'consumer' | 'provider'>, projectId: string): { id: string; name: string } {
  return v.consumer.id === projectId ? v.provider : v.consumer
}

/**
 * The versions a consumer resolves (each repository's lock file) against the provider's latest release: "uses 2.1.0 ·
 * latest 2.4.0". `behind` when the oldest version in use is older than the latest release.
 */
export function versionLine(v: Pick<RelationView, 'what' | 'latestVersion'>): { used: string[]; latest: string | null; behind: boolean } {
  const used = [...new Set(v.what.packages.map((p) => p.resolved).filter((x): x is string => !!x))].sort(compareVersions)
  const latest = v.latestVersion
  return { used, latest, behind: !!latest && used.length > 0 && compareVersions(used[0]!, latest) < 0 }
}

/** May the person (a PM of `projectId`) answer this proposal: the provider side, or the side of a `related` link that did not declare it. */
export function answersProposal(v: Pick<RelationView, 'state' | 'kind' | 'consumer' | 'provider' | 'declaredBy'>, projectId: string): boolean {
  if (v.state !== 'proposed') return false
  if (v.kind === 'related') return v.declaredBy !== projectId && (v.consumer.id === projectId || v.provider.id === projectId)
  return v.provider.id === projectId
}

/** What a relation uses, in one short line: its packages, or the API addresses the consumer points at. */
export function usesLine(v: Pick<RelationView, 'what' | 'kind'>): string {
  if (v.kind === 'uses_library') return [...new Set(v.what.packages.map((p) => p.name))].join(', ')
  if (v.kind === 'calls_api') return v.what.endpoints.slice(0, 2).join(', ')
  return ''
}

/** Directory cards grouped for the page: my projects first, then the rest, each by name. */
export function directoryGroups(cards: DirectoryCard[]): { mine: DirectoryCard[]; others: DirectoryCard[] } {
  const byName = (a: DirectoryCard, b: DirectoryCard) => a.name.localeCompare(b.name)
  return { mine: cards.filter((c) => c.member).sort(byName), others: cards.filter((c) => !c.member).sort(byName) }
}

/** An evidence line for a suggestion: `his/portal · apps/web/package.json:5`. */
export function evidenceWhere(e: { repoPath: string; path: string; line: number | null }): string {
  return [e.repoPath, e.path ? `${e.path}${e.line ? `:${e.line}` : ''}` : ''].filter(Boolean).join(' · ')
}
