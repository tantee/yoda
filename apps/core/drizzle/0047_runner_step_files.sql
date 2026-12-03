CREATE TABLE "file_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"storage_key" text NOT NULL,
	"file_name" text NOT NULL,
	"format" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"no_ai" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_templates_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "file_templates_format_check" CHECK ("file_templates"."format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx')),
	CONSTRAINT "file_templates_key_check" CHECK ("file_templates"."key" ~ '^[a-z][a-z0-9-]{1,39}$')
);
--> statement-breakpoint
CREATE TABLE "pending_data_steps" (
	"key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_presets" ADD COLUMN "file_template_key" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "file_template_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "text_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "text_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_templates" ADD CONSTRAINT "file_templates_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_templates" ADD CONSTRAINT "file_templates_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_templates" ADD CONSTRAINT "file_templates_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "file_templates_live_key" ON "file_templates" USING btree (coalesce("project_id", '00000000-0000-0000-0000-000000000000'::uuid),"key") WHERE "file_templates"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "file_templates_project_idx" ON "file_templates" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_file_template_id_file_templates_id_fk" FOREIGN KEY ("file_template_id") REFERENCES "public"."file_templates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Yoda Tester files may go to AI (owner decision, 1.30): the stored files are released by a one-time data step that
-- applies core's production URL rules too (releaseStoredTesterFiles in src/defects/production.ts, after the migrations).
INSERT INTO "pending_data_steps" ("key") VALUES ('tester_files_ai') ON CONFLICT DO NOTHING;
