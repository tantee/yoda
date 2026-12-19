CREATE TABLE "account_credential_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"keycloak_sub" text NOT NULL,
	"username" text NOT NULL,
	"kind" text NOT NULL,
	"set_by" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_credential_sets_kind_check" CHECK ("account_credential_sets"."kind" in ('created', 'password'))
);
--> statement-breakpoint
ALTER TABLE "extension_grants" DROP CONSTRAINT "extension_grants_revoke_reason_check";--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "first_sign_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "added_by" uuid;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "account_disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_credential_sets" ADD CONSTRAINT "account_credential_sets_set_by_people_id_fk" FOREIGN KEY ("set_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_credential_sets_sub_idx" ON "account_credential_sets" USING btree ("keycloak_sub","at");--> statement-breakpoint
CREATE INDEX "account_credential_sets_username_idx" ON "account_credential_sets" USING btree ("username","at");--> statement-breakpoint
ALTER TABLE "people" ADD CONSTRAINT "people_added_by_people_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extension_grants" ADD CONSTRAINT "extension_grants_revoke_reason_check" CHECK ("extension_grants"."revoke_reason" in ('user', 'admin', 'admin_all', 'reuse_detected', 'extension_not_allowed', 'not_staff', 'account_disabled'));--> statement-breakpoint
-- Everyone in Yoda so far signed in to get there.
UPDATE "people" SET "first_sign_in_at" = "created_at" WHERE "first_sign_in_at" IS NULL;
