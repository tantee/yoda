CREATE TABLE "runner_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"runner_id" uuid NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"changes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "department_settings" ALTER COLUMN "chat_agent" SET DEFAULT '{"maxSteps":30,"maxSeconds":240,"maxTokens":200000,"reasoning":"medium"}'::jsonb;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "chat_agent" SET DEFAULT '{"maxSteps":null,"maxSeconds":null,"maxTokens":null,"reasoning":null}'::jsonb;--> statement-breakpoint
ALTER TABLE "runner_changes" ADD CONSTRAINT "runner_changes_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_changes" ADD CONSTRAINT "runner_changes_actor_id_people_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_changes_runner_idx" ON "runner_changes" USING btree ("runner_id","created_at");