CREATE TABLE "career_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name_th" text NOT NULL,
	"name_en" text DEFAULT '' NOT NULL,
	"group_code" text DEFAULT '' NOT NULL,
	"max_level" integer DEFAULT 4 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "career_tracks_code_unique" UNIQUE("code"),
	CONSTRAINT "career_tracks_max_level_check" CHECK ("career_tracks"."max_level" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "cert_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer NOT NULL,
	"label" text NOT NULL,
	"rules" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cert_policies_version_unique" UNIQUE("version")
);
--> statement-breakpoint
CREATE TABLE "competencies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"title_th" text NOT NULL,
	"title_en" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "competencies_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "hr_cycle_phases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"phase" text NOT NULL,
	"opens_on" date NOT NULL,
	"closes_on" date NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	CONSTRAINT "hr_cycle_phases_phase_check" CHECK ("hr_cycle_phases"."phase" in ('skill_revision', 'supervisor_planning', 'portfolio', 'submission', 'supervisor_review', 'committee_review', 'exam_registration', 'exam_sessions', 'results', 'certification_effective')),
	CONSTRAINT "hr_cycle_phases_dates_check" CHECK ("hr_cycle_phases"."closes_on" >= "hr_cycle_phases"."opens_on")
);
--> statement-breakpoint
CREATE TABLE "hr_cycles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"assessment_fy" integer NOT NULL,
	"certification_fy" integer NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"policy_id" uuid,
	"rubric_version_id" uuid,
	"timeline_revision" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_cycles_state_check" CHECK ("hr_cycles"."state" in ('draft', 'published', 'active', 'closed', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "rubric_criteria" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rubric_version_id" uuid NOT NULL,
	"competency_id" uuid NOT NULL,
	"variant" text DEFAULT '' NOT NULL,
	"level" integer NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"manual_review" boolean DEFAULT false NOT NULL,
	"rule" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "rubric_criteria_level_check" CHECK ("rubric_criteria"."level" between 1 and 4)
);
--> statement-breakpoint
CREATE TABLE "rubric_thresholds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rubric_version_id" uuid NOT NULL,
	"competency_id" uuid NOT NULL,
	"variant" text DEFAULT '' NOT NULL,
	"level" integer NOT NULL,
	"min_percent" numeric(5, 2) NOT NULL,
	"operator" text DEFAULT '>=' NOT NULL,
	CONSTRAINT "rubric_thresholds_level_check" CHECK ("rubric_thresholds"."level" between 1 and 4),
	CONSTRAINT "rubric_thresholds_percent_check" CHECK ("rubric_thresholds"."min_percent" between 0 and 100),
	CONSTRAINT "rubric_thresholds_operator_check" CHECK ("rubric_thresholds"."operator" in ('>', '>='))
);
--> statement-breakpoint
CREATE TABLE "rubric_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"source_hash" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rubric_versions_label_unique" UNIQUE("label"),
	CONSTRAINT "rubric_versions_state_check" CHECK ("rubric_versions"."state" in ('draft', 'approved', 'retired')),
	CONSTRAINT "rubric_versions_approved_check" CHECK ("rubric_versions"."state" = 'draft' or "rubric_versions"."approved_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "skill_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"skill_id" uuid NOT NULL,
	"revision_id" uuid,
	"decision" text NOT NULL,
	"merged_into_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"actor_id" uuid,
	"actor_role" text NOT NULL,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_decisions_command_id_unique" UNIQUE("command_id"),
	CONSTRAINT "skill_decisions_decision_check" CHECK ("skill_decisions"."decision" in ('approve', 'obsolete', 'cancel_draft', 'merge', 'reopen')),
	CONSTRAINT "skill_decisions_role_check" CHECK ("skill_decisions"."actor_role" in ('hr_admin', 'supervisor'))
);
--> statement-breakpoint
CREATE TABLE "skill_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"previous_id" uuid,
	"revision_ids" uuid[] NOT NULL,
	"hashes" jsonb NOT NULL,
	"frozen_by" uuid,
	"frozen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"command_id" uuid,
	CONSTRAINT "skill_releases_cycle_id_unique" UNIQUE("cycle_id"),
	CONSTRAINT "skill_releases_command_id_unique" UNIQUE("command_id")
);
--> statement-breakpoint
CREATE TABLE "skill_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"skill_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"fc_links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"levels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"origin" text DEFAULT 'human' NOT NULL,
	"ai_receipt_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"content_hash" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_revisions_kind_check" CHECK ("skill_revisions"."kind" in ('hard', 'soft')),
	CONSTRAINT "skill_revisions_origin_check" CHECK ("skill_revisions"."origin" in ('human', 'ai', 'import'))
);
--> statement-breakpoint
CREATE TABLE "skills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"current_revision_id" uuid,
	"draft_revision_id" uuid,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"merged_into_id" uuid,
	"search_text" text DEFAULT '' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skills_code_unique" UNIQUE("code"),
	CONSTRAINT "skills_state_check" CHECK ("skills"."state" in ('draft', 'approved', 'obsolete', 'merged', 'cancelled')),
	CONSTRAINT "skills_merge_check" CHECK (("skills"."state" = 'merged') = ("skills"."merged_into_id" is not null)),
	CONSTRAINT "skills_merge_self_check" CHECK ("skills"."merged_into_id" is null or "skills"."merged_into_id" <> "skills"."id")
);
--> statement-breakpoint
CREATE TABLE "track_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rubric_version_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"competency_id" uuid NOT NULL,
	"career_level" integer NOT NULL,
	"required_level" integer NOT NULL,
	CONSTRAINT "track_requirements_levels_check" CHECK ("track_requirements"."career_level" between 1 and 4 and "track_requirements"."required_level" between 0 and 4)
);
--> statement-breakpoint
ALTER TABLE "hr_audit" DROP CONSTRAINT "hr_audit_action_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_ai" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_ai_model" text DEFAULT 'self_hosted' NOT NULL;--> statement-breakpoint
ALTER TABLE "cert_policies" ADD CONSTRAINT "cert_policies_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_cycle_phases" ADD CONSTRAINT "hr_cycle_phases_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_cycle_phases" ADD CONSTRAINT "hr_cycle_phases_published_by_people_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_cycles" ADD CONSTRAINT "hr_cycles_policy_id_cert_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."cert_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_cycles" ADD CONSTRAINT "hr_cycles_rubric_version_id_rubric_versions_id_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."rubric_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_cycles" ADD CONSTRAINT "hr_cycles_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_criteria" ADD CONSTRAINT "rubric_criteria_rubric_version_id_rubric_versions_id_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."rubric_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_criteria" ADD CONSTRAINT "rubric_criteria_competency_id_competencies_id_fk" FOREIGN KEY ("competency_id") REFERENCES "public"."competencies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_thresholds" ADD CONSTRAINT "rubric_thresholds_rubric_version_id_rubric_versions_id_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."rubric_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_thresholds" ADD CONSTRAINT "rubric_thresholds_competency_id_competencies_id_fk" FOREIGN KEY ("competency_id") REFERENCES "public"."competencies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_approved_by_people_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_decisions" ADD CONSTRAINT "skill_decisions_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_decisions" ADD CONSTRAINT "skill_decisions_revision_id_skill_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."skill_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_decisions" ADD CONSTRAINT "skill_decisions_merged_into_id_skills_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_decisions" ADD CONSTRAINT "skill_decisions_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_releases" ADD CONSTRAINT "skill_releases_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_releases" ADD CONSTRAINT "skill_releases_previous_id_skill_releases_id_fk" FOREIGN KEY ("previous_id") REFERENCES "public"."skill_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_releases" ADD CONSTRAINT "skill_releases_frozen_by_people_id_fk" FOREIGN KEY ("frozen_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_ai_receipt_id_hr_audit_id_fk" FOREIGN KEY ("ai_receipt_id") REFERENCES "public"."hr_audit"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_current_revision_id_skill_revisions_id_fk" FOREIGN KEY ("current_revision_id") REFERENCES "public"."skill_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_draft_revision_id_skill_revisions_id_fk" FOREIGN KEY ("draft_revision_id") REFERENCES "public"."skill_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_merged_into_id_skills_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "track_requirements" ADD CONSTRAINT "track_requirements_rubric_version_id_rubric_versions_id_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."rubric_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "track_requirements" ADD CONSTRAINT "track_requirements_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "track_requirements" ADD CONSTRAINT "track_requirements_competency_id_competencies_id_fk" FOREIGN KEY ("competency_id") REFERENCES "public"."competencies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_cycle_phases_unique_idx" ON "hr_cycle_phases" USING btree ("cycle_id","revision","phase");--> statement-breakpoint
CREATE UNIQUE INDEX "rubric_criteria_code_idx" ON "rubric_criteria" USING btree ("rubric_version_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "rubric_thresholds_unique_idx" ON "rubric_thresholds" USING btree ("rubric_version_id","competency_id","variant","level");--> statement-breakpoint
CREATE INDEX "skill_decisions_skill_idx" ON "skill_decisions" USING btree ("skill_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_revisions_seq_idx" ON "skill_revisions" USING btree ("skill_id","seq");--> statement-breakpoint
CREATE INDEX "skills_search_trgm_idx" ON "skills" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "track_requirements_unique_idx" ON "track_requirements" USING btree ("rubric_version_id","track_id","competency_id","career_level");--> statement-breakpoint
ALTER TABLE "department_settings" ADD CONSTRAINT "department_settings_hr_ai_model_check" CHECK ("department_settings"."hr_ai_model" in ('self_hosted', 'department'));--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_action_check" CHECK ("hr_audit"."action" in ('view', 'view_list', 'export', 'create', 'update', 'link', 'unlink', 'line_add', 'line_end', 'line_revoke', 'link_hold', 'link_reject', 'grant', 'revoke', 'unit_create', 'unit_update', 'import', 'module', 'catalogue_create', 'catalogue_update', 'catalogue_import', 'rubric_approve', 'rubric_retire', 'policy_create', 'skill_create', 'skill_revise', 'skill_approve', 'skill_obsolete', 'skill_cancel', 'skill_merge', 'skill_reopen', 'skill_ai', 'cycle_create', 'cycle_update', 'timeline_publish', 'release_freeze', 'ai_settings'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting', 'personal', 'hr_deadline'));--> statement-breakpoint
ALTER TABLE "calendar_feeds" ADD COLUMN "include_hr" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_ai_hosts" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_ai_draft" text;--> statement-breakpoint
ALTER TABLE "skill_decisions" ADD COLUMN "self_approved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE SEQUENCE "skill_code_seq";--> statement-breakpoint
CREATE FUNCTION hr_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;--> statement-breakpoint
CREATE TRIGGER skill_revisions_append_only BEFORE UPDATE OR DELETE ON "skill_revisions"
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER skill_decisions_append_only BEFORE UPDATE OR DELETE ON "skill_decisions"
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER hr_cycle_phases_append_only BEFORE UPDATE OR DELETE ON "hr_cycle_phases"
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER skill_releases_append_only BEFORE UPDATE OR DELETE ON "skill_releases"
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER cert_policies_append_only BEFORE UPDATE OR DELETE ON "cert_policies"
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE FUNCTION rubric_rows_locked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v uuid;
  s text;
BEGIN
  IF TG_OP = 'DELETE' THEN v := OLD.rubric_version_id; ELSE v := NEW.rubric_version_id; END IF;
  SELECT state INTO s FROM rubric_versions WHERE id = v;
  IF s IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'rubric version % is %: its rows cannot change', v, s;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.rubric_version_id <> NEW.rubric_version_id THEN
    SELECT state INTO s FROM rubric_versions WHERE id = OLD.rubric_version_id;
    IF s IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'rubric version % is %: its rows cannot change', OLD.rubric_version_id, s;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER track_requirements_locked BEFORE INSERT OR UPDATE OR DELETE ON "track_requirements"
  FOR EACH ROW EXECUTE FUNCTION rubric_rows_locked();--> statement-breakpoint
CREATE TRIGGER rubric_criteria_locked BEFORE INSERT OR UPDATE OR DELETE ON "rubric_criteria"
  FOR EACH ROW EXECUTE FUNCTION rubric_rows_locked();--> statement-breakpoint
CREATE TRIGGER rubric_thresholds_locked BEFORE INSERT OR UPDATE OR DELETE ON "rubric_thresholds"
  FOR EACH ROW EXECUTE FUNCTION rubric_rows_locked();--> statement-breakpoint
CREATE FUNCTION rubric_version_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN RAISE EXCEPTION 'rubric version % is %: immutable', OLD.id, OLD.state; END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'draft' THEN RETURN NEW; END IF;
  IF OLD.state = 'approved' AND NEW.state = 'retired' AND NEW.label = OLD.label AND NEW.source_hash = OLD.source_hash
     AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by AND NEW.approved_at = OLD.approved_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'rubric version % is %: immutable', OLD.id, OLD.state;
END
$$;--> statement-breakpoint
CREATE TRIGGER rubric_versions_locked BEFORE UPDATE OR DELETE ON "rubric_versions"
  FOR EACH ROW EXECUTE FUNCTION rubric_version_locked();--> statement-breakpoint
CREATE TRIGGER skill_revisions_no_truncate BEFORE TRUNCATE ON "skill_revisions"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER skill_decisions_no_truncate BEFORE TRUNCATE ON "skill_decisions"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER hr_cycle_phases_no_truncate BEFORE TRUNCATE ON "hr_cycle_phases"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER skill_releases_no_truncate BEFORE TRUNCATE ON "skill_releases"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER cert_policies_no_truncate BEFORE TRUNCATE ON "cert_policies"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER rubric_versions_no_truncate BEFORE TRUNCATE ON "rubric_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER track_requirements_no_truncate BEFORE TRUNCATE ON "track_requirements"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER rubric_criteria_no_truncate BEFORE TRUNCATE ON "rubric_criteria"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER rubric_thresholds_no_truncate BEFORE TRUNCATE ON "rubric_thresholds"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();
