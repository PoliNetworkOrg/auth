// Shared by the server and the browser: keep this file free of server-only imports.

/**
 * Roles the identity provider always defines itself. They exist without being created and
 * cannot be deleted. Most are conferred by the rest of the identity provider rather than by
 * an administrator: `state` names the identity state that proves the role, and is null for
 * a role conferred some other way. The board offices are the exception: `masterAssigned`
 * roles are given and taken back by hand, and only by a Master Admin.
 *
 * Administrators can still rename them, describe them, give them permissions, and place
 * them in the role hierarchy — only their membership is out of their hands. `parents` are
 * the roles each one always inherits from, whatever else the administrator adds.
 */
export const STATIC_ROLES = [
  {
    key: "master-admin",
    state: null,
    /** Holds every permission that exists, including ones created later. */
    grantsAllPermissions: true,
    masterAssigned: false,
    parents: [],
    name: "Master Admin",
    description: "Complete control of this identity provider.",
    evidence:
      "Configured outside the database through IDP_ADMIN_USER_IDS or the PoliNetwork Entra administrators group. Missing group configuration never grants access.",
  },
  {
    key: "socio",
    state: "socio",
    grantsAllPermissions: false,
    masterAssigned: false,
    parents: [],
    name: "Socio",
    description: "Member of PoliNetwork APS.",
    evidence:
      "Direct membership of the Soci group in PoliNetwork Entra ID. Membership checks expire after one minute.",
  },
  {
    key: "direttivo",
    state: "direttivo",
    grantsAllPermissions: false,
    masterAssigned: false,
    parents: [],
    name: "Direttivo",
    description: "Member of the PoliNetwork APS board.",
    evidence:
      "Direct membership of the Direttivo group in PoliNetwork Entra ID. Membership checks expire after one minute.",
  },
  {
    key: "presidente",
    state: null,
    grantsAllPermissions: false,
    masterAssigned: true,
    /** The President is on the board, so holds everything Direttivo grants. */
    parents: ["direttivo"],
    name: "Presidente",
    description: "President of the PoliNetwork APS board.",
    evidence: "Given by hand, and only by a Master Admin.",
  },
  {
    key: "segretario",
    state: null,
    grantsAllPermissions: false,
    masterAssigned: true,
    /** The Secretary is on the board, so holds everything Direttivo grants. */
    parents: ["direttivo"],
    name: "Segretario",
    description: "Secretary of the PoliNetwork APS board.",
    evidence: "Given by hand, and only by a Master Admin.",
  },
  {
    key: "student",
    state: "student",
    grantsAllPermissions: false,
    masterAssigned: false,
    parents: [],
    name: "Student",
    description: "Verified Politecnico di Milano student.",
    evidence: "A verification code delivered to the person's @mail.polimi.it address.",
  },
] as const;

export type StaticRole = (typeof STATIC_ROLES)[number];
export type StaticRoleKey = StaticRole["key"];

export const MASTER_ADMIN_ROLE_KEY = "master-admin";

export const STATIC_ROLE_KEYS: string[] = STATIC_ROLES.map((entry) => entry.key);

export function isStaticRoleKey(key: string) {
  return STATIC_ROLE_KEYS.includes(key);
}

export function staticRole(key: string): StaticRole | undefined {
  return STATIC_ROLES.find((entry) => entry.key === key);
}

/** Static roles first, in the order they are defined above, then everything else by key. */
export function staticRoleOrder(key: string) {
  const index = STATIC_ROLES.findIndex((entry) => entry.key === key);
  return index === -1 ? STATIC_ROLES.length : index;
}

/** The managed roles proven by a set of identity states, in catalog order. */
export function staticRolesForStates(states: readonly string[]): string[] {
  return STATIC_ROLES.filter((entry) => entry.state !== null && states.includes(entry.state)).map(
    (entry) => entry.key,
  );
}

/** Built-in roles that a Master Admin gives and takes back by hand. */
export const MASTER_ASSIGNED_ROLE_KEYS: string[] = STATIC_ROLES.filter(
  (entry) => entry.masterAssigned,
).map((entry) => entry.key);

/**
 * Whether people hold this role through hand-made assignments: every role an administrator
 * created, plus the built-in roles a Master Admin assigns.
 */
export function takesHandAssignments(role: { key: string; managed: boolean }) {
  return !role.managed || MASTER_ASSIGNED_ROLE_KEYS.includes(role.key);
}

/** The roles a built-in role always inherits from. */
export function intrinsicParents(key: string): readonly string[] {
  return staticRole(key)?.parents ?? [];
}

/**
 * Permissions the identity provider defines itself, covering its own administration. They
 * cannot be created, deleted, or rekeyed, because the code checks for these exact keys.
 * Which roles carry them is entirely up to the administrator.
 */
export const MANAGED_PERMISSIONS = [
  {
    key: "idp:people:read",
    name: "Find people",
    description: "Search the people registered with this identity provider.",
    implies: [],
  },
  {
    key: "idp:users:read",
    name: "View users",
    description:
      "Browse everyone registered with this identity provider, with their linked accounts and verified status.",
    implies: ["idp:people:read"],
  },
  {
    key: "idp:users:delete",
    name: "Delete users",
    description:
      "Permanently delete someone's account, with their linked accounts, passkeys, sessions, and roles.",
    implies: ["idp:users:read"],
  },
  {
    key: "idp:permissions:read",
    name: "View permissions",
    description: "See the permissions this identity provider defines.",
    implies: [],
  },
  {
    key: "idp:permissions:write",
    name: "Manage permissions",
    description: "Create, change, and delete permissions, and choose what each one also grants.",
    implies: ["idp:permissions:read"],
  },
  {
    key: "idp:roles:read",
    name: "View roles",
    description: "See roles, what they grant, and who holds them.",
    implies: ["idp:permissions:read"],
  },
  {
    key: "idp:roles:write",
    name: "Manage roles",
    description:
      "Create, change, and delete roles. Giving them to people is a separate permission.",
    implies: ["idp:roles:read", "idp:people:read"],
  },
  {
    key: "idp:roles:assign",
    name: "Assign roles",
    description:
      "Give roles to people and take them away. Changing what a role grants is a separate permission.",
    implies: ["idp:roles:read", "idp:people:read"],
  },
  {
    key: "idp:people:bind",
    name: "Bind roles to People",
    description:
      "Choose which roles the admin dashboard's People register manages, and what holding each one means there.",
    implies: ["idp:roles:read"],
  },
  {
    key: "idp:applications:read",
    name: "View applications",
    description: "See the applications that sign people in with PoliNetwork Identity.",
    implies: [],
  },
  {
    key: "idp:applications:write",
    name: "Manage applications",
    description:
      "Register applications, edit their redirect URIs and scopes, rotate secrets, and delete them.",
    implies: ["idp:applications:read"],
  },
  {
    key: "idp:mcp",
    name: "Use the MCP server",
    description:
      "Connect an AI agent to this identity provider. The agent can only do what the person's other permissions allow.",
    implies: [],
  },
] as const;

export type ManagedPermission = (typeof MANAGED_PERMISSIONS)[number];
export type ManagedPermissionKey = ManagedPermission["key"];

export const MANAGED_PERMISSION_KEYS: string[] = MANAGED_PERMISSIONS.map((entry) => entry.key);

export function isManagedPermissionKey(key: string) {
  return MANAGED_PERMISSION_KEYS.includes(key);
}

export function managedPermission(key: string): ManagedPermission | undefined {
  return MANAGED_PERMISSIONS.find((entry) => entry.key === key);
}

/**
 * Implications that hold whatever the stored graph says, because changing roles or
 * permissions without seeing what already exists makes no sense. The other seeded
 * implications of managed permissions stay editable.
 */
const INTRINSIC_IMPLICATIONS = new Map<string, readonly ManagedPermissionKey[]>([
  ["idp:permissions:write", ["idp:permissions:read"]],
  ["idp:roles:write", ["idp:roles:read"]],
  ["idp:roles:assign", ["idp:roles:read"]],
  // Binding a role means seeing what it grants.
  ["idp:people:bind", ["idp:roles:read"]],
  // Deleting someone without seeing who they are makes no sense either.
  ["idp:users:delete", ["idp:users:read"]],
]);

export function intrinsicImplications(key: string): readonly string[] {
  return INTRINSIC_IMPLICATIONS.get(key) ?? [];
}

/** A permission's stored implications plus the ones it always carries, sorted. */
export function withIntrinsicImplications(key: string, implies: readonly string[]): string[] {
  return [...new Set([...implies, ...intrinsicImplications(key)])].sort();
}

export type PermissionSummary = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  /** Managed permissions are defined by the identity provider and cannot be added or removed. */
  managed: boolean;
  /** Keys of the permissions this one also grants. */
  implies: string[];
  roleCount: number;
  createdAt: string | null;
  updatedAt: string | null;
};

export type RoleSummary = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  /**
   * Managed roles are defined by the identity provider. Their holders come from identity
   * evidence, except the ones only a Master Admin assigns; see `takesHandAssignments`.
   */
  managed: boolean;
  sourceState: string | null;
  /** Keys of the permissions granted directly, before inheritance. */
  permissions: string[];
  /** Explicit exclusions applied after inheritance and permission implications. */
  deniedPermissions?: string[];
  /** Keys of the roles this role inherits permissions from. */
  parents: string[];
  /** Distinct people with a hand-made assignment, directly or through descendant roles. Always 0 for roles that take none. */
  memberCount: number;
  /** What holding it means in the People register; see `people-binding.ts`. */
  peopleBinding: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type RbacCatalog = { roles: RoleSummary[]; permissions: PermissionSummary[] };

export type RoleMemberPage = { members: RoleMember[]; nextCursor: string | null };

export const emptyCatalog: RbacCatalog = { roles: [], permissions: [] };

/**
 * Removes role metadata when the caller may inspect permissions but not roles. Role readers
 * still need the permission graph to understand what each role grants, even when an
 * administrator removes the default `idp:roles:read -> idp:permissions:read` implication.
 */
export function catalogForIdpPermissions(
  catalog: RbacCatalog,
  permissions: readonly string[],
): RbacCatalog {
  return permissions.includes("idp:roles:read") ? catalog : { ...catalog, roles: [] };
}

type CatalogIndex = {
  roles: Map<string, RoleSummary>;
  permissions: Map<string, PermissionSummary>;
};

function indexCatalog(catalog: RbacCatalog): CatalogIndex {
  return {
    roles: new Map(catalog.roles.map((entry) => [entry.key, entry])),
    permissions: new Map(catalog.permissions.map((entry) => [entry.key, entry])),
  };
}

/**
 * Walks a hierarchy from the given keys, following `edges` breadth-first. The visited set
 * makes traversal terminate even if stored data ever contains a cycle, so a bad edge
 * cannot hang token issuance.
 */
function closure(start: Iterable<string>, edges: (key: string) => readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const key = queue.shift() as string;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const next of edges(key)) if (!seen.has(next)) queue.push(next);
  }
  return seen;
}

/** The given roles plus every role they inherit from, transitively. */
export function expandRoleKeys(catalog: RbacCatalog, roleKeys: Iterable<string>): string[] {
  const index = indexCatalog(catalog);
  const reachable = closure(roleKeys, (key) =>
    (index.roles.get(key)?.parents ?? []).filter((parent) => parent !== MASTER_ADMIN_ROLE_KEY),
  );
  return [...reachable].filter((key) => index.roles.has(key)).sort();
}

/**
 * The built-in roles that holding `roleKey` also gives through inheritance, not counting the
 * role itself, sorted. Holders are reported as holding these roles everywhere, so only a
 * Master Admin may change this list for any role, or give or take back a role for which it
 * is not empty.
 */
export function inheritedBuiltInRoles(catalog: RbacCatalog, roleKey: string): string[] {
  const managed = new Set(catalog.roles.filter((entry) => entry.managed).map((entry) => entry.key));
  return expandRoleKeys(catalog, [roleKey]).filter((key) => key !== roleKey && managed.has(key));
}

/** Role names for a message, such as "Direttivo and Presidente". */
export function roleNames(catalog: RbacCatalog, keys: readonly string[]) {
  return keys
    .map((key) => catalog.roles.find((entry) => entry.key === key)?.name ?? key)
    .join(" and ");
}

/** The given permissions plus every permission they grant, transitively. */
export function expandPermissionKeys(
  catalog: RbacCatalog,
  permissionKeys: Iterable<string>,
): string[] {
  const index = indexCatalog(catalog);
  const reachable = closure(permissionKeys, (key) => index.permissions.get(key)?.implies ?? []);
  return [...reachable].filter((key) => index.permissions.has(key)).sort();
}

export type ResolvedAccess = { roles: string[]; permissions: string[] };

/** Whether any of these roles carries every permission that exists. */
export function grantsAllPermissions(roleKeys: readonly string[]) {
  return STATIC_ROLES.some((entry) => entry.grantsAllPermissions && roleKeys.includes(entry.key));
}

/**
 * Resolve each directly held role independently, then union their permissions. A child's
 * exclusions override all of its parents, but never another independently held role.
 * Parent results are already expanded: expanding again would resurrect excluded grants.
 * Only a directly held Master Admin activates the wildcard. Cycles terminate defensively.
 */
export function resolveAccess(catalog: RbacCatalog, roleKeys: Iterable<string>): ResolvedAccess {
  const held = [...roleKeys];
  const index = indexCatalog(catalog);
  const roles = expandRoleKeys(catalog, held);
  if (grantsAllPermissions(held.filter((key) => index.roles.has(key))))
    return { roles, permissions: catalog.permissions.map((entry) => entry.key).sort() };
  const memo = new Map<string, string[]>();
  const visiting = new Set<string>();
  const resolve = (key: string): { permissions: string[]; cyclic: boolean } => {
    const cached = memo.get(key);
    if (cached) return { permissions: cached, cyclic: false };
    const role = index.roles.get(key);
    if (!role || key === MASTER_ADMIN_ROLE_KEY) return { permissions: [], cyclic: false };
    if (visiting.has(key)) return { permissions: [], cyclic: true };
    visiting.add(key);
    let cyclic = false;
    const inherited: string[] = [];
    for (const parent of role.parents) {
      const parentResult = resolve(parent);
      if (parentResult.cyclic) cyclic = true;
      inherited.push(...parentResult.permissions);
    }
    const denied = new Set(role.deniedPermissions ?? []);
    const granted = [
      ...new Set([...expandPermissionKeys(catalog, role.permissions), ...inherited]),
    ].filter((permission) => !denied.has(permission));
    // Managed write/assign capabilities always retain their essential read access.
    const required = closure(granted, intrinsicImplications);
    const result = [...required].filter((permission) => index.permissions.has(permission)).sort();
    visiting.delete(key);
    // Cycle-truncated results depend on the traversal path, so never share them via memo.
    if (!cyclic) memo.set(key, result);
    return { permissions: result, cyclic };
  };
  return {
    roles,
    permissions: [...new Set(held.flatMap((key) => resolve(key).permissions))].sort(),
  };
}

/** Everything a single role confers, for explaining inheritance in the admin UI. */
export function effectiveRolePermissions(catalog: RbacCatalog, roleKey: string): string[] {
  return resolveAccess(catalog, [roleKey]).permissions;
}

/** Resolve a form draft without changing the catalog or its current role. */
export function roleDraftPermissions(catalog: RbacCatalog, draft: RoleDraft, currentKey?: string) {
  // Role keys cannot contain a colon, so the preview key cannot collide.
  const key = "draft:preview";
  return resolveAccess(
    {
      ...catalog,
      roles: [
        ...catalog.roles.filter((role) => role.key !== currentKey),
        {
          id: key,
          key,
          name: draft.name,
          description: null,
          managed: false,
          sourceState: null,
          permissions: draft.permissions,
          deniedPermissions: draft.deniedPermissions ?? [],
          parents: draft.parents,
          memberCount: 0,
          peopleBinding: null,
          createdAt: null,
          updatedAt: null,
        },
      ],
    },
    [key],
  ).permissions;
}

/** Toggle one effective checkbox while retaining inheritance as the default. */
export function toggleRoleDraftPermission(
  catalog: RbacCatalog,
  draft: RoleDraft,
  key: string,
  checked: boolean,
  currentKey?: string,
): RoleDraft {
  const next = {
    ...draft,
    permissions: draft.permissions.filter((permission) => permission !== key),
    deniedPermissions: (draft.deniedPermissions ?? []).filter((permission) => permission !== key),
  };
  const inheritedOrImplied = roleDraftPermissions(catalog, next, currentKey).includes(key);
  if (checked && !inheritedOrImplied) next.permissions.push(key);
  if (!checked && inheritedOrImplied) next.deniedPermissions.push(key);
  return next;
}

/**
 * Whether pointing `from` at `to` would close a loop in a hierarchy. Used before writing a
 * role parent or a permission implication so stored edges stay acyclic.
 */
export function wouldCycle(
  edges: (key: string) => readonly string[],
  from: string,
  to: string,
): boolean {
  return from === to || closure([to], edges).has(from);
}

export function roleParentWouldCycle(catalog: RbacCatalog, roleKey: string, parentKey: string) {
  const index = indexCatalog(catalog);
  return wouldCycle((key) => index.roles.get(key)?.parents ?? [], roleKey, parentKey);
}

export function permissionImplicationWouldCycle(
  catalog: RbacCatalog,
  permissionKey: string,
  impliedKey: string,
) {
  const index = indexCatalog(catalog);
  return wouldCycle((key) => index.permissions.get(key)?.implies ?? [], permissionKey, impliedKey);
}

export const MAX_KEY_LENGTH = 64;
export const MAX_NAME_LENGTH = 80;
export const MAX_DESCRIPTION_LENGTH = 300;

/** Permission keys read like `membership:read`; role keys like `group-moderator`. */
const PERMISSION_KEY_PATTERN = /^[a-z0-9]([a-z0-9._:-]*[a-z0-9])?$/;
const ROLE_KEY_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;

export type PermissionDraft = {
  key: string;
  name: string;
  description: string;
  implies: string[];
};

export type RoleDraft = {
  key: string;
  name: string;
  description: string;
  parents: string[];
  permissions: string[];
  deniedPermissions?: string[];
};

export type RbacDraftErrors = {
  key?: string;
  name?: string;
  description?: string;
  implies?: string;
  parents?: string;
  permissions?: string;
};

export function emptyPermissionDraft(): PermissionDraft {
  return { key: "", name: "", description: "", implies: [] };
}

export function emptyRoleDraft(): RoleDraft {
  return {
    key: "",
    name: "",
    description: "",
    parents: [],
    permissions: [],
    deniedPermissions: [],
  };
}

export function permissionDraftFrom(permission: PermissionSummary): PermissionDraft {
  return {
    key: permission.key,
    name: permission.name,
    description: permission.description ?? "",
    implies: [...permission.implies],
  };
}

export function roleDraftFrom(role: RoleSummary): RoleDraft {
  return {
    key: role.key,
    name: role.name,
    description: role.description ?? "",
    parents: [...role.parents],
    permissions: [...role.permissions],
    deniedPermissions: [...(role.deniedPermissions ?? [])],
  };
}

export function normalizePermissionDraft(draft: PermissionDraft): PermissionDraft {
  return {
    key: draft.key.trim().toLowerCase(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    implies: [...new Set(draft.implies)].sort(),
  };
}

export function normalizeRoleDraft(draft: RoleDraft): RoleDraft {
  return {
    key: draft.key.trim().toLowerCase(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    parents: [...new Set(draft.parents)].sort(),
    permissions: [...new Set(draft.permissions)].sort(),
    deniedPermissions: [...new Set(draft.deniedPermissions ?? [])].sort(),
  };
}

function validateShared(
  draft: { key: string; name: string; description: string },
  pattern: RegExp,
  taken: (key: string) => boolean,
  hint: string,
): RbacDraftErrors {
  const errors: RbacDraftErrors = {};
  const key = draft.key.trim().toLowerCase();
  if (!key) errors.key = "Give it a key.";
  else if (key.length > MAX_KEY_LENGTH)
    errors.key = `Keep the key under ${MAX_KEY_LENGTH} characters.`;
  else if (!pattern.test(key)) errors.key = hint;
  else if (taken(key)) errors.key = "This key is already used.";

  const name = draft.name.trim();
  if (!name) errors.name = "Give it a name.";
  else if (name.length > MAX_NAME_LENGTH)
    errors.name = `Keep the name under ${MAX_NAME_LENGTH} characters.`;

  if (draft.description.trim().length > MAX_DESCRIPTION_LENGTH)
    errors.description = `Keep the description under ${MAX_DESCRIPTION_LENGTH} characters.`;
  return errors;
}

export type DraftContext = {
  catalog: RbacCatalog;
  /** The key being edited, so an unchanged key is not reported as taken. */
  currentKey?: string;
};

export function validatePermissionDraft(
  draft: PermissionDraft,
  { catalog, currentKey }: DraftContext,
): RbacDraftErrors {
  const index = indexCatalog(catalog);
  const errors = validateShared(
    draft,
    PERMISSION_KEY_PATTERN,
    (key) => key !== currentKey && index.permissions.has(key),
    "Use lowercase letters, digits, and . _ - : for example membership:read.",
  );
  const key = draft.key.trim().toLowerCase();
  const current = currentKey ? index.permissions.get(currentKey) : undefined;
  if (current?.managed && key !== currentKey)
    errors.key = "This permission is defined by the identity provider, so its key is fixed.";
  else if (!currentKey && isManagedPermissionKey(key))
    errors.key = "This key belongs to a permission the identity provider defines itself.";
  if (draft.implies.some((implied) => !index.permissions.has(implied)))
    errors.implies = "One of the granted permissions no longer exists.";
  else if (draft.implies.includes(key)) errors.implies = "A permission cannot grant itself.";
  else if (
    currentKey &&
    draft.implies.some((implied) => permissionImplicationWouldCycle(catalog, currentKey, implied))
  )
    errors.implies = "That would make two permissions grant each other.";
  else if (intrinsicImplications(key).some((implied) => !draft.implies.includes(implied)))
    errors.implies = "Changing this always requires seeing what exists, so it keeps that grant.";
  return errors;
}

export function validateRoleDraft(
  draft: RoleDraft,
  { catalog, currentKey }: DraftContext,
): RbacDraftErrors {
  const index = indexCatalog(catalog);
  const errors = validateShared(
    draft,
    ROLE_KEY_PATTERN,
    (key) => key !== currentKey && index.roles.has(key),
    "Use lowercase letters, digits, and . _ - for example group-moderator.",
  );
  const key = draft.key.trim().toLowerCase();
  if (!currentKey && isStaticRoleKey(key))
    errors.key = "This key belongs to a role the identity provider defines itself.";
  const denied = draft.deniedPermissions ?? [];
  if ([...draft.permissions, ...denied].some((permission) => !index.permissions.has(permission)))
    errors.permissions = "One of the selected permissions no longer exists.";
  else if (denied.some((permission) => draft.permissions.includes(permission)))
    errors.permissions = "A permission cannot be both granted and excluded.";
  else {
    const effective = roleDraftPermissions(catalog, draft, currentKey);
    if (denied.some((permission) => effective.includes(permission)))
      errors.permissions =
        "Remove the write or assign permission before excluding its required read access.";
  }
  if (draft.parents.some((parent) => !index.roles.has(parent)))
    errors.parents = "One of the selected roles no longer exists.";
  // Master Admin's wildcard is conferred by the deployment's configuration and is never
  // handed out. Inheriting from it would launder that wildcard into a role an
  // administrator can give to anyone, so no role may name it as a parent.
  else if (draft.parents.includes(MASTER_ADMIN_ROLE_KEY))
    errors.parents =
      "No role can inherit from Master Admin: it holds everything and is granted only by this deployment's configuration.";
  else if (draft.parents.includes(key)) errors.parents = "A role cannot inherit from itself.";
  else if (
    currentKey &&
    draft.parents.some((parent) => roleParentWouldCycle(catalog, currentKey, parent))
  )
    errors.parents = "That would make two roles inherit from each other.";
  else {
    const kept = currentKey
      ? intrinsicParents(currentKey).filter(
          (parent) => index.roles.has(parent) && !draft.parents.includes(parent),
        )
      : [];
    if (kept.length)
      errors.parents = `This role always inherits from ${kept.map((parent) => index.roles.get(parent)?.name ?? parent).join(" and ")}.`;
  }
  return errors;
}

export function hasDraftErrors(errors: RbacDraftErrors) {
  return Object.keys(errors).length > 0;
}

export type RoleMember = {
  /** Whether membership can be removed from this role itself. */
  direct?: boolean;
  /** Keys of directly assigned descendant roles that confer this membership. */
  inheritedFrom?: string[];
  userId: string;
  name: string;
  /** Null when no real address is known, only a placeholder. */
  email: string | null;
  image: string | null;
  assignedAt: string | null;
  assignedBy: string | null;
};

export type UserSearchResult = {
  id: string;
  name: string;
  /** Null when no real address is known, only a placeholder. */
  email: string | null;
  image: string | null;
  /** Whether the person already holds the role the search was scoped to. */
  holdsRole: boolean;
};
