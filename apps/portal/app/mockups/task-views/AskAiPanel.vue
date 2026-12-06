<script setup lang="ts">
/** "ถาม AI" (proposal §3.4): a chat scoped to this task, with questions it suggests from the task's kind. */
defineProps<{ suggestions: string[]; sample: { q: string; a: string; src: string } }>()
</script>

<template>
  <v-card class="ask">
    <div class="card-head ask__head">
      <h2 class="d-flex align-center ga-2"><v-icon icon="mdi-creation-outline" size="20" color="ai" aria-hidden="true" />ถาม AI</h2>
      <span class="text-caption text-medium-emphasis">รู้เรื่องงานนี้เท่านั้น</span>
    </div>
    <div class="ask__body">
      <div class="ask__msg ask__msg--me">{{ sample.q }}</div>
      <div class="ask__msg ask__msg--ai">
        {{ sample.a }}
        <div class="ask__src"><v-icon icon="mdi-book-open-page-variant-outline" size="14" aria-hidden="true" />{{ sample.src }}</div>
      </div>
      <div class="ask__chips">
        <button v-for="s in suggestions" :key="s" type="button" class="ask__chip">{{ s }}</button>
      </div>
    </div>
    <div class="ask__input">
      <v-text-field placeholder="ถามเกี่ยวกับงานนี้…" density="compact" hide-details append-inner-icon="mdi-send" />
    </div>
  </v-card>
</template>

<style scoped>
.ask { border-top: 3px solid rgb(var(--v-theme-ai-dot)) !important; }
.ask__head h2 { font-size: 1rem; }
.ask__body { padding: 12px 16px 4px; display: flex; flex-direction: column; gap: 8px; }
.ask__msg { font-size: .875rem; line-height: 1.55; padding: 8px 12px; border-radius: 10px; max-width: 92%; }
.ask__msg--me { align-self: flex-end; background: rgb(var(--v-theme-primary)); color: #fff; border-bottom-right-radius: 2px; }
.ask__msg--ai { align-self: flex-start; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-on-surface)); border-bottom-left-radius: 2px; }
.ask__src { display: flex; align-items: center; gap: 4px; margin-top: 6px; font-size: .6875rem; color: rgb(var(--v-theme-ai)); }
.ask__chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.ask__chip { font: inherit; font-size: .75rem; padding: 4px 10px; border-radius: 999px; border: 1px solid #D9D4F3; background: #fff; color: rgb(var(--v-theme-ai)); cursor: pointer; text-align: left; }
.ask__input { padding: 8px 16px 14px; }
</style>
