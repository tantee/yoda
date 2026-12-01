CREATE TABLE "code_host_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"base_url" text,
	"credential_type" text DEFAULT 'access_token' NOT NULL,
	"token_blob" "bytea",
	"token_key_id" text,
	"webhook_secret_blob" "bytea",
	"webhook_secret_key_id" text,
	"scope_label" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"legacy" boolean DEFAULT false NOT NULL,
	"runner_credentials" text DEFAULT 'runner' NOT NULL,
	"bot_user_id" text,
	"bot_login" text,
	"last_webhook_at" timestamp with time zone,
	"last_test_at" timestamp with time zone,
	"last_test_ok" boolean,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "code_host_connections_slug_unique" UNIQUE("slug"),
	CONSTRAINT "code_host_connections_type_check" CHECK ("code_host_connections"."type" in ('gitlab', 'github')),
	CONSTRAINT "code_host_connections_credential_check" CHECK ("code_host_connections"."credential_type" in ('access_token')),
	CONSTRAINT "code_host_connections_runner_credentials_check" CHECK ("code_host_connections"."runner_credentials" in ('runner')),
	CONSTRAINT "code_host_connections_token_complete" CHECK (("code_host_connections"."token_blob" is null) = ("code_host_connections"."token_key_id" is null)),
	CONSTRAINT "code_host_connections_secret_complete" CHECK (("code_host_connections"."webhook_secret_blob" is null) = ("code_host_connections"."webhook_secret_key_id" is null)),
	CONSTRAINT "code_host_connections_url_unless_legacy" CHECK ("code_host_connections"."legacy" or "code_host_connections"."base_url" is not null)
);
--> statement-breakpoint
ALTER TABLE "project_repos" DROP CONSTRAINT "project_repos_project_gitlab_unique";--> statement-breakpoint
ALTER TABLE "project_repos" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "code_host_connections" ADD CONSTRAINT "code_host_connections_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "code_host_connections_one_default" ON "code_host_connections" USING btree ("is_default") WHERE "code_host_connections"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "code_host_connections_one_legacy" ON "code_host_connections" USING btree ("legacy") WHERE "code_host_connections"."legacy";--> statement-breakpoint
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_connection_id_code_host_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."code_host_connections"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_repos_connection_idx" ON "project_repos" USING btree ("connection_id");--> statement-breakpoint
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_project_connection_gitlab_unique" UNIQUE NULLS NOT DISTINCT("project_id","connection_id","gitlab_project_id");