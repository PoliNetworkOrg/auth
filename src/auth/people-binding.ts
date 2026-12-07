// Shared by the server and the browser: keep this file free of server-only imports.
import {
  type RbacCatalog,
  type ResolvedAccess,
  type RoleSummary,
  MASTER_ADMIN_ROLE_KEY,
  effectiveRolePermissions,
  expandRoleKeys,
  inheritedBuiltInRoles,
  isManagedPermissionKey,
  roleNames,
} from "./rbac";

/**
 * What holding a role means in the People register of the admin dashboard:
 * - `admin`: an admin of the Telegram course groups;
 * - `capo`: a Capo Admin, who coordinates admins;
 * - `team:<id>:member` / `team:<id>:lead`: a member or the Lead of a volunteer team;
 * - `association`: a representative of a student association, approved by whoever holds
 *   `associations:review`. Which association is the backend's record, never a role.
 *
 * Only a bound role can be handed out or taken back by the backend on someone's behalf.
 * Binding one delegates its membership to People, so it needs `idp:people:bind`.
 */
export type PeopleBinding =
  | { kind: "admin" }
  | { kind: "capo" }
  | { kind: "team"; team: string; role: "member" | "lead" }
  | { kind: "association" };

/** Mirrors the `role_people_binding_check` constraint. */
export const PEOPLE_BINDING_PATTERN =
  /^(admin|capo|association|team:[a-z0-9-]{1,32}:(member|lead))$/;

export function parsePeopleBinding(value: string | null | undefined): PeopleBinding | null {
  if (!value || !PEOPLE_BINDING_PATTERN.test(value)) return null;
  if (value === "admin" || value === "capo" || value === "association") return { kind: value };
  const [, team, role] = value.split(":");
  return { kind: "team", team: team!, role: role as "member" | "lead" };
}

export function describePeopleBinding(binding: PeopleBinding) {
  if (binding.kind === "admin") return "Admin of the Telegram groups";
  if (binding.kind === "capo") return "Capo Admin";
  if (binding.kind === "association") return "Representative of an association";
  return `${binding.role === "lead" ? "Lead" : "Member"} of team ${binding.team}`;
}

/**
 * Why a role can't be bound, or null when it can. A bound role must stay below this identity
 * provider's own permissions: People writers must never be able to hand out `idp:*` rights.
 */
export function peopleBindingProblem(catalog: RbacCatalog, role: RoleSummary): string | null {
  if (role.managed) return "Roles defined by the identity provider cannot be managed from People.";
  if (effectiveRolePermissions(catalog, role.key).some(isManagedPermissionKey))
    return "This role grants permissions of the identity provider itself, so People can't manage it.";
  return null;
}

/**
 * Why only a Master Admin may bind `role` to People, or null. A role inheriting a built-in
 * role gives the built-in role too, and People could then give it only through a Master Admin
 * anyway (`peopleRoleChangeProblem`). Anyone with `idp:people:bind` may still unbind it.
 */
export function peopleBindingBuiltInProblem(
  catalog: RbacCatalog,
  role: RoleSummary,
): string | null {
  const builtIn = inheritedBuiltInRoles(catalog, role.key);
  return builtIn.length
    ? `Only a Master Admin can let People manage ${role.name}, because it also gives ${roleNames(catalog, builtIn)}.`
    : null;
}

/** The permissions that let a dashboard user change who holds a bound role, besides `admin:access`. */
export const PEOPLE_WRITE_PERMISSION = "people:write";
export const PEOPLE_APPOINT_PERMISSION = "people:appoint";
export const ADMIN_ACCESS_PERMISSION = "admin:access";
/**
 * Approves association representatives. It implies `associations:manage` (migration
 * `0029_association_binding`), so an approver always holds what the representative role grants
 * and bounded delegation needs no exception.
 */
export const ASSOCIATIONS_REVIEW_PERMISSION = "associations:review";

export type PeopleRoleChange = {
  catalog: RbacCatalog;
  actorId: string;
  /** Everything the actor holds, from assignments and identity evidence. */
  actor: ResolvedAccess;
  targetId: string;
  role: RoleSummary;
  action: "assign" | "unassign";
};

/** What a delegation rule sees: the change, and one binding the changed role carries. */
export type PeopleRuleContext<B extends PeopleBinding = PeopleBinding> = PeopleRoleChange & {
  binding: B;
  /** Whether the actor holds `admin:access` and `permission`. */
  general: (permission: string) => boolean;
  /** The bindings of the roles the actor holds, including through a parent role. */
  held: PeopleBinding[];
};

type PeopleRule<B extends PeopleBinding> = (context: PeopleRuleContext<B>) => string | null;

const NEEDS_WRITE = "Changing this role needs people:write and admin:access.";
const NEEDS_WRITE_OR_LEAD =
  "Changing this role needs people:write and admin:access, or leading the team.";
const NEEDS_APPOINT = "Appointing or ending a Lead needs people:appoint and admin:access.";
const NEEDS_APPOINT_CAPO =
  "Appointing or ending a Capo Admin needs people:appoint and admin:access.";
const NEEDS_REVIEW = "Changing this role needs associations:review and admin:access.";
const SELF_GRANT = "Nobody can give themselves a role.";

/**
 * Who may give or take back a role, one rule per binding kind. A rule answers why not, or
 * null when the actor may. Self-grants, `idp:*` rights and bounded delegation are checked
 * around the rules, for every kind alike.
 *
 * A future rule such as "a Capo Admin may add or remove the admins under them" belongs in
 * `admin`, as another way to be allowed, once Auth can verify which admins are under whom.
 */
export const PEOPLE_RULES: {
  [K in PeopleBinding["kind"]]: PeopleRule<Extract<PeopleBinding, { kind: K }>>;
} = {
  admin: ({ general }) => (general(PEOPLE_WRITE_PERMISSION) ? null : NEEDS_WRITE),
  capo: ({ general }) => (general(PEOPLE_APPOINT_PERMISSION) ? null : NEEDS_APPOINT_CAPO),
  association: ({ general }) => (general(ASSOCIATIONS_REVIEW_PERMISSION) ? null : NEEDS_REVIEW),
  team: ({ binding, general, held }) => {
    if (binding.role === "lead") return general(PEOPLE_APPOINT_PERMISSION) ? null : NEEDS_APPOINT;
    // A team's Lead may also add and remove that team's members.
    const leads = held.some(
      (entry) => entry.kind === "team" && entry.team === binding.team && entry.role === "lead",
    );
    return general(PEOPLE_WRITE_PERMISSION) || leads ? null : NEEDS_WRITE_OR_LEAD;
  },
};

function ruleProblem(context: PeopleRuleContext): string | null {
  const rule = PEOPLE_RULES[context.binding.kind] as PeopleRule<PeopleBinding>;
  return rule(context);
}

/**
 * Binding kinds whose rule also holds when a role is assigned by hand, on the RBAC page or
 * through the MCP server. The other kinds stay assignable there with `idp:roles:assign` and
 * bounded delegation, as before People existed. An association representative is approved,
 * and holding `idp:roles:assign` and `associations:manage` must not skip that approval.
 */
export const HAND_ASSIGNMENT_RULED_KINDS: readonly PeopleBinding["kind"][] = ["association"];

/**
 * Why the rule of `role`'s binding kind, or of a bound role it inherits, refuses the change; null
 * when they all allow it, or when the role carries no binding of `kinds`. See `PEOPLE_RULES`.
 */
export function peopleRuleProblem(
  change: PeopleRoleChange,
  kinds: readonly PeopleBinding["kind"][] = Object.keys(PEOPLE_RULES) as PeopleBinding["kind"][],
): string | null {
  const { catalog, actor, role } = change;
  const holds = (key: string) => actor.permissions.includes(key);
  const general = (key: string) => holds(ADMIN_ACCESS_PERMISSION) && holds(key);
  const bindingsOf = (keys: string[]) =>
    keys.flatMap((key) => {
      const binding = parsePeopleBinding(
        catalog.roles.find((entry) => entry.key === key)?.peopleBinding,
      );
      return binding ? [binding] : [];
    });
  const held = bindingsOf(actor.roles);
  // A role grants organizational authority through every inherited binding as well as
  // through permissions. A member wrapper around a Lead must require appointment rights.
  // The role's own rule first, so a refusal names what the role itself needs.
  const inherited = expandRoleKeys(catalog, [role.key]).filter((key) => key !== role.key);
  for (const binding of bindingsOf([role.key, ...inherited])) {
    if (!kinds.includes(binding.kind)) continue;
    const refused = ruleProblem({ ...change, binding, general, held });
    if (refused) return refused;
  }
  return null;
}

/**
 * Why a hand-made assignment (RBAC page, MCP server) of a role bound to one of
 * `HAND_ASSIGNMENT_RULED_KINDS`, directly or through a parent, is refused; null otherwise. As in
 * People, nobody gives themselves such a role, giving one up is always allowed, and otherwise the
 * kind's rule holds. Roles bound to no such kind keep `idp:roles:assign` and bounded delegation.
 */
export function handAssignmentProblem(change: PeopleRoleChange): string | null {
  const { catalog, actorId, targetId, role, action } = change;
  if (actorId === targetId) {
    if (action === "unassign") return null;
    const ruled = expandRoleKeys(catalog, [role.key]).some((key) => {
      const binding = parsePeopleBinding(
        catalog.roles.find((entry) => entry.key === key)?.peopleBinding,
      );
      return binding !== null && HAND_ASSIGNMENT_RULED_KINDS.includes(binding.kind);
    });
    return ruled ? SELF_GRANT : null;
  }
  return peopleRuleProblem(change, HAND_ASSIGNMENT_RULED_KINDS);
}

/**
 * Why a change to the role graph (a role's parents, its People binding, deleting it) is refused
 * because it gives or takes a binding of `HAND_ASSIGNMENT_RULED_KINDS` to people already holding
 * a role; null otherwise. Making a held role inherit the representative role, or binding it to
 * `association`, approves its holders just as assigning the role would, so the kind's rule holds.
 * Master Admin passes every rule.
 */
export function ruledBindingGraphProblem(
  before: RbacCatalog,
  after: RbacCatalog,
  actorId: string,
  actor: ResolvedAccess,
): string | null {
  if (actor.roles.includes(MASTER_ADMIN_ROLE_KEY)) return null;
  const ruled = (catalog: RbacCatalog, entry: RoleSummary | undefined) => {
    const bindings = new Map<string, PeopleBinding>();
    if (!entry) return bindings;
    for (const key of expandRoleKeys(catalog, [entry.key])) {
      const bound = catalog.roles.find((other) => other.key === key);
      if (!bound) continue;
      const binding = parsePeopleBinding(bound.peopleBinding);
      if (binding && HAND_ASSIGNMENT_RULED_KINDS.includes(binding.kind))
        bindings.set(`${bound.id}:${bound.peopleBinding}`, binding);
    }
    return bindings;
  };
  const held = (entry: RoleSummary | undefined) =>
    !!entry && (entry.managed || entry.memberCount > 0);
  const general = (key: string) =>
    actor.permissions.includes(ADMIN_ACCESS_PERMISSION) && actor.permissions.includes(key);
  const heldBindings = actor.roles.flatMap((key) => {
    const binding = parsePeopleBinding(
      before.roles.find((entry) => entry.key === key)?.peopleBinding,
    );
    return binding ? [binding] : [];
  });
  for (const id of new Set([...before.roles, ...after.roles].map((entry) => entry.id))) {
    const old = before.roles.find((entry) => entry.id === id);
    const next = after.roles.find((entry) => entry.id === id);
    if (!held(old) && !held(next)) continue;
    const was = ruled(before, old);
    const is = ruled(after, next);
    const changed = [
      ...[...is]
        .filter(([key]) => !was.has(key))
        .map(([, binding]) => ["assign", binding] as const),
      ...[...was]
        .filter(([key]) => !is.has(key))
        .map(([, binding]) => ["unassign", binding] as const),
    ];
    for (const [action, binding] of changed) {
      // The actor's effective roles are from before the edit, including roles they inherit.
      if (action === "assign" && old && actor.roles.includes(old.key)) return SELF_GRANT;
      const role = (next ?? old)!;
      const refused = ruleProblem({
        catalog: after,
        actorId,
        actor,
        targetId: "",
        role,
        action,
        binding,
        general,
        held: heldBindings,
      });
      if (refused)
        return `People hold ${role.name}, so this change gives or takes back its role. ${refused}`;
    }
  }
  return null;
}

/**
 * Whether the backend may change who holds `role` on the actor's behalf; a reason when not.
 *
 * - Only bound roles, and only while they carry no `idp:*` permission.
 * - Nobody gives themselves a role. Giving one up is always allowed: it only removes access.
 * - Unless Master Admin, nobody gives or takes back a role that inherits a built-in role:
 *   holding it means holding the built-in role, which only a Master Admin confers.
 * - The rule of the role's binding kind, and of every binding it inherits: a member role
 *   wrapping a Lead role needs what the Lead role needs. See `PEOPLE_RULES`.
 * - Bounded delegation, as in the dashboard: unless Master Admin, the actor must already hold
 *   every permission the role grants, so nobody hands out more than they have.
 */
export function peopleRoleChangeProblem(change: PeopleRoleChange): string | null {
  const { catalog, actorId, actor, targetId, role, action } = change;
  if (!parsePeopleBinding(role.peopleBinding)) return "This role is not managed from People.";
  const problem = peopleBindingProblem(catalog, role);
  if (problem) return problem;
  if (actorId === targetId) return action === "unassign" ? null : SELF_GRANT;
  const builtIn = inheritedBuiltInRoles(catalog, role.key);
  if (builtIn.length && !actor.roles.includes(MASTER_ADMIN_ROLE_KEY))
    return `Only a Master Admin can give or take back ${role.name}, because it also gives ${roleNames(catalog, builtIn)}.`;

  const refused = peopleRuleProblem(change);
  if (refused) return refused;

  if (actor.roles.includes(MASTER_ADMIN_ROLE_KEY)) return null;
  const missing = effectiveRolePermissions(catalog, role.key).filter(
    (key) => !actor.permissions.includes(key),
  );
  return missing.length
    ? `This role grants permissions you do not hold (${missing.join(", ")}).`
    : null;
}
