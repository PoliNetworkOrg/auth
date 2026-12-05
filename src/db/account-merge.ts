import { bigint, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { user } from "./auth-schema";

/**
 * Subjects that no longer exist because their user was merged into another one
 * (`src/auth/account-merge.ts`). Other services and old audit entries still name them, so they
 * resolve to the user they became. `into_user_id` always names a live user: a later merge of
 * that user repoints its aliases, and deleting it removes them with it.
 */
export const mergedSubject = pgTable(
  "merged_subject",
  {
    subject: text().primaryKey(),
    intoUserId: text("into_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mergedAt: timestamp("merged_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("merged_subject_into_idx").on(table.intoUserId)],
);

/**
 * `account-merged` events waiting to be sent to the backend by the access dispatcher. Unlike
 * access changes, which coalesce because each one only says "read the snapshot again", every
 * merge is its own event, and they're sent one at a time in `seq` order: a later merge may
 * build on an earlier one (B into A, then A into C).
 */
export const accountMergeOutbox = pgTable("account_merge_outbox", {
  seq: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  /** The event's `jti`, the same on every attempt so the receiver can drop a replay. */
  eventId: text("event_id").notNull().unique(),
  fromSubject: text("from_subject").notNull(),
  intoSubject: text("into_subject").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  attempts: integer().default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
});
