CREATE TABLE "project_relations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"consumer_project_id" uuid NOT NULL,
	"provider_project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"declared_by" uuid,
	"what" jsonb DEFAULT '{"packages":[],"endpoints":[]}'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence_hash" text,
	"contacts" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"allow_full_read" boolean DEFAULT false NOT NULL,
	"allow_contrib" boolean DEFAULT false NOT NULL,
	"reason" text,
	"created_by" uuid,
	"confirmed_by" uuid,
	"ended_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_relations_pair_kind_unique" UNIQUE("consumer_project_id","provider_project_id","kind"),
	CONSTRAINT "project_relations_kind_check" CHECK ("project_relations"."kind" in ('uses_library', 'calls_api', 'related')),
	CONSTRAINT "project_relations_state_check" CHECK ("project_relations"."state" in ('suggested', 'dismissed', 'proposed', 'active', 'declined', 'ended')),
	CONSTRAINT "project_relations_two_projects_check" CHECK ("project_relations"."consumer_project_id" <> "project_relations"."provider_project_id"),
	CONSTRAINT "project_relations_related_order_check" CHECK ("project_relations"."kind" <> 'related' OR "project_relations"."consumer_project_id" < "project_relations"."provider_project_id")
);
--> statement-breakpoint
CREATE TABLE "project_surfaces" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"manual_packages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hidden_packages" text[] DEFAULT '{}'::text[] NOT NULL,
	"contract_globs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"open_to_consumers" boolean DEFAULT false NOT NULL,
	"unlisted" boolean DEFAULT false NOT NULL,
	"default_contacts" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"detected" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scanned_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_consumer_project_id_projects_id_fk" FOREIGN KEY ("consumer_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_provider_project_id_projects_id_fk" FOREIGN KEY ("provider_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_declared_by_projects_id_fk" FOREIGN KEY ("declared_by") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_relations" ADD CONSTRAINT "project_relations_ended_by_people_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_surfaces" ADD CONSTRAINT "project_surfaces_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_relations_provider_idx" ON "project_relations" USING btree ("provider_project_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert', 'release_update', 'kudos', 'coordinator', 'action', 'timesheet', 'meeting', 'personal', 'hr_deadline', 'hr_review', 'hr_result', 'workspace_team', 'project_relation'));