<script setup lang="ts">
import CopyBox from '~/components/infra/CopyBox.vue'
import ServerRemoveDetail from '~/components/infra/ServerRemoveDetail.vue'
import { REMOVE_KINDS, ufwCommand, type OpsStep, type RunLogEntry } from '@yoda/shared'

/**
 * Exactly what one plan step does, from its typed parameters (security review of #210, B1): the path and the whole
 * content or block a file step writes, the command as written, the packages, the unit, the config test's file, the
 * backup paths, and the hosts a step is narrowed to. This is what an approval approves; the step's title and "why"
 * are the AI's words and are shown apart, labelled as such.
 */
/** `row`: the step's row in the dry run's log, for what it found (1.128.0). */
const props = defineProps<{ step: OpsStep; hostName: (id: string) => string; row?: RunLogEntry | null }>()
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
    <ServerRemoveDetail v-if="REMOVE_KINDS.includes(s.kind) || s.kind === 'program'" :step="s" :row="row" />
    <template v-else-if="s.kind === 'apt.upgrade'">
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
        <CopyBox v-if="open" :text="body" testid="server-step-content" :max-height="360" />
      </template>
    </template>
    <div v-else-if="s.kind === 'config.test'">
      <code>{{ s.params.tool }}</code><template v-if="s.params.file"> · <code>{{ s.params.file }}</code></template>
    </div>
    <div v-else-if="s.kind === 'service.reload' || s.kind === 'service.restart'">{{ t('infra.ops.detail.unit') }} <code>{{ s.params.unit }}</code></div>
    <template v-else-if="s.kind === 'command'">
      <div>{{ s.params.asRoot ? t('infra.ops.detail.commandRoot') : t('infra.ops.detail.commandUser') }}</div>
      <CopyBox :text="s.params.command" testid="server-step-command" :max-height="360" />
    </template>
    <!-- Phase 3 (1.107.0) -->
    <template v-else-if="s.kind === 'compose.pull' || s.kind === 'compose.up'">
      <div>{{ t('infra.ops.detail.composeFile') }} <code>{{ s.params.file }}</code><template v-if="s.params.services?.length"> · {{ t('infra.ops.detail.services', { list: s.params.services.join(' ') }) }}</template></div>
      <div v-for="(ref, svc) in s.params.images ?? {}" :key="svc">{{ t('infra.ops.detail.image', { service: svc }) }} <code>{{ ref }}</code></div>
      <div v-if="s.kind === 'compose.up'">{{ t('infra.ops.detail.healthWait', { n: s.params.waitSeconds }) }}<template v-if="s.rollback === 'previous-images'"> · {{ t('infra.ops.detail.previousImages') }}</template></div>
    </template>
    <div v-else-if="s.kind === 'compose.mount'">
      {{ t('infra.ops.detail.bind', { service: s.params.service }) }} <code>{{ s.params.source }}</code> → <code>{{ s.params.target }}</code>{{ s.params.readOnly ? ' (ro)' : '' }} · <code>{{ s.params.file }}</code>
    </div>
    <div v-else-if="s.kind === 'db.dump'">{{ t('infra.ops.detail.dump', { engine: s.params.engine, service: s.params.service }) }} · <code>{{ s.params.file }}</code></div>
    <div v-else-if="s.kind === 'vm.snapshot'">{{ t('infra.ops.detail.snapshot') }}</div>
    <div v-else-if="s.kind === 'storage.mount'">
      {{ t('infra.ops.detail.mount') }} <code>{{ s.params.source }}</code> → <code>{{ s.params.target }}</code> · {{ s.params.fstype }}<template v-if="s.params.options.length"> · <code>{{ s.params.options.join(',') }}</code></template>
      <template v-if="s.params.credentialsFile"> · {{ t('infra.ops.detail.credentialsFile') }} <code>{{ s.params.credentialsFile }}</code></template>
      <div class="text-medium-emphasis">{{ t('infra.ops.detail.mountSafe') }}</div>
    </div>
    <div v-else-if="s.kind === 'storage.format'" class="text-error">
      {{ t('infra.ops.detail.format', { fstype: s.params.fstype }) }} <code>{{ s.params.device }}</code> · {{ t('infra.ops.detail.serial') }} <code>{{ s.params.serial }}</code>
      <div class="text-medium-emphasis">{{ t('infra.ops.detail.formatSafe') }}</div>
    </div>
    <template v-else-if="s.kind === 'ssh.config'">
      <div>{{ t('infra.ops.detail.sshConfig', { marker: s.params.marker }) }}</div>
      <CopyBox :text="s.params.block" testid="server-step-content" :max-height="360" />
      <div class="text-medium-emphasis">{{ t('infra.ops.detail.guard') }}</div>
    </template>
    <template v-else-if="s.kind === 'firewall.ufw'">
      <CopyBox :text="[...s.params.rules.map(ufwCommand), ...(s.params.enable ? ['ufw --force enable'] : [])].join('\n')" testid="server-step-command" :max-height="360" />
      <div class="text-medium-emphasis">{{ t('infra.ops.detail.guard') }}</div>
    </template>
    <div v-else-if="s.kind === 'app.dcm4chee.storage'">
      {{ t('infra.ops.detail.dcm4chee', { id: s.params.storageId, device: s.params.device }) }} <code>{{ s.params.path }}</code>
      <template v-if="s.params.writeStorage"> · {{ t('infra.ops.detail.writeStorage', { ae: s.params.aeTitle }) }}</template>
      <div class="text-medium-emphasis">{{ t('infra.ops.detail.dcm4cheeSafe') }}</div>
    </div>
    <div v-if="s.rollback === 'manual' && !REMOVE_KINDS.includes(s.kind) && s.kind !== 'program'" class="text-warning">{{ t('infra.ops.detail.manualRollback') }}</div>
  </div>
</template>

<style scoped>
.step-detail { margin: 2px 0 4px; }
</style>
