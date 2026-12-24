/**
 * A required text field for the "still needed" list (MissingFields.vue): nothing once `value` has `min` characters,
 * else its label, with the least number of characters when more than one is needed.
 */
export function missingText(t: (key: string, named: Record<string, unknown>) => string, label: string, value: string, min = 1): string[] {
  if (value.trim().length >= min) return []
  return [min > 1 ? t('common.missingMin', { label, n: min }) : label]
}
