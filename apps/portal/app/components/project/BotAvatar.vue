<script setup lang="ts">
import { botInitials } from '~/utils/projectBots'

/**
 * A project bot's avatar (1.72.0): its image, fetched with the bearer token (never a token in a URL), or its name's
 * initials on the primary colour.
 */
const props = withDefaults(defineProps<{ name: string; url: string | null; size?: number }>(), { size: 32 })
const api = useApi()
const src = ref<string | null>(null)

async function load(url: string | null) {
  if (src.value) URL.revokeObjectURL(src.value)
  src.value = null
  if (!url) return
  try {
    const blob = await api<Blob>(url, { responseType: 'blob' })
    if (url === props.url && blob instanceof Blob) src.value = URL.createObjectURL(blob)
  } catch {
    // the initials stay
  }
}
watch(() => props.url, load, { immediate: true })
onBeforeUnmount(() => src.value && URL.revokeObjectURL(src.value))
</script>

<template>
  <v-avatar :size="size" color="primary" class="bot-avatar" data-testid="bot-avatar">
    <v-img v-if="src" :src="src" :alt="name" cover />
    <span v-else class="bot-avatar__initials" :style="{ fontSize: `${Math.round(size * 0.42)}px` }" aria-hidden="true">{{ botInitials(name) }}</span>
  </v-avatar>
</template>

<style scoped>
.bot-avatar { flex: none; }
.bot-avatar__initials { font-weight: 600; line-height: 1; }
</style>
