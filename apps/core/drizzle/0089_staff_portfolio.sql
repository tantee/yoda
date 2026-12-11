CREATE TABLE "evidence_analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"evidence_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"rubric_version_id" uuid,
	"input_hash" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"document_type" text DEFAULT '' NOT NULL,
	"page_count" integer DEFAULT 0 NOT NULL,
	"unreadable_pages" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missing" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"flags" jsonb DEFAULT '{"personalData":false,"injectionSuspected":false,"dropped":0}'::jsonb NOT NULL,
	"model" text,
	"prompt_version" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "evidence_analyses_state_check" CHECK ("evidence_analyses"."state" in ('running', 'proposed', 'unreadable', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "evidence_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"staff_id" uuid NOT NULL,
	"storage_key" text NOT NULL,
	"file_name" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_hash" text NOT NULL,
	"page_count" integer NOT NULL,
	"page_texts" text[],
	"uploaded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purged_at" timestamp with time zone,
	CONSTRAINT "evidence_files_storage_key_unique" UNIQUE("storage_key")
);
--> statement-breakpoint
CREATE TABLE "evidence_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"portfolio_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"title" text NOT NULL,
	"work_date" date NOT NULL,
	"owner_role" text DEFAULT 'member' NOT NULL,
	"explanation" text DEFAULT '' NOT NULL,
	"file_id" uuid,
	"yoda_kind" text,
	"yoda_id" uuid,
	"content_hash" text NOT NULL,
	"stale_after" date,
	"no_ai" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "evidence_items_source_check" CHECK (("evidence_items"."file_id" is not null) <> ("evidence_items"."yoda_kind" is not null and "evidence_items"."yoda_id" is not null)),
	CONSTRAINT "evidence_items_owner_role_check" CHECK ("evidence_items"."owner_role" in ('lead', 'member', 'reviewer', 'other')),
	CONSTRAINT "evidence_items_yoda_kind_check" CHECK ("evidence_items"."yoda_kind" is null or "evidence_items"."yoda_kind" in ('work_item', 'merge_request', 'knowledge', 'decision'))
);
--> statement-breakpoint
CREATE TABLE "evidence_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"evidence_id" uuid NOT NULL,
	"criterion_id" uuid,
	"skill_id" uuid,
	"competency_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"analysis_id" uuid,
	"confirmed_by" uuid NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_links_target_check" CHECK (("evidence_links"."criterion_id" is null) <> ("evidence_links"."skill_id" is null)),
	CONSTRAINT "evidence_links_origin_check" CHECK ("evidence_links"."origin" in ('person', 'ai'))
);
--> statement-breakpoint
CREATE TABLE "portfolios" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"staff_id" uuid NOT NULL,
	"cycle_id" uuid NOT NULL,
	"track_id" uuid NOT NULL,
	"target_level" integer NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"no_ai" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "portfolios_state_check" CHECK ("portfolios"."state" in ('open', 'submitted', 'withdrawn', 'closed')),
	CONSTRAINT "portfolios_level_check" CHECK ("portfolios"."target_level" between 1 and 4)
);
--> statement-breakpoint
ALTER TABLE "hr_audit" DROP CONSTRAINT "hr_audit_action_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "hr_evidence_retention_years" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "author_login" text;--> statement-breakpoint
ALTER TABLE "evidence_analyses" ADD CONSTRAINT "evidence_analyses_evidence_id_evidence_items_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_analyses" ADD CONSTRAINT "evidence_analyses_rubric_version_id_rubric_versions_id_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."rubric_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_analyses" ADD CONSTRAINT "evidence_analyses_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_files" ADD CONSTRAINT "evidence_files_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_files" ADD CONSTRAINT "evidence_files_uploaded_by_people_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_portfolio_id_portfolios_id_fk" FOREIGN KEY ("portfolio_id") REFERENCES "public"."portfolios"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_file_id_evidence_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."evidence_files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_evidence_id_evidence_items_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_criterion_id_rubric_criteria_id_fk" FOREIGN KEY ("criterion_id") REFERENCES "public"."rubric_criteria"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_competency_id_competencies_id_fk" FOREIGN KEY ("competency_id") REFERENCES "public"."competencies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_analysis_id_evidence_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."evidence_analyses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_links" ADD CONSTRAINT "evidence_links_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_cycle_id_hr_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hr_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_track_id_career_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."career_tracks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_analyses_evidence_idx" ON "evidence_analyses" USING btree ("evidence_id","created_at");--> statement-breakpoint
CREATE INDEX "evidence_files_staff_idx" ON "evidence_files" USING btree ("staff_id");--> statement-breakpoint
CREATE INDEX "evidence_items_portfolio_idx" ON "evidence_items" USING btree ("portfolio_id");--> statement-breakpoint
CREATE INDEX "evidence_items_staff_idx" ON "evidence_items" USING btree ("staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_links_criterion_idx" ON "evidence_links" USING btree ("evidence_id","criterion_id") WHERE "evidence_links"."criterion_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_links_skill_idx" ON "evidence_links" USING btree ("evidence_id","skill_id") WHERE "evidence_links"."skill_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "portfolios_open_idx" ON "portfolios" USING btree ("staff_id","cycle_id") WHERE "portfolios"."state" = 'open';--> statement-breakpoint
CREATE INDEX "portfolios_cycle_idx" ON "portfolios" USING btree ("cycle_id");--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_action_check" CHECK ("hr_audit"."action" in ('view', 'view_list', 'export', 'create', 'update', 'link', 'unlink', 'line_add', 'line_end', 'line_revoke', 'link_hold', 'link_reject', 'grant', 'revoke', 'unit_create', 'unit_update', 'import', 'module', 'catalogue_create', 'catalogue_update', 'catalogue_import', 'rubric_approve', 'rubric_retire', 'policy_create', 'skill_create', 'skill_revise', 'skill_approve', 'skill_obsolete', 'skill_cancel', 'skill_merge', 'skill_reopen', 'skill_ai', 'cycle_create', 'cycle_update', 'timeline_publish', 'release_freeze', 'ai_settings', 'plan_update', 'plan_submit', 'plan_approve', 'plan_return', 'plan_reset', 'plan_reopen', 'expectation_set', 'goal_set', 'idp_update', 'idp_comment', 'idp_ai', 'cert_create', 'cert_verify', 'cert_reverify', 'cutover_import', 'portfolio_open', 'portfolio_update', 'evidence_add', 'evidence_update', 'evidence_remove', 'evidence_link', 'evidence_unlink', 'evidence_ai', 'evidence_purge', 'evidence_purge_notice', 'evidence_refused'));--> statement-breakpoint
CREATE TRIGGER portfolios_no_delete BEFORE DELETE ON "portfolios"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER portfolios_no_truncate BEFORE TRUNCATE ON "portfolios"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER evidence_items_no_delete BEFORE DELETE ON "evidence_items"
FOR EACH ROW EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE TRIGGER evidence_items_no_truncate BEFORE TRUNCATE ON "evidence_items"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE FUNCTION evidence_files_facts_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'evidence files are append-only';
  END IF;
  -- Only retention (D17) changes a row: it removes the page text once and marks it purged.
  IF (NEW.staff_id, NEW.storage_key, NEW.file_name, NEW.content_type, NEW.size_bytes, NEW.content_hash, NEW.page_count, NEW.uploaded_by, NEW.created_at)
     IS DISTINCT FROM (OLD.staff_id, OLD.storage_key, OLD.file_name, OLD.content_type, OLD.size_bytes, OLD.content_hash, OLD.page_count, OLD.uploaded_by, OLD.created_at)
     OR OLD.purged_at IS NOT NULL OR NEW.purged_at IS NULL OR NEW.page_texts IS NOT NULL THEN
    RAISE EXCEPTION 'evidence files are append-only: only retention may remove their text';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER evidence_files_facts_locked BEFORE UPDATE OR DELETE ON "evidence_files"
FOR EACH ROW EXECUTE FUNCTION evidence_files_facts_locked();--> statement-breakpoint
CREATE TRIGGER evidence_files_no_truncate BEFORE TRUNCATE ON "evidence_files"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();--> statement-breakpoint
CREATE FUNCTION evidence_analyses_facts_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'evidence analyses are append-only';
  END IF;
  IF (NEW.evidence_id, NEW.content_hash, NEW.rubric_version_id, NEW.input_hash, NEW.prompt_version, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.evidence_id, OLD.content_hash, OLD.rubric_version_id, OLD.input_hash, OLD.prompt_version, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'evidence analyses are append-only';
  END IF;
  -- A running reading is finished once; afterwards only retention (D17) clears its text, once. A reading of evidence
  -- that retention purged meanwhile keeps nothing (security review P5).
  IF OLD.state = 'running' AND OLD.purged_at IS NULL AND NEW.purged_at IS NULL THEN
    IF NEW.state <> 'running'
       AND (NEW.facts <> '[]'::jsonb OR NEW.suggestions <> '[]'::jsonb OR NEW.missing <> '[]'::jsonb)
       AND EXISTS (SELECT 1 FROM evidence_items i WHERE i.id = NEW.evidence_id AND i.purged_at IS NOT NULL) THEN
      RAISE EXCEPTION 'evidence analyses: the evidence was purged';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL
     AND (NEW.state, NEW.document_type, NEW.page_count, NEW.unreadable_pages, NEW.flags, NEW.model, NEW.finished_at)
         IS NOT DISTINCT FROM (OLD.state, OLD.document_type, OLD.page_count, OLD.unreadable_pages, OLD.flags, OLD.model, OLD.finished_at)
     AND NEW.facts = '[]'::jsonb AND NEW.suggestions = '[]'::jsonb AND NEW.missing = '[]'::jsonb THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'evidence analyses are append-only: a reading is finished once';
END $$;--> statement-breakpoint
CREATE TRIGGER evidence_analyses_facts_locked BEFORE UPDATE OR DELETE ON "evidence_analyses"
FOR EACH ROW EXECUTE FUNCTION evidence_analyses_facts_locked();--> statement-breakpoint
CREATE TRIGGER evidence_analyses_no_truncate BEFORE TRUNCATE ON "evidence_analyses"
FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();
