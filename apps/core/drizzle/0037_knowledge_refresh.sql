ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_outputs_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "web_searches" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "web_fetches" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "knowledge_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "runner_minutes_budget" integer;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "sources" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "due_reason" text;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "supersedes_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "knowledge_review_days" integer DEFAULT 90 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "knowledge_refresh" boolean;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "runner_minutes_budget" integer DEFAULT 600;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_supersedes_id_knowledge_entries_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tasks_project_idx" ON "agent_tasks" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "knowledge_entries_supersedes_idx" ON "knowledge_entries" USING btree ("supersedes_id") WHERE "knowledge_entries"."supersedes_id" is not null;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_outputs_check" CHECK ("agent_tasks"."outputs" <@ array['report', 'patch', 'knowledge']::text[]);--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_knowledge_review_days_check" CHECK ("projects"."knowledge_review_days" between 7 and 730);