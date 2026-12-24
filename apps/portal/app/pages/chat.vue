<script setup lang="ts">
import type { ChatProgress, ComposerInfo, Conversation, ConversationSummary, IntakeView, Message, MyProjectBot, Project } from '@yoda/shared'
import { activeBot } from '~/utils/projectBots'
import { activeProgress, progressFor } from '~/utils/chatAgent'
import { useDisplay } from 'vuetify'
import { applySent, isOwnKind, isSecretaryTyping, mergeLatest, mergeMessages, orderConversations, threadIcon } from '~/utils/chat'

const PAGE = 50
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const { byId: proposals, decidable, failure: proposalsFailure, refresh: refreshProposals } = useProposals()
const { smAndDown } = useDisplay()
const { me } = useMe()
/** Below 960 px the thread list is a drawer over the conversation (master/detail). */
const threadsOpen = ref(false)
const loading = ref(true)

const conversations = ref<Conversation[]>([])
const selectedId = ref<string | null>(null)
const messages = ref<Message[]>([])
const hasMore = ref(false)
const loadError = ref('')
const loadingOlderFor = ref<string | null>(null)
const now = ref(Date.now())

/** The open conversation stays open while the list shows search results or the archive without it. */
const lastSelected = ref<Conversation | null>(null)
const selected = computed(() => conversations.value.find(c => c.id === selectedId.value) ?? (lastSelected.value?.id === selectedId.value ? lastSelected.value : null))
watch(() => conversations.value.find(c => c.id === selectedId.value), (c) => {
  if (c) lastSelected.value = c
})
const pageTitle = computed(() => (me.value?.isStaff ? t('nav.chat') : t('nav.assistant')))
const selectedTitle = computed(() => selected.value?.title ?? '')
const otherUnread = computed(() => conversations.value.filter(c => c.id !== selectedId.value).reduce((n, c) => n + c.unread, 0))
const suggestions = computed(() => (me.value?.isStaff ? ['chat.suggest.myWork', 'chat.suggest.status'] : ['chat.suggest.newRequest', 'chat.suggest.myRequests']))
// The secretary's live progress on this person's turn (1.41.0): plan, steps, reasoning summary, the answer streaming.
const liveProgress = ref<ChatProgress | null>(null)
const progress = computed(() => activeProgress(liveProgress.value, messages.value))
// 1.117.22: the turn goes on in core when its conversation or the page is left. Coming back asks how far it is; the live
// events go on from there, and while it works the page looks again now and then, in case its end fell between the two.
watch(selectedId, () => {
  liveProgress.value = null
})
async function loadProgress() {
  const id = selectedId.value
  if (!id) return
  const before = liveProgress.value
  try {
    const r = await api<{ progress: ChatProgress | null }>(`/conversations/${id}/progress`)
    // A live event that came in meanwhile is newer.
    if (id === selectedId.value && liveProgress.value === before) liveProgress.value = r.progress
  } catch {
    // the live events still show it
  }
}
usePollWhile(() => !!progress.value, () => {
  latestSoon()
  void loadProgress()
})
const typing = computed(() => !!progress.value || (selected.value ? isSecretaryTyping(selected.value.kind, messages.value, now.value) : false))
const own = computed(() => !!selected.value && isOwnKind(selected.value.kind))
/** 1.117.7: the caller's newest prompt, when taking it back is offered in the composer. */
const undoMessageId = computed(() => {
  const meId = me.value?.id
  if (!meId) return null
  const last = [...messages.value].reverse().find((m) => m.authorKind === 'person')
  return last?.authorId === meId ? last.id : null
})
function afterUndo() {
  void loadLatest()
  void loadConversations()
  intakeSoon()
  summarySoon()
}

// The secretary's intake in the person's own conversation: answer buttons, confirm and edit of the summary.
const intakes = ref<IntakeView[]>([])
const intakeBusy = ref(false)
let intakeSeq = 0
async function loadIntake() {
  const id = selectedId.value
  const mine = ++intakeSeq
  if (!id || !own.value) {
    intakes.value = []
    return
  }
  try {
    const res = await api<{ intakes: IntakeView[] }>(`/conversations/${id}/intake`)
    if (mine === intakeSeq && id === selectedId.value) intakes.value = res.intakes
  } catch {
    // the cards just show no buttons; the next message retries
  }
}
async function intakeAction(fn: () => Promise<unknown>) {
  if (intakeBusy.value) return
  intakeBusy.value = true
  loadError.value = ''
  try {
    await fn()
  } catch (e) {
    loadError.value = t(errorKey(e))
  } finally {
    intakeBusy.value = false
    await Promise.all([loadIntake(), loadLatest()])
  }
}
/** An answer button: sent as the person's message, exactly as if typed. */
const answer = (text: string, cardAnswer?: import('@yoda/shared').CardAnswer) =>
  intakeAction(async () => {
    const id = selectedId.value!
    onSent(await api<Message>(`/conversations/${id}/messages`, { method: 'POST', body: { text, attachmentIds: [], ...(cardAnswer ? { answer: cardAnswer } : {}) } }))
  })
const confirmIntake = (intakeId: string, version: number) =>
  intakeAction(() => api(`/conversations/${selectedId.value}/intake/${intakeId}/confirm`, { method: 'POST', body: { version } }))
const editIntake = (intakeId: string, version: number) =>
  intakeAction(async () => {
    const res = await api<{ message: Message }>(`/conversations/${selectedId.value}/intake/${intakeId}/edit`, { method: 'POST', body: { version, text: t('chat.intake.editMessage') } })
    onSent(res.message)
  })
watch(selectedId, () => {
  intakes.value = []
  composerInfo.value = null
  summary.value = null
  void loadIntake()
  void loadComposerInfo()
  void loadSummary()
})

// "สรุปก่อนหน้า": the rolling AI summary of messages older than the assistant's window (own conversations).
const summary = ref<string | null>(null)
async function loadSummary() {
  const id = selectedId.value
  if (!id || !selected.value?.hasSummary) return
  try {
    const res = await api<ConversationSummary>(`/conversations/${id}/summary`)
    if (id === selectedId.value) summary.value = res.summary
  } catch {
    // the panel just stays hidden
  }
}

// The composer: whether the secretary's model reads images, and the thread's project (a context chip).
const composerInfo = ref<ComposerInfo | null>(null)
async function loadComposerInfo() {
  const id = selectedId.value
  if (!id) return
  try {
    const info = await api<ComposerInfo>(`/conversations/${id}/composer`)
    if (id === selectedId.value) composerInfo.value = info
  } catch {
    // no chip and no note; sending still works
  }
}

function debounced(fn: () => void, ms = 200) {
  let timer: ReturnType<typeof setTimeout> | null = null
  onBeforeUnmount(() => timer && clearTimeout(timer))
  return () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(fn, ms)
  }
}
// The list: own conversations (pinned first), then team threads; search and the archive view ask core.
const search = ref('')
const showArchived = ref(false)
const creating = ref(false)
let convSeq = 0
async function loadConversations() {
  const mine = ++convSeq
  const q = search.value.trim()
  try {
    const query: Record<string, string> = {}
    if (q) query.q = q
    if (showArchived.value) query.archived = 'true'
    const list = await api<Conversation[]>('/conversations', { query })
    if (mine !== convSeq) return
    // The open conversation stays in the list (e.g. just archived) until another one is opened.
    const open = selected.value
    const keep = open && !q && !showArchived.value && !list.some(c => c.id === open.id) ? [open] : []
    conversations.value = orderConversations([...list, ...keep])
  } catch (e) {
    if (mine === convSeq) loadError.value = t(errorKey(e))
  }
}
const searchSoon = debounced(loadConversations, 300)

// บอทโครงการ (1.72.0): the project bots of the person's projects, each opening the person's chat with it.
const bots = ref<MyProjectBot[]>([])
const openBotId = computed(() => activeBot(bots.value, selected.value))
const selectedBot = computed(() => (selected.value?.bot ? bots.value.find(b => b.projectId === selected.value!.bot!.projectId) ?? null : null))
async function loadBots() {
  if (!me.value?.isStaff) return
  try {
    bots.value = await api<MyProjectBot[]>('/me/project-bots')
  } catch {
    // the section just stays as it was
  }
}
async function openBot(projectId: string, restart = false) {
  try {
    const { conversationId } = await api<{ conversationId: string }>(`/projects/${projectId}/bot/conversation${restart ? '/restart' : ''}`, { method: 'POST' })
    search.value = ''
    showArchived.value = false
    await Promise.all([loadConversations(), loadBots()])
    if (restart) selectedId.value = null
    await selectConversation(conversationId)
  } catch (e) {
    loadError.value = t(errorKey(e))
  }
}
const restartingBot = ref(false)
watch(search, () => searchSoon())
watch(showArchived, () => void loadConversations())

async function createConversation() {
  if (creating.value) return
  creating.value = true
  try {
    const c = await api<Conversation>('/conversations/own', { method: 'POST', body: {} })
    search.value = ''
    showArchived.value = false
    conversations.value = orderConversations([c, ...conversations.value.filter(x => x.id !== c.id)])
    await selectConversation(c.id)
  } catch (e) {
    loadError.value = t(errorKey(e))
  } finally {
    creating.value = false
  }
}

async function patchConversation(c: Conversation, body: Record<string, unknown>) {
  try {
    const updated = await api<Conversation>(`/conversations/${c.id}`, { method: 'PATCH', body })
    conversations.value = orderConversations(conversations.value.map(x => (x.id === updated.id ? updated : x)))
    await loadConversations()
  } catch (e) {
    loadError.value = t(errorKey(e))
  }
}
const pin = (c: Conversation, pinned: boolean) => patchConversation(c, { pinned })
const archive = (c: Conversation, archived: boolean) => patchConversation(c, { archived })
const clearFocus = () => selected.value && !selected.value.bot && patchConversation(selected.value, { focusProjectId: null })

const renaming = ref<Conversation | null>(null)
const renameText = ref('')
function rename(c: Conversation) {
  renaming.value = c
  renameText.value = c.title
}
async function saveRename() {
  const c = renaming.value
  const title = renameText.value.trim()
  if (!c || !title) return
  renaming.value = null
  await patchConversation(c, { title })
}

let msgSeq = 0
let latestSeq = 0
async function selectConversation(id: string) {
  threadsOpen.value = false
  if (id === selectedId.value && messages.value.length) return
  selectedId.value = id
  messages.value = []
  hasMore.value = false
  const mine = ++msgSeq
  try {
    const page = await api<Message[]>(`/conversations/${id}/messages`, { query: { limit: PAGE } })
    if (mine !== msgSeq) return
    messages.value = page
    hasMore.value = page.length === PAGE
    loadError.value = ''
    void loadProgress()
    void markRead()
  } catch (e) {
    if (mine === msgSeq) loadError.value = t(errorKey(e))
  }
}

async function loadLatest() {
  const id = selectedId.value
  if (!id) return
  const mine = ++latestSeq
  const known = new Set(messages.value.map(m => m.id))
  try {
    const page = await api<Message[]>(`/conversations/${id}/messages`, { query: { limit: PAGE } })
    if (mine !== latestSeq || id !== selectedId.value) return
    const merged = mergeLatest(messages.value, hasMore.value, page, PAGE, known)
    messages.value = merged.messages
    hasMore.value = merged.hasMore
    void markRead()
  } catch {
    // live refresh failures are silent; the next event retries
  }
}

async function loadOlder() {
  const id = selectedId.value
  const first = messages.value[0]
  if (!id || !first || loadingOlderFor.value === id || !hasMore.value) return
  loadingOlderFor.value = id
  try {
    const page = await api<Message[]>(`/conversations/${id}/messages`, { query: { before: first.seq, limit: PAGE } })
    if (id !== selectedId.value) return
    messages.value = mergeMessages(messages.value, page)
    hasMore.value = page.length === PAGE
  } catch (e) {
    loadError.value = t(errorKey(e))
  } finally {
    if (loadingOlderFor.value === id) loadingOlderFor.value = null
  }
}

let readSeq = 0
let readFor = ''
async function markRead() {
  const id = selectedId.value
  const last = messages.value[messages.value.length - 1]
  if (!id || !last) return
  if (readFor !== id) {
    readFor = id
    readSeq = 0
  }
  if (last.seq <= readSeq) return
  readSeq = last.seq
  try {
    await api(`/conversations/${id}/read`, { method: 'POST', body: { seq: last.seq } })
    void loadConversations()
  } catch {
    readSeq = 0
  }
}

function onSent(m: Message) {
  messages.value = applySent(selectedId.value, messages.value, m)
  now.value = Date.now()
  void loadConversations()
}

const latestSoon = debounced(loadLatest)
const conversationsSoon = debounced(() => {
  void loadConversations()
  void loadBots()
})
const proposalsSoon = debounced(refreshProposals)
const intakeSoon = debounced(loadIntake)
const summarySoon = debounced(loadSummary, 1500)

useLiveEvents((e) => {
  const p = progressFor(e, selectedId.value)
  if (p) {
    liveProgress.value = p
    now.value = Date.now()
    if (p.phase === 'done') latestSoon()
    return
  }
  if (e.type === 'message.created' || (e.type === 'chat.exchange_undone' && e.conversationId)) {
    if (e.conversationId && e.conversationId === selectedId.value) {
      latestSoon()
      intakeSoon()
      summarySoon()
    }
    conversationsSoon()
  } else if (e.type.startsWith('proposal.')) {
    proposalsSoon()
  }
}, () => {
  latestSoon()
  void loadProgress()
  conversationsSoon()
  proposalsSoon()
})

// "ให้ runner ช่วย" from the chat (staff, agent tasks §4): the person's own chat picks a project; a project thread
// uses its own. Never in a work item's thread (a requester may read it, D9). The task's card is posted in the chat.
const agentOpen = ref(false)
const agentProjects = ref<{ id: string; name: string }[]>([])
const canAskRunner = computed(() => !!me.value?.isStaff && !!selected.value && ['personal', 'intake', 'project'].includes(selected.value.kind))
/** The project a runner task from here works in: the thread's, or the project bot's. */
const agentProjectId = computed(() => (selected.value?.kind === 'project' ? selected.value.projectId : (selected.value?.bot?.projectId ?? null)))
async function openAgent() {
  if (!agentProjectId.value && !agentProjects.value.length) {
    try {
      const list = await api<Project[]>('/projects')
      agentProjects.value = list.filter(p => p.status === 'active' && !p.noAi).map(p => ({ id: p.id, name: p.name }))
    } catch (e) {
      loadError.value = t(errorKey(e))
      return
    }
  }
  agentOpen.value = true
}

let ticker: ReturnType<typeof setInterval> | null = null
onMounted(async () => {
  // Every second while the secretary works (the panel's clock), else every five.
  ticker = setInterval(() => {
    if (progress.value || Date.now() - now.value >= 5000) now.value = Date.now()
  }, 1000)
  try {
    const personal = await api<Conversation>('/conversations/personal')
    await Promise.all([loadConversations(), loadBots()])
    const wanted = typeof route.query.c === 'string' ? route.query.c : null
    // `?bot=<project>`: the project page's "chat with the bot" button.
    const bot = typeof route.query.bot === 'string' ? route.query.bot : null
    if (bot) await openBot(bot)
    else await selectConversation(conversations.value.some(c => c.id === wanted) ? wanted! : personal.id)
  } catch (e) {
    loadError.value = t(errorKey(e))
  } finally {
    loading.value = false
  }
  void refreshProposals()
})
onBeforeUnmount(() => {
  if (ticker) clearInterval(ticker)
})
</script>

<template>
  <div class="chat-page">
    <h1 class="text-h5 chat-title" :class="{ 'sr-only': smAndDown }" data-testid="page-title">{{ pageTitle }}</h1>
    <v-alert v-if="loadError" type="error" variant="tonal" class="mb-2" closable data-testid="load-error" @click:close="loadError = ''">{{ loadError }}</v-alert>
    <v-card class="chat-card">
      <aside v-if="!smAndDown" class="thread-col">
        <ChatThreadList
          v-model:search="search"
          v-model:archived="showArchived"
          :conversations="conversations"
          :selected-id="selectedId"
          :busy="creating"
          :bots="bots"
          :active-bot="openBotId"
          @bot="openBot"
          @select="selectConversation"
          @create="createConversation"
          @rename="rename"
          @pin="pin"
          @archive="archive"
        />
      </aside>
      <section class="pane-col" :aria-label="selectedTitle || pageTitle">
        <header v-if="smAndDown || (selected && own)" class="pane-head" :class="{ 'pane-head--wide': !smAndDown }" data-testid="pane-head">
          <v-btn
            v-if="smAndDown"
            icon
            variant="text"
            density="comfortable"
            :aria-label="t('chat.threads')"
            :title="t('chat.threads')"
            data-testid="threads-open"
            @click="threadsOpen = true"
          >
            <v-badge v-if="otherUnread > 0" dot color="primary"><v-icon icon="mdi-forum-outline" /></v-badge>
            <v-icon v-else icon="mdi-forum-outline" />
          </v-btn>
          <ProjectBotAvatar v-if="selected?.bot" :name="selected.bot.name" :url="selected.bot.avatarUrl" :size="28" />
          <v-icon v-else-if="selected" :icon="threadIcon(selected.kind)" size="18" aria-hidden="true" />
          <h2 class="pane-head__title text-subtitle-2">{{ selectedTitle }}</h2>
          <v-chip
            v-if="selected?.bot"
            size="small"
            variant="tonal"
            color="primary"
            prepend-icon="mdi-lock-outline"
            class="pane-head__focus"
            :to="`/projects/${selected.bot.projectId}?tab=bot`"
            :title="t('chat.bot.boundHint')"
            data-testid="bot-chip"
          >{{ selected.focusProject?.name ?? selected.bot.name }}</v-chip>
          <v-chip
            v-else-if="selected && own && selected.focusProject"
            size="small"
            variant="tonal"
            color="primary"
            prepend-icon="mdi-folder-outline"
            closable
            class="pane-head__focus"
            :close-label="t('chat.focus.clear')"
            :title="t('chat.focus.hint')"
            data-testid="focus-chip"
            @click:close="clearFocus"
          >{{ selected.focusProject.name }}</v-chip>
          <v-spacer />
          <v-btn
            v-if="selected?.bot"
            icon="mdi-restart"
            variant="text"
            size="small"
            density="comfortable"
            :aria-label="t('chat.bot.restart')"
            :title="t('chat.bot.restart')"
            data-testid="bot-restart"
            @click="restartingBot = true"
          />
          <v-btn
            v-if="selected && own"
            icon="mdi-pencil-outline"
            variant="text"
            size="small"
            density="comfortable"
            :aria-label="t('chat.list.rename')"
            :title="t('chat.list.rename')"
            data-testid="pane-rename"
            @click="rename(selected)"
          />
        </header>
        <template v-if="selected">
          <v-alert
            v-if="selected.kind === 'work_item'"
            type="warning"
            density="compact"
            variant="tonal"
            icon="mdi-eye-outline"
            class="ma-2 pane-banner"
            data-testid="requester-visible-banner"
          >{{ t('chat.visibleToRequester') }}</v-alert>
          <ChatMessageList
            :messages="messages"
            :conversation-id="selected.id"
            :kind="selected.kind"
            :has-more="hasMore"
            :typing="typing"
            :proposals="proposals"
            :decidable="decidable"
            :proposals-failure="proposalsFailure"
            :intakes="intakes"
            :intake-busy="intakeBusy"
            :summary="own ? summary : null"
            :progress="progress"
            :now="now"
            @load-older="loadOlder"
            @new-conversation="createConversation"
            @decided="refreshProposals"
            @retry-proposals="refreshProposals"
            @answer="answer"
            @confirm-intake="confirmIntake"
            @edit-intake="editIntake"
          >
            <template v-if="own && selected.bot" #empty>
              <EmptyState :title="t('chat.bot.emptyTitle', { name: selected.bot.name })" :text="selectedBot?.greeting || t('chat.bot.emptyHint', { project: selected.focusProject?.name ?? selected.bot.name })" icon="mdi-robot-happy-outline" data-testid="bot-empty" />
            </template>
            <template v-else-if="own" #empty>
              <EmptyState wisdom="empty" :title="t('chat.emptyAssistant')" :text="t('chat.emptyAssistantHint')" icon="mdi-robot-outline" data-testid="chat-empty">
                <div class="d-flex flex-wrap justify-center ga-2">
                  <v-chip v-for="k in suggestions" :key="k" size="small" variant="outlined" prepend-icon="mdi-lightbulb-on-outline">{{ t(k) }}</v-chip>
                </div>
              </EmptyState>
            </template>
          </ChatMessageList>
          <div v-if="canAskRunner" class="chat-agent-row">
            <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-robot-outline" data-testid="chat-agent-ask" @click="openAgent">{{ t('agentTasks.ask') }}</v-btn>
          </div>
          <AgentTaskDialog
            v-if="canAskRunner"
            v-model="agentOpen"
            :project-id="agentProjectId"
            :projects="agentProjectId ? undefined : agentProjects"
            :conversation-id="selected.id"
            @created="loadLatest"
          />
          <ChatComposer
            :key="selected.id"
            :conversation-id="selected.id"
            :answering="typing"
            :undo-message-id="undoMessageId"
            :info="composerInfo"
            :context-label="selected.title"
            @sent="onSent"
            @stop="loadLatest"
            @undone="afterUndo"
          />
        </template>
        <div v-else-if="loading" class="pa-4" data-testid="chat-loading"><SkeletonList :rows="4" /></div>
        <p v-else class="pa-4 text-medium-emphasis">{{ t('chat.select') }}</p>
      </section>
    </v-card>
    <v-navigation-drawer
      v-if="smAndDown"
      v-model="threadsOpen"
      temporary
      location="left"
      color="surface"
      width="320"
      data-testid="thread-drawer"
    >
      <ChatThreadList
        v-model:search="search"
        v-model:archived="showArchived"
        :conversations="conversations"
        :selected-id="selectedId"
        :busy="creating"
        :bots="bots"
        :active-bot="openBotId"
        @bot="openBot"
        @select="selectConversation"
        @create="createConversation"
        @rename="rename"
        @pin="pin"
        @archive="archive"
      />
    </v-navigation-drawer>
    <ConfirmDialog
      v-model="restartingBot"
      :title="t('chat.bot.restartTitle')"
      :text="t('chat.bot.restartText')"
      :confirm-label="t('chat.bot.restart')"
      @confirm="restartingBot = false; selected?.bot && openBot(selected.bot.projectId, true)"
    />
    <v-dialog :model-value="!!renaming" max-width="420" @update:model-value="v => !v && (renaming = null)">
      <v-card :title="t('chat.list.renameTitle')">
        <v-card-text>
          <v-text-field
            v-model="renameText"
            :label="t('chat.list.name')"
            maxlength="120"
            counter
            autofocus
            data-testid="rename-input"
            @keydown.enter="saveRename"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="renaming = null">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :disabled="!renameText.trim()" data-testid="rename-save" @click="saveRename">{{ t('common.save') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.chat-agent-row { display: flex; justify-content: flex-end; padding: 0 8px; }
/* The page fills the space between the top bar and the bottom navigation, so the composer always stays in view. */
.chat-page {
  display: flex; flex-direction: column; gap: 8px;
  height: calc(100dvh - var(--v-layout-top, 56px) - var(--v-layout-bottom, 0px) - 48px); min-height: 360px;
}
@media (max-width: 1023px) {
  .chat-page { height: calc(100dvh - var(--v-layout-top, 56px) - var(--v-layout-bottom, 0px) - 40px); }
}
.chat-title { margin: 0; }
.chat-card { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
.thread-col { flex: 0 0 300px; overflow-y: auto; border-right: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.pane-col { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.pane-banner { flex: none; }
.pane-head { display: flex; align-items: center; gap: 8px; min-height: 48px; padding: 4px 12px 4px 4px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.pane-head__title { margin: 0; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pane-head--wide { padding-left: 16px; }
.pane-head__focus { flex: 0 1 auto; min-width: 0; max-width: 45%; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
</style>
