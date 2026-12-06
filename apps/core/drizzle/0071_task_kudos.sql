CREATE TABLE "task_kudos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"from_task_id" uuid NOT NULL,
	"giver_id" uuid NOT NULL,
	"receiver_id" uuid NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_kudos_once" UNIQUE("from_task_id","task_id","giver_id"),
	CONSTRAINT "task_kudos_kind_check" CHECK ("task_kudos"."kind" in ('kudos', 'thanks')),
	CONSTRAINT "task_kudos_not_self_check" CHECK ("task_kudos"."giver_id" <> "task_kudos"."receiver_id")
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "badges" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_from_task_id_tasks_id_fk" FOREIGN KEY ("from_task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_giver_id_people_id_fk" FOREIGN KEY ("giver_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_kudos" ADD CONSTRAINT "task_kudos_receiver_id_people_id_fk" FOREIGN KEY ("receiver_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_kudos_receiver_idx" ON "task_kudos" USING btree ("receiver_id","created_at");--> statement-breakpoint
CREATE INDEX "task_kudos_task_idx" ON "task_kudos" USING btree ("task_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos'));