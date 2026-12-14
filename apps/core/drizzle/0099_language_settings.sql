CREATE TABLE "ai_originals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"text_hash" text NOT NULL,
	"project_id" uuid,
	"lang" text NOT NULL,
	"original" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_translation_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"actor" text,
	"run_id" uuid,
	"kind" text NOT NULL,
	"parts" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_translations" (
	"hash" text PRIMARY KEY NOT NULL,
	"lang" text NOT NULL,
	"text" text,
	"state" text DEFAULT 'done' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "language" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tool_approvals" ADD COLUMN "shown" jsonb;--> statement-breakpoint
ALTER TABLE "ai_originals" ADD CONSTRAINT "ai_originals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_translation_log" ADD CONSTRAINT "ai_translation_log_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_translation_log_project_idx" ON "ai_translation_log" USING btree ("project_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "ai_translation_log_actor_idx" ON "ai_translation_log" USING btree ("actor","kind","created_at");