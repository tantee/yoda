/**
 * Tables whose triggers refuse TRUNCATE (hr_audit and the append-only HR tables of migration 0087, security review
 * L8). Only something that wipes a whole database on purpose (the test helpers, `seed-demo --reset`) disables their
 * triggers, as the owner and for one transaction.
 */
export const NO_TRUNCATE = [
  'hr_audit',
  'skill_revisions',
  'skill_decisions',
  'hr_cycle_phases',
  'skill_releases',
  'cert_policies',
  'rubric_versions',
  'track_requirements',
  'rubric_criteria',
  'rubric_thresholds',
] as const
