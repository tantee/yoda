<script setup lang="ts">
import { parseSeen, programText, seenWarnings, wayBack, type OpsStep, type RunLogEntry } from '@yoda/shared'
import { computed, useDateFormat, useI18n } from '#imports'
import { byteSize } from '~/utils/infraDisk'
import CopyBox from './CopyBox.vue'

/**
 * A step that removes things, or runs a program, in a plan from a look (1.128.0): every item by name with the size and
 * date the dry run read, what is lost with it, and what Yoda knows about going back. None of these words are the AI's.
 */
const props = defineProps<{ step: OpsStep; row?: RunLogEntry | null }>()
const { t } = useI18n()
const { date, dateTime } = useDateFormat()
const s = computed(() => props.step)
const seen = computed(() => parseSeen(props.row?.expect))
const day = (seconds: number) => date(new Date(seconds * 1000).toISOString())
type Line = { key: string; name: string; more: string; size: string }
const lines = computed<Line[]>(() => {
  const x = seen.value
  if (!x) return []
  switch (x.what) {
    case 'files':
    case 'journal':
      return x.items.map((i) => ({ key: i.path, name: i.path, more: t('infra.ops.remove.changed', { when: day(i.mtime) }), size: byteSize(i.bytes) }))
    case 'folder':
      return x.items.map((i) => ({ key: i.path, name: i.path, more: `${t('infra.ops.remove.entries', { n: i.entries })} · ${t('infra.ops.remove.changed', { when: day(i.mtime) })}`, size: byteSize(i.bytes) }))
    case 'images':
      return x.items.map((i) => ({ key: i.id, name: i.tags.join(', ') || t('infra.ops.remove.noTag'), more: `${i.id.slice(7, 19)} · ${t('infra.ops.remove.created', { when: i.created.slice(0, 10) })}`, size: `${i.shared ? '≤ ' : ''}${byteSize(i.bytes)}` }))
    case 'packages':
      return x.items.map((i) => ({ key: i.name, name: i.name, more: i.version, size: byteSize(i.bytes) }))
  }
  return []
})
/** Named in the plan, not in what the dry run found. */
const named = computed(() => (s.value.kind === 'remove.files' ? s.value.params.paths : s.value.kind === 'remove.folder' ? [s.value.params.path] : s.value.kind === 'remove.images' ? s.value.params.ids : s.value.kind === 'remove.packages' ? s.value.params.packages : []))
const absent = computed(() => named.value.filter((n) => !lines.value.some((l) => l.key === n)))
const warnings = computed(() => seenWarnings(s.value.kind, s.value.kind === 'journal.trim' ? s.value.params.keepDays : null, seen.value, new Date(props.row?.startedAt ?? Date.now())))
const back = computed(() => wayBack(s.value))
const keptFrom = computed(() => (seen.value?.what === 'journal' ? seen.value.keptFrom : null))
</script>

<template>
  <div data-testid="server-remove">
    <div v-if="s.kind === 'remove.files'">{{ t('infra.ops.remove.files', { n: s.params.paths.length }) }}</div>
    <div v-else-if="s.kind === 'remove.folder'">{{ t(s.params.now ? 'infra.ops.remove.folderNow' : 'infra.ops.remove.folderAside') }}</div>
    <div v-else-if="s.kind === 'remove.images'">{{ t('infra.ops.remove.images', { n: s.params.ids.length }) }}</div>
    <div v-else-if="s.kind === 'remove.packages'">{{ t('infra.ops.remove.packages', { n: s.params.packages.length }) }}</div>
    <template v-else-if="s.kind === 'journal.trim'">
      <div>{{ t('infra.ops.remove.journal', { n: s.params.keepDays }) }}</div>
      <div v-if="seen" data-testid="server-remove-kept-from">{{ keptFrom === null ? t('infra.ops.remove.keptUnknown') : t('infra.ops.remove.keptFrom', { when: dateTime(new Date(keptFrom * 1000).toISOString()) }) }}</div>
    </template>
    <template v-else-if="s.kind === 'program'">
      <div>{{ t(s.params.asRoot ? 'infra.ops.detail.commandRoot' : 'infra.ops.detail.commandUser') }}</div>
      <CopyBox :text="programText(s.params)" testid="server-step-command" :max-height="360" />
      <div class="text-medium-emphasis">{{ t('infra.ops.remove.program') }}</div>
      <div class="text-warning" data-testid="server-remove-program-warning"><v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t('infra.ops.remove.programUnknown') }}</div>
    </template>
    <div v-else-if="s.kind === 'aside.finish'">{{ t(`infra.ops.remove.aside.${s.params.hash === null ? 'deleteRest' : s.params.action}`) }} <code>{{ s.params.from }}</code> · {{ t('infra.ops.remove.aside.now') }} <code>{{ s.params.at }}</code></div>

    <ul v-if="lines.length" class="items" tabindex="0" :aria-label="t('infra.ops.remove.list')" data-testid="server-remove-items">
      <li v-for="l in lines" :key="l.key"><span class="items__name"><code>{{ l.name }}</code> <span class="text-medium-emphasis">{{ l.more }}</span></span><span class="tabular-nums items__size">{{ l.size }}</span></li>
    </ul>
    <div v-if="absent.length" data-testid="server-remove-absent">
      <div class="text-medium-emphasis">{{ t(row ? 'infra.ops.remove.absent' : 'infra.ops.remove.notReadYet') }}</div>
      <ul class="items"><li v-for="n in absent" :key="n"><code class="items__name">{{ n }}</code></li></ul>
    </div>
    <div v-if="seen?.what === 'images' && seen.items.some((i) => i.shared)" class="text-medium-emphasis">{{ t('infra.ops.remove.shared') }}</div>

    <div v-for="w in warnings" :key="w.warning" class="text-warning mt-1" data-testid="server-remove-warning">
      <v-icon icon="mdi-alert-outline" size="14" aria-hidden="true" /> {{ t(`infra.ops.remove.warning.${w.warning}`) }}<template v-if="w.items.length">: <code>{{ w.items.join(', ') }}</code></template> <span v-if="w.more">{{ t('infra.ops.remove.more', { n: w.more }) }}</span>
    </div>
    <div v-if="back" class="mt-1" :class="back === 'none' || back === 'unknown' ? 'text-error font-weight-medium' : 'text-medium-emphasis'" data-testid="server-remove-back">{{ t(`infra.ops.remove.back.${back}`) }}</div>
    <CopyBox v-if="s.kind === 'program' && s.params.back" :text="programText(s.params.back)" read-only testid="server-remove-back-command" />
  </div>
</template>

<style scoped>
.items { list-style: none; margin: 4px 0; padding: 0; max-height: 320px; overflow: auto; }
.items li { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; }
.items__size { white-space: nowrap; }
.items__name { min-width: 0; overflow-wrap: anywhere; }
</style>
