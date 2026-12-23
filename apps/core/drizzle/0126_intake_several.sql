ALTER TABLE "intake_sessions" DROP CONSTRAINT "intake_sessions_state_check";--> statement-breakpoint
DROP INDEX "intake_sessions_one_open";--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "intake_sessions_one_collecting" ON "intake_sessions" USING btree ("conversation_id") WHERE "intake_sessions"."state" = 'collecting';--> statement-breakpoint
ALTER TABLE "intake_sessions" ADD CONSTRAINT "intake_sessions_state_check" CHECK ("intake_sessions"."state" in ('collecting', 'waiting', 'summarised', 'confirmed', 'cancelled'));