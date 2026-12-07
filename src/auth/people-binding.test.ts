import { describe, expect, it } from "vite-plus/test";
import {
  type PeopleRoleChange,
  HAND_ASSIGNMENT_RULED_KINDS,
  PEOPLE_RULES,
  describePeopleBinding,
  handAssignmentProblem,
  parsePeopleBinding,
  peopleBindingBuiltInProblem,
  peopleBindingProblem,
  peopleRoleChangeProblem,
  peopleRuleProblem,
  ruledBindingGraphProblem,
} from "./people-binding";
import {
  type PermissionSummary,
  type RbacCatalog,
  type RoleSummary,
  MASTER_ADMIN_ROLE_KEY,
  resolveAccess,
} from "./rbac";
import { describePeopleBoundRoles, planPeopleCommand } from "./people-role-command";

function permission(key: string, managed = false): PermissionSummary {
  return {
    id: `p-${key}`,
    key,
    name: key,
    description: null,
    managed,
    implies: [],
    roleCount: 0,
    createdAt: null,
    updatedAt: null,
  };
}

function role(
  key: string,
  permissions: string[],
  peopleBinding: string | null = null,
  parents: string[] = [],
): RoleSummary {
  return {
    id: `r-${key}`,
    key,
    name: key,
    description: null,
    managed: key === MASTER_ADMIN_ROLE_KEY,
    sourceState: null,
    permissions,
    parents,
    memberCount: 0,
    peopleBinding,
    createdAt: null,
    updatedAt: null,
  };
}

const catalog: RbacCatalog = {
  permissions: [
    "admin:access",
    "people:self",
    "people:read",
    "people:write",
    "people:appoint",
    "tg:trusted",
  ]
    .map((key) => permission(key))
    .concat(permission("idp:roles:write", true)),
  roles: [
    role(MASTER_ADMIN_ROLE_KEY, []),
    role("direttivo", [
      "admin:access",
      "people:read",
      "people:write",
      "people:appoint",
      "people:self",
    ]),
    role(
      "hr-member",
      ["admin:access", "people:read", "people:write", "people:self"],
      "team:hr:member",
    ),
    role("hr-lead", ["people:self"], "team:hr:lead", ["hr-member"]),
    role("design-member", ["people:self"], "team:design:member"),
    role("design-lead", ["people:self"], "team:design:lead"),
    role("admin", ["tg:trusted"], "admin"),
    role("capo-admin", ["people:self"], "capo", ["admin"]),
    // Appoints Capo Admins, but can't add admins on its own.
    role("appointer", ["admin:access", "people:appoint", "people:self", "tg:trusted"]),
    role("sneaky", ["idp:roles:write"], "team:it:member"),
    role("unbound", ["people:self"]),
  ],
};

const byKey = (key: string) => catalog.roles.find((entry) => entry.key === key)!;

function change(
  actorRoles: string[],
  roleKey: string,
  overrides: Partial<PeopleRoleChange> = {},
): string | null {
  return peopleRoleChangeProblem({
    catalog,
    actorId: "actor",
    actor: resolveAccess(catalog, actorRoles),
    targetId: "target",
    role: byKey(roleKey),
    action: "assign",
    ...overrides,
  });
}

describe("parsePeopleBinding", () => {
  it("reads admin, capo and team bindings", () => {
    expect(parsePeopleBinding("admin")).toEqual({ kind: "admin" });
    expect(parsePeopleBinding("capo")).toEqual({ kind: "capo" });
    expect(describePeopleBinding({ kind: "capo" })).toBe("Capo Admin");
    expect(parsePeopleBinding("team:events:lead")).toEqual({
      kind: "team",
      team: "events",
      role: "lead",
    });
  });

  it("rejects anything else", () => {
    for (const value of [
      null,
      "",
      "team:it",
      "team:IT:member",
      "team:it:owner",
      "admins",
      "capo:x",
      "association:x",
      "associations",
    ])
      expect(parsePeopleBinding(value)).toBeNull();
  });
});

describe("peopleBindingProblem", () => {
  it("refuses roles that carry identity provider permissions", () => {
    expect(peopleBindingProblem(catalog, byKey("sneaky"))).toMatch(/identity provider/);
    expect(peopleBindingProblem(catalog, byKey("design-member"))).toBeNull();
  });
});

describe("peopleRoleChangeProblem", () => {
  it("refuses roles People doesn't manage", () => {
    expect(change(["direttivo"], "unbound")).toMatch(/not managed/);
    expect(change([MASTER_ADMIN_ROLE_KEY], "sneaky")).toMatch(/identity provider/);
  });

  it("never lets someone give themselves a role, but lets them give one up", () => {
    expect(change(["direttivo"], "design-member", { targetId: "actor" })).toMatch(/themselves/);
    expect(change([MASTER_ADMIN_ROLE_KEY], "admin", { targetId: "actor" })).toMatch(/themselves/);
    expect(change([], "design-lead", { targetId: "actor", action: "unassign" })).toBeNull();
  });

  it("needs people:write for members and admins, people:appoint for Leads", () => {
    expect(change(["hr-member"], "design-member")).toBeNull();
    expect(change(["hr-member"], "design-lead")).toMatch(/people:appoint/);
    expect(change(["direttivo"], "design-lead")).toBeNull();
    expect(change(["design-member"], "design-member")).toMatch(/people:write/);
  });

  it("lets a Lead change their own team's members only", () => {
    expect(change(["design-lead"], "design-member")).toBeNull();
    expect(change(["design-lead"], "design-member", { action: "unassign" })).toBeNull();
    expect(change(["design-lead"], "hr-member")).toMatch(/people:write/);
    expect(change(["design-lead"], "design-lead")).toMatch(/people:appoint/);
  });

  it("keeps an HR member from making anyone the HR Lead", () => {
    expect(change(["hr-member"], "hr-lead")).toMatch(/people:appoint/);
  });

  it("needs people:appoint for Capo Admins, and people:write for the admin role they inherit", () => {
    expect(change(["direttivo", "admin"], "capo-admin")).toBeNull();
    expect(change(["direttivo", "admin"], "capo-admin", { action: "unassign" })).toBeNull();
    expect(change(["hr-member", "admin"], "capo-admin")).toMatch(/Capo Admin needs people:appoint/);
    expect(change(["appointer"], "capo-admin")).toMatch(/people:write/);
    expect(change(["capo-admin"], "capo-admin")).toMatch(/people:appoint/);
  });

  it("has one delegation rule per binding kind", () => {
    expect(Object.keys(PEOPLE_RULES).sort()).toEqual(["admin", "association", "capo", "team"]);
  });

  it("lets whoever made an assignment apply it when the invitee accepts", () => {
    // The backend sends the assigner as the actor: the invitee would be giving themselves a role.
    expect(change(["direttivo"], "design-member", { actorId: "assigner" })).toBeNull();
    expect(change(["direttivo"], "design-member", { actorId: "target" })).toMatch(/themselves/);
  });

  it("refuses roles granting permissions the actor lacks, except to Master Admin", () => {
    expect(change(["hr-member"], "admin")).toMatch(/tg:trusted/);
    expect(change(["direttivo"], "admin", { action: "unassign" })).toMatch(/tg:trusted/);
    expect(change(["direttivo", "admin"], "admin")).toBeNull();
    expect(change([MASTER_ADMIN_ROLE_KEY], "admin")).toBeNull();
  });
});

it("checks inherited organizational authority even when it grants no extra permission", () => {
  const wrapper = role("wrapper", ["people:self"], "team:it:member", ["design-lead"]);
  const extended = { ...catalog, roles: [...catalog.roles, wrapper] };
  for (const action of ["assign", "unassign"] as const) {
    expect(
      peopleRoleChangeProblem({
        catalog: extended,
        actorId: "actor",
        actor: resolveAccess(extended, ["hr-member"]),
        targetId: "target",
        role: wrapper,
        action,
      }),
    ).toMatch(/people:appoint/);
  }
});

it("plans a complete revocation and rejects authority still inherited from an unbound role", () => {
  const command = {
    id: "00000000-0000-4000-8000-000000000001",
    actor: "actor",
    sub: "target",
    reason: "Leaving",
    changes: [{ kind: "team" as const, team: "hr", role: null }],
  };
  const plan = planPeopleCommand(catalog, ["hr-lead", "hr-member"], command);
  expect(plan.changes).toHaveLength(2);
  expect(plan.result.held).toEqual([]);
  const inherited = {
    ...catalog,
    roles: [...catalog.roles, role("wrapper", [], null, ["hr-lead"])],
  };
  expect(() => planPeopleCommand(inherited, ["wrapper"], command)).toThrow(/inherited/);
});

it("demotes an inherited member correctly after taking back its directly assigned Lead", () => {
  const plan = planPeopleCommand(catalog, ["hr-lead"], {
    id: "00000000-0000-4000-8000-000000000002",
    actor: "actor",
    sub: "target",
    reason: "Demotion",
    changes: [{ kind: "team", team: "hr", role: "member" }],
  });
  expect(plan.result.assigned).toEqual(["hr-member"]);
});

it("refuses missing and ambiguous assignment bindings instead of choosing a different role", () => {
  const command = {
    id: "00000000-0000-4000-8000-000000000003",
    actor: "actor",
    sub: "target",
    reason: "Appointment",
    changes: [{ kind: "team" as const, team: "design", role: "lead" as const }],
  };
  expect(() =>
    planPeopleCommand(
      { ...catalog, roles: catalog.roles.filter((r) => r.key !== "design-lead") },
      [],
      command,
    ),
  ).toThrow(/exactly one/);
  expect(() =>
    planPeopleCommand(
      { ...catalog, roles: [...catalog.roles, role("another-lead", [], "team:design:lead")] },
      [],
      command,
    ),
  ).toThrow(/exactly one/);
});

describe("planPeopleCommand with Capo Admins", () => {
  const command = (changes: Parameters<typeof planPeopleCommand>[2]["changes"]) => ({
    id: "00000000-0000-4000-8000-000000000004",
    actor: "actor",
    sub: "target",
    reason: "Capo",
    changes,
  });

  it("appoints and ends a Capo Admin, who holds admin through it", () => {
    const appointed = planPeopleCommand(catalog, [], command([{ kind: "capo", active: true }]));
    expect(appointed.changes).toEqual([{ role: "capo-admin", action: "assign" }]);
    expect(appointed.result.held).toEqual(["admin", "capo-admin"]);
    const ended = planPeopleCommand(
      catalog,
      ["admin", "capo-admin"],
      command([{ kind: "capo", active: false }]),
    );
    expect(ended.changes).toEqual([{ role: "capo-admin", action: "unassign" }]);
    expect(ended.result.held).toEqual(["admin"]);
  });

  it("refuses to end the admin role a Capo Admin still holds through Capo", () => {
    expect(() =>
      planPeopleCommand(catalog, ["capo-admin"], command([{ kind: "admin", active: false }])),
    ).toThrow(/admin role is inherited/);
    const both = planPeopleCommand(
      catalog,
      ["capo-admin"],
      command([
        { kind: "capo", active: false },
        { kind: "admin", active: false },
      ]),
    );
    expect(both.result.held).toEqual([]);
  });

  it("refuses an admin mapping made ambiguous by binding another admin role", () => {
    const ambiguous = {
      ...catalog,
      roles: [...catalog.roles, role("trusted-admin", ["tg:trusted"], "admin", ["admin"])],
    };
    expect(() =>
      planPeopleCommand(ambiguous, [], command([{ kind: "admin", active: true }])),
    ).toThrow(/exactly one/);
  });
});

it("describes each bound role with its effective permissions and inherited bindings", () => {
  const described = describePeopleBoundRoles(catalog);
  expect(described.find((entry) => entry.key === "capo-admin")).toEqual({
    key: "capo-admin",
    name: "capo-admin",
    binding: "capo",
    permissions: ["people:self", "tg:trusted"],
    bindings: ["capo", "admin"],
    builtInRoles: [],
  });
  expect(described.find((entry) => entry.key === "hr-lead")).toMatchObject({
    permissions: ["admin:access", "people:read", "people:self", "people:write"],
    bindings: ["team:hr:lead", "team:hr:member"],
  });
  // Roles People can't manage are left out, as everywhere else.
  expect(described.map((entry) => entry.key)).not.toContain("sneaky");
});

it("leaves bound roles that inherit a built-in role to Master Admin", () => {
  const socio = { ...role("socio", ["people:self"]), managed: true };
  const member = role("socio-member", ["people:self"], "team:events:member", ["socio"]);
  const extended = { ...catalog, roles: [...catalog.roles, socio, member] };
  const problem = (actorRoles: string[], overrides: Partial<PeopleRoleChange> = {}) =>
    peopleRoleChangeProblem({
      catalog: extended,
      actorId: "actor",
      actor: resolveAccess(extended, actorRoles),
      targetId: "target",
      role: member,
      action: "assign",
      ...overrides,
    });
  // Direttivo holds every permission the role grants, and may give ordinary team roles.
  expect(problem(["direttivo"])).toMatch(/Only a Master Admin.*socio/);
  expect(problem(["direttivo"], { action: "unassign" })).toMatch(/Only a Master Admin/);
  expect(problem([MASTER_ADMIN_ROLE_KEY])).toBeNull();
  expect(problem([MASTER_ADMIN_ROLE_KEY], { action: "unassign" })).toBeNull();
  // Giving up one's own role stays allowed.
  expect(problem([], { targetId: "actor", action: "unassign" })).toBeNull();
  // The backend learns which bound roles these are, for records not linked yet.
  expect(describePeopleBoundRoles(extended).find((entry) => entry.key === member.key)).toEqual({
    key: "socio-member",
    name: "socio-member",
    binding: "team:events:member",
    permissions: ["people:self"],
    bindings: ["team:events:member"],
    builtInRoles: ["socio"],
  });
  // Also through a bound parent, which gives the built-in role just the same.
  const lead = role("socio-lead", [], "team:events:lead", ["socio-member"]);
  const withLead = { ...extended, roles: [...extended.roles, lead] };
  expect(describePeopleBoundRoles(withLead).find((entry) => entry.key === lead.key)).toMatchObject({
    bindings: ["team:events:lead", "team:events:member"],
    builtInRoles: ["socio"],
  });
  // Binding such a role is left to Master Admin too.
  expect(peopleBindingBuiltInProblem(extended, member)).toMatch(
    /Only a Master Admin can let People manage socio-member, because it also gives socio/,
  );
  expect(peopleBindingBuiltInProblem(extended, role("plain", [], "admin"))).toBeNull();
});

describe("association representatives", () => {
  const review = { ...permission("associations:review"), implies: ["associations:manage"] };
  const associations: RbacCatalog = {
    permissions: [...catalog.permissions, permission("associations:manage"), review],
    roles: [
      // Migration 0029 gives the board admin:access and associations:review.
      ...catalog.roles.map((entry) =>
        entry.key === "direttivo"
          ? { ...entry, permissions: [...entry.permissions, "associations:review"] }
          : entry,
      ),
      role("referente", ["associations:manage"], "association"),
      role("board-only", ["people:self"], null, ["direttivo"]),
      // Wraps the representative role without a binding of its own.
      role("referente-plus", ["people:self"], null, ["referente"]),
      role("approver", ["admin:access", "associations:review"]),
      // Holds the permission without admin:access.
      role("reviewer-outside", ["associations:review"]),
    ],
  };
  const of = (key: string) => associations.roles.find((entry) => entry.key === key)!;
  const giving = (actorRoles: string[], overrides: Partial<PeopleRoleChange> = {}) =>
    peopleRoleChangeProblem({
      catalog: associations,
      actorId: "actor",
      actor: resolveAccess(associations, actorRoles),
      targetId: "target",
      role: of("referente"),
      action: "assign",
      ...overrides,
    });

  it("reads and describes the association binding", () => {
    expect(parsePeopleBinding("association")).toEqual({ kind: "association" });
    expect(describePeopleBinding({ kind: "association" })).toBe("Representative of an association");
  });

  it("lets associations:review with admin:access give and take back the role", () => {
    expect(giving(["approver"])).toBeNull();
    expect(giving(["approver"], { action: "unassign" })).toBeNull();
  });

  it("lets the Direttivo give and take back the role", () => {
    expect(giving(["direttivo"])).toBeNull();
    expect(giving(["direttivo"], { action: "unassign" })).toBeNull();
    // Presidente and Segretario inherit Direttivo.
    expect(giving(["board-only"])).toBeNull();
  });

  it("refuses everyone else, People writers included", () => {
    const refusal = "Changing this role needs associations:review and admin:access.";
    expect(giving(["hr-member"])).toBe(refusal);
    expect(giving(["referente"], { action: "unassign" })).toBe(refusal);
    expect(giving(["reviewer-outside"])).toBe(refusal);
    expect(giving(["referente"])).toBe(refusal);
  });

  it("holds the association rule for assignments by hand, and only that one", () => {
    expect(HAND_ASSIGNMENT_RULED_KINDS).toEqual(["association"]);
    const byHand = (actorRoles: string[], roleKey: string) =>
      peopleRuleProblem(
        {
          catalog: associations,
          actorId: "actor",
          actor: resolveAccess(associations, actorRoles),
          targetId: "target",
          role: of(roleKey),
          action: "assign",
        },
        HAND_ASSIGNMENT_RULED_KINDS,
      );
    const refusal = "Changing this role needs associations:review and admin:access.";
    expect(byHand(["referente", "hr-member"], "referente")).toBe(refusal);
    // An unbound role inheriting the representative role gives it too.
    expect(byHand(["referente", "hr-member"], "referente-plus")).toBe(refusal);
    expect(byHand(["direttivo"], "referente-plus")).toBeNull();
    expect(byHand(["approver"], "referente")).toBeNull();
    // Team, admin and capo roles keep idp:roles:assign and bounded delegation by hand.
    expect(byHand(["referente"], "design-lead")).toBeNull();
    expect(byHand(["referente"], "capo-admin")).toBeNull();
    expect(byHand(["referente"], "unbound")).toBeNull();
  });

  it("refuses giving yourself the association role by hand, and only that kind", () => {
    const byHand = (roleKey: string, action: "assign" | "unassign" = "assign") =>
      handAssignmentProblem({
        catalog: associations,
        actorId: "actor",
        actor: resolveAccess(associations, ["direttivo"]),
        targetId: "actor",
        role: of(roleKey),
        action,
      });
    expect(byHand("referente")).toBe("Nobody can give themselves a role.");
    // Also through an unbound role inheriting it.
    expect(byHand("referente-plus")).toBe("Nobody can give themselves a role.");
    expect(byHand("referente", "unassign")).toBeNull();
    // Other kinds keep idp:roles:assign and bounded delegation by hand.
    expect(byHand("design-member")).toBeNull();
    expect(byHand("unbound")).toBeNull();
    // Someone else: the association rule.
    expect(
      handAssignmentProblem({
        catalog: associations,
        actorId: "actor",
        actor: resolveAccess(associations, ["direttivo"]),
        targetId: "target",
        role: of("referente"),
        action: "assign",
      }),
    ).toBeNull();
  });

  it("reviews graph edits that give or take back the association role to holders", () => {
    const heldRole = { ...role("held", ["people:self"]), memberCount: 2 };
    const withHeld = (parents: string[], binding: string | null = null, memberCount = 2) => ({
      ...associations,
      roles: [...associations.roles, { ...heldRole, parents, peopleBinding: binding, memberCount }],
    });
    const editorRoles = ["referente", "hr-member"];
    const problem = (before: RbacCatalog, after: RbacCatalog, actorRoles = editorRoles) =>
      ruledBindingGraphProblem(before, after, "actor", resolveAccess(before, actorRoles));
    const refusal = /associations:review and admin:access/;
    expect(problem(withHeld([]), withHeld(["referente"]))).toMatch(refusal);
    expect(problem(withHeld(["referente"]), withHeld([]))).toMatch(refusal);
    const otherParent = {
      ...role("referente-other", ["associations:manage"]),
      peopleBinding: "association",
    };
    const withParent = (parent: string) => {
      const graph = withHeld([parent]);
      return { ...graph, roles: [...graph.roles, otherParent] };
    };
    expect(problem(withParent("referente"), withParent("referente-other"))).toMatch(refusal);
    expect(
      problem(withParent("referente"), withParent("referente-other"), ["direttivo"]),
    ).toBeNull();
    expect(
      problem(withParent("referente"), withParent("referente-other"), ["direttivo", "held"]),
    ).toBe("Nobody can give themselves a role.");
    expect(problem(withHeld([]), withHeld([], "association"))).toMatch(refusal);
    // Deleting a held role that gives it.
    expect(problem(withHeld(["referente"]), associations)).toMatch(refusal);
    // Nobody holds it yet: assigning it later is checked then.
    expect(problem(withHeld([], null, 0), withHeld(["referente"], null, 0))).toBeNull();
    // Unrelated edits, approvers and Master Admin pass.
    expect(problem(withHeld([]), withHeld(["design-member"]))).toBeNull();
    expect(problem(withHeld([]), withHeld(["referente"]), ["direttivo"])).toBeNull();
    expect(problem(withHeld([]), withHeld(["referente"]), ["direttivo", "held"])).toBe(
      "Nobody can give themselves a role.",
    );
    expect(problem(withHeld([]), withHeld([], "association"), ["direttivo", "held"])).toBe(
      "Nobody can give themselves a role.",
    );
    expect(problem(withHeld(["referente"]), withHeld([]), ["direttivo", "held"])).toBeNull();
    expect(problem(withHeld([]), withHeld(["referente"]), [MASTER_ADMIN_ROLE_KEY])).toBeNull();
  });

  it("refuses a self-grant, and lets a representative give it up", () => {
    expect(giving(["approver"], { targetId: "actor" })).toBe("Nobody can give themselves a role.");
    expect(giving(["referente"], { targetId: "actor", action: "unassign" })).toBeNull();
  });

  it("needs the implied permission when an administrator removes the implication", () => {
    const unlinked: RbacCatalog = {
      ...associations,
      permissions: associations.permissions.map((entry) =>
        entry.key === "associations:review" ? { ...entry, implies: [] } : entry,
      ),
    };
    expect(
      peopleRoleChangeProblem({
        catalog: unlinked,
        actorId: "actor",
        actor: resolveAccess(unlinked, ["approver"]),
        targetId: "target",
        role: of("referente"),
        action: "assign",
      }),
    ).toBe("This role grants permissions you do not hold (associations:manage).");
  });

  it("plans association commands like admin and capo", () => {
    const command = (active: boolean) => ({
      id: "00000000-0000-4000-8000-000000000010",
      actor: "actor",
      sub: "target",
      reason: "Approved representative",
      changes: [{ kind: "association" as const, active }],
    });
    expect(planPeopleCommand(associations, [], command(true)).changes).toEqual([
      { role: "referente", action: "assign" },
    ]);
    expect(planPeopleCommand(associations, ["referente"], command(true)).changes).toEqual([]);
    expect(planPeopleCommand(associations, ["referente"], command(false)).changes).toEqual([
      { role: "referente", action: "unassign" },
    ]);
    // Approving with no role bound to association applies nothing, so it is refused, not
    // reported as done; ending one has nothing to take back.
    expect(() => planPeopleCommand(catalog, [], command(true))).toThrow(
      "No role is bound to association in Auth, so the representative was not approved.",
    );
    expect(planPeopleCommand(catalog, [], command(false)).changes).toEqual([]);
    expect(describePeopleBoundRoles(associations).find((r) => r.key === "referente")).toEqual({
      key: "referente",
      name: "referente",
      binding: "association",
      permissions: ["associations:manage"],
      bindings: ["association"],
      builtInRoles: [],
    });
  });
});
