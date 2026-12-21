CREATE TABLE "infra_peer_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"from_runner_id" uuid NOT NULL,
	"from_fingerprint" text NOT NULL,
	"to_runner_id" uuid NOT NULL,
	"to_fingerprint" text NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_peer_messages_kind_check" CHECK ("infra_peer_messages"."kind" in ('join', 'accept', 'refuse', 'introduce'))
);
--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD COLUMN "peers" text[];--> statement-breakpoint
ALTER TABLE "infra_runner_keys" ADD COLUMN "peers_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "infra_peer_messages" ADD CONSTRAINT "infra_peer_messages_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_peer_messages" ADD CONSTRAINT "infra_peer_messages_from_runner_id_runners_id_fk" FOREIGN KEY ("from_runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_peer_messages" ADD CONSTRAINT "infra_peer_messages_to_runner_id_runners_id_fk" FOREIGN KEY ("to_runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "infra_peer_messages_to_idx" ON "infra_peer_messages" USING btree ("to_runner_id","created_at");