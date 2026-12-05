CREATE TABLE "conflict_resolutions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"merge_request_id" uuid NOT NULL,
	"repo_id" uuid NOT NULL,
	"item_branch" text NOT NULL,
	"target_branch" text NOT NULL,
	"branch" text NOT NULL,
	"attempt" integer NOT NULL,
	"state" text DEFAULT 'requested' NOT NULL,
	"agent_task_id" uuid,
	"check_task_id" uuid,
	"resolution_mr" jsonb,
	"head_sha" text,
	"item_sha" text,
	"target_sha" text,
	"confidence" text,
	"summary" text,
	"conflicted" text[] DEFAULT '{}'::text[] NOT NULL,
	"notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checks" jsonb,
	"confirmation" jsonb,
	"delta" jsonb,
	"agent_head_sha" text,
	"editors" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"reason" text,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conflict_resolutions_mr_attempt_unique" UNIQUE("merge_request_id","attempt"),
	CONSTRAINT "conflict_resolutions_state_check" CHECK ("conflict_resolutions"."state" in ('requested', 'checking', 'proposed', 'needs_attention', 'applying', 'applied', 'rejected', 'manual', 'failed', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "release_trains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"stream_id" uuid,
	"name" text NOT NULL,
	"cadence" text NOT NULL,
	"day" integer NOT NULL,
	"time" text DEFAULT '10:00' NOT NULL,
	"lead_days" integer DEFAULT 2 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"next_departure" timestamp with time zone,
	"opened_for" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "release_trains_cadence_check" CHECK ("release_trains"."cadence" in ('weekly', 'biweekly', 'monthly')),
	CONSTRAINT "release_trains_day_check" CHECK ("release_trains"."day" between 1 and 28)
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_preset_check";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_write_branch_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "release_items" ADD COLUMN "carried_from" uuid;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "train_id" uuid;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "departure" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_merge_request_id_merge_requests_id_fk" FOREIGN KEY ("merge_request_id") REFERENCES "public"."merge_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_repo_id_project_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."project_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_check_task_id_agent_tasks_id_fk" FOREIGN KEY ("check_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conflict_resolutions" ADD CONSTRAINT "conflict_resolutions_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_trains" ADD CONSTRAINT "release_trains_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_trains" ADD CONSTRAINT "release_trains_stream_id_streams_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_trains" ADD CONSTRAINT "release_trains_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conflict_resolutions_item_idx" ON "conflict_resolutions" USING btree ("work_item_id");--> statement-breakpoint
CREATE INDEX "release_trains_project_idx" ON "release_trains" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "release_items" ADD CONSTRAINT "release_items_carried_from_releases_id_fk" FOREIGN KEY ("carried_from") REFERENCES "public"."releases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_train_id_release_trains_id_fk" FOREIGN KEY ("train_id") REFERENCES "public"."release_trains"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_preset_check" CHECK ("agent_tasks"."preset_key" in ('explore', 'investigate', 'custom', 'refresh', 'agenda', 'minutes', 'deck', 'report', 'translate', 'review', 'analysis', 'tests', 'research', 'infra-change', 'resolve-conflicts'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_write_branch_check" CHECK ("agent_tasks"."write_branch" is null or "agent_tasks"."write_branch" ~ '^yoda/((agent|infra)-[0-9a-f]{8}-[a-z0-9-]{1,60}|[0-9a-f]{8}-resolve-[0-9]{1,3})$');--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update'));