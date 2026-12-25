<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import CopyBox from '~/components/infra/CopyBox.vue'
import { setupScriptCommands, type AddServerKeyWaitStarted, type AddServerState } from '@yoda/shared'
import { formatTime } from '~/utils/dates'

/**
 * Add server, the key-only way (1.123.0): one short line first (the server fetches the script from Yoda), then the two
 * long commands that carry the script themselves, each with one line on when to use it. Every way runs the same text,
 * which can be read here first. `link` is the short address core has now: another id than the one shown means a newer
 * command replaced it (made in another tab, or by someone else). `waiting`: the key-only wait is still on.
 */
type Link = NonNullable<AddServerState['keyWait']>['link']
const props = defineProps<{ commands: AddServerKeyWaitStarted | null; link: Link; waiting: boolean; busy: boolean }>()
const emit = defineEmits<{ again: [] }>()
const { t, locale } = useI18n()

type Way = 'short' | 'server' | 'computer'
const way = ref<Way>('short')
// No short address (the public URL is not https): the long command is the first choice.
watch(() => !!props.commands?.link, (has) => (way.value = has ? 'short' : 'server'), { immediate: true })
const noSudo = ref(false)
const short = computed(() => (props.commands?.link ? setupScriptCommands(props.commands.link.url, noSudo.value) : null))
const ended = computed(() => !props.busy && !!props.commands?.link && (!props.waiting || props.link?.id !== props.commands.link.id))
const fetched = computed(() => (props.link?.lastFetchedAt && !ended.value ? { at: formatTime(props.link.lastFetchedAt, locale.value), from: props.link.lastFetchedFrom ?? '-', n: props.link.fetches } : null))
</script>

<template>
  <div>
    <p v-if="!commands" class="text-medium-emphasis"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('infra.addServer.keyPending') }}</p>
    <template v-else>
      <v-btn-toggle v-model="way" mandatory density="comfortable" variant="outlined" divided class="ways mb-2">
        <v-btn v-if="commands.link" value="short" data-testid="add-server-cmd-short">{{ t('infra.addServer.short.tab') }}</v-btn>
        <v-btn value="server" data-testid="add-server-cmd-server">{{ t('infra.addServer.onServer') }}</v-btn>
        <v-btn value="computer" data-testid="add-server-cmd-computer">{{ t('infra.addServer.fromComputer') }}</v-btn>
      </v-btn-toggle>
      <p class="text-body-2 text-medium-emphasis mb-2" data-testid="add-server-cmd-when">{{ t(way === 'short' ? 'infra.addServer.short.when' : way === 'server' ? 'infra.addServer.onServerHint' : 'infra.addServer.fromComputerHint') }}</p>

      <template v-if="way === 'short' && short">
        <v-alert v-if="ended" type="warning" variant="tonal" density="compact" data-testid="add-server-short-ended">
          {{ t('infra.addServer.short.ended') }}
          <div class="mt-2"><v-btn variant="tonal" @click="emit('again')">{{ t('infra.addServer.short.again') }}</v-btn></div>
        </v-alert>
        <template v-else>
          <CopyBox :text="short.curl" testid="add-server-command" />
          <v-checkbox v-model="noSudo" density="compact" hide-details :label="t('infra.addServer.short.noSudo')" data-testid="add-server-no-sudo" />
          <p class="text-caption text-medium-emphasis mb-2">{{ t('infra.addServer.short.trouble') }}</p>
          <v-alert v-if="fetched" type="info" variant="tonal" density="compact" class="mb-2" data-testid="add-server-fetched">{{ t('infra.addServer.short.fetched', fetched) }}</v-alert>
          <v-expansion-panels variant="accordion">
            <v-expansion-panel :title="t('infra.addServer.short.wget')" data-testid="add-server-wget">
              <v-expansion-panel-text>
                <CopyBox :text="short.wget" testid="add-server-command-wget" />
                <p class="text-body-2 mt-2 mb-0" data-testid="add-server-wget-note">{{ t('infra.addServer.short.wgetNote') }}</p>
              </v-expansion-panel-text>
            </v-expansion-panel>
            <v-expansion-panel :title="t('infra.addServer.short.read')" data-testid="add-server-read">
              <v-expansion-panel-text>
                <p class="text-body-2 mb-2">{{ t('infra.addServer.short.readHow') }}</p>
                <CopyBox :text="short.read" testid="add-server-command-read" />
                <p class="text-body-2 mt-4 mb-2">{{ t('infra.addServer.short.readRun') }}</p>
                <CopyBox :text="short.run" testid="add-server-command-run" />
                <p class="text-body-2 mt-4 mb-2">{{ t('infra.addServer.short.readHere') }}</p>
                <CopyBox :text="commands.script ?? ''" testid="add-server-script-full" />
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
      </template>
      <template v-else>
        <v-alert v-if="!commands.link" type="info" variant="tonal" density="compact" class="mb-2" data-testid="add-server-no-short">{{ t('infra.addServer.short.noHttps') }}</v-alert>
        <CopyBox :text="(way === 'computer' ? commands.fromComputer : commands.onServer) ?? ''" testid="add-server-command" />
        <v-expansion-panels variant="accordion" class="mt-3">
          <v-expansion-panel :title="t('infra.addServer.showScriptKeys')" data-testid="add-server-read">
            <v-expansion-panel-text>
              <p class="text-body-2 mb-2">{{ t('infra.addServer.scriptReadingAbove') }}</p>
              <CopyBox :text="commands.script ?? ''" testid="add-server-script-full" />
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>
      </template>
    </template>
  </div>
</template>

<style scoped>
/* Three choices do not fit side by side on a phone: one under the other there. */
@media (max-width: 599px) {
  .ways { display: flex; flex-direction: column; width: 100%; height: auto !important; }
  .ways :deep(.v-btn) { width: 100%; min-height: 40px; border-inline-start-width: 0; }
}
</style>
