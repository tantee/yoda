<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import type { WorkspaceBehind } from '@yoda/shared'

/**
 * 1.125.1: the document is older than the workspace. Says so, names what is newer, and offers the one button that brings
 * it all in. `sending`: the person asked to hand the older document in, so it is asked once more here.
 */
const props = defineProps<{ behind: WorkspaceBehind; kind?: 'requirements' | 'design'; busy?: boolean; sending?: boolean }>()
const emit = defineEmits<{ update: []; send: [] }>()
const { t } = useI18n()
const FEW = 8
const all = ref(false)
watch(() => props.behind.state, () => (all.value = false))
const shownChanges = computed(() => (all.value ? props.behind.changes : props.behind.changes.slice(0, FEW)))
const what = (c: WorkspaceBehind['changes'][number]) =>
  [...(c.content || !c.picture ? [t(`workspace.behind.${c.change}`)] : []), ...(c.picture ? [t('workspace.behind.picture')] : [])].join(' · ')
/** From the design, the button agrees the requirements too: say it before it is pressed. */
const agreesBoth = computed(() => props.kind === 'design' && props.behind.changes.some((c) => c.part === 'requirements'))
</script>

<template>
  <v-alert type="warning" variant="tonal" density="compact" icon="mdi-file-clock-outline" data-testid="ws-behind">
    <p class="font-weight-medium mb-1">{{ t(sending ? 'workspace.behind.sending' : 'workspace.behind.title', { n: behind.n }) }}</p>
    <ul class="ws-behind__list text-body-2 mb-1">
      <li v-for="c in shownChanges" :key="`${c.part}-${c.id}`">
        <strong>{{ t(`workspace.kind.${c.kind}`) }} {{ c.id }}</strong> {{ c.title }}: {{ what(c) }}{{ kind === 'design' && c.part === 'requirements' ? ` ${t('workspace.behind.inRequirements')}` : '' }}
      </li>
    </ul>
    <v-btn v-if="behind.changes.length > FEW && !all" size="small" variant="text" class="mb-1" data-testid="ws-behind-all" @click="all = true">{{ t('workspace.behind.showAll', { n: behind.total }) }}</v-btn>
    <p class="text-body-2 mb-2">{{ t(!behind.canUpdate ? 'workspace.behind.askOwner' : agreesBoth ? 'workspace.behind.hintBoth' : 'workspace.behind.hint') }}</p>
    <div class="d-flex flex-wrap ga-2">
      <v-btn v-if="behind.canUpdate" size="small" color="primary" variant="flat" prepend-icon="mdi-update" :loading="busy" data-testid="ws-behind-update" @click="emit('update')">{{ t('workspace.behind.update') }}</v-btn>
      <v-btn v-if="sending" size="small" variant="outlined" :disabled="busy" data-testid="ws-behind-send" @click="emit('send')">{{ t('workspace.behind.sendAnyway') }}</v-btn>
    </div>
  </v-alert>
</template>

<style scoped>
.ws-behind__list { padding-inline-start: 20px; overflow-wrap: anywhere; }
</style>
