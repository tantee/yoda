ALTER TABLE "runners" ALTER COLUMN "account_type" DROP NOT NULL;--> statement-breakpoint
-- An infra runner runs no AI: the account type it was given before 1.116.3 goes.
UPDATE "runners" SET "account_type" = NULL WHERE "kind" = 'infra';--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_account_type_kind_check" CHECK (("runners"."kind" = 'infra') = ("runners"."account_type" is null));
