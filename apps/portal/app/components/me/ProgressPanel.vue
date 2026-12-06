<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { BadgeKey, MyStats } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * ความคืบหน้าของฉัน (task views §6.3, D9): this month's tasks done, accepted the first time and ทำได้ดี received, the
 * last six months, the latest kudos, and — only when an admin turned them on (D10) — badges and the weekly streak.
 * The person's own, never compared with anyone.
 */
const props = defineProps<{ stats: MyStats }>()
const { t, locale } = useI18n()

const monthName = (key: string, style: 'long' | 'short' = 'long') => {
  const [y, m] = key.split('-').map(Number)
  return new Intl.DateTimeFormat(locale.value === 'th' ? 'th-TH' : 'en-GB', { month: style, year: style === 'long' ? 'numeric' : undefined, timeZone: 'UTC' }).format(new Date(Date.UTC(y!, m! - 1, 1)))
}
const top = computed(() => Math.max(1, ...props.stats.months.map(m => m.done)))
const ICONS: Record<BadgeKey, string> = {
  'first-criteria': 'mdi-format-list-checks',
  'first-pass-10': 'mdi-check-decagram-outline',
  'first-kudos': 'mdi-star-circle-outline',
  'evidence': 'mdi-image-search-outline',
}
</script>

<template>
  <div class="pp" data-testid="progress-panel">
    <section class="pp__month" :aria-label="t('motivation.month.label', { month: monthName(stats.month.month) })">
      <h2 class="pp__h">{{ t('motivation.month.title', { month: monthName(stats.month.month) }) }}</h2>
      <div class="pp__nums">
        <div class="pp__num" data-testid="stat-done"><span class="pp__n tabular-nums">{{ stats.month.done }}</span><span class="pp__l">{{ t('motivation.month.done') }}</span></div>
        <div class="pp__num" data-testid="stat-first"><span class="pp__n tabular-nums">{{ stats.month.firstTime }}</span><span class="pp__l">{{ t('motivation.month.firstTime') }}</span></div>
        <div class="pp__num" data-testid="stat-kudos"><span class="pp__n tabular-nums">{{ stats.month.kudos }}</span><span class="pp__l">{{ t('motivation.month.kudos') }}</span></div>
      </div>
      <p class="pp__private"><v-icon icon="mdi-lock-outline" size="14" aria-hidden="true" /> {{ t('motivation.private') }}</p>
    </section>

    <section class="pp__card">
      <h3 class="pp__h3">{{ t('motivation.months.title') }}</h3>
      <ol class="pp__bars" data-testid="stat-months">
        <li v-for="m in stats.months" :key="m.month" :aria-label="t('motivation.months.bar', { month: monthName(m.month), done: m.done, first: m.firstTime })">
          <span class="pp__val tabular-nums">{{ m.done }}</span>
          <span class="pp__bar"><span class="pp__fill" :style="{ height: `${(m.done / top) * 100}%` }" /><span class="pp__fill pp__fill--first" :style="{ height: `${(m.firstTime / top) * 100}%` }" /></span>
          <span class="pp__mon">{{ monthName(m.month, 'short') }}</span>
        </li>
      </ol>
      <p class="pp__legend"><span class="pp__key" /> {{ t('motivation.month.done') }} <span class="pp__key pp__key--first" /> {{ t('motivation.month.firstTime') }}</p>
    </section>

    <section class="pp__card">
      <h3 class="pp__h3">{{ t('motivation.recent.title') }}</h3>
      <p v-if="!stats.recent.length" class="pp__empty">{{ t('motivation.recent.none') }}</p>
      <ul v-else class="pp__kudos" data-testid="stat-recent">
        <li v-for="k in stats.recent" :key="k.id">
          <v-icon :icon="k.kind === 'thanks' ? 'mdi-hand-heart-outline' : 'mdi-star-circle-outline'" color="success" size="18" aria-hidden="true" />
          <div>
            <div class="pp__kwho">{{ t(`motivation.kudos.fromTo.${k.kind}`, { giver: k.giver.displayName }) }}</div>
            <NuxtLink :to="`/todo/${k.taskId}`" class="pp__ktask">{{ localized(k.taskTitle, locale) }} · {{ k.workItemTitle }}</NuxtLink>
            <div v-if="k.tags.length" class="pp__ktags">{{ k.tags.map(x => t(`motivation.tag.${x}`)).join(' · ') }}</div>
            <p v-if="k.note" class="pp__knote">{{ k.note }}</p>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="stats.badges" class="pp__card" data-testid="stat-badges">
      <div class="d-flex align-center flex-wrap ga-2 mb-2">
        <h3 class="pp__h3 me-auto mb-0">{{ t('motivation.badges.title') }}</h3>
        <v-chip size="small" color="primary" variant="tonal" prepend-icon="mdi-calendar-week" data-testid="stat-streak">{{ t('motivation.badges.streak', { n: stats.badges.streakWeeks }) }}</v-chip>
      </div>
      <ul class="pp__badges">
        <li v-for="b in stats.badges.items" :key="b.key" :class="{ 'pp__badge--earned': b.earnedAt }" data-testid="badge">
          <v-icon :icon="ICONS[b.key]" size="26" :color="b.earnedAt ? 'success' : undefined" aria-hidden="true" />
          <div>
            <div class="pp__bname">{{ t(`motivation.badge.${b.key}.name`) }}</div>
            <div class="pp__bhow">{{ b.earnedAt ? t('motivation.badges.earned') : t(`motivation.badge.${b.key}.how`) }}<template v-if="!b.earnedAt && b.progress"> ({{ b.progress.n }}/{{ b.progress.of }})</template></div>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.pp { display: flex; flex-direction: column; gap: 16px; }
.pp__month { padding: 16px; border-radius: 12px; background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.pp__h { font-size: 1rem; font-weight: 600; margin: 0 0 12px; }
.pp__nums { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.pp__num { display: flex; flex-direction: column; padding: 12px; border-radius: 10px; background: rgb(var(--v-theme-surface-light)); }
.pp__n { font-size: 1.75rem; font-weight: 700; line-height: 1.2; }
.pp__l { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); }
.pp__private { margin: 10px 0 0; font-size: .75rem; color: rgba(var(--v-theme-on-surface), .64); }
.pp__card { padding: 16px; border-radius: 12px; background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.pp__h3 { font-size: .9375rem; font-weight: 600; margin: 0 0 10px; }
.pp__bars { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; align-items: end; height: 150px; }
.pp__bars li { display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; gap: 4px; }
.pp__val { font-size: .75rem; }
.pp__bar { position: relative; width: 28px; flex: 1; max-height: 100px; display: flex; align-items: flex-end; }
.pp__fill { position: absolute; bottom: 0; left: 0; right: 0; border-radius: 4px 4px 0 0; background: rgba(var(--v-theme-primary), .28); }
.pp__fill--first { background: rgb(var(--v-theme-primary)); left: 6px; right: 6px; }
.pp__mon { font-size: .6875rem; color: rgba(var(--v-theme-on-surface), .72); }
.pp__legend { margin: 8px 0 0; font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pp__key { display: inline-block; width: 10px; height: 10px; border-radius: 2px; background: rgba(var(--v-theme-primary), .28); }
.pp__key--first { background: rgb(var(--v-theme-primary)); margin-inline-start: 8px; }
.pp__empty { font-size: .875rem; color: rgba(var(--v-theme-on-surface), .72); margin: 0; }
.pp__kudos { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.pp__kudos li { display: flex; gap: 8px; }
.pp__kwho { font-size: .875rem; font-weight: 600; }
.pp__ktask { font-size: .8125rem; overflow-wrap: anywhere; color: rgb(var(--v-theme-primary)); text-decoration: none; }
.pp__ktask:hover, .pp__ktask:focus-visible { text-decoration: underline; }
.pp__ktags { font-size: .75rem; color: rgb(var(--v-theme-success)); margin-top: 2px; }
.pp__knote { margin: 4px 0 0; font-size: .875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.pp__badges { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.pp__badges li { display: flex; gap: 10px; align-items: center; padding: 10px; border-radius: 10px; border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); opacity: .72; }
.pp__badges li.pp__badge--earned { opacity: 1; border-style: solid; border-color: rgba(var(--v-theme-success), .4); background: rgba(var(--v-theme-success), .05); }
.pp__bname { font-size: .875rem; font-weight: 600; }
.pp__bhow { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
@media (max-width: 599px) {
  .pp__nums { gap: 8px; }
  .pp__n { font-size: 1.375rem; }
  .pp__badges { grid-template-columns: minmax(0, 1fr); }
}
</style>
