ALTER TABLE "runners" ADD COLUMN "update_state" jsonb;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "update_turn_until" timestamp with time zone;