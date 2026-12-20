CREATE TABLE "server_ops_windows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" text,
	"tag" text,
	"days" integer[] NOT NULL,
	"start" text NOT NULL,
	"end" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_ops_windows_scope_check" CHECK (("server_ops_windows"."environment" is null) <> ("server_ops_windows"."tag" is null)),
	CONSTRAINT "server_ops_windows_time_check" CHECK ("server_ops_windows"."end" > "server_ops_windows"."start")
);
--> statement-breakpoint
ALTER TABLE "server_runs" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "server_runs" ADD COLUMN "urgent_by" uuid;--> statement-breakpoint
ALTER TABLE "server_runs" ADD COLUMN "urgent_reason" text;--> statement-breakpoint
ALTER TABLE "server_ops_windows" ADD CONSTRAINT "server_ops_windows_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_runs" ADD CONSTRAINT "server_runs_urgent_by_people_id_fk" FOREIGN KEY ("urgent_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "server_runs_due_idx" ON "server_runs" USING btree ("status","not_before");--> statement-breakpoint
-- Who started a run outside its window, and why, never changes once set (audited as infra.ops.urgent).
CREATE FUNCTION server_runs_urgent_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.urgent_reason IS NOT NULL AND (NEW.urgent_reason IS DISTINCT FROM OLD.urgent_reason
     OR (NEW.urgent_by IS DISTINCT FROM OLD.urgent_by AND NEW.urgent_by IS NOT NULL)) THEN
    RAISE EXCEPTION 'an urgent start does not change once recorded';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER server_runs_urgent_fixed BEFORE UPDATE ON "server_runs"
  FOR EACH ROW EXECUTE FUNCTION server_runs_urgent_fixed();
