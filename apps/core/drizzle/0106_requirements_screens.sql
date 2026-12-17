CREATE TABLE "workspace_alternatives" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"head_n" integer NOT NULL,
	"from_n" integer NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_alternatives_state_check" CHECK ("workspace_alternatives"."state" in ('open', 'parked', 'adopted'))
);
--> statement-breakpoint
CREATE TABLE "workspace_screen_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"screen_id" uuid,
	"screen_key" text,
	"state" text,
	"x" real,
	"y" real,
	"element_id" text,
	"body" text NOT NULL,
	"author_id" uuid,
	"author_kind" text NOT NULL,
	"task_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_screen_pins_author_check" CHECK ("workspace_screen_pins"."author_kind" in ('staff', 'requester')),
	CONSTRAINT "workspace_screen_pins_status_check" CHECK ("workspace_screen_pins"."status" in ('open', 'sent', 'question', 'resolved')),
	CONSTRAINT "workspace_screen_pins_point_check" CHECK (("workspace_screen_pins"."x" is null or ("workspace_screen_pins"."x" >= 0 and "workspace_screen_pins"."x" <= 1)) and ("workspace_screen_pins"."y" is null or ("workspace_screen_pins"."y" >= 0 and "workspace_screen_pins"."y" <= 1)))
);
--> statement-breakpoint
CREATE TABLE "workspace_screens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"screen_key" text NOT NULL,
	"round" integer NOT NULL,
	"version_n" integer,
	"alternative_id" uuid,
	"source" text NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"html" text,
	"states" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"image_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"agent_task_id" uuid,
	"person_id" uuid,
	"day" date,
	"calls" integer DEFAULT 1 NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_screens_round" UNIQUE("workspace_id","screen_key","round"),
	CONSTRAINT "workspace_screens_source_check" CHECK ("workspace_screens"."source" in ('sketch', 'runner')),
	CONSTRAINT "workspace_screens_status_check" CHECK ("workspace_screens"."status" in ('ready', 'pending', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "workspace_versions" DROP CONSTRAINT "workspace_versions_source_check";--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD COLUMN "alternative_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD COLUMN "alternative_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_alternatives" ADD CONSTRAINT "workspace_alternatives_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_alternatives" ADD CONSTRAINT "workspace_alternatives_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screen_pins" ADD CONSTRAINT "workspace_screen_pins_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screen_pins" ADD CONSTRAINT "workspace_screen_pins_screen_id_workspace_screens_id_fk" FOREIGN KEY ("screen_id") REFERENCES "public"."workspace_screens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screen_pins" ADD CONSTRAINT "workspace_screen_pins_author_id_people_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screen_pins" ADD CONSTRAINT "workspace_screen_pins_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screen_pins" ADD CONSTRAINT "workspace_screen_pins_message_id_workspace_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."workspace_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screens" ADD CONSTRAINT "workspace_screens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screens" ADD CONSTRAINT "workspace_screens_alternative_id_workspace_alternatives_id_fk" FOREIGN KEY ("alternative_id") REFERENCES "public"."workspace_alternatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screens" ADD CONSTRAINT "workspace_screens_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_screens" ADD CONSTRAINT "workspace_screens_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_alternatives_ws_idx" ON "workspace_alternatives" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "workspace_screen_pins_ws_idx" ON "workspace_screen_pins" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "workspace_screens_day_idx" ON "workspace_screens" USING btree ("workspace_id","day") WHERE "workspace_screens"."source" = 'sketch';--> statement-breakpoint
CREATE INDEX "workspace_screens_task_idx" ON "workspace_screens" USING btree ("agent_task_id") WHERE "workspace_screens"."agent_task_id" is not null;--> statement-breakpoint
ALTER TABLE "workspace_messages" ADD CONSTRAINT "workspace_messages_alternative_id_workspace_alternatives_id_fk" FOREIGN KEY ("alternative_id") REFERENCES "public"."workspace_alternatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_alternative_id_workspace_alternatives_id_fk" FOREIGN KEY ("alternative_id") REFERENCES "public"."workspace_alternatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_versions" ADD CONSTRAINT "workspace_versions_source_check" CHECK ("workspace_versions"."source" in ('seed', 'chat', 'edit', 'restore', 'answers', 'rebase', 'alternative'));