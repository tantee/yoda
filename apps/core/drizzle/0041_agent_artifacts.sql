ALTER TABLE "agent_presets" DROP CONSTRAINT "agent_presets_outputs_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_outputs_check";--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT "proposals_kind_check";--> statement-breakpoint
ALTER TABLE "agent_presets" ADD COLUMN "formats" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "agenda_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "artifact_format" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "needs" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "agent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "draft" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "format" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "preview_attachment_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_preview_attachment_id_attachments_id_fk" FOREIGN KEY ("preview_attachment_id") REFERENCES "public"."attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_agent_task_idx" ON "attachments" USING btree ("agent_task_id") WHERE "attachments"."agent_task_id" is not null;--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_formats_check" CHECK ("agent_presets"."formats" <@ array['md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx']::text[]);--> statement-breakpoint
ALTER TABLE "agent_presets" ADD CONSTRAINT "agent_presets_outputs_check" CHECK ("agent_presets"."outputs" <@ array['report', 'patch', 'artifact']::text[] and 'report' = any("agent_presets"."outputs"));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_artifact_format_check" CHECK ("agent_tasks"."artifact_format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_outputs_check" CHECK ("agent_tasks"."outputs" <@ array['report', 'patch', 'knowledge', 'artifact']::text[]);--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_format_check" CHECK ("attachments"."format" in ('md', 'html', 'svg', 'mermaid', 'csv', 'pdf', 'docx', 'pptx', 'xlsx'));--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_kind_check" CHECK ("proposals"."kind" in ('step_advance', 'create_work_item', 'priority_change', 'raise_discussion', 'record_decision'));