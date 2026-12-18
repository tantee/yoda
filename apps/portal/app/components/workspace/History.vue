<script setup lang="ts">
import { computed, ref, useDateFormat, useI18n } from '#imports'
import type { WorkspaceVersionSummary, WsDiffEntry } from '@yoda/shared'
import { initials, teamColour } from '~/utils/workspaceTeam'

/**
 * The history (§6.4): every version with who made it and what it changed, and who agreed it (security review of #189,
 * L4: marked when they also made it); pick one to look at it (the map and the
 * diagrams then show it, its changes against the version before marked), compare, go back to it, or agree it.
 */
const props = defineProps<{
  versions: WorkspaceVersionSummary[]
  headN: number
  agreedN: number | null
  /** The version looked at, and what changed in it against the one before. */
  viewing: number
  diff: WsDiffEntry[] | null
  canEdit: boolean
  /** 1.98.0: may agree (the owner, the role editors; a teammate edits and restores but does not agree). */
  canAgree?: boolean
  busy?: boolean
  /** The alternatives' names by id (1.93.0): versions of an alternative are tagged; only the main line is agreed. */
  altNames?: Record<string, string>
}>()
const emit = defineEmits<{ view: [n: number]; restore: [n: number]; agree: [n: number] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
// 1.98.0: the history by one person (their edits and the AI turns they asked for).
const person = ref<string | null>(null)
const authors = computed(() => {
  const m = new Map<string, string>()
  for (const v of props.versions) if (v.authorId && v.authorName) m.set(v.authorId, v.authorName)
  return [...m.entries()].map(([value, title]) => ({ value, title }))
})
const list = computed(() => [...props.versions].reverse().filter((v) => !person.value || v.authorId === person.value))
const ICON = { seed: 'mdi-sprout-outline', chat: 'mdi-creation-outline', edit: 'mdi-pencil-outline', restore: 'mdi-undo', answers: 'mdi-comment-check-outline', rebase: 'mdi-update', alternative: 'mdi-source-branch-check', draft: 'mdi-creation-outline' } as const
const counts = (v: WorkspaceVersionSummary) =>
  [v.added ? t('workspace.history.added', { n: v.added }) : '', v.changed ? t('workspace.history.changed', { n: v.changed }) : '', v.removed ? t('workspace.history.removed', { n: v.removed }) : '']
    .filter(Boolean)
    .join(' · ')
</script>

<template>
  <section class="ws-card" data-testid="ws-history">
    <header class="ws-card__head"><v-icon icon="mdi-history" size="18" aria-hidden="true" /><h2 class="text-subtitle-2">{{ t('workspace.history.title') }}</h2></header>
    <div class="ws-card__body ws-history">
      <div class="ws-history__list">
      <v-select
        v-if="authors.length > 1"
        v-model="person"
        :items="authors"
        :label="t('workspace.history.byPerson')"
        density="compact"
        clearable
        hide-details
        class="mb-2"
        data-testid="ws-history-person"
      />
      <ol class="ws-versions">
        <li v-for="v in list" :key="v.n">
          <button type="button" class="ws-version" :class="{ 'ws-version--on': v.n === viewing }" :aria-current="v.n === viewing" data-testid="ws-version" @click="emit('view', v.n)">
            <span class="ws-version__top">
              <v-icon :icon="ICON[v.source]" size="16" :color="v.source === 'chat' || v.source === 'draft' ? 'ai' : undefined" aria-hidden="true" />
              <span class="ws-version__n">{{ t('workspace.version', { n: v.n }) }}</span>
              <span v-if="v.authorId" class="ws-version__who" :style="{ background: teamColour(v.authorId) }" :title="v.authorName ?? ''">{{ initials(v.authorName) }}</span>
              <v-chip v-if="v.agreedAt" size="x-small" color="success" variant="tonal" prepend-icon="mdi-check-decagram">{{ t('workspace.history.agreed') }}</v-chip>
              <v-chip v-if="v.n === headN" size="x-small" variant="tonal">{{ t('workspace.history.latest') }}</v-chip>
              <v-chip v-if="v.alternativeId" size="x-small" variant="tonal" color="secondary" prepend-icon="mdi-source-branch" data-testid="ws-version-alt">{{ altNames?.[v.alternativeId] ?? t('workspace.alt.one') }}</v-chip>
            </span>
            <span class="ws-version__sum text-body-2">{{ v.summary }}</span>
            <span class="ws-version__meta text-caption text-medium-emphasis">
              {{ v.source === 'chat' ? t('workspace.history.byAi', { name: v.authorName ?? '' }) : v.source === 'draft' ? t('workspace.history.draft') : v.authorName ?? t('workspace.history.system') }} · {{ dateTime(v.createdAt) }}<template v-if="counts(v)"> · {{ counts(v) }}</template>
            </span>
            <span v-if="v.agreedAt && v.agreedByName" class="ws-version__meta text-caption" data-testid="ws-version-agreed-by">
              <v-icon icon="mdi-check-decagram" size="14" color="success" aria-hidden="true" />
              {{ t('workspace.history.agreedBy', { name: v.agreedByName }) }} · {{ dateTime(v.agreedAt) }}
              <strong v-if="v.agreedByEditor" class="ws-version__self" data-testid="ws-version-self-agreed">· {{ t('workspace.history.agreedByEditor') }}</strong>
            </span>
          </button>
        </li>
      </ol>
      </div>
      <div class="ws-diff" data-testid="ws-diff">
        <div class="d-flex align-center ga-2 flex-wrap mb-2">
          <h3 class="text-body-1 font-weight-medium">{{ viewing > 1 ? t('workspace.history.diffTitle', { from: viewing - 1, to: viewing }) : t('workspace.history.firstTitle') }}</h3>
          <template v-if="canEdit">
            <v-btn v-if="viewing !== headN" size="small" variant="tonal" prepend-icon="mdi-undo" :loading="busy" data-testid="ws-restore" class="ml-auto" @click="emit('restore', viewing)">{{ t('workspace.history.restore', { n: viewing }) }}</v-btn>
            <v-btn
              v-if="(canAgree ?? canEdit) && !versions.find((x) => x.n === viewing)?.agreedAt && !versions.find((x) => x.n === viewing)?.alternativeId"
              size="small"
              variant="tonal"
              color="success"
              prepend-icon="mdi-check-decagram"
              :loading="busy"
              :class="{ 'ml-auto': viewing === headN }"
              data-testid="ws-agree-version"
              @click="emit('agree', viewing)"
            >{{ t('workspace.history.agree', { n: viewing }) }}</v-btn>
          </template>
        </div>
        <v-skeleton-loader v-if="viewing > 1 && !diff" type="list-item@3" />
        <p v-else-if="viewing > 1 && !diff?.length" class="text-body-2 text-medium-emphasis">{{ t('workspace.history.noChange') }}</p>
        <ul v-else-if="diff" class="ws-diff__list">
          <li v-for="d in diff" :key="d.id" class="text-body-2">
            <v-chip size="x-small" :color="d.layout ? undefined : d.change === 'added' ? 'success' : d.change === 'removed' ? 'error' : 'warning'" variant="tonal" class="mr-2">{{ t(d.layout ? 'workspace.change.layout' : `workspace.change.${d.change}`) }}</v-chip>
            <span class="ws-diff__id">{{ d.id }}</span> {{ d.title }}
            <span v-if="d.before" class="text-medium-emphasis"> ({{ t('workspace.history.was', { title: d.before }) }})</span>
            <span v-else-if="d.fields.length" class="text-caption text-medium-emphasis"> · {{ d.fields.map((f) => t(`workspace.field.${f}`, f)).join(', ') }}</span>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ws-history { display: grid; grid-template-columns: minmax(260px, 360px) 1fr; gap: 20px; }
@media (max-width: 899px) { .ws-history { grid-template-columns: 1fr; } }
.ws-versions { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; max-height: 560px; overflow-y: auto; }
.ws-version { width: 100%; text-align: left; display: grid; row-gap: 2px; background: none; border: 1px solid transparent; border-radius: 8px; padding: 8px 10px; cursor: pointer; }
.ws-version:hover, .ws-version:focus-visible { background: rgb(var(--v-theme-surface-light)); }
.ws-version--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); }
.ws-version__n { font-weight: 500; }
.ws-version__self { font-weight: 500; }
.ws-version__who { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; color: #fff; font-size: 9px; font-weight: 600; }
.ws-version__top { display: flex; align-items: center; gap: 8px; }
.ws-diff__list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.ws-diff__id { font-family: ui-monospace, monospace; font-size: 12px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
