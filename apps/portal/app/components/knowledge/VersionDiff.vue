<script setup lang="ts">
import { hasChanges, lineDiff } from '~/utils/lineDiff'

/**
 * Two versions of a knowledge entry side by side (agent tasks §8.4): the current text on the left, the proposed
 * one on the right; changed lines are marked (removed red, added green), unchanged runs longer than a few lines fold.
 */
const props = defineProps<{ oldTitle: string; oldBody: string; newTitle: string; newBody: string; oldLabel?: string; newLabel?: string }>()
const { t } = useI18n()

const CONTEXT = 2
const rows = computed(() => lineDiff(props.oldBody, props.newBody))
const titleChanged = computed(() => props.oldTitle.trim() !== props.newTitle.trim())
const same = computed(() => !titleChanged.value && !hasChanges(rows.value))
const expanded = ref(false)

/** Rows to show: changes with a little context around them; the rest folds into one "n unchanged lines" row. */
const shown = computed(() => {
  const list = rows.value
  if (expanded.value) return list.map((r) => ({ ...r, fold: 0 }))
  const keep = list.map((r, i) => r.kind === 'changed' || list.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some((x) => x.kind === 'changed'))
  const out: ((typeof list)[number] & { fold: number })[] = []
  let folded = 0
  list.forEach((r, i) => {
    if (keep[i]) {
      if (folded) out.push({ kind: 'same', old: '', new: '', fold: folded })
      folded = 0
      out.push({ ...r, fold: 0 })
    } else folded++
  })
  if (folded) out.push({ kind: 'same', old: '', new: '', fold: folded })
  return out
})
</script>

<template>
  <div class="vdiff" data-testid="version-diff">
    <div class="vdiff__head">
      <span>{{ oldLabel ?? t('knowledge.review.current') }}</span>
      <span>{{ newLabel ?? t('knowledge.review.proposed') }}</span>
    </div>
    <div v-if="titleChanged" class="vdiff__row" data-testid="diff-title">
      <div class="vdiff__cell vdiff__cell--del"><strong>{{ oldTitle }}</strong></div>
      <div class="vdiff__cell vdiff__cell--add"><strong>{{ newTitle }}</strong></div>
    </div>
    <p v-if="same" class="text-body-2 text-medium-emphasis pa-3 mb-0" data-testid="diff-same">{{ t('knowledge.review.same') }}</p>
    <template v-else>
      <template v-for="(r, i) in shown" :key="i">
        <button v-if="r.fold" type="button" class="vdiff__fold text-caption" @click="expanded = true">{{ t('knowledge.review.unchanged', { n: r.fold }) }}</button>
        <div v-else class="vdiff__row" :data-kind="r.kind" data-testid="diff-row">
          <div class="vdiff__cell" :class="{ 'vdiff__cell--del': r.kind === 'changed' && r.old !== null, 'vdiff__cell--none': r.old === null }">{{ r.old ?? '' }}</div>
          <div class="vdiff__cell" :class="{ 'vdiff__cell--add': r.kind === 'changed' && r.new !== null, 'vdiff__cell--none': r.new === null }">{{ r.new ?? '' }}</div>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.vdiff { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; overflow: hidden; font-size: .875rem; }
.vdiff__head, .vdiff__row { display: grid; grid-template-columns: 1fr 1fr; }
.vdiff__head { font-weight: 500; background: rgba(var(--v-theme-on-surface), .04); }
.vdiff__head span { padding: 6px 10px; }
.vdiff__head span + span, .vdiff__cell + .vdiff__cell { border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.vdiff__cell { padding: 2px 10px; white-space: pre-wrap; overflow-wrap: anywhere; min-height: 1.5em; min-width: 0; }
.vdiff__cell--del { background: rgba(var(--v-theme-error), .10); }
.vdiff__cell--add { background: rgba(var(--v-theme-success), .12); }
.vdiff__cell--none { background: rgba(var(--v-theme-on-surface), .03); }
.vdiff__fold { display: block; width: 100%; padding: 4px 10px; border: 0; background: rgba(var(--v-theme-primary), .05); color: rgb(var(--v-theme-primary)); cursor: pointer; text-align: center; font: inherit; }
@media (max-width: 599px) {
  .vdiff { font-size: .8125rem; }
}
</style>
