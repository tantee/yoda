<script setup lang="ts">
import { computed, ref, useI18n } from '#imports'
import type { PlainBriefing } from '~/utils/taskView'
import { inputAnchor } from '~/utils/taskView'

/**
 * บรีฟงาน (task views §3.2), the plain kind (§5.5): what to do, why and when it is done, how, and the earlier results
 * it works from, each a link to its card below. Built from the template and the inputs, without AI.
 */
const props = defineProps<{ briefing: PlainBriefing; requester?: boolean }>()
const { t } = useI18n()
const open = ref(false)
const hasMore = computed(() => props.briefing.how.length > 0 || props.briefing.sources.length > 0)
const who = computed(() => (props.requester ? 'requester' : 'staff'))
</script>

<template>
  <v-card class="mb-4 tb" data-testid="task-briefing">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2">
        <v-icon icon="mdi-text-box-outline" size="20" aria-hidden="true" />{{ t(`taskView.briefing.${who}.title`) }}
      </h2>
    </div>
    <div class="card-body">
      <div class="tb__tiles">
        <div class="tb__tile" data-testid="briefing-what">
          <div class="tb__tile-head"><v-icon icon="mdi-target" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.what`) }}</div>
          <p>{{ briefing.what }}</p>
        </div>
        <div v-if="briefing.why" class="tb__tile" data-testid="briefing-why">
          <div class="tb__tile-head"><v-icon icon="mdi-lightbulb-on-outline" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.why`) }}</div>
          <p>{{ briefing.why }}</p>
        </div>
        <div v-if="briefing.doneWhen.length" class="tb__tile tb__tile--done" data-testid="briefing-done">
          <div class="tb__tile-head"><v-icon icon="mdi-flag-checkered" size="18" aria-hidden="true" />{{ t(`taskView.briefing.${who}.doneWhen`) }}</div>
          <ul><li v-for="d in briefing.doneWhen" :key="d">{{ d }}</li></ul>
        </div>
      </div>
      <template v-if="hasMore">
        <v-btn
          variant="text"
          size="small"
          color="primary"
          class="mt-2 ml-n2"
          :append-icon="open ? 'mdi-chevron-up' : 'mdi-chevron-down'"
          :aria-expanded="open"
          data-testid="briefing-more"
          @click="open = !open"
        >{{ open ? t('taskView.briefing.less') : t('taskView.briefing.more') }}</v-btn>
        <div v-if="open">
          <template v-if="briefing.how.length">
            <h3 class="tb__sub">{{ t('taskView.briefing.how') }}</h3>
            <ol class="tb__how">
              <li v-for="(h, i) in briefing.how" :key="i"><span class="tb__n">{{ i + 1 }}</span><span>{{ h }}</span></li>
            </ol>
          </template>
          <template v-if="briefing.sources.length">
            <h3 class="tb__sub">{{ t('taskView.briefing.sources') }}</h3>
            <div class="tb__links">
              <a v-for="s in briefing.sources" :key="s.key" :href="`#${inputAnchor(s.key)}`" class="tb__link" data-testid="briefing-source">
                <v-icon icon="mdi-file-document-outline" size="20" color="primary" aria-hidden="true" />
                <span class="tb__link-label">{{ s.title }}</span>
                <span v-if="s.kind" class="tb__kind">{{ t(`task.inputKind.${s.kind}`) }}</span>
              </a>
            </div>
          </template>
        </div>
      </template>
    </div>
  </v-card>
</template>

<style scoped>
.tb { border-top: 3px solid rgb(var(--v-theme-neutral-dot)) !important; }
.tb__tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.tb__tile { padding: 12px 14px; border-radius: 8px; background: rgb(var(--v-theme-surface-light)); min-width: 0; overflow-wrap: anywhere; }
.tb__tile p { margin: 0; font-size: .9375rem; line-height: 1.6; white-space: pre-wrap; }
.tb__tile ul { margin: 0; padding-left: 1.1rem; font-size: .875rem; line-height: 1.6; }
.tb__tile-head { display: flex; align-items: center; gap: 6px; font-size: .8125rem; font-weight: 600; color: rgb(var(--v-theme-secondary)); margin-bottom: 4px; }
.tb__tile--done { background: rgb(var(--v-theme-success-soft)); }
.tb__tile--done .tb__tile-head { color: rgb(var(--v-theme-success)); }
.tb__sub { font-size: .875rem; font-weight: 600; margin: 14px 0 8px; }
.tb__how { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; }
.tb__how li { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; font-size: .875rem; line-height: 1.5; }
.tb__n { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: rgb(var(--v-theme-secondary)); color: #fff; font-size: .75rem; font-weight: 600; }
.tb__links { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
.tb__link { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; text-decoration: none; color: inherit; min-width: 0; }
.tb__link-label { flex: 1; min-width: 0; font-size: .875rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tb__kind { flex: none; font-size: .6875rem; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-neutral-soft)); color: rgb(var(--v-theme-neutral)); }
</style>
