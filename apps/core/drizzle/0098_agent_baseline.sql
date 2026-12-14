CREATE TABLE "agent_baseline_blobs" (
	"sha256" text PRIMARY KEY NOT NULL,
	"content" "bytea" NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_baseline_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"source" jsonb NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disabled_parts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"keep_lsp" boolean DEFAULT false NOT NULL,
	"has_scripts" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "agent_baseline_items_kind_check" CHECK ("agent_baseline_items"."kind" in ('instructions', 'skill', 'agent', 'plugin'))
);
--> statement-breakpoint
CREATE TABLE "agent_baseline_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"n" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_baseline_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"hooks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"disabled_org_items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "setup_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"runner_id" uuid NOT NULL,
	"state" text DEFAULT 'requested' NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"picks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"memory_project_id" uuid,
	"error" text,
	"result" jsonb,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "setup_scans_state_check" CHECK ("setup_scans"."state" in ('requested', 'listed', 'fetching', 'done', 'refused', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "baseline_revision" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "baseline_info" jsonb;--> statement-breakpoint
ALTER TABLE "agent_baseline_items" ADD CONSTRAINT "agent_baseline_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_baseline_items" ADD CONSTRAINT "agent_baseline_items_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_baseline_revisions" ADD CONSTRAINT "agent_baseline_revisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_baseline_revisions" ADD CONSTRAINT "agent_baseline_revisions_published_by_people_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_baseline_scopes" ADD CONSTRAINT "agent_baseline_scopes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_baseline_scopes" ADD CONSTRAINT "agent_baseline_scopes_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_scans" ADD CONSTRAINT "setup_scans_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_scans" ADD CONSTRAINT "setup_scans_memory_project_id_projects_id_fk" FOREIGN KEY ("memory_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_scans" ADD CONSTRAINT "setup_scans_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_baseline_items_org_name_idx" ON "agent_baseline_items" USING btree ("kind","name") WHERE "agent_baseline_items"."project_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_baseline_items_project_name_idx" ON "agent_baseline_items" USING btree ("project_id","kind","name") WHERE "agent_baseline_items"."project_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_baseline_revisions_org_n_idx" ON "agent_baseline_revisions" USING btree ("n") WHERE "agent_baseline_revisions"."project_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_baseline_revisions_project_n_idx" ON "agent_baseline_revisions" USING btree ("project_id","n") WHERE "agent_baseline_revisions"."project_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_baseline_scopes_scope_idx" ON "agent_baseline_scopes" USING btree ((coalesce("project_id", '00000000-0000-0000-0000-000000000000'::uuid)));--> statement-breakpoint
CREATE INDEX "setup_scans_runner_idx" ON "setup_scans" USING btree ("runner_id","state");