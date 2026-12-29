import { groupListings, traitConditions, searchCondition } from "./people-search";
import type { FieldErrors } from "@/lib/action-error";
import { contactEmails } from "./contact-email";
import { inheritedBuiltInRoleChanges, mayDelegateMutation } from "./rbac-delegation";
import {
  PEOPLE_BINDING_PATTERN,
  peopleBindingBuiltInProblem,
  peopleBindingProblem,
} from "./people-binding";
import { logAuthorizationDenial } from "./denial-log";
import { resolveSubject } from "./merged-subjects";
import { readIdentitySubject, refreshIdentityMembership } from "./identity-subject";
import type { IdentityClaims } from "./policy";
import { randomUUID } from "node:crypto";
import { and, countDistinct, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/index";
import { authorizationMutationLock } from "../db/security-lock";
import {
  rbacAuditEvent,
  permission,
  permissionImplication,
  role,
  roleParent,
  rolePermission,
  user,
  userRole,
} from "../db/schema";
import {
  type ManagedPermissionKey,
  type ResolvedAccess,
  type PermissionDraft,
  type PermissionSummary,
  type RbacCatalog,
  type RoleDraft,
  type RoleMemberPage,
  type RoleSummary,
  type UserSearchResult,
  MASTER_ADMIN_ROLE_KEY,
  hasDraftErrors,
  MASTER_ASSIGNED_ROLE_KEYS,
  takesHandAssignments,
  catalogForIdpPermissions,
  inheritedBuiltInRoles,
  normalizePermissionDraft,
  normalizeRoleDraft,
  resolveAccess,
  roleNames,
  validatePermissionDraft,
  validateRoleDraft,
  withIntrinsicImplications,
} from "./rbac";

export class RbacError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields?: FieldErrors,
  ) {
    super(message);
  }
}

/** Anything that can run the catalog queries: the pool, or an open transaction. */
type CatalogReader = Pick<typeof db, "select">;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Expand hand-made assignments through the role hierarchy. UNION deduplicates paths and
 * terminates even if legacy edges contain a cycle. Keep the source role to explain inherited
 * membership without treating it as a removable assignment on the parent.
 * Managed roles take hand-made rows only where `handAssignableRole` allows; the rest come from identity evidence.
 */
const effectiveRoleAssignments = sql`(
  with recursive membership_paths(user_id, role_id, source_role_id) as (
    select ${userRole.userId}, ${userRole.roleId}, ${userRole.roleId}
    from ${userRole}
    inner join ${role} on ${role.id} = ${userRole.roleId}
    where ${handAssignableRole()}
    union
    select paths.user_id, ${roleParent.parentRoleId}, paths.source_role_id
    from membership_paths paths
    inner join ${roleParent} on ${roleParent.roleId} = paths.role_id
    inner join ${role} parent on parent.id = ${roleParent.parentRoleId}
    where parent.key <> ${MASTER_ADMIN_ROLE_KEY}
  )
  select * from membership_paths
) membership`;
const membershipUserId = sql<string>`membership.user_id`;
const membershipRoleId = sql<string>`membership.role_id`;
const membershipSourceRoleId = sql<string>`membership.source_role_id`;

// Read one query at a time: `db` may be an open transaction, and a transaction is a single
// PostgreSQL session that cannot run overlapping queries.
export async function readCatalog(db: CatalogReader): Promise<RbacCatalog> {
  const roles = await db.select().from(role).orderBy(role.key);
  const permissions = await db.select().from(permission).orderBy(permission.key);
  const rolePermissions = await db
    .select({
      roleId: rolePermission.roleId,
      permissionKey: permission.key,
      granted: rolePermission.granted,
    })
    .from(rolePermission)
    .innerJoin(permission, eq(permission.id, rolePermission.permissionId));
  const roleParents = await db
    .select({ roleId: roleParent.roleId, parentKey: role.key })
    .from(roleParent)
    .innerJoin(role, eq(role.id, roleParent.parentRoleId));
  const implications = await db
    .select({ permissionId: permissionImplication.permissionId, impliedKey: permission.key })
    .from(permissionImplication)
    .innerJoin(permission, eq(permission.id, permissionImplication.impliedPermissionId));
  // Paths still pass through roles that take no assignments, so their ancestors are counted,
  // but those roles themselves keep the zero count `RoleSummary.memberCount` promises.
  const members = await db
    .select({ roleId: membershipRoleId, members: countDistinct(membershipUserId) })
    .from(effectiveRoleAssignments)
    .innerJoin(role, eq(role.id, membershipRoleId))
    .where(handAssignableRole())
    .groupBy(membershipRoleId);

  const collect = <T>(rows: T[], keyOf: (row: T) => string, valueOf: (row: T) => string) => {
    const grouped = new Map<string, string[]>();
    for (const row of rows) {
      const list = grouped.get(keyOf(row));
      if (list) list.push(valueOf(row));
      else grouped.set(keyOf(row), [valueOf(row)]);
    }
    for (const list of grouped.values()) list.sort();
    return grouped;
  };

  const permissionsByRole = collect(
    rolePermissions.filter((row) => row.granted),
    (row) => row.roleId,
    (row) => row.permissionKey,
  );
  const deniedByRole = collect(
    rolePermissions.filter((row) => !row.granted),
    (row) => row.roleId,
    (row) => row.permissionKey,
  );
  const parentsByRole = collect(
    roleParents,
    (row) => row.roleId,
    (row) => row.parentKey,
  );
  const impliedByPermission = collect(
    implications,
    (row) => row.permissionId,
    (row) => row.impliedKey,
  );
  const memberCounts = new Map(members.map((row) => [row.roleId, row.members]));
  const rolesPerPermission = new Map<string, number>();
  for (const row of rolePermissions.filter((row) => row.granted))
    rolesPerPermission.set(row.permissionKey, (rolesPerPermission.get(row.permissionKey) ?? 0) + 1);

  return {
    roles: roles.map((row): RoleSummary => ({
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      managed: row.managed,
      sourceState: row.sourceState,
      permissions: permissionsByRole.get(row.id) ?? [],
      deniedPermissions: deniedByRole.get(row.id) ?? [],
      parents: parentsByRole.get(row.id) ?? [],
      memberCount: memberCounts.get(row.id) ?? 0,
      peopleBinding: row.peopleBinding,
      createdAt: row.createdAt?.toISOString() ?? null,
      updatedAt: row.updatedAt?.toISOString() ?? null,
    })),
    permissions: permissions.map((row): PermissionSummary => ({
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      managed: row.managed,
      implies: withIntrinsicImplications(row.key, impliedByPermission.get(row.id) ?? []),
      roleCount: rolesPerPermission.get(row.key) ?? 0,
      createdAt: row.createdAt?.toISOString() ?? null,
      updatedAt: row.updatedAt?.toISOString() ?? null,
    })),
  };
}

/** Read guards and protected data share one database snapshot. */
export async function withAuthorizedRbacRead<T>(
  actorId: string,
  required: readonly ManagedPermissionKey[],
  read: (transaction: Transaction, catalog: RbacCatalog, access: ResolvedAccess) => Promise<T>,
): Promise<T> {
  await refreshIdentityMembership(actorId);
  return db.transaction(
    async (transaction) => {
      const subject = await readIdentitySubject(actorId, transaction);
      const catalog = await readCatalog(transaction);
      const access = resolveAccess(catalog, [
        ...(await assignedRoleKeys(actorId, catalog, transaction)),
        ...subject.roleKeys,
      ]);
      if (!required.some((key) => access.permissions.includes(key))) {
        logAuthorizationDenial(actorId, "rbac-store", required);
        throw new RbacError(403, "You do not have permission to do that.");
      }
      return read(transaction, catalog, access);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function loadCatalog(actorId: string): Promise<RbacCatalog> {
  return withAuthorizedRbacRead(
    actorId,
    ["idp:roles:read", "idp:permissions:read"],
    async (_transaction, catalog, access) => catalogForIdpPermissions(catalog, access.permissions),
  );
}

/**
 * Runs a change to the role or permission graph against the graph as it actually is.
 *
 * Both hierarchies are validated by walking the whole catalog, so validating against the
 * memoized copy would let two administrators writing at the same time each add an edge
 * that is fine on its own while the pair closes a cycle. The transaction-scoped advisory
 * lock serializes these writes across every replica, and the catalog is then re-read
 * inside the transaction so the checks see the other writer's committed work.
 */
export async function withAuthorizedRbacWrite<T>(
  actorId: string,
  required: Extract<
    ManagedPermissionKey,
    `${string}:write` | `${string}:assign` | `${string}:delete` | `${string}:bind`
  >,
  change: (
    transaction: Transaction,
    catalog: RbacCatalog,
    access: ResolvedAccess,
    heldRoleKeys: string[],
  ) => Promise<T>,
): Promise<T> {
  await refreshIdentityMembership(actorId);
  return db.transaction(
    async (transaction) => {
      await transaction.execute(authorizationMutationLock);
      const subject = await readIdentitySubject(actorId, transaction);
      const catalog = await readCatalog(transaction);
      const heldRoleKeys = [
        ...(await assignedRoleKeys(actorId, catalog, transaction)),
        ...subject.roleKeys,
      ];
      const access = resolveAccess(catalog, heldRoleKeys);
      if (!access.permissions.includes(required)) {
        logAuthorizationDenial(actorId, "rbac-store", [required]);
        throw new RbacError(403, "You do not have permission to do that.");
      }
      return change(transaction, catalog, access, heldRoleKeys);
    },
    { isolationLevel: "read committed" },
  );
}

export async function auditSnapshot(
  transaction: Transaction,
  catalog: RbacCatalog,
  operation: string,
  targetId: string,
) {
  if (operation.startsWith("permission.")) {
    const target = catalog.permissions.find((entry) => entry.id === targetId);
    return {
      target: target ?? null,
      roles: catalog.roles
        .filter((entry) => target && entry.permissions.includes(target.key))
        .map((entry) => ({ id: entry.id, permissions: entry.permissions })),
      incoming: catalog.permissions
        .filter((entry) => target && entry.implies.includes(target.key))
        .map((entry) => ({ id: entry.id, implies: entry.implies })),
    };
  }
  const target = catalog.roles.find((entry) => entry.id === targetId);
  return {
    target: target ?? null,
    children: catalog.roles
      .filter((entry) => target && entry.parents.includes(target.key))
      .map((entry) => ({ id: entry.id, parents: entry.parents })),
    assignments: await transaction.select().from(userRole).where(eq(userRole.roleId, targetId)),
  };
}

/** Editing role definitions and handing roles out are delegated separately. */
function requiredForOperation(
  operation: string,
): "idp:permissions:write" | "idp:roles:write" | "idp:roles:assign" | "idp:people:bind" {
  if (operation.startsWith("permission.")) return "idp:permissions:write";
  if (operation === "role.assign" || operation === "role.unassign") return "idp:roles:assign";
  if (operation === "role.people") return "idp:people:bind";
  return "idp:roles:write";
}

async function withRbacWriteLock<T>(
  actorId: string,
  operation: string,
  targetId: string,
  change: (transaction: Transaction, catalog: RbacCatalog, access: ResolvedAccess) => Promise<T>,
): Promise<T> {
  return withAuthorizedRbacWrite(
    actorId,
    requiredForOperation(operation),
    async (transaction, catalog, access, heldRoleKeys) => {
      const before = await auditSnapshot(transaction, catalog, operation, targetId);
      const result = await change(transaction, catalog, access);
      const next = await readCatalog(transaction);
      if (!mayDelegateMutation(catalog, next, access, operation, targetId, heldRoleKeys)) {
        logAuthorizationDenial(actorId, "rbac-store", ["bounded-delegation"]);
        const builtIn = inheritedBuiltInRoleChanges(catalog, next);
        throw new RbacError(
          403,
          builtIn.length
            ? `Only a Master Admin can change which roles give ${roleNames(next, builtIn)}.`
            : "This change exceeds your delegated authority. Ask a Master Admin.",
        );
      }
      const after = await auditSnapshot(transaction, next, operation, targetId);
      await transaction
        .insert(rbacAuditEvent)
        .values({ id: randomUUID(), actorId, operation, targetId, before, after });
      return result;
    },
  );
}

function requireRole(catalog: RbacCatalog, roleId: string) {
  const found = catalog.roles.find((entry) => entry.id === roleId);
  if (!found) throw new RbacError(404, "Role not found.");
  return found;
}

function requirePermission(catalog: RbacCatalog, permissionId: string) {
  const found = catalog.permissions.find((entry) => entry.id === permissionId);
  if (!found) throw new RbacError(404, "Permission not found.");
  return found;
}

function idsForPermissionKeys(catalog: RbacCatalog, keys: string[]) {
  return keys.map((key) => {
    const found = catalog.permissions.find((entry) => entry.key === key);
    if (!found) throw new RbacError(400, `Unknown permission ${key}.`);
    return found.id;
  });
}

function idsForRoleKeys(catalog: RbacCatalog, keys: string[]) {
  return keys.map((key) => {
    const found = catalog.roles.find((entry) => entry.key === key);
    if (!found) throw new RbacError(400, `Unknown role ${key}.`);
    return found.id;
  });
}

/**
 * A role People manages must never come to carry this identity provider's own rights, directly,
 * through a parent or through an implication: People writers could then hand them out.
 */
function assertPeopleBindings(catalog: RbacCatalog) {
  for (const entry of catalog.roles) {
    const problem = entry.peopleBinding ? peopleBindingProblem(catalog, entry) : null;
    if (problem) throw new RbacError(400, `${entry.name} is managed from People. ${problem}`);
  }
}

function checked(errors: Record<string, string | undefined>) {
  if (hasDraftErrors(errors)) throw new RbacError(400, "Check the highlighted fields.", errors);
}

export async function savePermission(
  actorId: string,
  input: PermissionDraft,
  permissionId?: string,
): Promise<PermissionSummary> {
  const draft = normalizePermissionDraft(input);
  const targetId = permissionId ?? randomUUID();
  return withRbacWriteLock(actorId, "permission.save", targetId, async (transaction, catalog) => {
    const current = permissionId ? requirePermission(catalog, permissionId) : undefined;
    // A managed permission's key is what the identity provider's own checks look for.
    if (current?.managed && draft.key !== current.key)
      throw new RbacError(400, "The key of a built-in permission cannot be changed.", {
        key: "This permission is defined by the identity provider.",
      });
    checked(validatePermissionDraft(draft, { catalog, currentKey: current?.key }));
    const id = targetId;
    const impliedIds = idsForPermissionKeys(catalog, draft.implies);
    const values = {
      key: draft.key,
      name: draft.name,
      description: draft.description || null,
      updatedAt: new Date(),
    };
    if (current) await transaction.update(permission).set(values).where(eq(permission.id, id));
    else await transaction.insert(permission).values({ id, ...values });
    await transaction
      .delete(permissionImplication)
      .where(eq(permissionImplication.permissionId, id));
    if (impliedIds.length)
      await transaction
        .insert(permissionImplication)
        .values(
          impliedIds.map((impliedPermissionId) => ({ permissionId: id, impliedPermissionId })),
        );
    const next = await readCatalog(transaction);
    assertPeopleBindings(next);
    return next.permissions.find((entry) => entry.id === id)!;
  });
}

export async function deletePermission(actorId: string, permissionId: string) {
  await withRbacWriteLock(
    actorId,
    "permission.delete",
    permissionId,
    async (transaction, catalog) => {
      const current = requirePermission(catalog, permissionId);
      if (current.managed)
        throw new RbacError(
          400,
          "Permissions defined by the identity provider cannot be deleted. Remove it from the roles that carry it instead.",
        );
      await transaction.delete(permission).where(eq(permission.id, permissionId));
    },
  );
}

export async function saveRole(
  actorId: string,
  input: RoleDraft,
  roleId?: string,
): Promise<RoleSummary> {
  const draft = normalizeRoleDraft(input);
  const targetId = roleId ?? randomUUID();
  return withRbacWriteLock(actorId, "role.save", targetId, async (transaction, catalog) => {
    const current = roleId ? requireRole(catalog, roleId) : undefined;
    // A managed role's key is what ties it to the evidence that grants it.
    if (current?.managed && draft.key !== current.key)
      throw new RbacError(400, "The key of a built-in role cannot be changed.", {
        key: "This role is defined by the identity provider.",
      });
    // Master Admin already holds everything, so a stored grant list would only mislead.
    if (
      current?.key === MASTER_ADMIN_ROLE_KEY &&
      (draft.permissions.length > 0 ||
        draft.parents.length > 0 ||
        (draft.deniedPermissions?.length ?? 0) > 0)
    )
      throw new RbacError(
        400,
        `${current.name} already holds every permission, so it needs no grants of its own.`,
      );
    checked(validateRoleDraft(draft, { catalog, currentKey: current?.key }));
    const id = targetId;
    const permissionIds = idsForPermissionKeys(catalog, draft.permissions);
    const deniedIds = idsForPermissionKeys(catalog, draft.deniedPermissions ?? []);
    const parentIds = idsForRoleKeys(catalog, draft.parents);
    const values = {
      key: draft.key,
      name: draft.name,
      description: draft.description || null,
      updatedAt: new Date(),
    };
    if (current) await transaction.update(role).set(values).where(eq(role.id, id));
    else await transaction.insert(role).values({ id, managed: false, ...values });
    await transaction.delete(rolePermission).where(eq(rolePermission.roleId, id));
    const grants = [
      ...permissionIds.map((permissionId) => ({ roleId: id, permissionId, granted: true })),
      ...deniedIds.map((permissionId) => ({ roleId: id, permissionId, granted: false })),
    ];
    if (grants.length) await transaction.insert(rolePermission).values(grants);
    await transaction.delete(roleParent).where(eq(roleParent.roleId, id));
    if (parentIds.length)
      await transaction
        .insert(roleParent)
        .values(parentIds.map((parentRoleId) => ({ roleId: id, parentRoleId })));
    const next = await readCatalog(transaction);
    assertPeopleBindings(next);
    return next.roles.find((entry) => entry.id === id)!;
  });
}

/**
 * Binds a role to a People concept, or unbinds it with `null`. Binding hands the role's
 * membership to People writers (through the backend), so it needs `idp:people:bind`, and,
 * like editing a role, only a Master Admin may bind or unbind one granting permissions they
 * don't hold (`mayDelegateMutation`). Only a Master Admin binds a role inheriting a built-in
 * role; anyone allowed to bind may unbind it.
 */
export async function setRolePeopleBinding(
  actorId: string,
  roleId: string,
  binding: string | null,
) {
  return withRbacWriteLock(actorId, "role.people", roleId, async (transaction, catalog, access) => {
    const current = requireRole(catalog, roleId);
    if (binding !== null) {
      if (!PEOPLE_BINDING_PATTERN.test(binding))
        throw new RbacError(400, "Choose admin, capo, or a team key with member or lead.", {
          peopleBinding: "Use admin, capo, team:<key>:member or team:<key>:lead.",
        });
      const problem = peopleBindingProblem(catalog, current);
      if (problem) throw new RbacError(400, problem);
      const builtIn = peopleBindingBuiltInProblem(catalog, current);
      if (
        builtIn &&
        binding !== current.peopleBinding &&
        !access.roles.includes(MASTER_ADMIN_ROLE_KEY)
      ) {
        logAuthorizationDenial(actorId, "rbac-store", ["master-admin"]);
        throw new RbacError(403, builtIn);
      }
    }
    await transaction
      .update(role)
      .set({ peopleBinding: binding, updatedAt: new Date() })
      .where(eq(role.id, roleId));
    return (await readCatalog(transaction)).roles.find((entry) => entry.id === roleId)!;
  });
}

export async function deleteRole(actorId: string, roleId: string) {
  await withRbacWriteLock(actorId, "role.delete", roleId, async (transaction, catalog) => {
    const current = requireRole(catalog, roleId);
    if (current.managed)
      throw new RbacError(400, "Roles defined by the identity provider cannot be deleted.");
    await transaction.delete(role).where(eq(role.id, roleId));
  });
}

export async function listRoleMembers(
  actorId: string,
  roleId: string,
  after?: string,
): Promise<RoleMemberPage> {
  return withAuthorizedRbacRead(actorId, ["idp:roles:read"], async (transaction, catalog) => {
    requireRole(catalog, roleId);
    const rows = await transaction
      .select({
        userId: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        assignedAt: userRole.assignedAt,
        assignedBy: userRole.assignedBy,
        direct: sql<boolean>`bool_or(${membershipSourceRoleId} = ${membershipRoleId})`,
        inheritedFrom: sql<string[]>`coalesce(array_agg(distinct ${role.key}) filter
          (where ${membershipSourceRoleId} <> ${membershipRoleId}), array[]::text[])`,
      })
      .from(effectiveRoleAssignments)
      .innerJoin(user, eq(user.id, membershipUserId))
      .innerJoin(role, eq(role.id, membershipSourceRoleId))
      .leftJoin(userRole, and(eq(userRole.userId, user.id), eq(userRole.roleId, roleId)))
      .where(and(eq(membershipRoleId, roleId), after ? gt(user.id, after) : undefined))
      .groupBy(user.id, userRole.assignedAt, userRole.assignedBy)
      .orderBy(user.id)
      .limit(101);
    const members = rows.slice(0, 100);
    const emails = await contactEmails(
      transaction,
      members.map((row) => ({ id: row.userId, email: row.email })),
    );
    return {
      members: members.map((row) => ({
        ...row,
        email: emails.get(row.userId) ?? null,
        assignedAt: row.assignedAt?.toISOString() ?? null,
      })),
      nextCursor: rows.length > 100 ? rows[99]!.userId : null,
    };
  });
}

/** Roles whose `user_role` rows count: the same rule as `takesHandAssignments`, in SQL. */
export function handAssignableRole() {
  return or(eq(role.managed, false), inArray(role.key, MASTER_ASSIGNED_ROLE_KEYS));
}

/** Refuses a hand-made change to a role that takes none, or that only a Master Admin makes. */
function requireHandAssignment(
  actorId: string,
  catalog: RbacCatalog,
  target: RoleSummary,
  access: ResolvedAccess,
  verb: "assigned" | "revoked",
) {
  if (!takesHandAssignments(target))
    throw new RbacError(400, `Managed roles cannot be ${verb} by hand.`);
  if (access.roles.includes(MASTER_ADMIN_ROLE_KEY)) return;
  const action = verb === "assigned" ? "assign" : "revoke";
  if (target.managed) {
    logAuthorizationDenial(actorId, "rbac-store", ["master-admin"]);
    throw new RbacError(403, `Only a Master Admin can ${action} ${target.name}.`);
  }
  // Holding the role means holding the built-in roles it inherits.
  const builtIn = inheritedBuiltInRoles(catalog, target.key);
  if (builtIn.length) {
    logAuthorizationDenial(actorId, "rbac-store", ["master-admin"]);
    throw new RbacError(
      403,
      `Only a Master Admin can ${action} ${target.name}, because it also gives ${roleNames(catalog, builtIn)}.`,
    );
  }
}

export async function assignRole(actorId: string, roleId: string, requestedId: string) {
  await withRbacWriteLock(actorId, "role.assign", roleId, async (transaction, catalog, access) => {
    // A subject merged into someone else is that person now (`account-merge.ts`). Read under
    // the lock merges take, so a merge can't land between this and the write.
    const userId = (await resolveSubject(requestedId, transaction)) ?? requestedId;
    const target = requireRole(catalog, roleId);
    requireHandAssignment(actorId, catalog, target, access, "assigned");
    const [found] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, userId));
    if (!found) throw new RbacError(404, "That person was not found.");
    await transaction
      .insert(userRole)
      .values({ roleId, userId, assignedBy: actorId })
      .onConflictDoNothing();
  });
}

export async function unassignRole(actorId: string, roleId: string, requestedId: string) {
  await withRbacWriteLock(
    actorId,
    "role.unassign",
    roleId,
    async (transaction, catalog, access) => {
      const userId = (await resolveSubject(requestedId, transaction)) ?? requestedId;
      const target = requireRole(catalog, roleId);
      requireHandAssignment(actorId, catalog, target, access, "revoked");
      await transaction
        .delete(userRole)
        .where(and(eq(userRole.roleId, roleId), eq(userRole.userId, userId)));
    },
  );
}

/**
 * People an administrator can pick when assigning a role.
 *
 * Scoping the search to a role marks everyone who already holds it, so the caller can tell
 * them apart without paging through the whole membership list. Who holds a role is role
 * data, so that answer is only given to someone who may read roles.
 */
export async function searchUsers(
  actorId: string,
  query: string,
  roleId?: string,
): Promise<UserSearchResult[]> {
  return withAuthorizedRbacRead(
    actorId,
    ["idp:people:read"],
    async (transaction, catalog, access) => {
      if (roleId) {
        if (!access.permissions.includes("idp:roles:read")) {
          logAuthorizationDenial(actorId, "rbac-store", ["idp:roles:read"]);
          throw new RbacError(403, "You do not have permission to do that.");
        }
        requireRole(catalog, roleId);
      }
      const traits =
        query.trim() && access.permissions.includes("idp:users:read")
          ? traitConditions(transaction, await groupListings(), new Date())
          : undefined;
      const people = await transaction
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
          holdsRole: roleId
            ? sql<boolean>`exists (select 1 from ${effectiveRoleAssignments} where ${membershipUserId} = ${user.id} and ${membershipRoleId} = ${roleId})`
            : sql<boolean>`false`,
        })
        .from(user)
        .where(
          query.trim()
            ? searchCondition(
                transaction,
                query,
                catalog,
                traits,
                access.permissions.includes("idp:roles:read"),
              )
            : undefined,
        )
        .orderBy(
          ...(query.trim() ? [sql`case when ${user.id} = ${query.trim()} then 0 else 1 end`] : []),
          user.name,
        )
        .limit(25);
      const emails = await contactEmails(transaction, people);
      return people.map((person) => ({ ...person, email: emails.get(person.id) ?? null }));
    },
  );
}

/** The role keys a person has been given by hand, ignoring roles that take no assignments. */
export async function assignedRoleKeys(
  userId: string,
  catalog: RbacCatalog,
  reader: CatalogReader,
): Promise<string[]> {
  const rows = await reader
    .select({ roleId: userRole.roleId })
    .from(userRole)
    .where(eq(userRole.userId, userId));
  const assignable = new Map(
    catalog.roles.filter(takesHandAssignments).map((entry) => [entry.id, entry.key]),
  );
  return rows.flatMap((row) => {
    const key = assignable.get(row.roleId);
    return key ? [key] : [];
  });
}

/** Read identity, assignments and graph from one committed database snapshot. */
export async function resolveUserIdentity(userId: string): Promise<IdentityClaims> {
  await refreshIdentityMembership(userId);
  return db.transaction(
    async (transaction) => {
      const subject = await readIdentitySubject(userId, transaction);
      const catalog = await readCatalog(transaction);
      const held = [...(await assignedRoleKeys(userId, catalog, transaction)), ...subject.roleKeys];
      const access = resolveAccess(catalog, held);
      return { states: subject.states, telegramId: subject.telegramId, ...access };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
