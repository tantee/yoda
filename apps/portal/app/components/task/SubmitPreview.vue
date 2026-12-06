<script setup lang="ts">
import { useI18n } from '#imports'
import type { CheckItem } from '~/utils/taskView'

/**
 * Before a form is sent (task views §3.4, D1, D7): the text the next step will read, composed from the form and the
 * person's own words, and the done-when items still unmet. They warn; sending stays possible.
 */
defineProps<{ text: string; unmet: CheckItem[]; busy?: boolean; requester?: boolean; /** The button approves (a decision view's form goes with it). */ approve?: boolean }>()
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ send: [] }>()
const { t } = useI18n()
</script>

<template>
  <AppDialog v-model="open" :title="requester ? t('taskView.preview.requesterTitle') : t('taskView.preview.title')" :busy="busy" data-testid="submit-preview">
    <v-alert v-if="unmet.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="preview-unmet">
      <div class="font-weight-medium">{{ t('taskView.preview.unmet', { n: unmet.length }) }}</div>
      <ul class="pv__unmet"><li v-for="u in unmet" :key="u.key">{{ u.label }}</li></ul>
    </v-alert>
    <p class="text-body-2 text-medium-emphasis mb-2">{{ requester ? t('taskView.preview.requesterHint') : t('taskView.preview.hint') }}</p>
    <div class="pv__text" data-testid="preview-text"><MarkdownView :source="text || t('taskView.preview.empty')" /></div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" data-testid="preview-back" @click="open = false">{{ t('taskView.preview.back') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" data-testid="preview-send" @click="emit('send')">
        <template v-if="approve">{{ unmet.length ? t('taskView.preview.approveAnyway') : requester ? t('task.requester.accept') : t('task.approve') }}</template>
        <template v-else>{{ unmet.length ? t('taskView.preview.sendAnyway') : requester ? t('task.requester.send') : t('task.submit') }}</template>
      </v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.pv__unmet { margin: 4px 0 0; padding-left: 1.1rem; font-size: .875rem; }
.pv__text { max-height: 50vh; overflow: auto; padding: 12px 14px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
</style>
