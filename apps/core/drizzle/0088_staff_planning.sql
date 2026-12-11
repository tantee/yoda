CREATE TABLE "certification_reverifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"certification_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"verified_by" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certification_reverifications_four_eyes_check" CHECK ("certification_reverifications"."verified_by" <> "certification_reverifications"."person_id")
);
--> statement-breakpoint
CREATE TABLE "certifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"level" integer NOT NULL,
	"effective_from" date NOT NULL,
	"expires_on" date,
	"basis" text NOT NULL,
	"conditional" boolean DEFAULT false NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"self_verified" boolean DEFAULT false NOT NULL,
	"policy_id" uuid,
	"publication_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"source_ref" text,
	"import_run_id" uuid,
	"created_by" uuid NOT NULL,
	"subject_person_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certifications_source_ref_unique" UNIQUE("source_ref"),
	CONSTRAINT "certifications_level_check" CHECK ("certifications"."level" between 1 and 4),
	CONSTRAINT "certifications_basis_check" CHECK ("certifications"."basis" in ('exam', 'maintained', 'import')),
	CONSTRAINT "certifications_dates_check" CHECK ("certifications"."expires_on" is null or "certifications"."expires_on" >= "certifications"."effective_from")
);
--> statement-breakpoint
CREATE TABLE "expectations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"track_id" uuid NOT NULL,
	"expected_level" integer NOT NULL,
	"current_level" integer,
	"basis" text DEFAULT 'unknown' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"set_by" uuid,
	"set_by_role" text NOT NULL,
	"source_ref" text,
	"import_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expectations_source_ref_unique" UNIQUE("source_ref"),
	CONSTRAINT "expectations_level_check" CHECK ("expectations"."expected_level" between 1 and 4 and ("expectations"."current_level" is null or "expectations"."current_level" between 0 and 4)),
	CONSTRAINT "expectations_basis_check" CHECK ("expectations"."basis" in ('certified', 'unknown')),
	CONSTRAINT "expectations_role_check" CHECK ("expectations"."set_by_role" in ('supervisor', 'hr_admin', 'import'))
);
--> statement-breakpoint
CREATE TABLE "hr_import_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"bundle_hash" text NOT NULL,
	"counts" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"command_id" uuid,
	CONSTRAINT "hr_import_runs_command_id_unique" UNIQUE("command_id")
);
--> statement-breakpoint
CREATE TABLE "idps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"expectation_id" uuid NOT NULL,
	"expectation_seq" integer NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"ai_text" text DEFAULT '' NOT NULL,
	"ai_seq" integer,
	"ai_receipt_id" uuid,
	"human_text" text DEFAULT '' NOT NULL,
	"human_seq" integer,
	"edited_by" uuid,
	"edited_at" timestamp with time zone,
	"staff_comment" text DEFAULT '' NOT NULL,
	"staff_comment_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"source_ref" text,
	"import_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idps_source_ref_unique" UNIQUE("source_ref"),
	CONSTRAINT "idps_state_check" CHECK ("idps"."state" in ('pending', 'drafting', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "legacy_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid,
	"requested_level" integer,
	"result_level" integer,
	"score" numeric(7, 2),
	"exam_date" date,
	"document_status" text DEFAULT '' NOT NULL,
	"conditional" boolean DEFAULT false NOT NULL,
	"source_ref" text NOT NULL,
	"import_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_results_source_ref_unique" UNIQUE("source_ref")
);
--> statement-breakpoint
CREATE TABLE "personal_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"target_level" integer NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_goals_level_check" CHECK ("personal_goals"."target_level" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "team_plan_skills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"track_id" uuid,
	"competency_id" uuid,
	"skill_id" uuid NOT NULL,
	"revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_plan_skills_slot_check" CHECK (("team_plan_skills"."track_id" is null) = ("team_plan_skills"."competency_id" is null))
);
--> statement-breakpoint
CREATE TABLE "team_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"supervisor_id" uuid NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"submitted_at" timestamp with time zone,
	"submitted_by" uuid,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"self_approved" boolean DEFAULT false NOT NULL,
	"snapshot" jsonb,
	"reopened_staff_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source_ref" text,
	"import_run_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_plans_source_ref_unique" UNIQUE("source_ref"),
	CONSTRAINT "team_plans_state_check" CHECK ("team_plans"."state" in ('draft', 'submitted', 'approved'))
);
--> statement-breakpoint
ALTER TABLE "hr_audit" DROP CONSTRAINT "hr_audit_action_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_plan_min_skills" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "certification_reverifications" ADD CONSTRAINT "certification_reverifications_certification_id_certifications_id_fk" FOREIGN KEY ("certification_id") REFERENCES "public"."certifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certification_reverifications" ADD CONSTRAINT "certification_reverifications_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certification_reverifications" ADD CONSTRAINT "certification_reverifications_verified_by_people_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_verified_by_people_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_policy_id_cert_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."cert_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_import_run_id_hr_import_runs_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."hr_import_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "certifications" ADD CONSTRAINT "certifications_subject_person_id_people_id_fk" FOREIGN KEY ("subject_person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expectations" ADD CONSTRAINT "expectations_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expectations" ADD CONSTRAINT "expectations_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expectations" ADD CONSTRAINT "expectations_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expectations" ADD CONSTRAINT "expectations_set_by_people_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expectations" ADD CONSTRAINT "expectations_import_run_id_hr_import_runs_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."hr_import_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_import_runs" ADD CONSTRAINT "hr_import_runs_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_expectation_id_expectations_id_fk" FOREIGN KEY ("expectation_id") REFERENCES "public"."expectations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_ai_receipt_id_hr_audit_id_fk" FOREIGN KEY ("ai_receipt_id") REFERENCES "public"."hr_audit"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_edited_by_people_id_fk" FOREIGN KEY ("edited_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idps" ADD CONSTRAINT "idps_import_run_id_hr_import_runs_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."hr_import_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_results" ADD CONSTRAINT "legacy_results_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_results" ADD CONSTRAINT "legacy_results_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_results" ADD CONSTRAINT "legacy_results_import_run_id_hr_import_runs_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."hr_import_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_goals" ADD CONSTRAINT "personal_goals_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_goals" ADD CONSTRAINT "personal_goals_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_goals" ADD CONSTRAINT "personal_goals_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plan_skills" ADD CONSTRAINT "team_plan_skills_plan_id_team_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."team_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plan_skills" ADD CONSTRAINT "team_plan_skills_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plan_skills" ADD CONSTRAINT "team_plan_skills_competency_id_competencies_id_fk" FOREIGN KEY ("competency_id") REFERENCES "public"."competencies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plan_skills" ADD CONSTRAINT "team_plan_skills_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plan_skills" ADD CONSTRAINT "team_plan_skills_revision_id_skill_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."skill_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_supervisor_id_staff_profiles_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_submitted_by_people_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_approved_by_people_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_import_run_id_hr_import_runs_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."hr_import_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_plans" ADD CONSTRAINT "team_plans_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "certification_reverifications_cert_person_idx" ON "certification_reverifications" USING btree ("certification_id","person_id");--> statement-breakpoint
CREATE INDEX "certifications_staff_idx" ON "certifications" USING btree ("staff_id","effective_from");--> statement-breakpoint
CREATE UNIQUE INDEX "expectations_seq_idx" ON "expectations" USING btree ("cycle_id","staff_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "idps_unique_idx" ON "idps" USING btree ("cycle_id","staff_id");--> statement-breakpoint
CREATE INDEX "legacy_results_staff_idx" ON "legacy_results" USING btree ("staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_goals_unique_idx" ON "personal_goals" USING btree ("cycle_id","staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "team_plan_skills_basket_idx" ON "team_plan_skills" USING btree ("plan_id","skill_id") WHERE "team_plan_skills"."track_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "team_plan_skills_choice_idx" ON "team_plan_skills" USING btree ("plan_id","track_id","competency_id","skill_id") WHERE "team_plan_skills"."track_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "team_plans_cycle_supervisor_idx" ON "team_plans" USING btree ("cycle_id","supervisor_id");--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_action_check" CHECK ("hr_audit"."action" in ('view', 'view_list', 'export', 'create', 'update', 'link', 'unlink', 'line_add', 'line_end', 'line_revoke', 'link_hold', 'link_reject', 'grant', 'revoke', 'unit_create', 'unit_update', 'import', 'module', 'catalogue_create', 'catalogue_update', 'catalogue_import', 'rubric_approve', 'rubric_retire', 'policy_create', 'skill_create', 'skill_revise', 'skill_approve', 'skill_obsolete', 'skill_cancel', 'skill_merge', 'skill_reopen', 'skill_ai', 'cycle_create', 'cycle_update', 'timeline_publish', 'release_freeze', 'ai_settings', 'plan_update', 'plan_submit', 'plan_approve', 'plan_return', 'plan_reset', 'plan_reopen', 'expectation_set', 'goal_set', 'idp_update', 'idp_comment', 'idp_ai', 'cert_create', 'cert_verify', 'cert_reverify', 'cutover_import'));--> statement-breakpoint
CREATE TRIGGER expectations_append_only BEFORE UPDATE OR DELETE ON "expectations"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER legacy_results_append_only BEFORE UPDATE OR DELETE ON "legacy_results"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER expectations_no_truncate BEFORE TRUNCATE ON "expectations"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER legacy_results_no_truncate BEFORE TRUNCATE ON "legacy_results"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE FUNCTION certifications_facts_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'certifications are append-only';
  END IF;
  IF (NEW.staff_id, NEW.track_id, NEW.level, NEW.effective_from, NEW.expires_on, NEW.basis, NEW.conditional, NEW.policy_id, NEW.source_ref, NEW.created_by, NEW.subject_person_id, NEW.created_at)
     IS DISTINCT FROM (OLD.staff_id, OLD.track_id, OLD.level, OLD.effective_from, OLD.expires_on, OLD.basis, OLD.conditional, OLD.policy_id, OLD.source_ref, OLD.created_by, OLD.subject_person_id, OLD.created_at)
     OR (OLD.verified AND (NEW.verified, NEW.verified_by, NEW.verified_at, NEW.self_verified) IS DISTINCT FROM (OLD.verified, OLD.verified_by, OLD.verified_at, OLD.self_verified))
     OR (NOT NEW.verified AND (NEW.verified_by IS NOT NULL OR NEW.self_verified)) THEN
    RAISE EXCEPTION 'certifications are append-only: only verifying is allowed';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER certifications_facts_locked BEFORE UPDATE OR DELETE ON "certifications"
FOR EACH ROW EXECUTE FUNCTION certifications_facts_locked();--> statement-breakpoint
CREATE TRIGGER certifications_no_truncate BEFORE TRUNCATE ON "certifications"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER certification_reverifications_append_only BEFORE UPDATE OR DELETE ON "certification_reverifications"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER certification_reverifications_no_truncate BEFORE TRUNCATE ON "certification_reverifications"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();
