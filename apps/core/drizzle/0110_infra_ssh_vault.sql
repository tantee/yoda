CREATE TABLE "infra_credential_seals" (
	"credential_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"blob" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_credential_seals_credential_id_fingerprint_pk" PRIMARY KEY("credential_id","fingerprint"),
	CONSTRAINT "infra_credential_seals_blob_check" CHECK ("infra_credential_seals"."blob" ~ '^ys1\.' and length("infra_credential_seals"."blob") <= 16000)
);
--> statement-breakpoint
CREATE TABLE "infra_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"origin" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"login_user" text,
	"sudo_mode" text DEFAULT 'none' NOT NULL,
	"bound_to" uuid,
	"scope" jsonb NOT NULL,
	"public_key" text,
	"fingerprint" text,
	"generation" integer DEFAULT 1 NOT NULL,
	"targets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rotate_days" integer DEFAULT 180 NOT NULL,
	"rotate_due_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"overdue_reminded_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"last_used_asset" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "infra_credentials_kind_check" CHECK ("infra_credentials"."kind" in ('ssh_key', 'password', 'sudo')),
	CONSTRAINT "infra_credentials_origin_check" CHECK ("infra_credentials"."origin" in ('generated', 'imported')),
	CONSTRAINT "infra_credentials_status_check" CHECK ("infra_credentials"."status" in ('pending', 'active', 'revoked')),
	CONSTRAINT "infra_credentials_sudo_check" CHECK ("infra_credentials"."sudo_mode" in ('none', 'root', 'nopasswd', 'password')),
	CONSTRAINT "infra_credentials_generated_check" CHECK ("infra_credentials"."origin" = 'imported' or "infra_credentials"."kind" = 'ssh_key'),
	CONSTRAINT "infra_credentials_login_check" CHECK (("infra_credentials"."kind" = 'sudo') = ("infra_credentials"."bound_to" is not null) and ("infra_credentials"."kind" = 'sudo' or "infra_credentials"."login_user" is not null)),
	CONSTRAINT "infra_credentials_rotate_days_check" CHECK ("infra_credentials"."rotate_days" between 7 and 3650)
);
--> statement-breakpoint
CREATE TABLE "infra_host_facts" (
	"asset_id" uuid NOT NULL,
	"set" text NOT NULL,
	"facts" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"job_id" uuid,
	"previous" jsonb,
	"previous_at" timestamp with time zone,
	CONSTRAINT "infra_host_facts_asset_id_set_pk" PRIMARY KEY("asset_id","set"),
	CONSTRAINT "infra_host_facts_set_check" CHECK ("infra_host_facts"."set" in ('system', 'packages', 'services', 'containers', 'storage', 'web'))
);
--> statement-breakpoint
CREATE TABLE "infra_host_keys" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'scanned' NOT NULL,
	"algorithm" text,
	"key" text,
	"fingerprint" text,
	"scanned" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scanned_at" timestamp with time zone,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"confirmed_by_manager" boolean DEFAULT false NOT NULL,
	"changed_fingerprint" text,
	"changed_at" timestamp with time zone,
	CONSTRAINT "infra_host_keys_status_check" CHECK ("infra_host_keys"."status" in ('scanned', 'confirmed', 'changed')),
	CONSTRAINT "infra_host_keys_pin_check" CHECK ("infra_host_keys"."status" = 'scanned' or ("infra_host_keys"."algorithm" is not null and "infra_host_keys"."key" is not null and "infra_host_keys"."fingerprint" is not null))
);
--> statement-breakpoint
CREATE TABLE "infra_host_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"text" text NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'kept' NOT NULL,
	"by_ai" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_host_notes_status_check" CHECK ("infra_host_notes"."status" in ('draft', 'kept'))
);
--> statement-breakpoint
CREATE TABLE "infra_ops_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid,
	"actor_kind" text NOT NULL,
	"action" text NOT NULL,
	"site_id" uuid,
	"credential_id" uuid,
	"asset_id" uuid,
	"job_id" uuid,
	"runner_id" uuid,
	"summary" text DEFAULT '' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "infra_ops_audit_actor_kind_check" CHECK ("infra_ops_audit"."actor_kind" in ('person', 'system', 'runner'))
);
--> statement-breakpoint
CREATE TABLE "infra_runner_keys" (
	"runner_id" uuid PRIMARY KEY NOT NULL,
	"site_id" uuid,
	"public_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_runner_keys_status_check" CHECK ("infra_runner_keys"."status" in ('pending', 'confirmed')),
	CONSTRAINT "infra_runner_keys_confirmed_check" CHECK ("infra_runner_keys"."status" = 'pending' or ("infra_runner_keys"."site_id" is not null and "infra_runner_keys"."confirmed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "infra_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"from_addresses" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "infra_ssh_hosts" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"site_id" uuid NOT NULL,
	"address" text NOT NULL,
	"port" integer DEFAULT 22 NOT NULL,
	"credential_id" uuid,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_run_at" timestamp with time zone,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_ssh_hosts_port_check" CHECK ("infra_ssh_hosts"."port" between 1 and 65535)
);
--> statement-breakpoint
CREATE TABLE "infra_ssh_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"site_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"asset_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"sets" text[] DEFAULT '{}'::text[] NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"runner_id" uuid,
	"requested_by" uuid,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "infra_ssh_jobs_kind_check" CHECK ("infra_ssh_jobs"."kind" in ('generate_key', 'scan_host_key', 'facts', 'reseal', 'test_login')),
	CONSTRAINT "infra_ssh_jobs_status_check" CHECK ("infra_ssh_jobs"."status" in ('queued', 'running', 'done', 'failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_capabilities_check";--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "is_infra_operator" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_credential_seals" ADD CONSTRAINT "infra_credential_seals_credential_id_infra_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."infra_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_credentials" ADD CONSTRAINT "infra_credentials_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_credentials" ADD CONSTRAINT "infra_credentials_bound_to_infra_credentials_id_fk" FOREIGN KEY ("bound_to") REFERENCES "public"."infra_credentials"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_credentials" ADD CONSTRAINT "infra_credentials_last_used_asset_infra_assets_id_fk" FOREIGN KEY ("last_used_asset") REFERENCES "public"."infra_assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_credentials" ADD CONSTRAINT "infra_credentials_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_credentials" ADD CONSTRAINT "infra_credentials_revoked_by_people_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_facts" ADD CONSTRAINT "infra_host_facts_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_facts" ADD CONSTRAINT "infra_host_facts_job_id_infra_ssh_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."infra_ssh_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_keys" ADD CONSTRAINT "infra_host_keys_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_keys" ADD CONSTRAINT "infra_host_keys_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_notes" ADD CONSTRAINT "infra_host_notes_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_host_notes" ADD CONSTRAINT "infra_host_notes_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD CONSTRAINT "infra_runner_keys_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD CONSTRAINT "infra_runner_keys_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD CONSTRAINT "infra_runner_keys_confirmed_by_people_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_sites" ADD CONSTRAINT "infra_sites_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_hosts" ADD CONSTRAINT "infra_ssh_hosts_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_hosts" ADD CONSTRAINT "infra_ssh_hosts_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_hosts" ADD CONSTRAINT "infra_ssh_hosts_credential_id_infra_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."infra_credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_hosts" ADD CONSTRAINT "infra_ssh_hosts_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_ssh_jobs" ADD CONSTRAINT "infra_ssh_jobs_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_credentials_name_idx" ON "infra_credentials" USING btree ("site_id",lower("name")) WHERE "infra_credentials"."status" <> 'revoked';--> statement-breakpoint
CREATE INDEX "infra_credentials_bound_idx" ON "infra_credentials" USING btree ("bound_to");--> statement-breakpoint
CREATE INDEX "infra_host_notes_asset_idx" ON "infra_host_notes" USING btree ("asset_id","created_at");--> statement-breakpoint
CREATE INDEX "infra_ops_audit_at_idx" ON "infra_ops_audit" USING btree ("at");--> statement-breakpoint
CREATE INDEX "infra_ops_audit_credential_idx" ON "infra_ops_audit" USING btree ("credential_id","at");--> statement-breakpoint
CREATE INDEX "infra_ops_audit_asset_idx" ON "infra_ops_audit" USING btree ("asset_id","at");--> statement-breakpoint
CREATE INDEX "infra_runner_keys_site_idx" ON "infra_runner_keys" USING btree ("site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_sites_name_idx" ON "infra_sites" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "infra_ssh_hosts_site_idx" ON "infra_ssh_hosts" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "infra_ssh_hosts_credential_idx" ON "infra_ssh_hosts" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "infra_ssh_jobs_queue_idx" ON "infra_ssh_jobs" USING btree ("site_id","created_at") WHERE "infra_ssh_jobs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "infra_ssh_jobs_assets_idx" ON "infra_ssh_jobs" USING gin ("asset_ids");--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_capabilities_check" CHECK (cardinality("runners"."capabilities") > 0 and "runners"."capabilities" <@ array['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write', 'infra', 'infra-apply', 'infra-ssh']::text[]);
-- The server operations audit (§12) is append-only: no UPDATE, DELETE or TRUNCATE (the test helpers and
-- `seed-demo --reset` disable the triggers as the owner, for one transaction: NO_TRUNCATE).
CREATE FUNCTION infra_ops_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'infra_ops_audit is append-only';
END;
$$;--> statement-breakpoint
CREATE TRIGGER infra_ops_audit_no_change BEFORE UPDATE OR DELETE ON "infra_ops_audit"
  FOR EACH ROW EXECUTE FUNCTION infra_ops_audit_append_only();--> statement-breakpoint
CREATE TRIGGER infra_ops_audit_no_truncate BEFORE TRUNCATE ON "infra_ops_audit"
  FOR EACH STATEMENT EXECUTE FUNCTION infra_ops_audit_append_only();
