CREATE TABLE "infra_patient_marks_lifted" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"asset_id" uuid NOT NULL,
	"asset_name" text NOT NULL,
	"site_id" uuid,
	"address" text,
	"how" text NOT NULL,
	"reason" text,
	"by" uuid,
	CONSTRAINT "infra_patient_marks_lifted_how_check" CHECK ("infra_patient_marks_lifted"."how" in ('cleared', 'deleted', 'moved', 'unlinked'))
);
--> statement-breakpoint
ALTER TABLE "department_settings" ADD COLUMN "one_admin_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "server_plan_approvals" ADD COLUMN "alone" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "infra_patient_marks_lifted_at_idx" ON "infra_patient_marks_lifted" USING btree ("at");--> statement-breakpoint
ALTER TABLE "server_plan_approvals" ADD CONSTRAINT "server_plan_approvals_alone_check" CHECK (not "server_plan_approvals"."alone" or ("server_plan_approvals"."decision" = 'approve' and coalesce("server_plan_approvals"."reason", '') <> ''));