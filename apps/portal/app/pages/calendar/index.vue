<script setup lang="ts">
/** ปฏิทิน (1.68.0, §4.2): my meetings and dates; booking a meeting from a day or the button. */
const { t } = useI18n()
</script>

<template>
  <div>
    <PageHeader :title="t('calendar.title')">
      <template #actions>
        <v-btn variant="outlined" prepend-icon="mdi-format-list-bulleted" to="/agendas" data-testid="cal-meetings">{{ t('calendar.meetingList') }}</v-btn>
      </template>
      <template #meta>
        <span>{{ t('calendar.subtitle') }}</span>
      </template>
    </PageHeader>
    <MeetingsCalendarView scope="me" />
  </div>
</template>
