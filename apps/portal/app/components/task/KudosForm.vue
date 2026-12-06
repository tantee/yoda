<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { KUDOS_TAGS, THANKS_TAGS, type KudosTag } from '@yoda/shared'
import type { KudosDraft } from '~/utils/motivation'

/**
 * ทำได้ดี (a reviewer or approver) or ขอบคุณทีม (the requester) with an approval (task views §6.2, D9): optional, off
 * until switched on, a few tags from a fixed list and a short note. It goes to the people whose work is approved and
 * is seen only by them, the giver and the project's PMs.
 */
const props = defineProps<{ modelValue: KudosDraft; kind: 'kudos' | 'thanks'; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [KudosDraft] }>()
const { t } = useI18n()

const set = (patch: Partial<KudosDraft>) => emit('update:modelValue', { ...props.modelValue, ...patch })
const toggle = (tag: KudosTag) => {
  const has = props.modelValue.tags.includes(tag)
  if (!has && props.modelValue.tags.length >= 5) return
  set({ tags: has ? props.modelValue.tags.filter(x => x !== tag) : [...props.modelValue.tags, tag] })
}
const empty = computed(() => props.modelValue.on && !props.modelValue.tags.length && !props.modelValue.note.trim())
</script>

<template>
  <section class="kd" :class="{ 'kd--on': modelValue.on }" data-testid="kudos-form">
    <v-switch
      :model-value="modelValue.on"
      :label="t(`motivation.kudos.toggle.${kind}`)"
      :disabled="disabled"
      color="success"
      inset
      density="compact"
      hide-details
      data-testid="kudos-toggle"
      @update:model-value="(v: boolean | null) => set({ on: !!v })"
    />
    <template v-if="modelValue.on">
      <p class="kd__hint">{{ t(`motivation.kudos.hint.${kind}`) }}</p>
      <div class="kd__tags" role="group" :aria-label="t('motivation.kudos.tagsLabel')">
        <v-chip
          v-for="tag in (kind === 'thanks' ? THANKS_TAGS : KUDOS_TAGS)"
          :key="tag"
          :color="modelValue.tags.includes(tag) ? 'success' : undefined"
          :variant="modelValue.tags.includes(tag) ? 'flat' : 'outlined'"
          :prepend-icon="modelValue.tags.includes(tag) ? 'mdi-check' : undefined"
          :disabled="disabled"
          size="small"
          :aria-pressed="modelValue.tags.includes(tag)"
          data-testid="kudos-tag"
          @click="toggle(tag)"
        >{{ t(`motivation.tag.${tag}`) }}</v-chip>
      </div>
      <v-textarea
        :model-value="modelValue.note"
        :label="t('motivation.kudos.note')"
        rows="2"
        auto-grow
        maxlength="500"
        counter="500"
        :disabled="disabled"
        density="compact"
        class="mt-2"
        data-testid="kudos-note"
        @update:model-value="(v: string) => set({ note: v })"
      />
      <p v-if="empty" class="kd__warn" role="status">{{ t('motivation.kudos.empty') }}</p>
    </template>
  </section>
</template>

<style scoped>
.kd { margin: 8px 0 4px; padding: 4px 12px 8px; border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.kd--on { border-style: solid; border-color: rgba(var(--v-theme-success), .45); background: rgba(var(--v-theme-success), .04); }
.kd__hint { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), .72); margin: 0 0 8px; }
.kd__tags { display: flex; flex-wrap: wrap; gap: 6px; }
.kd__warn { font-size: .75rem; color: rgb(var(--v-theme-warning)); margin: 4px 0 0; }
</style>
