CREATE TABLE "workspace_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"question_ids" jsonb NOT NULL,
	"note" text,
	"answers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snapshot" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"sent_by" uuid,
	"version_n" integer,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_asks_state_check" CHECK ("workspace_asks"."state" in ('open', 'answered', 'closed'))
);
--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT "workspace_versions_source_check";--> statement-breakpoint
ALTER TABLE "workspace_asks" ADD CONSTRAINT "workspace_asks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_asks" ADD CONSTRAINT "workspace_asks_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_asks" ADD CONSTRAINT "workspace_asks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_asks" ADD CONSTRAINT "workspace_asks_requester_id_people_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_asks" ADD CONSTRAINT "workspace_asks_sent_by_people_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_asks_ws_idx" ON "workspace_asks" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workspace_asks_requester_idx" ON "workspace_asks" USING btree ("requester_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_asks_one_open" ON "workspace_asks" USING btree ("workspace_id") WHERE "workspace_asks"."state" = 'open';--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_source_check" CHECK ("workspace_versions"."source" in ('seed', 'chat', 'edit', 'restore', 'answers', 'rebase', 'alternative', 'draft'));