CREATE TABLE "review_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"merge_request_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"author" text NOT NULL,
	"body" text NOT NULL,
	"path" text,
	"line" integer,
	"url" text,
	"state" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"edited_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"sent_by" uuid,
	"sent_task_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_comments_mr_external_unique" UNIQUE("merge_request_id","external_id"),
	CONSTRAINT "review_comments_state_check" CHECK ("review_comments"."state" in ('open', 'sent', 'resolved'))
);
--> statement-breakpoint
CREATE TABLE "work_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"template_task_key" text NOT NULL,
	"runner_id" uuid,
	"session_id" text NOT NULL,
	"branch" text,
	"digest" jsonb,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_sessions_item_task_unique" UNIQUE("work_item_id","template_task_key")
);
--> statement-breakpoint
ALTER TABLE "runner_settings" ADD COLUMN "affinity_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_settings" ADD COLUMN "auto_fix_pipelines" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "home_runner_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "home_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_merge_request_id_merge_requests_id_fk" FOREIGN KEY ("merge_request_id") REFERENCES "public"."merge_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_sent_by_people_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_sent_task_id_tasks_id_fk" FOREIGN KEY ("sent_task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_comments_item_idx" ON "review_comments" USING btree ("work_item_id","state");--> statement-breakpoint
CREATE INDEX "work_sessions_runner_idx" ON "work_sessions" USING btree ("runner_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_home_runner_id_runners_id_fk" FOREIGN KEY ("home_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_settings" ADD CONSTRAINT "runner_settings_affinity_check" CHECK ("runner_settings"."affinity_minutes" between 0 and 120);