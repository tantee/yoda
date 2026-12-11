CREATE TABLE "personal_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"title" text NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"online_url" text,
	"notes" text DEFAULT '' NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"busy" boolean DEFAULT true NOT NULL,
	"reminder_minutes" integer[] DEFAULT '{}'::int[] NOT NULL,
	"repeat" jsonb,
	"repeat_until" date,
	"skipped" date[] DEFAULT '{}'::date[] NOT NULL,
	"series_parent_id" uuid,
	"source" text DEFAULT 'web' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_entries_times" CHECK ("personal_entries"."ends_at" > "personal_entries"."starts_at"),
	CONSTRAINT "personal_entries_visibility_check" CHECK ("personal_entries"."visibility" in ('private', 'visible')),
	CONSTRAINT "personal_entries_source_check" CHECK ("personal_entries"."source" in ('web', 'chat'))
);
--> statement-breakpoint
CREATE TABLE "personal_entry_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"action" text NOT NULL,
	"scope" text,
	"occurrence" date,
	"via" text NOT NULL,
	"title" text NOT NULL,
	"changes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_entry_log_action_check" CHECK ("personal_entry_log"."action" in ('created', 'updated', 'deleted')),
	CONSTRAINT "personal_entry_log_scope_check" CHECK ("personal_entry_log"."scope" is null or "personal_entry_log"."scope" in ('this', 'following', 'all')),
	CONSTRAINT "personal_entry_log_via_check" CHECK ("personal_entry_log"."via" in ('web', 'chat'))
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "calendar_feeds" ADD COLUMN "include_personal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "personal_entries" ADD CONSTRAINT "personal_entries_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_entries" ADD CONSTRAINT "personal_entries_series_parent_id_personal_entries_id_fk" FOREIGN KEY ("series_parent_id") REFERENCES "public"."personal_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_entry_log" ADD CONSTRAINT "personal_entry_log_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_entries_person_idx" ON "personal_entries" USING btree ("person_id","starts_at");--> statement-breakpoint
CREATE INDEX "personal_entry_log_person_idx" ON "personal_entry_log" USING btree ("person_id","at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting', 'personal'));