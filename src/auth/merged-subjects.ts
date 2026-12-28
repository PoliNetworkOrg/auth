import { eq, inArray } from "drizzle-orm";
import { db } from "../db/index";
import { mergedSubject, user } from "../db/schema";

type Reader = Pick<typeof db, "select">;

/**
 * The user `subject` is now: itself while it exists, the user it was merged into when it was
 * merged away, or null when neither. Other services and old audit entries keep subjects of
 * merged users; this is how they still find the person.
 */
export async function resolveSubject(subject: string, reader: Reader = db) {
  const [live] = await reader.select({ id: user.id }).from(user).where(eq(user.id, subject));
  if (live) return live.id;
  const [alias] = await reader
    .select({ into: mergedSubject.intoUserId })
    .from(mergedSubject)
    .where(eq(mergedSubject.subject, subject));
  return alias?.into ?? null;
}

/** The subjects merged into `userId`, oldest first: the person's former identifiers. */
export async function mergedSubjectsOf(userId: string, reader: Reader = db) {
  const rows = await reader
    .select({ subject: mergedSubject.subject })
    .from(mergedSubject)
    .where(eq(mergedSubject.intoUserId, userId))
    .orderBy(mergedSubject.mergedAt);
  return rows.map((row) => row.subject);
}

/**
 * The names of subjects that were merged away, as the users they became are called now: for
 * pages that show who did something (`assignedBy`, say) and find no user by that ID.
 */
export async function mergedSubjectNames(subjects: readonly string[], reader: Reader = db) {
  if (!subjects.length) return new Map<string, { id: string; name: string }>();
  const rows = await reader
    .select({ subject: mergedSubject.subject, id: user.id, name: user.name })
    .from(mergedSubject)
    .innerJoin(user, eq(user.id, mergedSubject.intoUserId))
    .where(inArray(mergedSubject.subject, [...subjects]));
  return new Map(rows.map((row) => [row.subject, { id: row.id, name: row.name }]));
}
