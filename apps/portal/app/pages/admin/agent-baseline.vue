<script setup lang="ts">
/**
 * 1.83.0: ชุดตั้งค่าเอเจนต์ (Claude box), the organisation's agent baseline (docs/design/runner-agent-baseline.md):
 * the instructions, shared memory, skills, agents, plugins and Yoda's own hooks every runner's Claude agent gets, and
 * the import from a runner's machine. Admins only; a project's own part is on the project's page.
 */
const { t } = useI18n()
const { me } = useMe()
const tab = ref<'baseline' | 'import'>('baseline')
const scopeKey = ref(0)
</script>

<template>
  <div data-testid="admin-agent-baseline">
    <PageHeader :title="t('baseline.title')">
      <template #tabs>
        <v-tabs v-model="tab" density="compact" color="primary">
          <v-tab value="baseline" data-testid="baseline-tab-org-scope">{{ t('baseline.tabs.orgScope') }}</v-tab>
          <v-tab value="import" data-testid="baseline-tab-import">{{ t('baseline.tabs.import') }}</v-tab>
        </v-tabs>
      </template>
    </PageHeader>
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('baseline.intro') }}</p>
    <v-window v-model="tab" :touch="false">
      <v-window-item value="baseline">
        <BaselineScope :key="scopeKey" :project-id="null" :can-edit="!!me?.isAdmin" :is-admin="!!me?.isAdmin" />
      </v-window-item>
      <v-window-item value="import">
        <BaselineImport @imported="scopeKey++" />
      </v-window-item>
    </v-window>
  </div>
</template>
