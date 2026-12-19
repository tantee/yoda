/**
 * Tables whose triggers refuse TRUNCATE (hr_audit and the append-only HR tables of migrations 0087 to 0090,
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
  // phase 5 (0090)
  'assessment_applications',
  'assessment_decisions',
  'exam_groups',
  'exam_configs',
  'exam_components',
  'exam_scores',
  'result_publications',
  'assessment_results',
  'certification_revocations',
  'hr_rollovers',
  'mandatory_sittings',
  // server operations audit (0110, 1.101.0)
  'infra_ops_audit',
  // server operations phase 2 (0111, 1.104.0)
  'server_plan_approvals',
  'server_run_steps',
] as const
