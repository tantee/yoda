<script setup lang="ts">
import { useI18n } from '#imports'
/** ตัวอย่างคำตอบที่ดี (task views §3.4): a short good example and a few tips, the template's or the view's own. */
defineProps<{ example: string; tips: string[] }>()
const { t } = useI18n()
</script>

<template>
  <v-card class="mb-4" data-testid="task-example">
    <div class="card-head"><h2 class="d-flex align-center ga-2"><v-icon icon="mdi-school-outline" size="20" aria-hidden="true" />{{ t('taskView.example.title') }}</h2></div>
    <div class="card-body">
      <div class="te" data-testid="task-example-text">{{ example }}</div>
      <ul v-if="tips.length" class="te__tips"><li v-for="tip in tips" :key="tip">{{ tip }}</li></ul>
    </div>
  </v-card>
</template>

<style scoped>
.te { font-size: .875rem; line-height: 1.6; padding: 10px 12px; border-left: 3px solid rgb(var(--v-theme-success-dot)); background: rgb(var(--v-theme-success-soft)); border-radius: 0 6px 6px 0; white-space: pre-line; overflow-wrap: anywhere; }
.te__tips { margin: 10px 0 0; padding-left: 1.1rem; font-size: .8125rem; line-height: 1.6; color: rgba(var(--v-theme-on-surface), .8); }
</style>
