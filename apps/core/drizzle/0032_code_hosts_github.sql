CREATE TABLE "code_host_installations" (
	"connection_id" uuid NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_login" text NOT NULL,
	"account_type" text NOT NULL,
	"repository_selection" text DEFAULT 'selected' NOT NULL,
	"suspended_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_host_installations_connection_id_installation_id_pk" PRIMARY KEY("connection_id","installation_id")
);
--> statement-breakpoint
ALTER TABLE "code_host_connections" DROP CONSTRAINT "code_host_connections_credential_check";--> statement-breakpoint
ALTER TABLE "knowledge_entries" DROP CONSTRAINT "knowledge_entries_source_kind_check";--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD COLUMN "app_slug" text;--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "draft" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_repos" RENAME COLUMN "gitlab_project_id" TO "external_id";--> statement-breakpoint
ALTER TABLE "project_repos" ALTER COLUMN "external_id" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "project_repos" ADD COLUMN "installation_id" bigint;--> statement-breakpoint
ALTER TABLE "code_host_installations" ADD CONSTRAINT "code_host_installations_connection_id_code_host_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."code_host_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD CONSTRAINT "code_host_connections_app_complete" CHECK (("code_host_connections"."credential_type" = 'app') = ("code_host_connections"."app_id" is not null));--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD CONSTRAINT "code_host_connections_credential_check" CHECK ("code_host_connections"."credential_type" in ('access_token', 'app', 'fine_grained_pat', 'classic_pat'));--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_source_kind_check" CHECK ("knowledge_entries"."source_kind" in ('person', 'ai', 'upload', 'task', 'gitlab', 'github'));--> statement-breakpoint
-- D10: event types are host-neutral from 1.12 (code.*); stored history follows.
UPDATE "events" SET "type" = 'code.' || substr("type", 8) WHERE "type" LIKE 'gitlab.%';
