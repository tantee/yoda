CREATE TABLE "workflow_drafts" (
	"key" text PRIMARY KEY NOT NULL,
	"definition" jsonb NOT NULL,
	"base_version" integer,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_registry" (
	"key" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"project_id" uuid,
	"based_on_key" text,
	"based_on_version" integer,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_registry_scope_check" CHECK ("workflow_registry"."scope" in ('builtin', 'department', 'project')),
	CONSTRAINT "workflow_registry_project_check" CHECK (("workflow_registry"."scope" = 'project') = ("workflow_registry"."project_id" is not null)),
	CONSTRAINT "workflow_registry_key_check" CHECK ("workflow_registry"."key" ~ '^[a-z][a-z0-9-]{1,39}$')
);
--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "workflow_policy" jsonb DEFAULT '{"requestTypeFloors":{},"hidden":[]}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_templates" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "workflow_drafts" ADD CONSTRAINT "workflow_drafts_key_workflow_registry_key_fk" FOREIGN KEY ("key") REFERENCES "public"."workflow_registry"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_drafts" ADD CONSTRAINT "workflow_drafts_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_registry" ADD CONSTRAINT "workflow_registry_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_registry" ADD CONSTRAINT "workflow_registry_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_registry_project_idx" ON "workflow_registry" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "workflow_templates" ADD CONSTRAINT "workflow_templates_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
INSERT INTO "workflow_registry" ("key", "scope") SELECT DISTINCT "key", 'builtin' FROM "workflow_templates" ON CONFLICT DO NOTHING;