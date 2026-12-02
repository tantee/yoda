ALTER TABLE "agent_runs" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "held_seconds" integer DEFAULT 0 NOT NULL;