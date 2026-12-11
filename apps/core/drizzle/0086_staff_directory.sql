CREATE TABLE "hr_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid,
	"subject_staff_id" uuid,
	"subject_person_id" uuid,
	"subject_name" text,
	"subject_staff_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"subject_person_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"action" text NOT NULL,
	"object_kind" text NOT NULL,
	"object_id" uuid,
	"reason" text DEFAULT '' NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_audit_command_id_unique" UNIQUE("command_id"),
	CONSTRAINT "hr_audit_action_check" CHECK ("hr_audit"."action" in ('view', 'view_list', 'export', 'create', 'update', 'link', 'unlink', 'line_add', 'line_end', 'line_revoke', 'link_hold', 'link_reject', 'grant', 'revoke', 'unit_create', 'unit_update', 'import', 'module'))
);
--> statement-breakpoint
CREATE TABLE "hr_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"grant" text NOT NULL,
	"scope" text,
	"granted_by" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by" uuid,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "hr_grants_grant_check" CHECK ("hr_grants"."grant" in ('hr_admin', 'hr_viewer', 'committee'))
);
--> statement-breakpoint
CREATE TABLE "org_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"parent_id" uuid,
	"code" text NOT NULL,
	"name_th" text NOT NULL,
	"name_en" text DEFAULT '' NOT NULL,
	"active_to" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_units_code_unique" UNIQUE("code"),
	CONSTRAINT "org_units_parent_check" CHECK ("org_units"."parent_id" is null or "org_units"."parent_id" <> "org_units"."id")
);
--> statement-breakpoint
CREATE TABLE "reporting_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"staff_id" uuid NOT NULL,
	"supervisor_id" uuid NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"supersedes_id" uuid,
	"revoked_at" timestamp with time zone,
	"reason" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reporting_lines_self_check" CHECK ("reporting_lines"."staff_id" <> "reporting_lines"."supervisor_id"),
	CONSTRAINT "reporting_lines_dates_check" CHECK ("reporting_lines"."valid_to" is null or "reporting_lines"."valid_to" >= "reporting_lines"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "staff_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid,
	"employee_id" text NOT NULL,
	"display_name" text NOT NULL,
	"position" text DEFAULT '' NOT NULL,
	"org_unit_id" uuid,
	"employment" text DEFAULT 'active' NOT NULL,
	"left_on" date,
	"source" text DEFAULT 'manual' NOT NULL,
	"source_ref" text,
	"link_source" text,
	"linked_at" timestamp with time zone,
	"pending_person_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_profiles_person_id_unique" UNIQUE("person_id"),
	CONSTRAINT "staff_profiles_employee_id_unique" UNIQUE("employee_id"),
	CONSTRAINT "staff_profiles_pending_person_id_unique" UNIQUE("pending_person_id"),
	CONSTRAINT "staff_profiles_employment_check" CHECK ("staff_profiles"."employment" in ('active', 'left')),
	CONSTRAINT "staff_profiles_source_check" CHECK ("staff_profiles"."source" in ('manual', 'import', 'directory')),
	CONSTRAINT "staff_profiles_left_check" CHECK (("staff_profiles"."employment" = 'left') or "staff_profiles"."left_on" is null),
	CONSTRAINT "staff_profiles_link_source_check" CHECK ("staff_profiles"."link_source" is null or "staff_profiles"."link_source" in ('claim', 'hr', 'import'))
);
--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "staff_module" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_subject_staff_id_staff_profiles_id_fk" FOREIGN KEY ("subject_staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_audit" ADD CONSTRAINT "hr_audit_subject_person_id_people_id_fk" FOREIGN KEY ("subject_person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_grants" ADD CONSTRAINT "hr_grants_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_grants" ADD CONSTRAINT "hr_grants_granted_by_people_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_grants" ADD CONSTRAINT "hr_grants_revoked_by_people_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_units" ADD CONSTRAINT "org_units_parent_id_org_units_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."org_units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reporting_lines" ADD CONSTRAINT "reporting_lines_staff_id_staff_profiles_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reporting_lines" ADD CONSTRAINT "reporting_lines_supervisor_id_staff_profiles_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."staff_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reporting_lines" ADD CONSTRAINT "reporting_lines_supersedes_id_reporting_lines_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."reporting_lines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reporting_lines" ADD CONSTRAINT "reporting_lines_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD CONSTRAINT "staff_profiles_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD CONSTRAINT "staff_profiles_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD CONSTRAINT "staff_profiles_pending_person_id_people_id_fk" FOREIGN KEY ("pending_person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD CONSTRAINT "staff_profiles_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_audit_subject_staff_idx" ON "hr_audit" USING btree ("subject_staff_id","created_at");--> statement-breakpoint
CREATE INDEX "hr_audit_subject_person_idx" ON "hr_audit" USING btree ("subject_person_id","created_at");--> statement-breakpoint
CREATE INDEX "hr_audit_created_idx" ON "hr_audit" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "hr_audit_subject_staff_ids_idx" ON "hr_audit" USING gin ("subject_staff_ids");--> statement-breakpoint
CREATE INDEX "hr_audit_subject_person_ids_idx" ON "hr_audit" USING gin ("subject_person_ids");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_grants_one_active_idx" ON "hr_grants" USING btree ("person_id","grant") WHERE "hr_grants"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "reporting_lines_staff_idx" ON "reporting_lines" USING btree ("staff_id","valid_from");--> statement-breakpoint
CREATE INDEX "reporting_lines_supervisor_idx" ON "reporting_lines" USING btree ("supervisor_id");--> statement-breakpoint
-- hr_audit is append-only (L1): UPDATE, DELETE and TRUNCATE raise, except the foreign keys' own `on delete set null`
-- (an account or record that goes keeps its rows, with the name in subject_name). `yoda.hr_audit_maintenance = on`,
-- set in the same transaction, lets the test suite's reset truncate it; nothing in core sets it.
CREATE FUNCTION hr_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('yoda.hr_audit_maintenance', true) = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE'
    AND (NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id OR NEW.actor_id IS NULL)
    AND (NEW.subject_staff_id IS NOT DISTINCT FROM OLD.subject_staff_id OR NEW.subject_staff_id IS NULL)
    AND (NEW.subject_person_id IS NOT DISTINCT FROM OLD.subject_person_id OR NEW.subject_person_id IS NULL)
    AND (NEW.id, NEW.subject_name, NEW.subject_staff_ids, NEW.subject_person_ids, NEW.action, NEW.object_kind,
      NEW.object_id, NEW.reason, NEW.before, NEW.after, NEW.command_id, NEW.created_at)
    IS NOT DISTINCT FROM (OLD.id, OLD.subject_name, OLD.subject_staff_ids, OLD.subject_person_ids, OLD.action,
      OLD.object_kind, OLD.object_id, OLD.reason, OLD.before, OLD.after, OLD.command_id, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'hr_audit is append-only';
END
$$;--> statement-breakpoint
CREATE TRIGGER hr_audit_append_only BEFORE UPDATE OR DELETE ON "hr_audit"
  FOR EACH ROW EXECUTE FUNCTION hr_audit_append_only();--> statement-breakpoint
CREATE TRIGGER hr_audit_no_truncate BEFORE TRUNCATE ON "hr_audit"
  FOR EACH STATEMENT EXECUTE FUNCTION hr_audit_append_only();
