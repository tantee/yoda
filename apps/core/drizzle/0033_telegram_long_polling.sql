CREATE TABLE "telegram_poll_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"bot_key" text,
	"next_offset" bigint,
	"last_poll_at" timestamp with time zone,
	"last_update_at" timestamp with time zone,
	"last_error_code" text,
	"last_error_message" text,
	"last_error_at" timestamp with time zone,
	CONSTRAINT "telegram_poll_state_single_row" CHECK ("telegram_poll_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "telegram_updates_seen" (
	"bot_key" text NOT NULL,
	"update_id" bigint NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_updates_seen_bot_key_update_id_pk" PRIMARY KEY("bot_key","update_id")
);
--> statement-breakpoint
CREATE INDEX "telegram_updates_seen_seen_at_idx" ON "telegram_updates_seen" USING btree ("seen_at");