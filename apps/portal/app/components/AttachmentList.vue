<script setup lang="ts">
import type { Attachment } from '@yoda/shared'

const props = defineProps<{ attachments: Attachment[]; conversationId?: string; /** Ids that may be taken off again (1.117.11). */ removable?: string[] }>()
const emit = defineEmits<{ remove: [Attachment] }>()
const { t } = useI18n()
const { download } = useUpload()
const error = ref('')

async function save(a: Attachment) {
  error.value = ''
  try {
    await download(a.id, a.fileName, props.conversationId)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}
</script>

<template>
  <div v-if="attachments.length" data-testid="attachment-list">
    <div class="d-flex flex-wrap ga-2">
      <v-chip
        v-for="a in attachments"
        :key="a.id"
        size="small"
        prepend-icon="mdi-paperclip"
        append-icon="mdi-download"
        data-testid="attachment-chip"
        :closable="removable?.includes(a.id)"
        @click="save(a)"
        @click:close.stop="emit('remove', a)"
      >{{ a.fileName }}</v-chip>
    </div>
    <v-alert v-if="error" type="error" density="compact" class="mt-2">{{ error }}</v-alert>
  </div>
</template>
