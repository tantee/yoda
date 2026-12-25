import { PRODUCTION_WAIT_DAYS, type ProductionWhy } from '@yoda/shared'
import { sql } from 'drizzle-orm'
import type { Db, Tx } from '../../db/client.js'

/**
 * Which servers count as production for commands an AI wrote and for logs (owner, 2026-12-26): environment `prod`, or nobody
 * said yet (`shared`); something of environment `prod` runs on it, is part of it or has its address; or one of these was so in
 * the last days, so nobody can change the environment and approve alone at once. Risk and windows do not follow this.
 */

type Conn = Db | Tx
const RANK: ProductionWhy['why'][] = ['environment', 'shared', 'carries', 'address', 'was_production']

export async function productionWhy(db: Conn, assetIds: string[], now = new Date()): Promise<Map<string, ProductionWhy>> {
  const out = new Map<string, ProductionWhy>()
  if (!assetIds.length) return out
  const ids = sql`array[${sql.join(assetIds.map((id) => sql`${id}::uuid`), sql`, `)}]`
  // `twin`: other records of the same address. `up`: everything that runs on or is part of a server (or its twin).
  const rows = await db.execute<{ root: string; why: ProductionWhy['why']; name: string; at: string | null }>(sql`
    with recursive root(id) as (select unnest(${ids})),
    here(root, id, twin) as (
      select id, id, false from root
      union
      select r.id, o.asset_id, true from root r join infra_ssh_hosts h on h.asset_id = r.id
        join infra_ssh_hosts o on o.site_id = h.site_id and lower(o.address) = lower(h.address) and o.asset_id <> h.asset_id
    ),
    up(root, id, twin) as (
      select root, id, twin from here
      union
      select up.root, l.from_id, up.twin from up join infra_links l on l.to_id = up.id and l.kind in ('runs_on', 'part_of')
    )
    select up.root, case when up.twin then 'address' when up.id = up.root then 'environment' else 'carries' end as why, a.name, null as at
      from up join infra_assets a on a.id = up.id where a.environment = 'prod'
    union all
    select r.id, 'shared', a.name, null from root r join infra_assets a on a.id = r.id where a.environment = 'shared'
    union all
    select r.id, 'was_production', l.name, l.at::text from root r left join infra_ssh_hosts h on h.asset_id = r.id
      join infra_production_left l on l.at > ${new Date(now.getTime() - PRODUCTION_WAIT_DAYS * 86_400_000).toISOString()}::timestamptz
        and (exists (select 1 from up where up.root = r.id and up.id = l.asset_id) or (l.site_id = h.site_id and lower(l.address) = lower(h.address)))
  `)
  for (const r of rows) {
    const until = r.at ? new Date(new Date(r.at).getTime() + PRODUCTION_WAIT_DAYS * 86_400_000).toISOString() : null
    const had = out.get(r.root)
    if (had && (RANK.indexOf(had.why) < RANK.indexOf(r.why) || (had.why === r.why && (had.until ?? '') >= (until ?? '')))) continue
    out.set(r.root, { assetId: r.root, why: r.why, name: r.why === 'environment' || r.why === 'shared' ? null : r.name, until })
  }
  return out
}
