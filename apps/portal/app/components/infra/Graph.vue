<script setup lang="ts">
import type { InfraGraph } from '@yoda/shared'
import { KIND_ICONS } from '~/utils/infra'

/**
 * ความเชื่อมโยง: what an asset relies on (runs on, depends on) and what relies on it, a few steps out, and the
 * projects a failure would reach. Plain indented lists, readable on a phone.
 */
const props = defineProps<{ assetId: string }>()
const { t } = useI18n()
const api = useApi()
const depth = ref(2)
const up = ref<InfraGraph | null>(null)
const down = ref<InfraGraph | null>(null)
const error = ref<unknown>(null)

async function load() {
  try {
    const [a, b] = await Promise.all([
      api<InfraGraph>(`/infra/assets/${props.assetId}/graph`, { query: { depth: depth.value, direction: 'dependencies' } }),
      api<InfraGraph>(`/infra/assets/${props.assetId}/graph`, { query: { depth: depth.value, direction: 'dependents' } }),
    ])
    up.value = a
    down.value = b
    error.value = null
  } catch (e) {
    error.value = e
  }
}
watch(() => [props.assetId, depth.value], load, { immediate: true })

/** Nodes in walk order: each under the node that reached it, with the link kind that joins them. */
function ordered(g: InfraGraph | null, forward: boolean) {
  if (!g) return []
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const kids = new Map<string, { id: string; kind: string }[]>()
  for (const e of g.edges) {
    const [from, to] = forward ? [e.fromId, e.toId] : [e.toId, e.fromId]
    kids.set(from, [...(kids.get(from) ?? []), { id: to, kind: e.kind }])
  }
  const out: { node: InfraGraph['nodes'][number]; level: number; via: string }[] = []
  const seen = new Set([g.rootId])
  const walk = (id: string, level: number) => {
    for (const k of kids.get(id) ?? []) {
      const n = byId.get(k.id)
      if (!n || seen.has(n.id)) continue
      seen.add(n.id)
      out.push({ node: n, level, via: k.kind })
      walk(n.id, level + 1)
    }
  }
  walk(g.rootId, 0)
  return out
}
const dependencies = computed(() => ordered(up.value, true))
const dependents = computed(() => ordered(down.value, false))
</script>

<template>
  <div data-testid="infra-graph">
    <ErrorState v-if="error" :error="error" @retry="load" />
    <template v-else>
      <div class="d-flex align-center flex-wrap ga-2 mb-3">
        <span class="text-body-2 text-medium-emphasis">{{ t('infra.graph.depth') }}</span>
        <v-btn-toggle v-model="depth" mandatory density="compact" variant="outlined" divided>
          <v-btn v-for="d in [1, 2, 3, 4]" :key="d" :value="d" size="small">{{ d }}</v-btn>
        </v-btn-toggle>
      </div>
      <div class="graph-cols">
        <section>
          <h3 class="text-subtitle-2 mb-2">{{ t('infra.graph.dependsOn') }}</h3>
          <p v-if="up && !dependencies.length" class="text-caption text-medium-emphasis">{{ t('infra.graph.none') }}</p>
          <ul class="graph-list">
            <li v-for="r in dependencies" :key="r.node.id" :style="{ '--level': r.level }">
              <span class="text-caption text-medium-emphasis via">{{ t(`infra.link.${r.via}`) }}</span>
              <NuxtLink :to="`/infra/assets/${r.node.id}`" class="graph-node">
                <v-icon :icon="KIND_ICONS[r.node.kind]" size="16" aria-hidden="true" />{{ r.node.name }}
              </NuxtLink>
              <StatusChip v-if="r.node.drift !== 'none'" kind="infra" :value="r.node.drift" size="x-small" />
            </li>
          </ul>
        </section>
        <section>
          <h3 class="text-subtitle-2 mb-2">{{ t('infra.graph.dependents') }}</h3>
          <p v-if="down && !dependents.length" class="text-caption text-medium-emphasis">{{ t('infra.graph.none') }}</p>
          <ul class="graph-list">
            <li v-for="r in dependents" :key="r.node.id" :style="{ '--level': r.level }">
              <span class="text-caption text-medium-emphasis via">{{ t(`infra.link.${r.via}`) }}</span>
              <NuxtLink :to="`/infra/assets/${r.node.id}`" class="graph-node">
                <v-icon :icon="KIND_ICONS[r.node.kind]" size="16" aria-hidden="true" />{{ r.node.name }}
              </NuxtLink>
              <StatusChip v-if="r.node.drift !== 'none'" kind="infra" :value="r.node.drift" size="x-small" />
            </li>
          </ul>
          <div v-if="down?.affectedProjects.length" class="mt-3" data-testid="infra-affected">
            <div class="text-caption text-medium-emphasis mb-1">{{ t('infra.graph.affected') }}</div>
            <div class="d-flex flex-wrap ga-1">
              <v-chip v-for="p in down.affectedProjects" :key="p.id" :to="`/projects/${p.id}?tab=infra`" size="small" variant="tonal" color="primary">{{ p.name }}</v-chip>
            </div>
          </div>
        </section>
      </div>
      <p v-if="up?.truncated || down?.truncated" class="text-caption text-medium-emphasis mt-2">{{ t('infra.graph.truncated') }}</p>
    </template>
  </div>
</template>

<style scoped>
.graph-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }
@media (max-width: 767px) { .graph-cols { grid-template-columns: minmax(0, 1fr); gap: 16px; } }
.graph-list { list-style: none; margin: 0; padding: 0; }
.graph-list li { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 4px 0 4px calc(var(--level) * 18px); }
.graph-node { display: inline-flex; align-items: center; gap: 4px; color: rgb(var(--v-theme-primary)); text-decoration: none; overflow-wrap: anywhere; }
.graph-node:hover { text-decoration: underline; }
.via { min-width: 0; }
</style>
