ALTER TABLE "people" ADD COLUMN "first_sign_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "added_by" uuid;--> statement-breakpoint
ALTER TABLE "people" ADD CONSTRAINT "people_added_by_people_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Everyone in Yoda so far signed in to get there.
UPDATE "people" SET "first_sign_in_at" = "created_at" WHERE "first_sign_in_at" IS NULL;
