CREATE TABLE "request_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"agent_task_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"attachment_id" uuid,
	"text" text,
	"shared_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_shares_kind_check" CHECK ("request_shares"."kind" in ('artifact', 'summary')),
	CONSTRAINT "request_shares_shape_check" CHECK (("request_shares"."kind" = 'artifact' and "request_shares"."attachment_id" is not null and "request_shares"."text" is null) or ("request_shares"."kind" = 'summary' and "request_shares"."attachment_id" is null and "request_shares"."text" is not null))
);
--> statement-breakpoint
ALTER TABLE "request_shares" ADD CONSTRAINT "request_shares_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_shares" ADD CONSTRAINT "request_shares_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_shares" ADD CONSTRAINT "request_shares_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_shares" ADD CONSTRAINT "request_shares_shared_by_people_id_fk" FOREIGN KEY ("shared_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_shares_work_item_idx" ON "request_shares" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_shares_attachment_uq" ON "request_shares" USING btree ("work_item_id","attachment_id");