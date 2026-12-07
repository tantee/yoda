CREATE TABLE "coordinator_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"phase_id" uuid,
	"kind" text NOT NULL,
	"code" text NOT NULL,
	"level" text DEFAULT 'info' NOT NULL,
	"signal" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_id" uuid,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "coordinator_log_kind_check" CHECK ("coordinator_log"."kind" in ('watch', 'person', 'system')),
	CONSTRAINT "coordinator_log_code_check" CHECK ("coordinator_log"."code" in ('signal_raised', 'signal_cleared', 'phase_state', 'phase_progress', 'watch_started', 'notified', 'digest_sent', 'paused', 'resumed')),
	CONSTRAINT "coordinator_log_level_check" CHECK ("coordinator_log"."level" in ('info', 'warning', 'error')),
	CONSTRAINT "coordinator_log_signal_check" CHECK ("coordinator_log"."signal" is null or "coordinator_log"."signal" in ('no_progress', 'runner_offline', 'run_held', 'hold_expiring', 'run_expired', 'checks_failed', 'phase_idle', 'budget_warn', 'budget_cap'))
);
--> statement-breakpoint
CREATE TABLE "coordinator_states" (
	"work_item_id" uuid PRIMARY KEY NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" uuid,
	"pause_reason" text,
	"snapshot" jsonb,
	"last_tick_at" timestamp with time zone,
	"last_change_at" timestamp with time zone,
	"last_digest_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "ai_calls" ADD COLUMN "work_item_id" uuid;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "coordinator" jsonb DEFAULT '{"killSwitch":false,"capUsd":15,"capRunnerMinutes":600}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "coordinator" jsonb DEFAULT '{"enabled":false,"capUsd":null,"capRunnerMinutes":null}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_phase_id_work_item_phases_id_fk" FOREIGN KEY ("phase_id") REFERENCES "public"."work_item_phases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_log" ADD CONSTRAINT "coordinator_log_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_states" ADD CONSTRAINT "coordinator_states_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordinator_states" ADD CONSTRAINT "coordinator_states_paused_by_people_id_fk" FOREIGN KEY ("paused_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coordinator_log_item_created_idx" ON "coordinator_log" USING btree ("work_item_id","created_at");--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_calls_work_item_idx" ON "ai_calls" USING btree ("work_item_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator'));