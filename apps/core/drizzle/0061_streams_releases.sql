CREATE TABLE "release_items" (
	"release_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"position" integer,
	"held_reason" text,
	"held_by" uuid,
	"manual" boolean DEFAULT false NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "release_items_release_id_work_item_id_pk" PRIMARY KEY("release_id","work_item_id")
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"version" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"target_date" date,
	"state" text DEFAULT 'planning' NOT NULL,
	"branch" text,
	"changelog_th" text DEFAULT '' NOT NULL,
	"changelog_en" text DEFAULT '' NOT NULL,
	"merge" jsonb DEFAULT '{"state":"idle","order":[],"done":[],"stoppedAt":null,"reason":null,"by":null}'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "releases_project_version_unique" UNIQUE("project_id","version"),
	CONSTRAINT "releases_state_check" CHECK ("releases"."state" in ('planning', 'frozen', 'testing', 'released'))
);
--> statement-breakpoint
CREATE TABLE "streams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name_th" text NOT NULL,
	"name_en" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"lead_id" uuid,
	"status" text DEFAULT 'planning' NOT NULL,
	"branch_mode" text DEFAULT 'trunk' NOT NULL,
	"branch_created_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "streams_project_key_unique" UNIQUE("project_id","key"),
	CONSTRAINT "streams_status_check" CHECK ("streams"."status" in ('planning', 'active', 'awaiting_release', 'released', 'paused')),
	CONSTRAINT "streams_branch_mode_check" CHECK ("streams"."branch_mode" in ('trunk', 'stream')),
	CONSTRAINT "streams_key_check" CHECK ("streams"."key" ~ '^[a-z0-9][a-z0-9-]{0,39}$')
);
--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "target_branch" text;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "behind_by" integer;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "has_conflicts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "changed_files" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "merge_requests" ADD COLUMN "health_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "release_branches" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "stream_id" uuid;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "feature_flag" text;--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "breaking" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "release_items" ADD CONSTRAINT "release_items_release_id_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."releases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_items" ADD CONSTRAINT "release_items_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_items" ADD CONSTRAINT "release_items_held_by_people_id_fk" FOREIGN KEY ("held_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_items" ADD CONSTRAINT "release_items_added_by_people_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "streams" ADD CONSTRAINT "streams_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "streams" ADD CONSTRAINT "streams_lead_id_people_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "streams" ADD CONSTRAINT "streams_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "release_items_item_idx" ON "release_items" USING btree ("work_item_id");--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_stream_id_streams_id_fk" FOREIGN KEY ("stream_id") REFERENCES "public"."streams"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_items_stream_idx" ON "work_items" USING btree ("stream_id");