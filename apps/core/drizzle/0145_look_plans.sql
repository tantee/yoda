CREATE TABLE "infra_look_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"asked_by" uuid,
	"wish" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"reason" text,
	"plan_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "infra_look_proposals_status_check" CHECK ("infra_look_proposals"."status" in ('running', 'planned', 'none', 'failed')),
	CONSTRAINT "infra_look_proposals_plan_check" CHECK ("infra_look_proposals"."status" <> 'running' or "infra_look_proposals"."plan_id" is null)
);
--> statement-breakpoint
CREATE TABLE "infra_production_left" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"asset_id" uuid NOT NULL,
	"name" text NOT NULL,
	"site_id" uuid,
	"address" text
);
--> statement-breakpoint
CREATE TABLE "server_set_aside" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"from_path" text NOT NULL,
	"at_path" text NOT NULL,
	"hash" text NOT NULL,
	"entries" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"state" text DEFAULT 'aside' NOT NULL,
	"whole" boolean DEFAULT true NOT NULL,
	"moved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	CONSTRAINT "server_set_aside_state_check" CHECK ("server_set_aside"."state" in ('aside', 'deleted', 'restored', 'gone'))
);
--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "server_propose" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "server_plans" ADD COLUMN "second_check" jsonb;--> statement-breakpoint
ALTER TABLE "server_run_steps" ADD COLUMN "space" jsonb;--> statement-breakpoint
ALTER TABLE "infra_look_proposals" ADD CONSTRAINT "infra_look_proposals_session_id_infra_look_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."infra_look_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_proposals" ADD CONSTRAINT "infra_look_proposals_asked_by_people_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_look_proposals" ADD CONSTRAINT "infra_look_proposals_plan_id_server_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."server_plans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_set_aside" ADD CONSTRAINT "server_set_aside_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_set_aside" ADD CONSTRAINT "server_set_aside_plan_id_server_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."server_plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_look_proposals_running_idx" ON "infra_look_proposals" USING btree ("session_id") WHERE "infra_look_proposals"."status" = 'running';--> statement-breakpoint
CREATE INDEX "infra_production_left_at_idx" ON "infra_production_left" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "server_set_aside_place_idx" ON "server_set_aside" USING btree ("asset_id","at_path");--> statement-breakpoint
-- What was production still counts for some days (1.128.0): kept by triggers, whoever changes an asset, a link or an address and wherever.
CREATE FUNCTION infra_carries_production(start uuid) RETURNS text LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(id) AS (
    SELECT start
    UNION
    SELECT l.from_id FROM infra_links l JOIN up ON l.to_id = up.id WHERE l.kind IN ('runs_on', 'part_of')
  )
  SELECT a.name FROM up JOIN infra_assets a ON a.id = up.id WHERE a.environment = 'prod' ORDER BY (a.id = start) DESC, a.name LIMIT 1
$$;--> statement-breakpoint
CREATE FUNCTION infra_note_production_left(ids uuid[], what text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO infra_production_left (asset_id, name, site_id, address)
  SELECT i.id, what, h.site_id, h.address FROM unnest(ids) AS i(id) LEFT JOIN infra_ssh_hosts h ON h.asset_id = i.id
$$;--> statement-breakpoint
CREATE FUNCTION infra_assets_production_left() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  what text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    PERFORM infra_note_production_left(ARRAY[OLD.id], OLD.name);
    RETURN NEW;
  END IF;
  what := infra_carries_production(OLD.id);
  IF what IS NOT NULL THEN
    PERFORM infra_note_production_left(OLD.id || ARRAY(SELECT to_id FROM infra_links WHERE from_id = OLD.id AND kind IN ('runs_on', 'part_of')), what);
  END IF;
  RETURN OLD;
END $$;--> statement-breakpoint
CREATE TRIGGER infra_assets_production_changed BEFORE UPDATE ON "infra_assets"
  FOR EACH ROW WHEN (OLD.environment = 'prod' AND NEW.environment <> 'prod') EXECUTE FUNCTION infra_assets_production_left();--> statement-breakpoint
CREATE TRIGGER infra_assets_production_deleted BEFORE DELETE ON "infra_assets"
  FOR EACH ROW EXECUTE FUNCTION infra_assets_production_left();--> statement-breakpoint
CREATE FUNCTION infra_links_production_left() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  what text;
BEGIN
  IF OLD.kind IN ('runs_on', 'part_of') THEN
    what := infra_carries_production(OLD.from_id);
    IF what IS NOT NULL THEN
      PERFORM infra_note_production_left(ARRAY[OLD.to_id], what);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER infra_links_production_left BEFORE UPDATE OR DELETE ON "infra_links"
  FOR EACH ROW EXECUTE FUNCTION infra_links_production_left();--> statement-breakpoint
CREATE FUNCTION infra_ssh_hosts_production_left() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  what text := infra_carries_production(OLD.asset_id);
BEGIN
  IF what IS NOT NULL THEN
    PERFORM infra_note_production_left(ARRAY[OLD.asset_id], what);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER infra_ssh_hosts_production_moved BEFORE UPDATE ON "infra_ssh_hosts"
  FOR EACH ROW WHEN (OLD.address IS DISTINCT FROM NEW.address OR OLD.site_id IS DISTINCT FROM NEW.site_id) EXECUTE FUNCTION infra_ssh_hosts_production_left();--> statement-breakpoint
CREATE TRIGGER infra_ssh_hosts_production_gone BEFORE DELETE ON "infra_ssh_hosts"
  FOR EACH ROW EXECUTE FUNCTION infra_ssh_hosts_production_left();
