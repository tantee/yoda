CREATE TABLE "artifact_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_task_id" uuid NOT NULL,
	"attachment_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"addressed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_comments_body_check" CHECK (length("artifact_comments"."body") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "agent_presets" DROP CONSTRAINT "agent_presets_formats_check";--> statement-breakpoint
ALTER TABLE "agent_presets" DROP CONSTRAINT "agent_presets_starters_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_artifact_format_check";--> statement-breakpoint
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_format_check";--> statement-breakpoint
ALTER TABLE "file_templates" DROP CONSTRAINT "file_templates_format_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "revision_of" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "round" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "home_runner_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "home_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifact_comments" ADD CONSTRAINT "artifact_comments_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_comments" ADD CONSTRAINT "artifact_comments_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_comments" ADD CONSTRAINT "artifact_comments_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_comments" ADD CONSTRAINT "artifact_comments_addressed_by_agent_tasks_id_fk" FOREIGN KEY ("addressed_by") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_comments_task_idx" ON "artifact_comments" USING btree ("agent_task_id","created_at");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_revision_of_agent_tasks_id_fk" FOREIGN KEY ("revision_of") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_home_runner_id_runners_id_fk" FOREIGN KEY ("home_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tasks_revision_idx" ON "agent_tasks" USING btree ("revision_of") WHERE "agent_tasks"."revision_of" is not null;--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_formats_check" CHECK ("agent_presets"."formats" <@ array['md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'webm']::text[]);--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_starters_check" CHECK ("agent_presets"."startable_by" <@ array['staff', 'PM', 'DEV', 'SA', 'secretary', 'workflow']::text[]);--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research', 'infra-change', 'resolve-conflicts', 'ui-mockup'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_artifact_format_check" CHECK ("agent_tasks"."artifact_format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'webm'));--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_format_check" CHECK ("attachments"."format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'webm'));--> statement-breakpoint
ALTER TABLE "file_templates" ADD CONSTRAINT "file_templates_format_check" CHECK ("file_templates"."format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx', 'png', 'zip', 'webm'));