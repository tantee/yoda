CREATE TABLE "infra_setup_links" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"site_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"sudo_mode" text NOT NULL,
	"script_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"fetches" integer DEFAULT 0 NOT NULL,
	"last_fetched_at" timestamp with time zone,
	"last_fetched_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "infra_setup_links_sudo_check" CHECK ("infra_setup_links"."sudo_mode" in ('none', 'full'))
);
--> statement-breakpoint
ALTER TABLE "infra_setup_links" ADD CONSTRAINT "infra_setup_links_asset_id_infra_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."infra_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_setup_links" ADD CONSTRAINT "infra_setup_links_site_id_infra_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."infra_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "infra_setup_links" ADD CONSTRAINT "infra_setup_links_credential_id_infra_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."infra_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_setup_links_token_idx" ON "infra_setup_links" USING btree ("token_hash");