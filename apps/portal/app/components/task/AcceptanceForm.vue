<script setup lang="ts">
import { useI18n } from '#imports'
import type { AcceptanceData } from '@yoda/shared'

/**
 * ส่งมอบ / ตรวจรับ (task views §4.10, phase C, requester wording D11): what the work was agreed to deliver, one tick
 * each (the list is composed by Yoda from the agreed requirements), what is not included as agreed, and whether they
 * tried it. "รับงาน" and "ยังไม่ได้…" stay the page's own buttons.
 */
const props = defineProps<{ modelValue: AcceptanceData; outOfScope?: string[]; title?: string; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [AcceptanceData] }>()
const { t } = useI18n()

const set = (patch: Partial<AcceptanceData>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const tick = (i: number, ok: boolean) => set({ items: props.modelValue.items.map((x, n) => (n === i ? { ...x, ok } : x)) })
</script>

<template>
  <div class="vf" data-testid="acceptance-form">
    <div v-if="title" class="ac__what" data-testid="acceptance-what">
      <v-icon icon="mdi-package-variant-closed-check" size="22" aria-hidden="true" />
      <div>
        <div class="ac__what-label">{{ t('taskView.acceptance.what') }}</div>
        <div class="ac__what-title">{{ title }}</div>
      </div>
    </div>

    <section>
      <h3 class="vf__h">{{ t('taskView.acceptance.items') }}</h3>
      <p class="vf__hint">{{ modelValue.items.length ? t('taskView.acceptance.itemsHint') : t('taskView.acceptance.noItems') }}</p>
      <ul class="ac__list">
        <li v-for="(x, i) in modelValue.items" :key="i" :class="{ 'ac__item--ok': x.ok }" data-testid="acceptance-item">
          <v-checkbox-btn :model-value="x.ok" :disabled="disabled" color="success" :aria-label="x.text" data-testid="acceptance-tick" @update:model-value="(v: boolean) => tick(i, v)" />
          <span>{{ x.text }}</span>
        </li>
      </ul>
    </section>

    <section v-if="outOfScope?.length" class="mt-4" data-testid="acceptance-out">
      <h3 class="vf__h">{{ t('taskView.acceptance.outOfScope') }}</h3>
      <ul class="ac__out">
        <li v-for="(x, i) in outOfScope" :key="i">{{ x }}</li>
      </ul>
    </section>

    <section class="mt-4">
      <h3 class="vf__h">{{ t('taskView.acceptance.try') }}</h3>
      <p class="vf__hint">{{ t('taskView.acceptance.tryHint') }}</p>
      <v-switch :model-value="modelValue.tried" :label="t('taskView.acceptance.tried')" :disabled="disabled" color="success" inset density="compact" hide-details data-testid="acceptance-tried" @update:model-value="(v: boolean | null) => set({ tried: !!v })" />
    </section>
  </div>
</template>

<style scoped>
.ac__what { display: flex; align-items: center; gap: 12px; padding: 12px 14px; margin-bottom: 16px; border-radius: 10px; background: rgb(var(--v-theme-success-soft)); }
.ac__what-label { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); }
.ac__what-title { font-weight: 600; overflow-wrap: anywhere; }
.ac__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.ac__list li { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); font-size: .9375rem; overflow-wrap: anywhere; min-height: 44px; }
.ac__list li > .v-selection-control { flex: none; }
.ac__item--ok { color: rgba(var(--v-theme-on-surface), .72); }
.ac__out { margin: 0; padding-inline-start: 20px; font-size: .875rem; color: rgba(var(--v-theme-on-surface), .72); }
</style>
