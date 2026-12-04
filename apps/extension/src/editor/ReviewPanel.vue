<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

/**
 * The check before sending (D4 kept): every file with its size and a tick (each screenshot and video on its own,
 * 1.38), the space the report takes against the limits, the privacy confirmation, the AI line.
 */
export type ReviewFile = {
  /** A capture id, or 'console' / 'network'. */
  key: string
  label: string
  bytes: number
  detail?: string
  included: boolean
  /** Cannot go (a video from a production site). */
  disabled?: boolean
  /** A short note beside the size (compressed when sent, held on production). */
  note?: string
  /** Edits on a video not applied yet. */
  pending?: boolean
  /** A screenshot or video: its label opens it in the editor. */
  capture?: boolean
}
const props = defineProps<{
  files: ReviewFile[]
  space: { used: number; max: number; mediaFiles: number; maxMediaFiles: number }
  confirmed: boolean
  sensitive: boolean
  noAi: boolean
  production: boolean
  standalone?: boolean
}>()
const emit = defineEmits<{ include: [key: string, on: boolean]; open: [string]; 'update:confirmed': [boolean]; 'update:sensitive': [boolean] }>()
const { t } = useI18n()
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
// Tester files follow the defect's rule (1.30.0): not sent from a production site, else AI may read them (logs redacted).
const aiLine = computed(() => (props.noAi || props.sensitive ? t('review.aiNone') : props.production ? t('review.aiTextOnly') : t('review.aiText')))
const ratio = computed(() => Math.min(100, (props.space.used / Math.max(1, props.space.max)) * 100))
const over = computed(() => props.space.used > props.space.max)
</script>

<template>
  <div class="review" data-testid="review">
    <h3 class="text-subtitle-2 mb-1">{{ standalone ? t('local.reviewTitle') : t('review.title') }}</h3>
    <p class="text-caption text-medium-emphasis mb-2">{{ t('review.hint') }}</p>
    <v-alert v-if="standalone" type="warning" variant="tonal" density="compact" class="mb-2" icon="mdi-test-tube" data-testid="review-mock">{{ t('local.mockReminder') }}</v-alert>
    <v-alert v-if="production" type="error" variant="tonal" density="compact" class="mb-2" data-testid="review-production">{{ t('review.production') }}</v-alert>
    <div class="review__space mb-2" data-testid="review-space">
      <div class="text-caption">{{ t('review.space', { used: size(space.used), max: size(space.max), n: space.mediaFiles, maxFiles: space.maxMediaFiles }) }}</div>
      <v-progress-linear :model-value="ratio" :color="over ? 'warning' : 'primary'" height="6" rounded :aria-label="t('review.space', { used: size(space.used), max: size(space.max), n: space.mediaFiles, maxFiles: space.maxMediaFiles })" />
      <div v-if="over" class="text-caption text-warning mt-1" data-testid="review-space-over">{{ t('review.spaceOver', { max: size(space.max) }) }}</div>
    </div>
    <div v-for="f in files" :key="f.key" class="review__file" :data-testid="f.capture ? 'review-capture' : `review-file-${f.key}`">
      <v-checkbox
        :model-value="f.included"
        :disabled="f.disabled"
        hide-details
        density="compact"
        class="review__tick"
        :data-testid="f.capture ? 'attach-capture' : `attach-${f.key}`"
        @update:model-value="(v: boolean | null) => emit('include', f.key, !!v)"
      >
        <template #label>
          <span class="review__label">
            <span>{{ f.label }}</span>
            <v-icon v-if="f.pending" icon="mdi-alert-circle-outline" color="warning" size="14" class="ml-1" />
          </span>
        </template>
      </v-checkbox>
      <div class="review__meta text-caption text-medium-emphasis">
        <button v-if="f.capture" type="button" class="review__open" :data-testid="'review-open'" @click="emit('open', f.key)">{{ f.detail || '—' }}</button>
        <span v-else-if="f.detail">{{ f.detail }}</span>
        <span class="review__size">{{ f.note ? `${f.note} · ` : '' }}{{ size(f.bytes) }}</span>
      </div>
    </div>
    <v-checkbox
      :model-value="confirmed"
      :label="standalone ? t('local.confirm') : t('review.confirm')"
      color="primary"
      hide-details
      class="mt-2 review__wrap"
      data-testid="review-confirm"
      @update:model-value="(v: boolean | null) => emit('update:confirmed', !!v)"
    />
    <v-checkbox
      :model-value="sensitive"
      :label="t('review.sensitive')"
      hide-details
      class="review__wrap"
      data-testid="review-sensitive"
      @update:model-value="(v: boolean | null) => emit('update:sensitive', !!v)"
    />
    <div v-if="standalone" class="review__ai text-caption mt-2" data-testid="review-local">
      <v-icon icon="mdi-laptop" size="16" class="mr-1" />{{ t('local.staysHere') }}
    </div>
    <div v-else class="review__ai text-caption mt-2" data-testid="review-ai">
      <v-icon :icon="noAi || sensitive ? 'mdi-shield-lock-outline' : 'mdi-creation-outline'" size="16" class="mr-1" />{{ aiLine }}
    </div>
  </div>
</template>

<style scoped>
.review__file { padding: 2px 0; border-bottom: 1px solid rgba(var(--v-border-color), 0.06); }
.review__label { display: inline-flex; align-items: center; min-width: 0; overflow-wrap: anywhere; }
.review__meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 8px; padding: 0 0 4px 40px; min-width: 0; }
.review__open { min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; text-decoration: underline dotted; }
.review__open:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); }
.review__size { white-space: nowrap; margin-left: auto; }
.review__wrap :deep(.v-label) { white-space: normal; overflow-wrap: anywhere; }
.review__tick :deep(.v-label) { white-space: normal; }
.review__ai { display: flex; align-items: center; color: rgba(var(--v-theme-on-surface), 0.72); }
</style>
