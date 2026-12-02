CREATE TABLE "infra_asset_projects" (
	"asset_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"relation" text DEFAULT 'uses' NOT NULL,
	CONSTRAINT "infra_asset_projects_asset_id_project_id_pk" PRIMARY KEY("asset_id","project_id"),
	CONSTRAINT "infra_asset_projects_relation_check" CHECK ("infra_asset_projects"."relation" in ('owns', 'uses'))
);
--> statement-breakpoint
CREATE TABLE "infra_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"title" text,
	"environment" text NOT NULL,
	"criticality" text DEFAULT 'normal' NOT NULL,
	"holds_patient_data" boolean DEFAULT false NOT NULL,
	"no_ai" boolean DEFAULT false NOT NULL,
	"owners" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"repos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"observed" jsonb,
	"secret_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"source_kind" text DEFAULT 'manual' NOT NULL,
	"source_id" uuid,
	"source_ref" text,
	"observed_by" uuid,
	"observed_ref" text,
	"observed_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"drift" text DEFAULT 'none' NOT NULL,
	"drift_since" timestamp with time zone,
	"drift_diff" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_assets_kind_check" CHECK ("infra_assets"."kind" in ('host', 'vm', 'stack', 'service', 'database', 'storage', 'dns', 'certificate', 'endpoint', 'environment', 'external')),
	CONSTRAINT "infra_assets_environment_check" CHECK ("infra_assets"."environment" in ('prod', 'test', 'preview', 'dev', 'shared')),
	CONSTRAINT "infra_assets_criticality_check" CHECK ("infra_assets"."criticality" in ('normal', 'high')),
	CONSTRAINT "infra_assets_source_kind_check" CHECK ("infra_assets"."source_kind" in ('manual', 'compose', 'code-host-env', 'proxmox', 'infra-panel', 'dns', 'tls')),
	CONSTRAINT "infra_assets_drift_check" CHECK ("infra_assets"."drift" in ('none', 'drifted', 'missing', 'unmanaged')),
	CONSTRAINT "infra_assets_state_check" CHECK ("infra_assets"."state" in ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "infra_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"asset_id" uuid,
	"source_id" uuid,
	"actor_id" uuid,
	"actor_kind" text NOT NULL,
	"action" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "infra_audit_actor_kind_check" CHECK ("infra_audit"."actor_kind" in ('person', 'system', 'runner'))
);
--> statement-breakpoint
CREATE TABLE "infra_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_id" uuid NOT NULL,
	"to_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_kind" text DEFAULT 'manual' NOT NULL,
	"source_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_links_unique" UNIQUE("from_id","to_id","kind"),
	CONSTRAINT "infra_links_kind_check" CHECK ("infra_links"."kind" in ('runs_on', 'depends_on', 'exposed_by', 'resolves_to', 'secured_by', 'backs_up_to', 'part_of')),
	CONSTRAINT "infra_links_not_self_check" CHECK ("infra_links"."from_id" <> "infra_links"."to_id")
);
--> statement-breakpoint
CREATE TABLE "infra_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"project_id" uuid,
	"runner_id" uuid,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"interval_hours" integer DEFAULT 24 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"requested_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_status" text DEFAULT 'never' NOT NULL,
	"last_error" text,
	"last_counts" jsonb,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_sources_kind_check" CHECK ("infra_sources"."kind" in ('compose', 'code-host-env', 'proxmox', 'infra-panel', 'dns', 'tls')),
	CONSTRAINT "infra_sources_status_check" CHECK ("infra_sources"."last_status" in ('ok', 'failed', 'never')),
	CONSTRAINT "infra_sources_interval_check" CHECK ("infra_sources"."interval_hours" between 1 and 168)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_kind_check";--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_capabilities_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "infra_ai_detail" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_asset_projects" ADD CONSTRAINT "infra_asset_projects_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_asset_projects" ADD CONSTRAINT "infra_asset_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD CONSTRAINT "infra_assets_source_id_infra_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."infra_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD CONSTRAINT "infra_assets_observed_by_infra_sources_id_fk" FOREIGN KEY ("observed_by") REFERENCES "public"."infra_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD CONSTRAINT "infra_assets_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_audit" ADD CONSTRAINT "infra_audit_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_audit" ADD CONSTRAINT "infra_audit_source_id_infra_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."infra_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_audit" ADD CONSTRAINT "infra_audit_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_links" ADD CONSTRAINT "infra_links_from_id_infra_assets_id_fk" FOREIGN KEY ("from_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_links" ADD CONSTRAINT "infra_links_to_id_infra_assets_id_fk" FOREIGN KEY ("to_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_links" ADD CONSTRAINT "infra_links_source_id_infra_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."infra_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_sources" ADD CONSTRAINT "infra_sources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_sources" ADD CONSTRAINT "infra_sources_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_sources" ADD CONSTRAINT "infra_sources_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "infra_asset_projects_project_idx" ON "infra_asset_projects" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_assets_active_name_idx" ON "infra_assets" USING btree ("kind",lower("name")) WHERE "infra_assets"."state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "infra_assets_source_ref_idx" ON "infra_assets" USING btree ("source_id","source_ref") WHERE "infra_assets"."source_ref" is not null;--> statement-breakpoint
CREATE INDEX "infra_assets_observed_by_idx" ON "infra_assets" USING btree ("observed_by","observed_ref");--> statement-breakpoint
CREATE INDEX "infra_audit_asset_idx" ON "infra_audit" USING btree ("asset_id","at");--> statement-breakpoint
CREATE INDEX "infra_links_to_idx" ON "infra_links" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "infra_sources_runner_idx" ON "infra_sources" USING btree ("runner_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('task_assigned', 'proposal_pending', 'request_update', 'work_item_stuck', 'secretary_message', 'budget_alert', 'discussion', 'security_alert', 'infra_alert'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_infra_ai_detail_check" CHECK ("projects"."infra_ai_detail" in ('full', 'summary'));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_kind_check" CHECK ("runners"."kind" in ('server', 'dev-machine', 'infra'));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_capabilities_check" CHECK (cardinality("runners"."capabilities") > 0 and "runners"."capabilities" <@ array['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write', 'infra']::text[]);