/**
 * Tables whose triggers refuse TRUNCATE (hr_audit and the append-only HR tables of migrations 0087 to 0089,
 * security review L8). Only something that wipes a whole database on purpose (the test helpers, `seed-demo --reset`)
 * disables their triggers, as the owner and for one transaction.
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
  // phase 3 (0088)
  'expectations',
  'legacy_results',
  'certifications',
  'certification_reverifications',
  // phase 4 (0089)
  'portfolios',
  'evidence_items',
  'evidence_files',
  'evidence_analyses',
] as const
