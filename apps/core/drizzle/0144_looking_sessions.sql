CREATE TABLE "infra_look_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb,
	"text" text NOT NULL,
	"why" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"exit_code" integer,
	"output" text,
	"cut" boolean DEFAULT false NOT NULL,
	"hidden_lines" integer DEFAULT 0 NOT NULL,
	"sha256" text,
	"stopped" boolean,
	"output_gone" text,
	"output_gone_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "infra_look_items_kind_check" CHECK ("infra_look_items"."kind" in ('reader', 'command')),
	CONSTRAINT "infra_look_items_status_check" CHECK ("infra_look_items"."status" in ('queued', 'running', 'done', 'failed', 'timed_out', 'refused', 'busy', 'withheld', 'cancelled')),
	CONSTRAINT "infra_look_items_gone_check" CHECK ("infra_look_items"."output_gone" is null or ("infra_look_items"."output_gone" in ('expired', 'deleted') and "infra_look_items"."output" is null))
);
--> statement-breakpoint
CREATE TABLE "infra_look_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"started_by" uuid,
	"offer_id" uuid NOT NULL,
	"question" text NOT NULL,
	"scope" jsonb NOT NULL,
	"commands" boolean NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"end_reason" text,
	"end_detail" text,
	"runner_id" uuid,
	"login_ref" text,
	"sandbox" jsonb,
	"finding" jsonb,
	"model" text,
	"sent_chars" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "infra_look_sessions_offer_id_unique" UNIQUE("offer_id"),
	CONSTRAINT "infra_look_sessions_status_check" CHECK ("infra_look_sessions"."status" in ('waiting', 'active', 'ended')),
	CONSTRAINT "infra_look_sessions_ended_check" CHECK (("infra_look_sessions"."status" = 'ended') = ("infra_look_sessions"."end_reason" is not null and "infra_look_sessions"."ended_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "infra_host_facts" DROP CONSTRAINT "infra_host_facts_set_check";--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "server_look" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "server_look_patient_number" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD COLUMN "patient_data_none_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD COLUMN "patient_data_none_by" uuid;--> statement-breakpoint
ALTER TABLE "infra_assets" ADD COLUMN "patient_data_none_signs" jsonb;--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD COLUMN "look_mode" text;--> statement-breakpoint
ALTER TABLE "infra_look_items" ADD CONSTRAINT "infra_look_items_session_id_infra_look_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."infra_look_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_items" ADD CONSTRAINT "infra_look_items_output_gone_by_people_id_fk" FOREIGN KEY ("output_gone_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_sessions" ADD CONSTRAINT "infra_look_sessions_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_sessions" ADD CONSTRAINT "infra_look_sessions_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_sessions" ADD CONSTRAINT "infra_look_sessions_started_by_people_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_sessions" ADD CONSTRAINT "infra_look_sessions_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_look_items_seq_idx" ON "infra_look_items" USING btree ("session_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "infra_look_sessions_live_asset_idx" ON "infra_look_sessions" USING btree ("asset_id") WHERE "infra_look_sessions"."status" <> 'ended';--> statement-breakpoint
CREATE UNIQUE INDEX "infra_look_sessions_live_person_idx" ON "infra_look_sessions" USING btree ("started_by") WHERE "infra_look_sessions"."status" <> 'ended';--> statement-breakpoint
CREATE INDEX "infra_look_sessions_asset_idx" ON "infra_look_sessions" USING btree ("asset_id","started_at");--> statement-breakpoint
ALTER TABLE "infra_assets" ADD CONSTRAINT "infra_assets_patient_data_none_by_people_id_fk" FOREIGN KEY ("patient_data_none_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "department_settings" ADD CONSTRAINT "department_settings_server_look_check" CHECK ("department_settings"."server_look" in ('off', 'readers', 'commands'));--> statement-breakpoint
ALTER TABLE "infra_host_facts" ADD CONSTRAINT "infra_host_facts_set_check" CHECK ("infra_host_facts"."set" in ('system', 'packages', 'services', 'containers', 'storage', 'web', 'disk'));--> statement-breakpoint
-- A server marked as holding patient data has no "it holds none" any more, whoever sets the mark and wherever (1.127.0).
CREATE FUNCTION infra_assets_patient_mark() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.patient_data_none_at := NULL;
  NEW.patient_data_none_by := NULL;
  NEW.patient_data_none_signs := NULL;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER infra_assets_patient_mark BEFORE UPDATE ON "infra_assets"
  FOR EACH ROW WHEN (NEW.holds_patient_data AND NEW.patient_data_none_at IS NOT NULL) EXECUTE FUNCTION infra_assets_patient_mark();
