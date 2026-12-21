ALTER TABLE "infra_runner_keys" ADD COLUMN "confirmed_via" text;--> statement-breakpoint
ALTER TABLE "runner_pairings" ADD COLUMN "infra_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_pairings" ADD COLUMN "infra_apply" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_pairings" ADD COLUMN "infra_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runner_pairings" ADD COLUMN "site_id" uuid;--> statement-breakpoint
ALTER TABLE "runner_pairings" ADD CONSTRAINT "runner_pairings_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD CONSTRAINT "infra_runner_keys_confirmed_via_check" CHECK ("infra_runner_keys"."confirmed_via" is null or "infra_runner_keys"."confirmed_via" in ('pairing', 'fingerprint'));--> statement-breakpoint
UPDATE "infra_runner_keys" SET "confirmed_via" = 'fingerprint' WHERE "status" = 'confirmed';