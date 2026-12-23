ALTER TABLE "intake_sessions" ADD COLUMN "attachment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "card_answer" jsonb;--> statement-breakpoint
-- Existing open drafts keep the files they already had (the old rule scanned from their first message).
UPDATE "intake_sessions" AS s
SET "attachment_ids" = COALESCE((
  SELECT array_agg(DISTINCT a.id)
  FROM "messages" AS m
  CROSS JOIN LATERAL unnest(m."attachment_ids") AS f(id)
  JOIN "attachments" AS a ON a.id = f.id AND a."uploaded_by" = s."person_id"
  WHERE m."conversation_id" = s."conversation_id"
    AND m."author_kind" = 'person'
    AND m."author_id" = s."person_id"
    AND m."seq" >= s."from_seq"
), '{}'::uuid[])
WHERE s."state" IN ('collecting', 'waiting', 'summarised');
