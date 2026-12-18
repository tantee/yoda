<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { erMermaid, shown, type WorkspaceModel, type WsChange } from '@yoda/shared'
import { changeClass } from '~/utils/workspace'
import WorkspaceChangeMark from './ChangeMark.vue'

/**
 * The data tab (ข้อมูล, requirements workspace §5.2, phase 2): the entities the users talk about as an ER diagram drawn
 * by code from the model (Mermaid, escaped labels, the same guards as every diagram), and each entity's attributes
 * with what they mean, the made-up example and who keeps the data right.
 */
const props = defineProps<{ model: WorkspaceModel; changes: Map<string, WsChange> | null; canEdit: boolean }>()
const emit = defineEmits<{ open: [id: string]; add: [kind: 'entity' | 'stateMachine'] }>()
const { t } = useI18n()
const code = computed(() => erMermaid(props.model, props.changes ?? undefined))
const owner = (id: string | null) => (id ? shown(props.model.actors.find((a) => a.id === id)?.title) : '')
const lifecycles = (entityId: string) => props.model.stateMachines.filter((s) => s.entity === entityId)
</script>

<template>
  <section class="ws-card" data-testid="ws-data">
    <header class="ws-card__head">
      <v-icon icon="mdi-database-outline" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.data.title') }}</h2>
      <div class="ws-legend text-caption">
        <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
        <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
      </div>
      <v-btn v-if="canEdit" size="small" variant="text" color="primary" prepend-icon="mdi-plus" data-testid="ws-add-entity" @click="emit('add', 'entity')">{{ t('workspace.data.add') }}</v-btn>
    </header>
    <div class="ws-card__body">
      <p v-if="!model.entities.length" class="text-body-2 text-medium-emphasis mb-0" data-testid="ws-data-empty">{{ t('workspace.data.empty') }}</p>
      <template v-else>
        <WorkspaceMermaid :code="code" :label="t('workspace.data.erLabel')" />
        <div class="ws-entities">
          <article v-for="e in model.entities" :key="e.id" class="ws-entity" :class="changeClass(changes, e.id)" :data-testid="`ws-entity-${e.id}`">
            <header class="ws-entity__head">
              <button type="button" class="ws-entity__title" @click="emit('open', e.id)"><b>{{ e.id }}</b> {{ shown(e.title) }}</button>
              <span v-if="e.owner" class="text-caption text-medium-emphasis">{{ t('workspace.data.owner', { who: owner(e.owner) }) }}</span>
              <WorkspaceChangeMark :change="changes?.get(e.id)" class="ml-auto" />
            </header>
            <p v-if="shown(e.detail)" class="text-body-2 text-medium-emphasis mb-2">{{ shown(e.detail) }}</p>
            <table v-if="e.attributes.length" class="ws-entity__attrs text-body-2">
              <thead>
                <tr><th>{{ t('workspace.data.attribute') }}</th><th>{{ t('workspace.data.meaning') }}</th><th>{{ t('workspace.data.example') }}</th></tr>
              </thead>
              <tbody>
                <tr v-for="a in e.attributes" :key="a.name">
                  <td><code>{{ a.name }}</code> <span class="text-caption text-medium-emphasis">{{ t(`workspace.attrType.${a.type}`) }}</span><span v-if="a.required" class="ws-entity__req" :title="t('workspace.data.required')">*</span></td>
                  <td>{{ shown(a.label) }}</td>
                  <td class="text-medium-emphasis">{{ a.example ?? '' }}</td>
                </tr>
              </tbody>
            </table>
            <div v-if="e.relations.length || lifecycles(e.id).length" class="ws-entity__links text-caption">
              <span v-for="r in e.relations" :key="r.to" class="ws-entity__rel">{{ t(`workspace.card.${r.card}`) }} {{ r.to }} {{ shown(model.entities.find((x) => x.id === r.to)?.title) }}<template v-if="shown(r.label)"> ({{ shown(r.label) }})</template></span>
              <button v-for="sm in lifecycles(e.id)" :key="sm.id" type="button" class="ws-entity__rel ws-entity__rel--sm" @click="emit('open', sm.id)">{{ sm.id }} {{ shown(sm.title) }}</button>
            </div>
          </article>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ws-entities { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; margin-top: 16px; }
.ws-entity { border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 8px; padding: 10px 12px; }
/* A marked entity: the accent on its left border (1.94.1). */
.ws-entity.ws-new, .ws-entity.ws-changed { box-shadow: none; border-left: 3px solid var(--ws-mark); padding-left: 10px; }
.ws-entity__head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
.ws-entity__title { background: none; border: 0; padding: 0; cursor: pointer; font-size: 15px; text-align: left; color: rgb(var(--v-theme-on-surface)); }
.ws-entity__attrs { width: 100%; border-collapse: collapse; }
.ws-entity__attrs th { text-align: left; font-weight: 500; font-size: 12px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); border-bottom: 1px solid rgb(var(--v-theme-on-surface), 0.12); padding: 2px 6px 2px 0; }
.ws-entity__attrs td { padding: 3px 6px 3px 0; vertical-align: top; border-bottom: 1px solid rgb(var(--v-theme-on-surface), 0.05); }
.ws-entity__req { color: rgb(var(--v-theme-error)); margin-left: 2px; }
.ws-entity__links { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.ws-entity__rel { padding: 0 8px; border-radius: 999px; background: rgb(var(--v-theme-surface-light)); border: 0; }
.ws-entity__rel--sm { cursor: pointer; background: rgb(var(--v-theme-primary), 0.08); }
</style>
