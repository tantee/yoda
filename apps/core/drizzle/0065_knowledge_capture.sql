CREATE TABLE "knowledge_captures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" text NOT NULL,
	"source_ref" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"material" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_id" uuid,
	"entry_id" uuid,
	"target_id" uuid,
	"confidence" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"called_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_captures_source_unique" UNIQUE("work_item_id","kind","source_ref"),
	CONSTRAINT "knowledge_captures_kind_check" CHECK ("knowledge_captures"."kind" in ('requirements', 'design', 'code', 'tests', 'decision')),
	CONSTRAINT "knowledge_captures_state_check" CHECK ("knowledge_captures"."state" in ('queued', 'drafted', 'confirmed', 'auto_confirmed', 'dropped', 'skipped')),
	CONSTRAINT "knowledge_captures_confidence_check" CHECK ("knowledge_captures"."confidence" is null or "knowledge_captures"."confidence" in ('high', 'medium', 'low'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_entry_id_knowledge_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_target_id_knowledge_entries_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_decided_by_people_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_captures_entry_idx" ON "knowledge_captures" USING btree ("entry_id") WHERE "knowledge_captures"."entry_id" is not null;--> statement-breakpoint
CREATE INDEX "knowledge_captures_queued_idx" ON "knowledge_captures" USING btree ("work_item_id") WHERE "knowledge_captures"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "knowledge_captures_called_idx" ON "knowledge_captures" USING btree ("project_id","called_at") WHERE "knowledge_captures"."called_at" is not null;