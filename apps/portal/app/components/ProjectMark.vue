<script setup lang="ts">
import { computed } from '#imports'
import { projectColor, projectInitials } from '~/utils/projectMark'

/**
 * 1.102.0: a project at a glance: a small square in the project's own colour with its initials, then its name; a link to
 * the project when `to` is given. `bare` shows the square alone (the name as its tooltip).
 */
const props = defineProps<{ id: string; name: string; to?: string; bare?: boolean; size?: 'sm' | 'md' }>()
const color = computed(() => projectColor(props.id))
const initials = computed(() => projectInitials(props.name))
</script>

<template>
  <NuxtLink v-if="to" :to="to" class="project-mark project-mark--link" :class="`project-mark--${size ?? 'sm'}`" :title="name" data-testid="project-mark">
    <span class="project-mark__badge" :style="{ background: color }" aria-hidden="true">{{ initials }}</span>
    <span v-if="!bare" class="project-mark__name">{{ name }}</span>
    <span v-else class="sr-only">{{ name }}</span>
  </NuxtLink>
  <span v-else class="project-mark" :class="`project-mark--${size ?? 'sm'}`" :title="name" data-testid="project-mark">
    <span class="project-mark__badge" :style="{ background: color }" aria-hidden="true">{{ initials }}</span>
    <span v-if="!bare" class="project-mark__name">{{ name }}</span>
    <span v-else class="sr-only">{{ name }}</span>
  </span>
</template>

<style scoped>
.project-mark { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; color: inherit; text-decoration: none; vertical-align: middle; }
.project-mark__badge {
  flex: none; display: inline-flex; align-items: center; justify-content: center; border-radius: 4px;
  color: #fff; font-weight: 600; letter-spacing: .02em; line-height: 1;
}
.project-mark--sm .project-mark__badge { width: 20px; height: 20px; font-size: 10px; }
.project-mark--md .project-mark__badge { width: 28px; height: 28px; font-size: 12px; }
.project-mark__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.project-mark--link:hover .project-mark__name { text-decoration: underline; }
</style>
