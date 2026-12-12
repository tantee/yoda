CREATE TABLE "assessment_applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"portfolio_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"target_level" integer NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'submitted' NOT NULL,
	"snapshot" jsonb NOT NULL,
	"snapshot_hash" text NOT NULL,
	"auto_submitted" boolean DEFAULT false NOT NULL,
	"submitted_by" uuid,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"subject_person_id" uuid,
	"exam_group_id" uuid,
	"exam_session_id" uuid,
	"exam_config_id" uuid,
	"exam_finalized_at" timestamp with time zone,
	"exam_absent" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_applications_kind_check" CHECK ("assessment_applications"."kind" in ('maintain', 'upgrade', 'track_change', 'mandatory')),
	CONSTRAINT "assessment_applications_state_check" CHECK ("assessment_applications"."state" in ('submitted', 'returned', 'supervisor_approved', 'document_passed', 'document_failed', 'exam', 'published', 'withdrawn')),
	CONSTRAINT "assessment_applications_level_check" CHECK ("assessment_applications"."target_level" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "assessment_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"decision" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"detail" jsonb,
	"actor_id" uuid,
	"actor_name" text,
	"actor_role" text NOT NULL,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_decisions_command_id_unique" UNIQUE("command_id"),
	CONSTRAINT "assessment_decisions_stage_check" CHECK ("assessment_decisions"."stage" in ('submit', 'supervisor', 'committee', 'manual_score', 'exam', 'publication')),
	CONSTRAINT "assessment_decisions_role_check" CHECK ("assessment_decisions"."actor_role" in ('self', 'supervisor', 'committee', 'hr_admin', 'system'))
);
--> statement-breakpoint
CREATE TABLE "assessment_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publication_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"target_level" integer NOT NULL,
	"kind" text NOT NULL,
	"outcome" text NOT NULL,
	"level_awarded" integer,
	"exam_total" text,
	"exam_total_shown" text,
	"detail" jsonb NOT NULL,
	"certification_id" uuid,
	"supersedes_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_results_outcome_check" CHECK ("assessment_results"."outcome" in ('passed', 'maintained', 'failed', 'document_failed', 'absent')),
	CONSTRAINT "assessment_results_level_check" CHECK ("assessment_results"."level_awarded" is null or "assessment_results"."level_awarded" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "certification_revocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"certification_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"revoked_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certification_revocations_certification_id_unique" UNIQUE("certification_id")
);
--> statement-breakpoint
CREATE TABLE "exam_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"config_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"name" text NOT NULL,
	"max_score" numeric(9, 2) NOT NULL,
	"weight" numeric(6, 2) NOT NULL,
	"min_percent" numeric(5, 2),
	CONSTRAINT "exam_components_values_check" CHECK ("exam_components"."max_score" > 0 and "exam_components"."weight" > 0 and "exam_components"."weight" <= 100 and ("exam_components"."min_percent" is null or "exam_components"."min_percent" between 0 and 100))
);
--> statement-breakpoint
CREATE TABLE "exam_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"pass_rules" jsonb NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"published_by" uuid
);
--> statement-breakpoint
CREATE TABLE "exam_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"track_group" text NOT NULL,
	"mode" text NOT NULL,
	"title" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exam_groups_mode_check" CHECK ("exam_groups"."mode" in ('computer', 'oral', 'pitching'))
);
--> statement-breakpoint
CREATE TABLE "exam_scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"component_id" uuid NOT NULL,
	"score" numeric(9, 2) NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"entered_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exam_scores_state_check" CHECK ("exam_scores"."state" in ('draft', 'final')),
	CONSTRAINT "exam_scores_score_check" CHECK ("exam_scores"."score" >= 0)
);
--> statement-breakpoint
CREATE TABLE "exam_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"place" text DEFAULT '' NOT NULL,
	"agenda_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exam_sessions_dates_check" CHECK ("exam_sessions"."ends_at" > "exam_sessions"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "hr_rollovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_cycle_id" uuid NOT NULL,
	"to_cycle_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"rows" jsonb NOT NULL,
	"reason" text NOT NULL,
	"run_by" uuid NOT NULL,
	"run_by_name" text,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_rollovers_from_cycle_id_unique" UNIQUE("from_cycle_id"),
	CONSTRAINT "hr_rollovers_command_id_unique" UNIQUE("command_id")
);
--> statement-breakpoint
CREATE TABLE "mandatory_sittings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid,
	"level" integer,
	"rollover_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"agenda_id" uuid NOT NULL,
	"meeting_title" text NOT NULL,
	"meeting_at" timestamp with time zone NOT NULL,
	"published_by" uuid NOT NULL,
	"published_by_name" text,
	"reason" text DEFAULT '' NOT NULL,
	"corrects_id" uuid,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_publications_command_id_unique" UNIQUE("command_id"),
	CONSTRAINT "result_publications_correction_reason_check" CHECK ("result_publications"."corrects_id" is null or length(btrim("result_publications"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "certifications" DROP CONSTRAINT "certifications_basis_check";--> statement-breakpoint
ALTER TABLE "hr_audit" DROP CONSTRAINT "hr_audit_action_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
DROP INDEX "hr_grants_one_active_idx";--> statement-breakpoint
ALTER TABLE "certifications" ADD COLUMN "rollover_id" uuid;--> statement-breakpoint
ALTER TABLE "portfolios" ADD COLUMN "reopened_until" date;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_portfolio_id_portfolios_id_fk" FOREIGN KEY ("portfolio_id") REFERENCES "public"."portfolios"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_submitted_by_people_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_subject_person_id_people_id_fk" FOREIGN KEY ("subject_person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_exam_group_id_exam_groups_id_fk" FOREIGN KEY ("exam_group_id") REFERENCES "public"."exam_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_exam_session_id_exam_sessions_id_fk" FOREIGN KEY ("exam_session_id") REFERENCES "public"."exam_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_applications" ADD CONSTRAINT "assessment_applications_exam_config_id_exam_configs_id_fk" FOREIGN KEY ("exam_config_id") REFERENCES "public"."exam_configs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_decisions" ADD CONSTRAINT "assessment_decisions_application_id_assessment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."assessment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_decisions" ADD CONSTRAINT "assessment_decisions_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_publication_id_result_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."result_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_application_id_assessment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."assessment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_certification_id_certifications_id_fk" FOREIGN KEY ("certification_id") REFERENCES "public"."certifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_supersedes_id_assessment_results_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."assessment_results"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certification_revocations" ADD CONSTRAINT "certification_revocations_certification_id_certifications_id_fk" FOREIGN KEY ("certification_id") REFERENCES "public"."certifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certification_revocations" ADD CONSTRAINT "certification_revocations_publication_id_result_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."result_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certification_revocations" ADD CONSTRAINT "certification_revocations_revoked_by_people_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_components" ADD CONSTRAINT "exam_components_config_id_exam_configs_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."exam_configs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_configs" ADD CONSTRAINT "exam_configs_group_id_exam_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."exam_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_configs" ADD CONSTRAINT "exam_configs_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_configs" ADD CONSTRAINT "exam_configs_published_by_people_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_groups" ADD CONSTRAINT "exam_groups_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_groups" ADD CONSTRAINT "exam_groups_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_scores" ADD CONSTRAINT "exam_scores_application_id_assessment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."assessment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_scores" ADD CONSTRAINT "exam_scores_component_id_exam_components_id_fk" FOREIGN KEY ("component_id") REFERENCES "public"."exam_components"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_scores" ADD CONSTRAINT "exam_scores_entered_by_people_id_fk" FOREIGN KEY ("entered_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_sessions" ADD CONSTRAINT "exam_sessions_group_id_exam_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."exam_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_sessions" ADD CONSTRAINT "exam_sessions_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_rollovers" ADD CONSTRAINT "hr_rollovers_from_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("from_cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_rollovers" ADD CONSTRAINT "hr_rollovers_to_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("to_cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_rollovers" ADD CONSTRAINT "hr_rollovers_run_by_people_id_fk" FOREIGN KEY ("run_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandatory_sittings" ADD CONSTRAINT "mandatory_sittings_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandatory_sittings" ADD CONSTRAINT "mandatory_sittings_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandatory_sittings" ADD CONSTRAINT "mandatory_sittings_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mandatory_sittings" ADD CONSTRAINT "mandatory_sittings_rollover_id_hr_rollovers_id_fk" FOREIGN KEY ("rollover_id") REFERENCES "public"."hr_rollovers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_publications" ADD CONSTRAINT "result_publications_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_publications" ADD CONSTRAINT "result_publications_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_publications" ADD CONSTRAINT "result_publications_published_by_people_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_publications" ADD CONSTRAINT "result_publications_corrects_id_result_publications_id_fk" FOREIGN KEY ("corrects_id") REFERENCES "public"."result_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_applications_one_idx" ON "assessment_applications" USING btree ("staff_id","cycle_id") WHERE "assessment_applications"."state" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "assessment_applications_cycle_idx" ON "assessment_applications" USING btree ("cycle_id","state");--> statement-breakpoint
CREATE INDEX "assessment_decisions_application_idx" ON "assessment_decisions" USING btree ("application_id","created_at");--> statement-breakpoint
CREATE INDEX "assessment_results_application_idx" ON "assessment_results" USING btree ("application_id","created_at");--> statement-breakpoint
CREATE INDEX "assessment_results_staff_idx" ON "assessment_results" USING btree ("staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_results_publication_application_idx" ON "assessment_results" USING btree ("publication_id","application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "exam_components_ordinal_idx" ON "exam_components" USING btree ("config_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "exam_configs_version_idx" ON "exam_configs" USING btree ("group_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "exam_configs_one_draft_idx" ON "exam_configs" USING btree ("group_id") WHERE "exam_configs"."published_at" is null;--> statement-breakpoint
CREATE INDEX "exam_groups_cycle_idx" ON "exam_groups" USING btree ("cycle_id");--> statement-breakpoint
CREATE UNIQUE INDEX "exam_scores_unique_idx" ON "exam_scores" USING btree ("application_id","component_id");--> statement-breakpoint
CREATE INDEX "exam_sessions_group_idx" ON "exam_sessions" USING btree ("group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mandatory_sittings_unique_idx" ON "mandatory_sittings" USING btree ("cycle_id","staff_id");--> statement-breakpoint
CREATE INDEX "result_publications_cycle_idx" ON "result_publications" USING btree ("cycle_id");--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_publication_id_result_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."result_publications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_rollover_id_hr_rollovers_id_fk" FOREIGN KEY ("rollover_id") REFERENCES "public"."hr_rollovers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_grants_one_active_idx" ON "hr_grants" USING btree ("person_id","grant",coalesce("scope", '')) WHERE "hr_grants"."revoked_at" is null;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_basis_check" CHECK ("certifications"."basis" in ('exam', 'maintained', 'import', 'step_down'));--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_action_check" CHECK ("hr_audit"."action" in ('view', 'view_list', 'export', 'create', 'update', 'link', 'unlink', 'line_add', 'line_end', 'line_revoke', 'link_hold', 'link_reject', 'grant', 'revoke', 'unit_create', 'unit_update', 'import', 'module', 'catalogue_create', 'catalogue_update', 'catalogue_import', 'rubric_approve', 'rubric_retire', 'policy_create', 'skill_create', 'skill_revise', 'skill_approve', 'skill_obsolete', 'skill_cancel', 'skill_merge', 'skill_reopen', 'skill_ai', 'cycle_create', 'cycle_update', 'timeline_publish', 'release_freeze', 'ai_settings', 'plan_update', 'plan_submit', 'plan_approve', 'plan_return', 'plan_reset', 'plan_reopen', 'expectation_set', 'goal_set', 'idp_update', 'idp_comment', 'idp_ai', 'cert_create', 'cert_verify', 'cert_reverify', 'cutover_import', 'portfolio_open', 'portfolio_update', 'evidence_add', 'evidence_update', 'evidence_remove', 'evidence_link', 'evidence_unlink', 'evidence_ai', 'evidence_purge', 'evidence_purge_notice', 'evidence_refused', 'application_submit', 'application_withdraw', 'application_review', 'application_score', 'exam_group', 'exam_config', 'exam_session', 'exam_assign', 'exam_score', 'exam_finalize', 'result_publish', 'result_correct', 'rollover'));--> statement-breakpoint
-- Safe on existing data (L6): only committee grants carry a scope; before 1.77.0 no route granted "committee", so a
-- committee row can only come from hand-written SQL, and it has no track group: stop with a clear message rather than
-- guess one. The constraint is added NOT VALID, checked, then validated.
UPDATE "hr_grants" SET "scope" = NULL WHERE "grant" <> 'committee' AND "scope" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "hr_grants" ADD CONSTRAINT "hr_grants_scope_check" CHECK (("hr_grants"."grant" = 'committee') = ("hr_grants"."scope" is not null)) NOT VALID;--> statement-breakpoint
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM "hr_grants" WHERE "grant" = 'committee' AND "scope" IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'yoda 1.77.0: % committee grant(s) in hr_grants have no track group. Committee grants are scoped by track group from 1.77.0. Before upgrading, give each a scope (UPDATE hr_grants SET scope = ''<track group code>'' WHERE id = ...) or remove the rows, then run the upgrade again (operations 8k).', n;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "hr_grants" VALIDATE CONSTRAINT "hr_grants_scope_check";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting', 'personal', 'hr_deadline', 'hr_review', 'hr_result'));--> statement-breakpoint
CREATE OR REPLACE FUNCTION certifications_facts_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'certifications are append-only';
  END IF;
  IF (NEW.staff_id, NEW.track_id, NEW.level, NEW.effective_from, NEW.expires_on, NEW.basis, NEW.conditional, NEW.policy_id, NEW.source_ref, NEW.created_by, NEW.subject_person_id, NEW.created_at, NEW.publication_id, NEW.rollover_id)
     IS DISTINCT FROM (OLD.staff_id, OLD.track_id, OLD.level, OLD.effective_from, OLD.expires_on, OLD.basis, OLD.conditional, OLD.policy_id, OLD.source_ref, OLD.created_by, OLD.subject_person_id, OLD.created_at, OLD.publication_id, OLD.rollover_id)
     OR (OLD.verified AND (NEW.verified, NEW.verified_by, NEW.verified_at, NEW.self_verified) IS DISTINCT FROM (OLD.verified, OLD.verified_by, OLD.verified_at, OLD.self_verified))
     OR (NOT NEW.verified AND (NEW.verified_by IS NOT NULL OR NEW.self_verified)) THEN
    RAISE EXCEPTION 'certifications are append-only: only verifying is allowed';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION assessment_applications_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'assessment applications are never deleted';
  END IF;
  IF (NEW.cycle_id, NEW.portfolio_id, NEW.staff_id, NEW.subject_person_id, NEW.created_at) IS DISTINCT FROM (OLD.cycle_id, OLD.portfolio_id, OLD.staff_id, OLD.subject_person_id, OLD.created_at) THEN
    RAISE EXCEPTION 'an assessment application keeps its cycle, portfolio and person';
  END IF;
  IF OLD.state = 'published' AND NEW.* IS DISTINCT FROM OLD.* THEN
    RAISE EXCEPTION 'a published application no longer changes: a correction is a new publication';
  END IF;
  IF (NEW.snapshot, NEW.snapshot_hash, NEW.track_id, NEW.target_level, NEW.kind) IS DISTINCT FROM (OLD.snapshot, OLD.snapshot_hash, OLD.track_id, OLD.target_level, OLD.kind)
     AND NOT (OLD.state = 'returned' AND NEW.state = 'submitted') THEN
    RAISE EXCEPTION 'the submitted snapshot changes only when a returned application is submitted again';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER assessment_applications_locked BEFORE UPDATE OR DELETE ON "assessment_applications"
FOR EACH ROW EXECUTE FUNCTION assessment_applications_locked();--> statement-breakpoint
CREATE FUNCTION exam_configs_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'a published exam configuration never changes: publish a new version';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER exam_configs_locked BEFORE UPDATE OR DELETE ON "exam_configs"
FOR EACH ROW EXECUTE FUNCTION exam_configs_locked();--> statement-breakpoint
CREATE FUNCTION exam_components_locked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cfg uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN cfg := NEW.config_id; ELSE cfg := OLD.config_id; END IF;
  IF EXISTS (SELECT 1 FROM exam_configs WHERE id = cfg AND published_at IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM exam_configs WHERE id = NEW.config_id AND published_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'the components of a published exam configuration never change';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER exam_components_locked BEFORE INSERT OR UPDATE OR DELETE ON "exam_components"
FOR EACH ROW EXECUTE FUNCTION exam_components_locked();--> statement-breakpoint
CREATE FUNCTION exam_scores_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'final' THEN
    RAISE EXCEPTION 'a final exam score never changes: a correction is a new publication';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER exam_scores_locked BEFORE UPDATE OR DELETE ON "exam_scores"
FOR EACH ROW EXECUTE FUNCTION exam_scores_locked();--> statement-breakpoint
CREATE TRIGGER assessment_decisions_append_only BEFORE UPDATE OR DELETE ON "assessment_decisions"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER result_publications_append_only BEFORE UPDATE OR DELETE ON "result_publications"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER assessment_results_append_only BEFORE UPDATE OR DELETE ON "assessment_results"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER certification_revocations_append_only BEFORE UPDATE OR DELETE ON "certification_revocations"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER hr_rollovers_append_only BEFORE UPDATE OR DELETE ON "hr_rollovers"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER mandatory_sittings_append_only BEFORE UPDATE OR DELETE ON "mandatory_sittings"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER exam_groups_no_delete BEFORE DELETE ON "exam_groups"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER assessment_applications_no_truncate BEFORE TRUNCATE ON "assessment_applications"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER assessment_decisions_no_truncate BEFORE TRUNCATE ON "assessment_decisions"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER exam_groups_no_truncate BEFORE TRUNCATE ON "exam_groups"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER exam_configs_no_truncate BEFORE TRUNCATE ON "exam_configs"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER exam_components_no_truncate BEFORE TRUNCATE ON "exam_components"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER exam_scores_no_truncate BEFORE TRUNCATE ON "exam_scores"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER result_publications_no_truncate BEFORE TRUNCATE ON "result_publications"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER assessment_results_no_truncate BEFORE TRUNCATE ON "assessment_results"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER certification_revocations_no_truncate BEFORE TRUNCATE ON "certification_revocations"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER hr_rollovers_no_truncate BEFORE TRUNCATE ON "hr_rollovers"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER mandatory_sittings_no_truncate BEFORE TRUNCATE ON "mandatory_sittings"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();
