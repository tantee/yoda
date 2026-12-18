<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { shown, type WorkspaceModel, type WsChange } from '@yoda/shared'
import { changeClass, requirementTree, type ReqTreeNode } from '~/utils/workspace'
import WorkspaceChangeMark from './ChangeMark.vue'
import WorkspaceOthersOn from './OthersOn.vue'

/**
 * The requirement tree (§8.2): goal → feature → story → criteria and rules; and below it the lists the map does not
 * show (actors, non-functional requirements, out of scope, terms). An element opens in the editor.
 */
const props = defineProps<{ model: WorkspaceModel; changes: Map<string, WsChange> | null; canEdit: boolean; compact?: boolean }>()
const emit = defineEmits<{ open: [id: string]; add: [kind: 'goal' | 'feature' | 'rule' | 'actor' | 'nfr' | 'outOfScope' | 'term'] }>()
const { t } = useI18n()
const tree = computed(() => requirementTree(props.model))
const ICON: Record<ReqTreeNode['kind'], string> = {
  goal: 'mdi-flag-outline',
  feature: 'mdi-folder-outline',
  story: 'mdi-account-outline',
  criterion: 'mdi-check-circle-outline',
  rule: 'mdi-scale-balance',
  actor: 'mdi-account',
  useCase: 'mdi-ellipse-outline',
  flow: 'mdi-sitemap-outline',
  nfr: 'mdi-shield-check-outline',
  question: 'mdi-help-circle-outline',
  outOfScope: 'mdi-cancel',
  term: 'mdi-book-alphabet',
  activity: 'mdi-view-column-outline',
  slice: 'mdi-view-sequential-outline',
  entity: 'mdi-database-outline',
  stateMachine: 'mdi-state-machine',
  screen: 'mdi-monitor-cellphone',
  component: 'mdi-cube-outline',
  sequence: 'mdi-swap-horizontal',
  table: 'mdi-database-outline',
  api: 'mdi-api',
  decision: 'mdi-scale-balance',
  risk: 'mdi-alert-outline',
  impact: 'mdi-file-tree-outline',
}
const flat = computed(() => {
  const out: { node: ReqTreeNode; depth: number }[] = []
  // Compact (beside the map): goals, features and stories only.
  const walk = (ns: ReqTreeNode[], d: number) => ns.filter((n) => !props.compact || n.kind === 'goal' || n.kind === 'feature' || n.kind === 'story').forEach((n) => (out.push({ node: n, depth: d }), walk(n.children, d + 1)))
  walk(tree.value, 0)
  return out
})
const lists = computed(() =>
  props.compact
    ? []
    : ([
        ['actor', props.model.actors],
        ['nfr', props.model.nfrs],
        ['outOfScope', props.model.outOfScope],
        ['term', props.model.terms],
      ] as const),
)
/** A criterion opens its story. */
const target = (n: ReqTreeNode, i: number) => (n.kind === 'criterion' ? [...flat.value.slice(0, i)].reverse().find((x) => x.node.kind === 'story')?.node.id ?? n.id : n.id)
</script>

<template>
  <section class="ws-card" data-testid="ws-tree">
    <header class="ws-card__head">
      <v-icon icon="mdi-file-tree-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.tree.title') }}</h2>
      <v-menu v-if="canEdit && !compact">
        <template #activator="{ props: p }"><v-btn v-bind="p" size="small" variant="text" color="primary" prepend-icon="mdi-plus" class="ml-auto">{{ t('workspace.tree.add') }}</v-btn></template>
        <v-list density="compact">
          <v-list-item v-for="k in (['goal', 'feature', 'rule', 'actor', 'nfr', 'outOfScope', 'term'] as const)" :key="k" :title="t(`workspace.kind.${k}`)" @click="emit('add', k)" />
        </v-list>
      </v-menu>
    </header>
    <div class="ws-card__body">
      <p v-if="!flat.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('workspace.tree.empty') }}</p>
      <ul class="ws-tree">
        <li v-for="(x, i) in flat" :key="`${x.node.id}-${i}`" :style="{ paddingLeft: `${x.depth * 18}px` }">
          <button type="button" class="ws-tree__row" :class="changeClass(changes, x.node.id)" @click="emit('open', target(x.node, i))">
            <v-icon :icon="ICON[x.node.kind]" size="16" aria-hidden="true" />
            <span class="ws-tree__id">{{ x.node.id }}</span><WorkspaceOthersOn :id="x.node.id" />
            <span class="text-body-2" :class="{ 'font-weight-medium': x.node.kind === 'goal' }">{{ x.node.title }}</span>
            <WorkspaceChangeMark :change="changes?.get(x.node.id)" class="ml-auto" />
          </button>
        </li>
      </ul>
      <template v-for="[kind, items] in lists" :key="kind">
        <h3 v-if="items.length" class="text-body-2 font-weight-medium mt-4 mb-1">{{ t(`workspace.kindPlural.${kind}`) }}</h3>
        <ul class="ws-tree">
          <li v-for="el in items" :key="el.id">
            <button type="button" class="ws-tree__row" :class="changeClass(changes, el.id)" @click="emit('open', el.id)">
              <v-icon :icon="ICON[kind]" size="16" aria-hidden="true" />
              <span class="ws-tree__id">{{ el.id }}</span><WorkspaceOthersOn :id="el.id" />
              <span class="text-body-2">{{ shown(el.title) }}</span>
              <WorkspaceChangeMark :change="changes?.get(el.id)" class="ml-auto" />
            </button>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ws-tree { list-style: none; padding: 0; margin: 0; }
.ws-tree__row { width: 100%; display: flex; align-items: center; gap: 8px; background: none; border: 0; padding: 5px 6px; border-radius: 6px; cursor: pointer; text-align: left; }
.ws-tree__row:hover, .ws-tree__row:focus-visible { background: rgb(var(--v-theme-surface-light)); }
.ws-tree__row { color: rgb(var(--v-theme-on-surface)); }
.ws-tree__id { font-family: ui-monospace, monospace; font-size: 11px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); min-width: 44px; }
/* New / changed: the accent and mark from main.css and ChangeMark.vue, no tinted row (1.94.1). */
</style>
