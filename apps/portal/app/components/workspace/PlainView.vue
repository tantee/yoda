<script setup lang="ts">
import { computed, ref, useI18n, watch } from '#imports'
import { flowMermaid, shown, type WorkspaceMockDoc, type WorkspacePinInput, type WorkspacePlainView } from '@yoda/shared'

/**
 * The requester's plain view (requirements workspace D10, phase 2), on the requester's `answer-questions` and
 * `signoff-scope` tasks: what the team wrote from the request, in plain words (goals, stories, flows, the mock
 * screens) with the open questions next to what they are about. The requester pins a comment on a screen or a story;
 * the team sees it in the workspace. Read-only otherwise. `WorkspacePlainTask` reads it for a task.
 */
const props = defineProps<{ view: WorkspacePlainView; loadDoc: (roundId: string, state: string | null) => Promise<WorkspaceMockDoc>; busy: boolean; error: string }>()
const emit = defineEmits<{ pin: [input: WorkspacePinInput] }>()
const { t } = useI18n()
const commenting = ref<string | null>(null)
const comment = ref('')

const m = computed(() => props.view.model)
const stories = computed(() => m.value.stories)
const blocking = computed(() => new Map(props.view.questions.flatMap((q) => q.blocks.map((b) => [b, q] as const))))
const myPins = (elementId: string) => props.view.pins.filter((p) => p.elementId === elementId)
const sentence = (s: (typeof stories.value)[number]) =>
  shown(s.want) ? t(shown(s.so) ? 'workspace.plain.story' : 'workspace.plain.storyNoSo', { role: shown(s.role) || t('workspace.plain.someone'), want: shown(s.want), so: shown(s.so) }) : shown(s.title)

function pin(input: WorkspacePinInput) {
  emit('pin', input)
}
/** The comment box closes once the pin is saved (the parent sends a new view). */
watch(
  () => props.view.pins.length,
  () => {
    commenting.value = null
    comment.value = ''
  },
)
</script>

<template>
  <v-card class="mb-4 ws-plain" data-testid="ws-plain">
    <div class="ws-plain__head d-flex align-center ga-2 flex-wrap">
      <v-icon icon="mdi-sitemap-outline" color="primary" aria-hidden="true" />
      <h2 class="text-subtitle-1">{{ t('workspace.plain.title') }}</h2>
      <v-chip size="x-small" :color="view.agreed ? 'success' : undefined" variant="tonal">{{ view.agreed ? t('workspace.plain.agreed', { n: view.versionN }) : t('workspace.plain.draft', { n: view.versionN }) }}</v-chip>
    </div>
    <div class="ws-plain__body">
      <p class="text-body-2 text-medium-emphasis">{{ t('workspace.plain.hint') }}</p>

      <section v-if="view.questions.length" class="mb-4" data-testid="ws-plain-questions">
        <h3 class="text-subtitle-2 mb-1">{{ t('workspace.plain.questions') }}</h3>
        <ul class="ws-plain__list">
          <li v-for="q in view.questions" :key="q.id" class="text-body-2">
            {{ q.title }}
            <span v-if="q.blocks.length" class="text-caption text-medium-emphasis"> · {{ t('workspace.plain.about', { list: q.blocks.join(', ') }) }}</span>
          </li>
        </ul>
      </section>

      <section v-if="m.goals.length" class="mb-4">
        <h3 class="text-subtitle-2 mb-1">{{ t('workspace.plain.goals') }}</h3>
        <ul class="ws-plain__list">
          <li v-for="g in m.goals" :key="g.id" class="text-body-2">{{ shown(g.title) }}</li>
        </ul>
      </section>

      <section v-if="stories.length" class="mb-4" data-testid="ws-plain-stories">
        <h3 class="text-subtitle-2 mb-1">{{ t('workspace.plain.stories') }}</h3>
        <ul class="ws-plain__list ws-plain__stories">
          <li v-for="s in stories" :key="s.id" :class="{ 'ws-plain__asked': blocking.has(s.id) }">
            <div class="d-flex align-start ga-2">
              <span class="text-caption text-medium-emphasis ws-plain__id">{{ s.id }}</span>
              <div class="flex-grow-1 text-body-2">
                {{ sentence(s) }}
                <ul v-if="s.ac.length" class="ws-plain__ac text-caption text-medium-emphasis">
                  <li v-for="c in s.ac" :key="c.id">{{ shown(c.text) }}</li>
                </ul>
                <div v-for="p in myPins(s.id)" :key="p.id" class="ws-plain__pin text-caption"><v-icon icon="mdi-comment-outline" size="12" aria-hidden="true" /> {{ p.body }} · {{ t(`workspace.pinStatus.${p.status}`) }}</div>
                <div v-if="commenting === s.id" class="mt-2">
                  <v-textarea v-model="comment" :label="t('workspace.plain.comment')" rows="2" auto-grow maxlength="1000" counter hide-details="auto" autofocus />
                  <div class="d-flex ga-2 mt-1">
                    <v-spacer />
                    <v-btn size="small" variant="text" @click="commenting = null">{{ t('common.cancel') }}</v-btn>
                    <v-btn size="small" color="primary" variant="flat" :loading="busy" :disabled="!comment.trim()" data-testid="ws-plain-comment-save" @click="pin({ elementId: s.id, body: comment.trim() })">{{ t('workspace.plain.send') }}</v-btn>
                  </div>
                </div>
              </div>
              <v-btn v-if="view.canPin && commenting !== s.id" size="x-small" variant="text" prepend-icon="mdi-comment-plus-outline" :data-testid="`ws-plain-comment-${s.id}`" @click="(commenting = s.id), (comment = '')">{{ t('workspace.plain.commentButton') }}</v-btn>
            </div>
          </li>
        </ul>
      </section>

      <section v-if="m.flows.length" class="mb-4">
        <h3 class="text-subtitle-2 mb-1">{{ t('workspace.plain.flows') }}</h3>
        <div v-for="f in m.flows.filter((x) => x.nodes.length)" :key="f.id" class="mb-3">
          <div class="text-body-2 font-weight-medium mb-1">{{ shown(f.title) }}</div>
          <WorkspaceMermaid :code="flowMermaid(m, f.id)" :label="t('workspace.diagram.flowLabel', { title: shown(f.title) })" />
        </div>
      </section>

      <section v-if="m.outOfScope.length" class="mb-4">
        <h3 class="text-subtitle-2 mb-1">{{ t('workspace.plain.outOfScope') }}</h3>
        <ul class="ws-plain__list">
          <li v-for="o in m.outOfScope" :key="o.id" class="text-body-2">{{ shown(o.title) }}</li>
        </ul>
      </section>

      <WorkspaceScreens
        v-if="m.screens.length"
        :model="m"
        :rounds="view.screens"
        :pins="view.pins.filter((p) => !p.elementId)"
        :load-doc="loadDoc"
        :can-edit="false"
        :can-pin="view.canPin"
        :sketches-left="0"
        :polish="false"
        :busy="busy"
        :error="error"
        plain
        @pin="pin"
      />
      <v-alert v-else-if="error" type="warning" variant="tonal" density="compact">{{ error }}</v-alert>
    </div>
  </v-card>
</template>

<style scoped>
.ws-plain__head { padding: 14px 16px 6px; }
.ws-plain__head h2 { margin: 0; }
.ws-plain__body { padding: 0 16px 16px; }
.ws-plain__list { padding-left: 18px; margin: 0; }
.ws-plain__stories { list-style: none; padding: 0; display: grid; gap: 8px; }
.ws-plain__stories > li { padding: 6px 8px; border-radius: 8px; border: 1px solid rgb(var(--v-theme-on-surface), 0.08); }
.ws-plain__asked { border-color: rgb(var(--v-theme-warning), 0.6) !important; background: rgb(var(--v-theme-warning), 0.05); }
.ws-plain__id { min-width: 36px; padding-top: 2px; }
.ws-plain__ac { padding-left: 16px; margin: 4px 0 0; }
.ws-plain__pin { margin-top: 4px; padding: 2px 8px; border-radius: 6px; background: rgb(var(--v-theme-primary), 0.06); }
</style>
