-- Hand-edited after drizzle-kit (security re-review of #176, L-1):
-- * Idempotent: a dev or CI database that ran the first 0102 (1.89.0 before its release, without "purpose", "intro",
--   the "answers" source and the project index) runs this one again (its journal time changed); every statement here
--   creates or adds only what is missing, and the CHECKs and keys are dropped (IF EXISTS) and added again.
-- * The step-run kind check is added NOT VALID: drizzle runs all pending migrations in one transaction, so a VALIDATE
--   here would scan ai_step_runs under the DROP's exclusive lock. runMigrations validates it after the migration, in
--   its own statement (SHARE UPDATE EXCLUSIVE: AI step logging goes on meanwhile).
CREATE TABLE IF NOT EXISTS "workspace_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"author_kind" text NOT NULL,
	"person_id" uuid,
	"text" text NOT NULL,
	"asked_ai" boolean DEFAULT false NOT NULL,
	"day" date,
	"purpose" text DEFAULT 'chat' NOT NULL,
	"version_n" integer,
	"ai_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_messages_author_check" CHECK ("workspace_messages"."author_kind" in ('person', 'ai')),
	CONSTRAINT "workspace_messages_purpose_check" CHECK ("workspace_messages"."purpose" in ('chat', 'intro'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workspace_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"model" jsonb NOT NULL,
	"ops" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" uuid,
	"ai_run_id" uuid,
	"added" integer DEFAULT 0 NOT NULL,
	"changed" integer DEFAULT 0 NOT NULL,
	"removed" integer DEFAULT 0 NOT NULL,
	"agreed_at" timestamp with time zone,
	"agreed_by" uuid,
	"intro" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_versions_n" UNIQUE("workspace_id","n"),
	CONSTRAINT "workspace_versions_source_check" CHECK ("workspace_versions"."source" in ('seed', 'chat', 'edit', 'restore', 'answers')),
	CONSTRAINT "workspace_versions_author_check" CHECK ("workspace_versions"."author_kind" in ('person', 'ai', 'system'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"task_id" uuid,
	"head_n" integer DEFAULT 1 NOT NULL,
	"agreed_n" integer,
	"turn_started_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_item_kind" UNIQUE("work_item_id","kind"),
	CONSTRAINT "workspaces_kind_check" CHECK ("workspaces"."kind" in ('requirements'))
);
--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD COLUMN IF NOT EXISTS "purpose" text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD COLUMN IF NOT EXISTS "intro" text;--> statement-breakpoint
ALTER TABLE "workspace_messages" DROP CONSTRAINT IF EXISTS "workspace_messages_purpose_check";--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD CONSTRAINT "workspace_messages_purpose_check" CHECK ("workspace_messages"."purpose" in ('chat', 'intro'));--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT IF EXISTS "workspace_versions_source_check";--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_source_check" CHECK ("workspace_versions"."source" in ('seed', 'chat', 'edit', 'restore', 'answers'));--> statement-breakpoint
ALTER TABLE "ai_step_runs" DROP CONSTRAINT IF EXISTS "ai_step_runs_kind_check";--> statement-breakpoint
ALTER TABLE "workspace_messages" DROP CONSTRAINT IF EXISTS "workspace_messages_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD CONSTRAINT "workspace_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_messages" DROP CONSTRAINT IF EXISTS "workspace_messages_person_id_people_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD CONSTRAINT "workspace_messages_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_messages" DROP CONSTRAINT IF EXISTS "workspace_messages_ai_run_id_ai_step_runs_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD CONSTRAINT "workspace_messages_ai_run_id_ai_step_runs_id_fk" FOREIGN KEY ("ai_run_id") REFERENCES "public"."ai_step_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT IF EXISTS "workspace_versions_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT IF EXISTS "workspace_versions_author_id_people_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT IF EXISTS "workspace_versions_ai_run_id_ai_step_runs_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_ai_run_id_ai_step_runs_id_fk" FOREIGN KEY ("ai_run_id") REFERENCES "public"."ai_step_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT IF EXISTS "workspace_versions_agreed_by_people_id_fk";--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_agreed_by_people_id_fk" FOREIGN KEY ("agreed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_project_id_projects_id_fk";--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_work_item_id_work_items_id_fk";--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_task_id_tasks_id_fk";--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_created_by_people_id_fk";--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_messages_ws_idx" ON "workspace_messages" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_messages_turns_idx" ON "workspace_messages" USING btree ("person_id","day") WHERE "workspace_messages"."asked_ai";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspaces_project_idx" ON "workspaces" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "ai_step_runs" ADD CONSTRAINT "ai_step_runs_kind_check" CHECK ("ai_step_runs"."kind" in ('draft', 'brief', 'phase_plan', 'deck', 'replan', 'ask', 'workspace')) NOT VALID;