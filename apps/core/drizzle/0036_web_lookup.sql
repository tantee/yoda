CREATE TABLE "web_lookups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"project_id" uuid,
	"person_id" uuid,
	"agent_run_id" uuid,
	"via" text NOT NULL,
	"backend" text,
	"ok" boolean NOT NULL,
	"reason" text,
	"size" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_lookups_kind_check" CHECK ("web_lookups"."kind" in ('search', 'fetch')),
	CONSTRAINT "web_lookups_via_check" CHECK ("web_lookups"."via" in ('secretary', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "web" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "web_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "web_blocked_domains" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "web_allowed_domains" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "web_lookups" ADD CONSTRAINT "web_lookups_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_lookups" ADD CONSTRAINT "web_lookups_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_lookups" ADD CONSTRAINT "web_lookups_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_lookups_created_idx" ON "web_lookups" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "web_lookups_project_created_idx" ON "web_lookups" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "web_lookups_agent_run_idx" ON "web_lookups" USING btree ("agent_run_id");