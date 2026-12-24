CREATE TABLE "design_review_answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"question_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"ask" text NOT NULL,
	"text" text NOT NULL,
	"person_id" uuid,
	"day" text NOT NULL,
	"verdict" text,
	"failed" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_review_answers_kind_check" CHECK ("design_review_answers"."kind" in ('answer', 'settle'))
);
--> statement-breakpoint
CREATE TABLE "design_review_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"question" text NOT NULL,
	"ask" text NOT NULL,
	"why" text DEFAULT '' NOT NULL,
	"area" text NOT NULL,
	"severity" text NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"by_runner" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_review_questions_state_check" CHECK ("design_review_questions"."state" in ('open', 'checking', 'resolved', 'dropped'))
);
--> statement-breakpoint
CREATE TABLE "design_reviews" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"body" jsonb,
	"gaps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"basis" text,
	"design_n" integer,
	"model" text,
	"day" text NOT NULL,
	"runs" integer DEFAULT 1 NOT NULL,
	"requested_by" uuid,
	"requested_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone,
	"runner" jsonb,
	"runner_by" uuid,
	"agent_task_id" uuid
);
--> statement-breakpoint
ALTER TABLE "design_review_answers" ADD CONSTRAINT "design_review_answers_question_id_design_review_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."design_review_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_review_answers" ADD CONSTRAINT "design_review_answers_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_review_questions" ADD CONSTRAINT "design_review_questions_task_id_design_reviews_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."design_reviews"("task_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_reviews" ADD CONSTRAINT "design_reviews_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_reviews" ADD CONSTRAINT "design_reviews_requested_by_people_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_reviews" ADD CONSTRAINT "design_reviews_runner_by_people_id_fk" FOREIGN KEY ("runner_by") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_reviews" ADD CONSTRAINT "design_reviews_agent_task_id_agent_tasks_id_fk" FOREIGN KEY ("agent_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "design_review_answers_seq_idx" ON "design_review_answers" USING btree ("question_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "design_review_questions_n_idx" ON "design_review_questions" USING btree ("task_id","n");