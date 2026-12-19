<script setup lang="ts">
import type { OpsStep } from '@yoda/shared'

/**
 * Exactly what one plan step does, from its typed parameters (security review of #210, B1): the path and the whole
 * content or block a file step writes, the command as written, the packages, the unit, the config test's file, the
 * backup paths, and the hosts a step is narrowed to. This is what an approval approves; the step's title and "why"
 * are the AI's words and are shown apart, labelled as such.
 */
const props = defineProps<{ step: OpsStep; hostName: (id: string) => string }>()
const { t } = useI18n()
const s = computed(() => props.step)
const body = computed(() => (s.value.kind === 'file.write' ? s.value.params.content : s.value.kind === 'file.edit' ? s.value.params.block : null))
/**
 * A file's content or block is open unless it is long (re-review of #210, N6): the dry-run diff hides lines that look
 * like secrets, so the content itself is what the approver reads.
 */
const open = ref((body.value ?? '').split('\n').length <= 60)
</script>

<template>
  <div class="step-detail text-caption" data-testid="server-step-detail">
    <div v-if="s.hosts?.length" class="text-warning">{{ t('infra.ops.detail.onlyHosts', { hosts: s.hosts.map(hostName).join(', ') }) }}</div>
    <template v-if="s.kind === 'apt.upgrade'">
      <div>{{ s.params.packages?.length ? t('infra.ops.detail.packages', { list: s.params.packages.join(' ') }) : t('infra.ops.detail.allPackages') }}</div>
    </template>
    <div v-else-if="s.kind === 'apt.full-upgrade'">{{ t('infra.ops.detail.fullUpgrade') }}</div>
    <div v-else-if="s.kind === 'apt.hold' || s.kind === 'apt.unhold'">{{ t('infra.ops.detail.packages', { list: s.params.packages.join(' ') }) }}</div>
    <div v-else-if="s.kind === 'file.backup'">
      {{ t('infra.ops.detail.paths') }}
      <code v-for="p in s.params.paths" :key="p" class="mr-1">{{ p }}</code>
    </div>
    <template v-else-if="s.kind === 'file.write' || s.kind === 'file.edit'">
      <div>
        {{ t('infra.ops.detail.path') }} <code data-testid="server-step-path">{{ s.params.path }}</code>
        <template v-if="s.kind === 'file.write'"> · {{ s.params.owner }}:{{ s.params.group }} {{ s.params.mode }}</template>
        <template v-else> · {{ t(`infra.ops.detail.edit.${s.params.state}`, { marker: s.params.marker }) }}</template>
      </div>
      <template v-if="body !== null && !(s.kind === 'file.edit' && s.params.state === 'absent')">
        <v-btn size="x-small" variant="text" class="px-1" :prepend-icon="open ? 'mdi-chevron-up' : 'mdi-chevron-down'" data-testid="server-step-content-toggle" @click="open = !open">
          {{ t(s.kind === 'file.write' ? 'infra.ops.detail.content' : 'infra.ops.detail.block', { n: body.split('\n').length }) }}
        </v-btn>
        <pre v-if="open" class="detail-block" data-testid="server-step-content">{{ body }}</pre>
      </template>
    </template>
    <div v-else-if="s.kind === 'config.test'">
      <code>{{ s.params.tool }}</code><template v-if="s.params.file"> · <code>{{ s.params.file }}</code></template>
    </div>
    <div v-else-if="s.kind === 'service.reload' || s.kind === 'service.restart'">{{ t('infra.ops.detail.unit') }} <code>{{ s.params.unit }}</code></div>
    <template v-else-if="s.kind === 'command'">
      <div>{{ s.params.asRoot ? t('infra.ops.detail.commandRoot') : t('infra.ops.detail.commandUser') }}</div>
      <pre class="detail-block" data-testid="server-step-command">{{ s.params.command }}</pre>
    </template>
    <div v-if="s.rollback === 'manual'" class="text-warning">{{ t('infra.ops.detail.manualRollback') }}</div>
  </div>
</template>

<style scoped>
.step-detail { margin: 2px 0 4px; }
.detail-block { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; white-space: pre-wrap; word-break: break-all; background: rgba(var(--v-theme-on-surface), 0.05); padding: 6px 8px; border-radius: 4px; max-height: 360px; overflow: auto; margin: 2px 0; }
</style>
