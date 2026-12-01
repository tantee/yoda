CREATE TABLE "channel_chat_batches" (
	"person_id" uuid PRIMARY KEY NOT NULL,
	"channel" text NOT NULL,
	"external_id" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"first_seq" bigint NOT NULL,
	"last_message_id" uuid NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"reply_token" text,
	"reply_token_at" timestamp with time zone,
	CONSTRAINT "channel_chat_batches_channel_check" CHECK ("channel_chat_batches"."channel" in ('line', 'telegram'))
);
--> statement-breakpoint
CREATE TABLE "channel_chat_prefs" (
	"person_id" uuid PRIMARY KEY NOT NULL,
	"files_no_ai" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "source" text DEFAULT 'web' NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_chat_batches" ADD CONSTRAINT "channel_chat_batches_last_message_id_messages_id_fk" FOREIGN KEY ("last_message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_chat_prefs" ADD CONSTRAINT "channel_chat_prefs_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_source_external_unique" ON "messages" USING btree ("source","external_id") WHERE "messages"."external_id" is not null;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_source_check" CHECK ("messages"."source" in ('web', 'line', 'telegram'));