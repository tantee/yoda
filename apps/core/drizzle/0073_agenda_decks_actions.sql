CREATE TABLE "agenda_deck_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agenda_item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"deck" jsonb NOT NULL,
	"origin" text NOT NULL,
	"reason" text,
	"model" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agenda_deck_versions_origin_check" CHECK ("agenda_deck_versions"."origin" in ('ai', 'plain', 'person', 'restore'))
);
--> statement-breakpoint
CREATE TABLE "agenda_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agenda_id" uuid NOT NULL,
	"discussion_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"positions" text DEFAULT '' NOT NULL,
	"decision_needed" text DEFAULT '' NOT NULL,
	"minutes_allowed" integer DEFAULT 15 NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"outcome" text,
	"deck_state" text DEFAULT 'none' NOT NULL,
	"deck_request" jsonb,
	"deck_requested_at" timestamp with time zone,
	"deck_reason" text,
	"deck_fail_class" text,
	"deck_failure_id" uuid,
	"deck_runs_day" text,
	"deck_runs" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agenda_items_outcome_check" CHECK ("agenda_items"."outcome" in ('decided', 'continued', 'deferred', 'dropped')),
	CONSTRAINT "agenda_items_deck_state_check" CHECK ("agenda_items"."deck_state" in ('none', 'pending', 'ready', 'failed')),
	CONSTRAINT "agenda_items_minutes_check" CHECK ("agenda_items"."minutes_allowed" between 5 and 180)
);
--> statement-breakpoint
CREATE TABLE "topic_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discussion_id" uuid NOT NULL,
	"agenda_id" uuid,
	"agenda_item_id" uuid,
	"project_id" uuid,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	"owner_id" uuid,
	"due_date" text,
	"work_item_id" uuid,
	"template_key" text,
	"follow_discussion_id" uuid,
	"knowledge_id" uuid,
	"state" text DEFAULT 'proposed' NOT NULL,
	"source" text NOT NULL,
	"confidence" real,
	"auto_note" text,
	"closed_reason" text,
	"created_by" uuid,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"overdue_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topic_actions_kind_check" CHECK ("topic_actions"."kind" in ('work_item', 'task', 'topic', 'todo', 'knowledge')),
	CONSTRAINT "topic_actions_state_check" CHECK ("topic_actions"."state" in ('proposed', 'open', 'done', 'cancelled', 'rejected')),
	CONSTRAINT "topic_actions_source_check" CHECK ("topic_actions"."source" in ('ai', 'person'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_captures" DROP CONSTRAINT "knowledge_captures_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "knowledge_captures" ALTER COLUMN "work_item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "attendee_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agendas" ADD COLUMN "chair_id" uuid;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "discussion_id" uuid;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "close_reason" text;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "actions_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "action_runs_day" date;--> statement-breakpoint
ALTER TABLE "discussions" ADD COLUMN "action_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD COLUMN "discussion_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "discussion_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "decision_state" text;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "replaced_by_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "replaced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agenda_deck_versions" ADD CONSTRAINT "agenda_deck_versions_agenda_item_id_agenda_items_id_fk" FOREIGN KEY ("agenda_item_id") REFERENCES "public"."agenda_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agenda_deck_versions" ADD CONSTRAINT "agenda_deck_versions_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agenda_items" ADD CONSTRAINT "agenda_items_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agenda_items" ADD CONSTRAINT "agenda_items_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agenda_items" ADD CONSTRAINT "agenda_items_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_agenda_id_agendas_id_fk" FOREIGN KEY ("agenda_id") REFERENCES "public"."agendas"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_agenda_item_id_agenda_items_id_fk" FOREIGN KEY ("agenda_item_id") REFERENCES "public"."agenda_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_owner_id_people_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_follow_discussion_id_discussions_id_fk" FOREIGN KEY ("follow_discussion_id") REFERENCES "public"."discussions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_knowledge_id_knowledge_entries_id_fk" FOREIGN KEY ("knowledge_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topic_actions" ADD CONSTRAINT "topic_actions_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agenda_deck_versions_item_version" ON "agenda_deck_versions" USING btree ("agenda_item_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "agenda_items_agenda_discussion" ON "agenda_items" USING btree ("agenda_id","discussion_id");--> statement-breakpoint
CREATE INDEX "agenda_items_discussion_idx" ON "agenda_items" USING btree ("discussion_id");--> statement-breakpoint
CREATE INDEX "topic_actions_discussion_idx" ON "topic_actions" USING btree ("discussion_id");--> statement-breakpoint
CREATE INDEX "topic_actions_owner_open_idx" ON "topic_actions" USING btree ("owner_id") WHERE "topic_actions"."state" = 'open';--> statement-breakpoint
CREATE INDEX "topic_actions_agenda_idx" ON "topic_actions" USING btree ("agenda_id");--> statement-breakpoint
ALTER TABLE "agendas" ADD CONSTRAINT "agendas_chair_id_people_id_fk" FOREIGN KEY ("chair_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discussions" ADD CONSTRAINT "discussions_closed_by_people_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_discussion_id_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."discussions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_replaced_by_id_knowledge_entries_id_fk" FOREIGN KEY ("replaced_by_id") REFERENCES "public"."knowledge_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_entries_discussion_idx" ON "knowledge_entries" USING btree ("discussion_id") WHERE "knowledge_entries"."discussion_id" is not null;--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_topic_source_unique" UNIQUE("discussion_id","kind","source_ref");--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_owner_check" CHECK ("knowledge_captures"."work_item_id" is not null or "knowledge_captures"."discussion_id" is not null);--> statement-breakpoint
ALTER TABLE "knowledge_captures" ADD CONSTRAINT "knowledge_captures_kind_check" CHECK ("knowledge_captures"."kind" in ('requirements', 'design', 'code', 'tests', 'decision', 'open_question'));--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_decision_state_check" CHECK ("knowledge_entries"."decision_state" is null or "knowledge_entries"."decision_state" in ('active', 'open', 'superseded'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action'));--> statement-breakpoint
-- A topic already on a meeting becomes that meeting's agenda item (1.58), in its place on the agenda.
INSERT INTO "agenda_items" ("agenda_id", "discussion_id", "position", "summary", "created_by")
SELECT "agenda_id", "id", coalesce("agenda_position", 0), '', "raised_by" FROM "discussions" WHERE "agenda_id" IS NOT NULL;
--> statement-breakpoint
-- The decision a topic recorded before 1.58 becomes that topic's decision record (active).
UPDATE "knowledge_entries" k SET "discussion_id" = d."id", "decision_state" = 'active'
FROM "discussions" d
WHERE k."type" = 'decision' AND k."source_kind" = 'person' AND k."source_ref" = d."id"::text;
--> statement-breakpoint
-- A meeting created before its chair was named is chaired by its creator.
UPDATE "agendas" SET "chair_id" = "created_by" WHERE "chair_id" IS NULL;
