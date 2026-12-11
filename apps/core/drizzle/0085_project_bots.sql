CREATE TABLE "project_bot_bind_codes" (
	"code" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "project_bot_groups" (
	"group_id" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"channel" text DEFAULT 'line' NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"bound_by" uuid,
	"bound_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_bot_groups_kind_check" CHECK ("project_bot_groups"."kind" in ('group', 'room')),
	CONSTRAINT "project_bot_groups_channel_check" CHECK ("project_bot_groups"."channel" in ('line', 'telegram'))
);
--> statement-breakpoint
CREATE TABLE "project_bot_links" (
	"project_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"external_id" text NOT NULL,
	"person_id" uuid NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_bot_links_project_id_channel_external_id_pk" PRIMARY KEY("project_id","channel","external_id"),
	CONSTRAINT "project_bot_links_person_unique" UNIQUE("project_id","channel","person_id"),
	CONSTRAINT "project_bot_links_channel_check" CHECK ("project_bot_links"."channel" in ('line', 'telegram'))
);
--> statement-breakpoint
CREATE TABLE "project_bots" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"display_name" text,
	"greeting" text,
	"avatar" "bytea",
	"avatar_type" text,
	"avatar_version" integer DEFAULT 0 NOT NULL,
	"web" boolean DEFAULT true NOT NULL,
	"line_groups" boolean DEFAULT true NOT NULL,
	"line_oa" boolean DEFAULT false NOT NULL,
	"oa_webhook_key" text,
	"oa_secret_blob" "bytea",
	"oa_secret_key_id" text,
	"oa_token_blob" "bytea",
	"oa_token_key_id" text,
	"oa_bot_user_id" text,
	"oa_basic_id" text,
	"oa_display_name" text,
	"oa_checked_at" timestamp with time zone,
	"oa_check_result" text,
	"telegram_groups" boolean DEFAULT true NOT NULL,
	"telegram_bot" boolean DEFAULT false NOT NULL,
	"tg_webhook_key" text,
	"tg_token_blob" "bytea",
	"tg_token_key_id" text,
	"tg_secret_blob" "bytea",
	"tg_secret_key_id" text,
	"tg_bot_id" text,
	"tg_username" text,
	"tg_name" text,
	"tg_checked_at" timestamp with time zone,
	"tg_check_result" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "project_bots_oa_webhook_key_unique" UNIQUE("oa_webhook_key"),
	CONSTRAINT "project_bots_tg_webhook_key_unique" UNIQUE("tg_webhook_key"),
	CONSTRAINT "project_bots_tg_bot_id_unique" UNIQUE("tg_bot_id")
);
--> statement-breakpoint
ALTER TABLE "channel_chat_batches" DROP CONSTRAINT "channel_chat_batches_pkey";--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD COLUMN "id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD COLUMN "route" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_person_id_route_pk" PRIMARY KEY("person_id","route");--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD COLUMN "sender_external_id" text;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD COLUMN "bot_project_id" uuid;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD COLUMN "oa_project_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "bot_project_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "bot_group" text;--> statement-breakpoint
ALTER TABLE "project_bot_bind_codes" ADD CONSTRAINT "project_bot_bind_codes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bot_bind_codes" ADD CONSTRAINT "project_bot_bind_codes_created_by_people_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bot_groups" ADD CONSTRAINT "project_bot_groups_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bot_groups" ADD CONSTRAINT "project_bot_groups_bound_by_people_id_fk" FOREIGN KEY ("bound_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bot_links" ADD CONSTRAINT "project_bot_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bot_links" ADD CONSTRAINT "project_bot_links_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bots" ADD CONSTRAINT "project_bots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_bots" ADD CONSTRAINT "project_bots_updated_by_people_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_bot_bind_codes_project_idx" ON "project_bot_bind_codes" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_bot_groups_project_idx" ON "project_bot_groups" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_bot_project_id_projects_id_fk" FOREIGN KEY ("bot_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_oa_project_id_projects_id_fk" FOREIGN KEY ("oa_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bot_project_id_projects_id_fk" FOREIGN KEY ("bot_project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_bot_open_unique" ON "conversations" USING btree ("owner_id","bot_project_id",coalesce("bot_group", '')) WHERE "conversations"."bot_project_id" is not null and "conversations"."archived_at" is null;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_id_unique" UNIQUE("id");--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bot_kind_check" CHECK ("conversations"."bot_project_id" is null or "conversations"."kind" = 'personal');