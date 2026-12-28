-- Account merges (`src/auth/account-merge.ts`): the subjects merged away, resolving to the user
-- they became, and the `account-merged` events waiting for the access dispatcher.
CREATE TABLE "account_merge_outbox" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "account_merge_outbox_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"from_subject" text NOT NULL,
	"into_subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_merge_outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "merged_subject" (
	"subject" text PRIMARY KEY NOT NULL,
	"into_user_id" text NOT NULL,
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "merged_subject" ADD CONSTRAINT "merged_subject_into_user_id_user_id_fk" FOREIGN KEY ("into_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "merged_subject_into_idx" ON "merged_subject" USING btree ("into_user_id");