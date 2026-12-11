<script setup lang="ts">
import type { Certification, LegacyResult } from '@yoda/shared'
import { CERT_STATUS_COLOR } from '~/utils/planning'

/**
 * A person's certifications (newest first) and imported exam history (phase 3, §2.1). The status is derived from the
 * facts and the policy, never typed in. HR admins verify an unverified one (`verify` emitted); facts never change.
 */
defineProps<{ certifications: Certification[]; legacyResults: LegacyResult[]; canVerify?: boolean; busyId?: string | null }>()
const emit = defineEmits<{ verify: [cert: Certification] }>()
const { t } = useI18n()
const { date } = useDateFormat()
</script>

<template>
  <div>
    <v-table density="compact" data-testid="cert-table">
      <thead>
        <tr>
          <th>{{ t('staff.plan.track') }}</th>
          <th class="text-right">{{ t('staff.cert.level') }}</th>
          <th>{{ t('staff.cert.effectiveFrom') }}</th>
          <th>{{ t('staff.cert.expires') }}</th>
          <th>{{ t('staff.cert.basis.title') }}</th>
          <th>{{ t('staff.cert.statusTitle') }}</th>
          <th v-if="canVerify"><span class="d-sr-only">{{ t('people.actions') }}</span></th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="!certifications.length"><td :colspan="canVerify ? 7 : 6" class="text-medium-emphasis">{{ t('staff.cert.none') }}</td></tr>
        <tr v-for="c in certifications" :key="c.id" data-testid="cert-row">
          <td>{{ c.trackCode }} {{ c.trackName }}</td>
          <td class="text-right">{{ c.level }}</td>
          <td class="text-no-wrap">{{ date(c.effectiveFrom) }}</td>
          <td class="text-no-wrap">{{ c.expiresOn ? date(c.expiresOn) : t('staff.cert.noExpiry') }}</td>
          <td>{{ t(`staff.cert.basis.${c.basis}`) }}<template v-if="c.conditional"> · {{ t('staff.cert.conditional') }}</template></td>
          <td>
            <v-chip :color="CERT_STATUS_COLOR[c.status]" size="x-small" variant="tonal">{{ t(`staff.cert.status.${c.status}`) }}</v-chip>
            <v-chip v-if="c.selfVerified" size="x-small" color="warning" variant="tonal" class="ms-1" data-testid="cert-self-verified">{{ t('staff.cert.selfVerified') }}</v-chip>
          </td>
          <td v-if="canVerify" class="text-right">
            <v-btn v-if="!c.verified || c.status === 'needs_reverification'" size="small" variant="text" color="primary" :loading="busyId === c.id" data-testid="cert-verify" @click="emit('verify', c)">{{ t(c.verified ? 'staff.cert.reverify' : 'staff.cert.verify') }}</v-btn>
          </td>
        </tr>
      </tbody>
    </v-table>
    <template v-if="legacyResults.length">
      <div class="text-subtitle-2 mt-4 mb-1 px-4">{{ t('staff.cert.legacy') }}</div>
      <v-table density="compact" data-testid="legacy-table">
        <thead>
          <tr>
            <th>{{ t('staff.cert.examDate') }}</th>
            <th>{{ t('staff.plan.track') }}</th>
            <th class="text-right">{{ t('staff.cert.requested') }}</th>
            <th class="text-right">{{ t('staff.cert.result') }}</th>
            <th class="text-right">{{ t('staff.cert.score') }}</th>
            <th>{{ t('staff.cert.document') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="l in legacyResults" :key="l.id">
            <td class="text-no-wrap">{{ l.examDate ? date(l.examDate) : '–' }}</td>
            <td>{{ l.trackCode ?? '–' }}</td>
            <td class="text-right">{{ l.requestedLevel ?? '–' }}</td>
            <td class="text-right">{{ l.resultLevel ?? '–' }}<template v-if="l.conditional"> *</template></td>
            <td class="text-right">{{ l.score ?? '–' }}</td>
            <td>{{ l.documentStatus || '–' }}</td>
          </tr>
        </tbody>
      </v-table>
    </template>
  </div>
</template>
