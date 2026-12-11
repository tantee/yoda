<script setup lang="ts">
import type { SkillReleaseDetail } from '@yoda/shared'
import { RELEASE_CHANGE_COLOR } from '~/utils/competency'

/** ชุดทักษะของรอบ: a cycle's frozen skill set and what changed since the previous one (New / Updated / Obsolete). */
const props = defineProps<{ release: SkillReleaseDetail }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const showUnchanged = ref(false)
const rows = computed(() => (showUnchanged.value ? props.release.items : props.release.items.filter(i => i.change !== 'unchanged')))
</script>

<template>
  <div data-testid="release-view">
    <div class="text-body-2 text-medium-emphasis mb-2">
      {{ t('staff.release.frozen', { date: dateTime(release.frozenAt), name: release.frozenBy ?? '–' }) }}
      <template v-if="release.previous"> · {{ t('staff.release.against', { cycle: release.previous.cycleLabel }) }}</template>
    </div>
    <div class="d-flex flex-wrap ga-2 align-center mb-3" data-testid="release-counts">
      <v-chip size="small" variant="tonal" color="success">{{ t('staff.release.change.new') }} {{ release.counts.new }}</v-chip>
      <v-chip size="small" variant="tonal" color="info">{{ t('staff.release.change.updated') }} {{ release.counts.updated }}</v-chip>
      <v-chip size="small" variant="tonal">{{ t('staff.release.obsolete') }} {{ release.counts.obsolete }}</v-chip>
      <span class="text-caption text-medium-emphasis">{{ t('staff.release.total', { n: release.count }) }}</span>
      <v-spacer />
      <v-switch v-if="release.counts.unchanged" v-model="showUnchanged" :label="t('staff.release.showUnchanged', { n: release.counts.unchanged })" density="compact" hide-details color="primary" />
    </div>
    <v-table density="compact">
      <thead><tr><th>{{ t('staff.skills.field.title') }}</th><th>{{ t('staff.release.changeCol') }}</th><th>{{ t('staff.release.seq') }}</th></tr></thead>
      <tbody>
        <tr v-for="i in rows" :key="i.skillId" data-testid="release-item">
          <td>{{ i.title }} <span class="text-caption text-medium-emphasis">{{ i.code }}</span></td>
          <td><v-chip size="x-small" variant="tonal" :color="RELEASE_CHANGE_COLOR[i.change]">{{ t(`staff.release.change.${i.change}`) }}</v-chip></td>
          <td>{{ i.previousSeq !== null && i.previousSeq !== i.seq ? `${i.previousSeq} → ${i.seq}` : i.seq }}</td>
        </tr>
        <tr v-for="o in release.obsolete" :key="o.skillId" class="text-medium-emphasis" data-testid="release-obsolete">
          <td>{{ o.title }} <span class="text-caption">{{ o.code }}</span></td>
          <td><v-chip size="x-small" variant="tonal">{{ t('staff.release.obsolete') }}</v-chip><span v-if="o.mergedInto" class="text-caption ml-1">{{ t('staff.release.mergedInto', { code: o.mergedInto }) }}</span></td>
          <td>{{ o.previousSeq }} → –</td>
        </tr>
        <tr v-if="!rows.length && !release.obsolete.length"><td colspan="3" class="text-center text-medium-emphasis py-4">{{ t('staff.release.noChanges') }}</td></tr>
      </tbody>
    </v-table>
  </div>
</template>
