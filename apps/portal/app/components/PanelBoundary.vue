<script setup lang="ts">
import { onErrorCaptured, ref } from '#imports'
import ErrorState from './ErrorState.vue'

/**
 * Keeps one panel's failure inside the panel: an error thrown while a child renders or loads shows a compact
 * ErrorState here (with "try again", which renders the panel afresh) and the rest of the page keeps working.
 * `error` shows a load failure the parent caught itself (e.g. a side panel's own request), with `@retry`.
 */
const props = defineProps<{ title?: string; error?: unknown }>()
const emit = defineEmits<{ retry: [] }>()
const caught = ref<unknown>(null)
const generation = ref(0)

onErrorCaptured((err) => {
  // A request that escaped the panel keeps its status; anything else failed in the page (shown as a generic error).
  caught.value = (err as { statusCode?: unknown } | null)?.statusCode ? err : { inPage: true }
  console.error('[panel]', err)
  return false
})

function retry() {
  caught.value = null
  generation.value++
  emit('retry')
}
</script>

<template>
  <ErrorState v-if="caught || props.error" :error="caught ?? props.error" :title="title" compact class="mb-4" data-testid="panel-error" @retry="retry" />
  <div v-else :key="generation" class="panel-boundary"><slot /></div>
</template>

<style scoped>
.panel-boundary { display: contents; }
</style>
