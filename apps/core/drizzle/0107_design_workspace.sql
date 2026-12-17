CREATE TABLE "workspace_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"element_id" text NOT NULL,
	"text" text NOT NULL,
	"version_n" integer,
	"author_id" uuid,
	"task_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_pins_kind_check" CHECK ("workspace_pins"."kind" in ('review', 'sendback'))
);
--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT "workspace_versions_source_check";--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_kind_check";--> statement-breakpoint
ALTER TABLE "workspace_pins" ADD CONSTRAINT "workspace_pins_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_pins" ADD CONSTRAINT "workspace_pins_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_pins" ADD CONSTRAINT "workspace_pins_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_pins" ADD CONSTRAINT "workspace_pins_resolved_by_people_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_pins_ws_idx" ON "workspace_pins" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_source_check" CHECK ("workspace_versions"."source" in ('seed', 'chat', 'edit', 'restore', 'answers', 'rebase'));--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_kind_check" CHECK ("workspaces"."kind" in ('requirements', 'design'));