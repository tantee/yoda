CREATE TABLE "project_bulletin_acks" (
	"bulletin_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"acked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_bulletin_acks_bulletin_id_person_id_pk" PRIMARY KEY("bulletin_id","person_id")
);
--> statement-breakpoint
CREATE TABLE "project_bulletins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "project_bulletin_acks" ADD CONSTRAINT "project_bulletin_acks_bulletin_id_project_bulletins_id_fk" FOREIGN KEY ("bulletin_id") REFERENCES "public"."project_bulletins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bulletin_acks" ADD CONSTRAINT "project_bulletin_acks_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bulletins" ADD CONSTRAINT "project_bulletins_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bulletins" ADD CONSTRAINT "project_bulletins_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_bulletins_project_idx" ON "project_bulletins" USING btree ("project_id","pinned","created_at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting', 'personal', 'hr_deadline', 'hr_review', 'hr_result', 'workspace_team', 'project_relation', 'bulletin'));