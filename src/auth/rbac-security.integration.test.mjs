import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ graph: vi.fn().mockResolvedValue(false), sendEmail: vi.fn() }));
vi.mock("../env", () => {
  const url = new URL(
    process.env.RBAC_TEST_DATABASE_URL ??
      "postgresql://postgres:test@localhost:55439/auth_security",
  );
  return {
    env: {
      DB_HOST: url.hostname,
      DB_PORT: Number(url.port),
      DB_USER: url.username,
      DB_PASS: url.password,
      DB_NAME: url.pathname.slice(1),
      BETTER_AUTH_URL: "http://localhost:35439",
      BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
      STUDENT_VERIFICATION_TTL_DAYS: 365,
      IDP_ADMIN_USER_IDS: ["security-root"],
      PN_ENTRA_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      PN_ENTRA_MEMBER_GROUP_ID: "soci",
      PN_ENTRA_OIDC_ADMIN_GROUP_ID: "admins",
    },
  };
});
vi.mock("./membership", () => ({
  checkEntraGroupMember: mocks.graph,
  listEntraGroupMembers: vi.fn().mockResolvedValue(null),
}));
// Only session authentication is substituted; routes, authorization, evidence, SQL and
// transactions are real. The separate identity HTTP suite exercises signed session cookies.
vi.mock("./index", () => ({
  auth: {
    api: {
      getSession: async ({ headers }) => {
        const id = headers.get("x-test-user");
        return id ? { user: { id } } : null;
      },
    },
  },
}));

vi.mock("./email", () => ({
  studentVerificationEmailConfigured: true,
  sendStudentVerificationEmail: mocks.sendEmail,
}));
// Server functions run through the harness: CSRF check, middleware, validator and handler.
vi.mock("@tanstack/react-start", async (importOriginal) =>
  (await import("./server-fn-harness")).mockReactStart(await importOriginal()),
);
vi.mock(
  "@tanstack/react-start/server",
  async () => (await import("./server-fn-harness")).startServerMock,
);

import { db } from "../db/index";
import { confirmStudentVerification, requestStudentVerification } from "./student-verification";
import { disconnectAccount } from "./accounts";
import { getIdentity } from "./identity";
import { listOidcClients, updateOidcClient } from "./oidc-registry";
import {
  assignRole,
  deletePermission,
  deleteRole,
  loadCatalog,
  listRoleMembers,
  searchUsers,
  savePermission,
  saveRole,
  unassignRole,
} from "./rbac-store";
import {
  changeRoleMemberFn,
  deletePermissionFn,
  deleteRoleFn,
  getRoleMembers,
  savePermissionFn,
  saveRoleFn,
} from "./rbac.functions";
import { updateOidcClientFn } from "./oidc.functions";
import { callServerFn } from "./server-fn-harness";
import { effectiveRolePermissions } from "./rbac";

const root = "security-root";
const ordinary = "security-ordinary";
const writer = "security-writer";
const draftRole = (key, permissions = [], parents = []) => ({
  key,
  name: key,
  description: "",
  permissions,
  parents,
});
const draftPermission = (key, implies = []) => ({ key, name: key, description: "", implies });
const unique = (name) => `security-${name}-${randomUUID().slice(0, 8)}`;

/** Calls a server function as `actor`, from this app's origin unless `origin` says otherwise. */
function call(fn, actor, data, origin = "http://localhost:35439") {
  return callServerFn(fn, { headers: { "x-test-user": actor, Origin: origin }, data });
}

describe.skipIf(!process.env.RBAC_TEST_DATABASE_URL)("RBAC security with PostgreSQL", () => {
  const pool = new Pool({ connectionString: process.env.RBAC_TEST_DATABASE_URL });
  beforeAll(async () => {
    await pool.query(
      `INSERT INTO "user" (id, name, email) SELECT id, id, id || '@identity.invalid' FROM unnest($1::text[]) AS id`,
      [[root, ordinary, writer]],
    );
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM "user" WHERE id LIKE 'security-%'`);
    await pool.query(`DELETE FROM role WHERE key LIKE 'security-%'`);
    await pool.query(`DELETE FROM permission WHERE key LIKE 'security-%'`);
    await pool.query(`DELETE FROM identity_evidence WHERE subject LIKE 'security-%'`);
    await pool.query(`DELETE FROM oauth_client WHERE client_id LIKE 'security-%'`);
    await pool.end();
    await db.$client.end();
  });

  async function delegate(permissions) {
    const id = unique("delegate");
    await pool.query(
      `INSERT INTO "user" (id, name, email) VALUES ($1, $1, $1 || '@identity.invalid')`,
      [id],
    );
    const role = await saveRole(root, draftRole(unique("delegated"), permissions));
    await assignRole(root, role.id, id);
    return { id, role };
  }

  it("persists role overrides through the server function, identity resolution and audit", async () => {
    const read = await savePermission(root, draftPermission(unique("read")));
    const write = await savePermission(root, draftPermission(unique("write"), [read.key]));
    const parent = await saveRole(root, draftRole(unique("parent"), [write.key]));
    const actor = await delegate([]);
    const child = await saveRole(root, draftRole(unique("child"), [], [parent.key]));
    await assignRole(root, child.id, actor.id);
    expect((await getIdentity(actor.id)).permissions).toEqual([read.key, write.key].sort());

    const response = await call(saveRoleFn, root, {
      roleId: child.id,
      draft: { ...draftRole(child.key, [], [parent.key]), deniedPermissions: [read.key] },
    });
    expect(response.status).toBe(200);
    expect(response.result).toMatchObject({ permissions: [], deniedPermissions: [read.key] });
    expect(
      (await loadCatalog(root)).roles.find((entry) => entry.id === child.id).deniedPermissions,
    ).toEqual([read.key]);
    expect((await getIdentity(actor.id)).permissions).toEqual([write.key]);
    expect(
      (await pool.query("SELECT granted FROM role_permission WHERE role_id = $1", [child.id])).rows,
    ).toEqual([{ granted: false }]);
    const audit = await pool.query(
      "SELECT after FROM rbac_audit_event WHERE target_id = $1 AND operation = 'role.save' ORDER BY \"createdAt\" DESC LIMIT 1",
      [child.id],
    );
    expect(audit.rows[0].after.target.deniedPermissions).toEqual([read.key]);

    const restored = await call(saveRoleFn, root, {
      roleId: child.id,
      draft: { ...draftRole(child.key, [], [parent.key]), deniedPermissions: [] },
    });
    expect(restored.status).toBe(200);
    expect(restored.result.deniedPermissions).toEqual([]);
    expect((await getIdentity(actor.id)).permissions).toEqual([read.key, write.key].sort());
    const invalid = await call(saveRoleFn, root, {
      roleId: child.id,
      draft: { ...draftRole(child.key, [read.key], [parent.key]), deniedPermissions: [read.key] },
    });
    expect(invalid.status).toBe(400);
    expect((await getIdentity(actor.id)).permissions).toEqual([read.key, write.key].sort());
  });

  it("lets a delegated writer exclude an inherited permission they cannot grant whole", async () => {
    const read = await savePermission(root, draftPermission(unique("read")));
    const write = await savePermission(root, draftPermission(unique("write"), [read.key]));
    // The writer holds `write` without the `read` it implies, so cannot grant `write` itself.
    const parent = await saveRole(root, {
      ...draftRole(unique("parent"), [write.key]),
      deniedPermissions: [read.key],
    });
    const actor = await delegate(["idp:roles:write"]);
    await assignRole(root, parent.id, actor.id);
    const child = await saveRole(root, draftRole(unique("child"), [], [parent.key]));
    const save = (permissions, deniedPermissions) =>
      call(saveRoleFn, actor.id, {
        roleId: child.id,
        draft: { ...draftRole(child.key, permissions, [parent.key]), deniedPermissions },
      });

    expect((await save([], [write.key])).status).toBe(200);
    expect(
      (await loadCatalog(root)).roles.find((entry) => entry.id === child.id).deniedPermissions,
    ).toEqual([write.key]);
    // Widening past the writer's own access is still refused.
    expect((await save([read.key], [write.key])).status).toBe(403);
    expect((await save([write.key, read.key], [])).status).toBe(403);
    expect((await loadCatalog(root)).roles.find((entry) => entry.id === child.id)).toMatchObject({
      permissions: [],
      deniedPermissions: [write.key],
    });
  });

  it("does not let a delegated writer remove an override to gain permissions", async () => {
    const high = await savePermission(root, draftPermission(unique("high")));
    const parent = await saveRole(root, draftRole(unique("parent"), [high.key]));
    const actor = await delegate([]);
    const limited = await saveRole(root, {
      ...draftRole(unique("limited"), ["idp:roles:write"], [parent.key]),
      deniedPermissions: [high.key],
    });
    await assignRole(root, limited.id, actor.id);
    const unchanged = await call(saveRoleFn, actor.id, {
      roleId: limited.id,
      draft: {
        ...draftRole(limited.key, limited.permissions, limited.parents),
        deniedPermissions: [high.key],
        description: "Still limited",
      },
    });
    expect(unchanged.status).toBe(200);
    const escalation = await call(saveRoleFn, actor.id, {
      roleId: limited.id,
      draft: {
        ...draftRole(limited.key, limited.permissions, limited.parents),
        deniedPermissions: [],
      },
    });
    expect(escalation.status).toBe(403);
    expect((await getIdentity(actor.id)).permissions).not.toContain(high.key);
    expect(
      (await loadCatalog(root)).roles.find((entry) => entry.id === limited.id).deniedPermissions,
    ).toEqual([high.key]);
  });

  it("denies creating a privileged role, self-assigning it, and editing one's own role", async () => {
    const actor = await delegate(["idp:roles:write", "idp:roles:assign"]);
    const high = await saveRole(root, draftRole(unique("high"), ["idp:applications:write"]));
    const key = unique("escalation");
    // An actor named in the request is ignored; the session decides who acts.
    expect(
      (
        await call(saveRoleFn, actor.id, {
          actorId: root,
          draft: draftRole(key, ["idp:applications:write"]),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(changeRoleMemberFn, actor.id, {
          action: "assign",
          roleId: high.id,
          userId: actor.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(saveRoleFn, actor.id, {
          roleId: actor.role.id,
          draft: draftRole(actor.role.key, ["idp:roles:write", "idp:applications:write"]),
        })
      ).status,
    ).toBe(403);
    expect((await getIdentity(actor.id)).permissions).not.toContain("idp:applications:write");
    expect((await pool.query("SELECT id FROM role WHERE key = $1", [key])).rows).toEqual([]);
  });

  it("denies transitive role grants, revocation and deletion above one's authority", async () => {
    const actor = await delegate(["idp:roles:write", "idp:roles:assign"]);
    const high = await saveRole(root, draftRole(unique("high"), ["idp:applications:write"]));
    expect(
      (await call(saveRoleFn, actor.id, { draft: draftRole(unique("inherited"), [], [high.key]) }))
        .status,
    ).toBe(403);
    expect((await call(deleteRoleFn, actor.id, { roleId: high.id })).status).toBe(403);
    expect(
      (
        await call(changeRoleMemberFn, actor.id, {
          action: "unassign",
          roleId: high.id,
          userId: root,
        })
      ).status,
    ).toBe(403);
  });

  it("separates editing role definitions from assigning roles", async () => {
    const own = await savePermission(root, draftPermission(unique("own")));
    const low = await saveRole(root, draftRole(unique("low"), [own.key]));
    const editor = await delegate(["idp:roles:write", own.key]);
    const assigner = await delegate(["idp:roles:assign", own.key]);
    const member = (actor, action) =>
      call(changeRoleMemberFn, actor, { action, roleId: low.id, userId: ordinary });
    expect((await member(editor.id, "assign")).status).toBe(403);
    await assignRole(root, low.id, ordinary);
    expect((await member(editor.id, "unassign")).status).toBe(403);
    await expect(unassignRole(editor.id, low.id, ordinary)).rejects.toMatchObject({
      status: 403,
    });
    expect((await getIdentity(ordinary)).permissions).toContain(own.key);
    expect(
      (
        await call(saveRoleFn, editor.id, {
          roleId: low.id,
          draft: { ...draftRole(low.key, [own.key]), description: "edited" },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await call(saveRoleFn, assigner.id, {
          draft: draftRole(unique("assigner-made"), [own.key]),
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(saveRoleFn, assigner.id, { roleId: low.id, draft: draftRole(low.key) })).status,
    ).toBe(403);
    expect((await member(assigner.id, "unassign")).status).toBe(200);
    expect((await getIdentity(ordinary)).permissions).not.toContain(own.key);
    expect((await member(assigner.id, "assign")).status).toBe(200);
    expect((await getIdentity(ordinary)).permissions).toContain(own.key);
    await unassignRole(root, low.id, ordinary);
  });

  it("bounds assignment by the assigner's own authority", async () => {
    const assigner = await delegate(["idp:roles:assign"]);
    const high = await saveRole(root, draftRole(unique("high"), ["idp:applications:write"]));
    const managed = (await loadCatalog(root)).roles.find((entry) => entry.key === "socio");
    for (const [roleId, userId] of [
      [high.id, ordinary],
      [high.id, assigner.id],
      [managed.id, ordinary],
    ]) {
      expect(
        (await call(changeRoleMemberFn, assigner.id, { action: "assign", roleId, userId })).status,
      ).not.toBe(200);
    }
    await assignRole(root, high.id, ordinary);
    expect(
      (
        await call(changeRoleMemberFn, assigner.id, {
          action: "unassign",
          roleId: high.id,
          userId: ordinary,
        })
      ).status,
    ).toBe(403);
    expect((await getIdentity(assigner.id)).permissions).not.toContain("idp:applications:write");
    expect((await getIdentity(ordinary)).permissions).toContain("idp:applications:write");
    await unassignRole(root, high.id, ordinary);
  });

  it("denies escalation through managed and custom permission implications", async () => {
    const own = await savePermission(root, draftPermission(unique("own")));
    const actor = await delegate(["idp:permissions:write", own.key]);
    const managed = (await loadCatalog(root)).permissions.find(
      (entry) => entry.key === "idp:permissions:write",
    );
    for (const target of [managed, own]) {
      // Keep the implications the target already has, so only the added grant can be refused.
      expect(
        (
          await call(savePermissionFn, actor.id, {
            permissionId: target.id,
            draft: draftPermission(target.key, [...target.implies, "idp:applications:write"]),
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await call(savePermissionFn, actor.id, {
          permissionId: own.id,
          draft: draftPermission(unique("renamed-authority")),
        })
      ).status,
    ).toBe(403);
    expect((await getIdentity(actor.id)).permissions).not.toContain("idp:applications:write");
  });

  it("denies bootstrapping new authority with both writer permissions", async () => {
    const actor = await delegate(["idp:roles:write", "idp:permissions:write"]);
    const permission = await savePermission(actor.id, draftPermission(unique("new-capability")));
    expect(
      (
        await call(saveRoleFn, actor.id, {
          draft: draftRole(unique("new-capability"), [permission.key]),
        })
      ).status,
    ).toBe(403);
    expect((await getIdentity(actor.id)).permissions).not.toContain(permission.key);
    expect(
      (
        await call(savePermissionFn, actor.id, {
          draft: draftPermission(unique("laundered"), ["idp:applications:write"]),
        })
      ).status,
    ).toBe(403);
  });

  it("leaves the board offices to Master Admin and gives their holders Direttivo", async () => {
    const actor = await delegate(["idp:roles:assign"]);
    const roles = (await loadCatalog(root)).roles;
    const direttivo = roles.find((entry) => entry.key === "direttivo");
    for (const key of ["presidente", "segretario"]) {
      const office = roles.find((entry) => entry.key === key);
      const change = (action) =>
        call(changeRoleMemberFn, actor.id, { action, roleId: office.id, userId: ordinary });
      expect((await change("assign")).status).toBe(403);
      await assignRole(root, office.id, ordinary);
      try {
        expect((await getIdentity(ordinary)).roles).toEqual(
          expect.arrayContaining([key, "direttivo"]),
        );
        expect((await change("unassign")).status).toBe(403);
      } finally {
        await unassignRole(root, office.id, ordinary);
      }
      expect((await getIdentity(ordinary)).roles).not.toContain(key);
    }
    await expect(assignRole(root, direttivo.id, ordinary)).rejects.toThrow(/Managed roles/);
  });

  it("leaves giving a built-in role through inheritance to Master Admin", async () => {
    const catalog = await loadCatalog(root);
    // The actor holds everything Presidente and Socio grant, so only the rule refuses them.
    const granted = ["presidente", "socio"].flatMap((key) =>
      effectiveRolePermissions(catalog, key),
    );
    const actor = await delegate([...new Set(["idp:roles:write", "idp:roles:assign", ...granted])]);
    const refused = unique("helper");
    expect(
      (await call(saveRoleFn, actor.id, { draft: draftRole(refused, [], ["presidente"]) })).status,
    ).toBe(403);
    expect((await pool.query("SELECT id FROM role WHERE key = $1", [refused])).rows).toEqual([]);

    const helper = await saveRole(root, draftRole(unique("helper"), [], ["presidente"]));
    const change = (action) =>
      call(changeRoleMemberFn, actor.id, { action, roleId: helper.id, userId: ordinary });
    expect((await change("assign")).status).toBe(403);
    await expect(assignRole(actor.id, helper.id, ordinary)).rejects.toThrow(/Presidente/);
    await assignRole(root, helper.id, ordinary);
    try {
      expect((await getIdentity(ordinary)).roles).toEqual(
        expect.arrayContaining(["presidente", "direttivo"]),
      );
      expect((await change("unassign")).status).toBe(403);
    } finally {
      await unassignRole(root, helper.id, ordinary);
    }

    // An existing role can't gain a built-in parent either, directly or through `helper`.
    const plain = await saveRole(actor.id, draftRole(unique("plain")));
    for (const parent of ["socio", helper.key])
      await expect(
        saveRole(actor.id, draftRole(plain.key, [], [parent]), plain.id),
      ).rejects.toThrow(/Only a Master Admin/);
    await assignRole(actor.id, plain.id, ordinary);
    await unassignRole(actor.id, plain.id, ordinary);
  });

  it("preserves bounded delegation while refusing direct and indirect managed-role edits", async () => {
    const own = await savePermission(root, draftPermission(unique("own")));
    const actor = await delegate(["idp:roles:write", "idp:roles:assign", own.key]);
    const low = await saveRole(actor.id, draftRole(unique("low"), [own.key]));
    await assignRole(actor.id, low.id, ordinary);
    expect((await getIdentity(ordinary)).permissions).toContain(own.key);
    await unassignRole(actor.id, low.id, ordinary);
    const managed = (await loadCatalog(root)).roles.find((entry) => entry.key === "socio");
    expect(
      (
        await call(saveRoleFn, actor.id, {
          roleId: managed.id,
          draft: draftRole(managed.key, [own.key]),
        })
      ).status,
    ).toBe(403);
    const parent = await saveRole(root, draftRole(unique("managed-parent")));
    await saveRole(root, draftRole(managed.key, managed.permissions, [parent.key]), managed.id);
    try {
      expect(
        (
          await call(saveRoleFn, actor.id, {
            roleId: parent.id,
            draft: draftRole(parent.key, [own.key]),
          })
        ).status,
      ).toBe(403);
    } finally {
      await saveRole(
        root,
        draftRole(managed.key, managed.permissions, managed.parents),
        managed.id,
      );
    }
  });

  async function challenge(actor) {
    const email = `${unique("student")}@mail.polimi.it`;
    const code = "123456";
    const hash = createHmac("sha256", "test-only-secret-with-at-least-32-characters")
      .update(`${actor}:${email}:${code}`)
      .digest("hex");
    await pool.query(
      `INSERT INTO student_verification_challenge (user_id, email, code_hash, expires_at, last_sent_at) VALUES ($1, $2, $3, now() + interval '10 minutes', now())`,
      [actor, email, hash],
    );
    return { email, code };
  }

  it("denies a correct student code after five concurrent wrong attempts", async () => {
    const actor = await delegate([]);
    const input = await challenge(actor.id);
    const guesses = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        confirmStudentVerification(actor.id, { ...input, code: "000000" }),
      ),
    );
    expect(guesses.every((entry) => entry.status === "rejected")).toBe(true);
    await expect(confirmStudentVerification(actor.id, input)).rejects.toMatchObject({
      status: 400,
    });
    expect((await getIdentity(actor.id)).roles).not.toContain("student");
  });

  it("denies concurrent code replay and prevents cross-user code consumption", async () => {
    const actor = await delegate([]);
    const input = await challenge(actor.id);
    await expect(confirmStudentVerification(ordinary, input)).rejects.toMatchObject({
      status: 400,
    });
    const results = await Promise.allSettled([
      confirmStudentVerification(actor.id, input),
      confirmStudentVerification(actor.id, input),
    ]);
    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    expect((await getIdentity(ordinary)).roles).not.toContain("student");
  });

  it("denies concurrent resend attempts inside the cooldown", async () => {
    const actor = await delegate([]);
    const email = `${unique("resend")}@mail.polimi.it`;
    const results = await Promise.allSettled(
      Array.from({ length: 3 }, () => requestStudentVerification(actor.id, email)),
    );
    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(
      results
        .filter((entry) => entry.status === "rejected")
        .every((entry) => entry.reason.status === 429),
    ).toBe(true);
  });

  it("denies cross-user unlink and concurrent removal of the last login account", async () => {
    const actor = await delegate([]);
    const first = unique("google");
    const second = unique("entra");
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at) VALUES ($1, $1, 'google', 'google', $3, now()), ($2, $2, 'pn-entra', 'pn-entra', $3, now())`,
      [first, second, actor.id],
    );
    await expect(disconnectAccount(ordinary, first)).rejects.toMatchObject({ status: 404 });
    const results = await Promise.allSettled([
      disconnectAccount(actor.id, first),
      disconnectAccount(actor.id, second),
    ]);
    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((entry) => entry.status === "rejected")).toHaveLength(1);
    expect(
      (await pool.query(`SELECT id FROM account WHERE user_id = $1`, [actor.id])).rows,
    ).toHaveLength(1);
  });

  it("denies unguarded repository reads and application mutations", async () => {
    for (const operation of [
      () => loadCatalog(ordinary),
      () => listRoleMembers(ordinary, "unknown"),
      () => searchUsers(ordinary, ""),
      () => listOidcClients(ordinary),
      () => updateOidcClient(ordinary, "unknown", { disabled: true }),
    ])
      await expect(operation()).rejects.toMatchObject({ status: 403 });
  });

  it("marks who already holds a role in a scoped people search, for role readers only", async () => {
    const role = await saveRole(root, draftRole(unique("scoped")));
    await assignRole(root, role.id, ordinary);
    const [holder] = await searchUsers(root, ordinary, role.id);
    expect(holder.holdsRole).toBe(true);
    const [other] = await searchUsers(root, root, role.id);
    expect(other.holdsRole).toBe(false);
    // Membership is role data, so scoping a search by role needs role read as well.
    const actor = await delegate(["idp:people:read"]);
    await expect(searchUsers(actor.id, ordinary, role.id)).rejects.toMatchObject({ status: 403 });
    expect(await searchUsers(actor.id, ordinary)).toHaveLength(1);
    await expect(searchUsers(root, ordinary, "unknown")).rejects.toMatchObject({ status: 404 });
    await unassignRole(root, role.id, ordinary);
  });

  it("does not leak role members through a membership change response", async () => {
    const actor = await delegate(["idp:roles:assign"]);
    const role = await saveRole(root, draftRole(unique("private-members")));
    await assignRole(root, role.id, ordinary);
    const response = await call(changeRoleMemberFn, actor.id, {
      action: "assign",
      roleId: role.id,
      userId: actor.id,
    });
    expect(response.status).toBe(200);
    expect(response.result).toBeUndefined();
  });

  it("acknowledges self-revocation after the actor loses read access", async () => {
    const actor = await delegate(["idp:roles:assign"]);
    const response = await call(changeRoleMemberFn, actor.id, {
      action: "unassign",
      roleId: actor.role.id,
      userId: actor.id,
    });
    expect(response.status).toBe(200);
    expect(response.result).toBeUndefined();
    expect((await getIdentity(actor.id)).permissions).not.toContain("idp:roles:read");
    await expect(listRoleMembers(actor.id, actor.role.id)).rejects.toMatchObject({ status: 403 });
  });

  it("counts and lists inherited members once across direct, transitive and diamond paths", async () => {
    const admin = await saveRole(root, draftRole(unique("admin")));
    const trusted = await saveRole(root, draftRole(unique("trusted-admin"), [], [admin.key]));
    const senior = await saveRole(root, draftRole(unique("senior-admin"), [], [trusted.key]));
    const alternate = await saveRole(root, draftRole(unique("alternate-admin"), [], [admin.key]));
    const alice = await delegate([]);
    const bob = await delegate([]);
    for (const role of [admin, trusted, senior, alternate])
      await assignRole(root, role.id, alice.id);
    await assignRole(root, trusted.id, bob.id);

    const countFor = async (role) =>
      (await loadCatalog(root)).roles.find((entry) => entry.id === role.id).memberCount;
    expect(await countFor(admin)).toBe(2);
    expect(await countFor(trusted)).toBe(2);
    expect(await countFor(senior)).toBe(1);
    const response = await call(getRoleMembers, root, { roleId: admin.id });
    expect(response.status).toBe(200);
    expect(response.result.members).toHaveLength(2);
    expect(response.result.members.find((member) => member.userId === alice.id)).toMatchObject({
      direct: true,
      assignedBy: root,
      inheritedFrom: [trusted.key, senior.key, alternate.key].sort(),
    });
    expect(response.result.members.find((member) => member.userId === bob.id)).toMatchObject({
      direct: false,
      assignedBy: null,
      assignedAt: null,
      inheritedFrom: [trusted.key],
    });
    expect(await searchUsers(root, bob.id, admin.id)).toEqual([
      expect.objectContaining({ id: bob.id, holdsRole: true }),
    ]);

    await unassignRole(root, admin.id, alice.id);
    expect(await countFor(admin)).toBe(2);
    expect(
      (await listRoleMembers(root, admin.id)).members.find((member) => member.userId === alice.id)
        .direct,
    ).toBe(false);
    await saveRole(root, draftRole(trusted.key), trusted.id);
    expect(await countFor(admin)).toBe(1);
    expect((await listRoleMembers(root, admin.id)).members.map((member) => member.userId)).toEqual([
      alice.id,
    ]);
    await deleteRole(root, alternate.id);
    expect(await countFor(admin)).toBe(0);
    expect((await listRoleMembers(root, admin.id)).members).toEqual([]);
  });

  it("keeps evidence-managed roles at zero members while counting through them", async () => {
    const before = (await loadCatalog(root)).roles.find((entry) => entry.key === "student");
    const above = await saveRole(root, draftRole(unique("above-student")));
    const child = await saveRole(root, draftRole(unique("student-child"), [], ["student"]));
    const person = await delegate([]);
    await assignRole(root, child.id, person.id);
    await saveRole(
      root,
      { ...draftRole("student", before.permissions, [above.key]), name: before.name },
      before.id,
    );
    try {
      const catalog = await loadCatalog(root);
      const countFor = (key) => catalog.roles.find((entry) => entry.key === key).memberCount;
      expect(countFor(child.key)).toBe(1);
      expect(countFor("student")).toBe(0);
      expect(countFor(above.key)).toBe(1);
    } finally {
      await saveRole(
        root,
        {
          ...draftRole("student", before.permissions, before.parents),
          name: before.name,
          description: before.description ?? "",
        },
        before.id,
      );
    }
  });

  it("terminates inherited membership cycles without double-counting", async () => {
    const parent = await saveRole(root, draftRole(unique("cycle-parent")));
    const child = await saveRole(root, draftRole(unique("cycle-child"), [], [parent.key]));
    const actor = await delegate([]);
    await assignRole(root, child.id, actor.id);
    const master = (await loadCatalog(root)).roles.find((entry) => entry.key === "master-admin");
    await pool.query("INSERT INTO role_parent (role_id, parent_role_id) VALUES ($1, $2)", [
      parent.id,
      child.id,
    ]);
    const catalog = await loadCatalog(root);
    expect(catalog.roles.find((entry) => entry.id === parent.id).memberCount).toBe(1);
    expect(catalog.roles.find((entry) => entry.id === child.id).memberCount).toBe(1);
    expect(catalog.roles.find((entry) => entry.id === master.id).memberCount).toBe(0);
    expect((await listRoleMembers(root, parent.id)).members).toHaveLength(1);
    await pool.query(
      "DELETE FROM role_parent WHERE role_id = $1 OR (role_id = $2 AND parent_role_id = $3)",
      [parent.id, child.id, master.id],
    );
  });

  it("pages every member beyond the former 500-person cutoff without duplicates", async () => {
    const role = await saveRole(root, draftRole(unique("paged")));
    const prefix = unique("paged-person");
    await pool.query(
      `INSERT INTO "user" (id, name, email)
       SELECT $1 || '-' || n, $1, $1 || '-' || n || '@identity.invalid'
       FROM generate_series(1, 505) AS n`,
      [prefix],
    );
    await pool.query(
      `INSERT INTO user_role (user_id, role_id)
       SELECT id, $1 FROM "user" WHERE id LIKE $2`,
      [role.id, `${prefix}-%`],
    );
    const ids = [];
    let cursor;
    do {
      const page = await listRoleMembers(root, role.id, cursor);
      expect(page.members.length).toBeLessThanOrEqual(100);
      ids.push(...page.members.map((member) => member.userId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toHaveLength(505);
    expect(new Set(ids).size).toBe(505);
    const response = await call(getRoleMembers, root, { roleId: role.id });
    const page = response.result;
    expect(response.status).toBe(200);
    expect(page.members).toHaveLength(100);
    expect(page.nextCursor).toBe(page.members[99].userId);
  });

  it("does not lock unrelated writes during Graph I/O or trust an account unlinked meanwhile", async () => {
    const actor = await delegate([]);
    const subject = unique("slow-graph");
    const issuer = "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0";
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at)
       VALUES ($1, $1, 'pn-entra', $2, $3, now()), ($1 || '-google', $1, 'google', 'google', $3, now())`,
      [subject, issuer, actor.id],
    );
    await pool.query(
      `INSERT INTO identity_evidence (issuer, subject, provider_id, external_id, states, valid_until)
       VALUES ($1, $2, 'pn-entra', $2, ARRAY['socio'], now() + interval '24 hours')`,
      [issuer, subject],
    );
    const graph = Promise.withResolvers();
    const started = Promise.withResolvers();
    mocks.graph.mockImplementation(async (_group, objectId) => {
      if (objectId !== subject) return false;
      started.resolve();
      return graph.promise;
    });
    const pending = saveRole(actor.id, draftRole(unique("stale-actor"))).catch((error) => error);
    try {
      await started.promise;
      const independent = (async () => {
        await saveRole(root, draftRole(unique("unblocked")));
        await disconnectAccount(actor.id, subject);
        return "completed";
      })();
      let timer;
      try {
        expect(
          await Promise.race([
            independent,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve("blocked"), 2000);
            }),
          ]),
        ).toBe("completed");
      } finally {
        clearTimeout(timer);
      }
    } finally {
      graph.resolve(true);
      mocks.graph.mockResolvedValue(false);
    }
    expect(await pending).toMatchObject({ status: 403 });
  });

  it("denies ordinary users at server function and direct repository mutation boundaries", async () => {
    const role = await saveRole(root, draftRole(unique("target")));
    const permission = await savePermission(root, draftPermission(unique("permission")));
    for (const action of [
      () => saveRole(ordinary, draftRole(unique("bad"))),
      () => deleteRole(ordinary, role.id),
      () => savePermission(ordinary, draftPermission(unique("bad"))),
      () => deletePermission(ordinary, permission.id),
      () => assignRole(ordinary, role.id, ordinary),
      () => unassignRole(ordinary, role.id, root),
    ])
      await expect(action()).rejects.toMatchObject({ status: 403 });
    expect((await call(saveRoleFn, ordinary, { draft: draftRole(unique("http")) })).status).toBe(
      403,
    );
    expect((await call(deletePermissionFn, ordinary, { permissionId: permission.id })).status).toBe(
      403,
    );
    expect(
      (
        await call(changeRoleMemberFn, ordinary, {
          action: "assign",
          roleId: role.id,
          userId: ordinary,
        })
      ).status,
    ).toBe(403);
    // Input limits hold even for Master Admin.
    const oversized = { ...draftRole(unique("oversized")), parents: Array(51).fill("socio") };
    expect(await call(saveRoleFn, root, { draft: oversized })).toMatchObject({
      status: 400,
      error: { message: "Invalid request." },
    });
    // A cross-site request is refused before it reaches the function, even for Master Admin.
    expect(
      (await call(deleteRoleFn, root, { roleId: role.id }, "https://attacker.invalid")).status,
    ).toBe(403);
    expect((await pool.query(`SELECT id FROM role WHERE id = $1`, [role.id])).rows).toHaveLength(1);
  });

  it("denies missing/deleted subjects even if the identifier is allowlisted", async () => {
    await expect(getIdentity("not-a-user")).rejects.toThrow("Unknown identity subject");
    await expect(saveRole("not-a-user", draftRole(unique("bad")))).rejects.toThrow();
  });

  it("does not revive removed implications when the catalog is reloaded", async () => {
    const catalog = await loadCatalog(root);
    const managed = catalog.permissions.find((entry) => entry.key === "idp:applications:write");
    await savePermission(root, draftPermission(managed.key), managed.id);
    try {
      const role = await saveRole(root, draftRole(unique("appwriter"), [managed.key]));
      await assignRole(root, role.id, ordinary);
      expect((await getIdentity(ordinary)).permissions).not.toContain("idp:applications:read");
      await loadCatalog(root);
      expect((await getIdentity(ordinary)).permissions).not.toContain("idp:applications:read");
      const connection = new URL(process.env.RBAC_TEST_DATABASE_URL);
      const fresh = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          'import { getIdentity } from "./src/auth/identity.ts"; console.log(JSON.stringify((await getIdentity("security-ordinary")).permissions)); process.exit(0);',
        ],
        {
          env: {
            PATH: process.env.PATH,
            DB_HOST: connection.hostname,
            DB_PORT: connection.port,
            DB_USER: connection.username,
            DB_PASS: connection.password,
            DB_NAME: connection.pathname.slice(1),
            BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
            IDP_ADMIN_USER_IDS: root,
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      expect(fresh.status, fresh.stderr).toBe(0);
      expect(JSON.parse(fresh.stdout)).not.toContain("idp:applications:read");
      await unassignRole(root, role.id, ordinary);
    } finally {
      // Restore the managed implication even when an assertion above fails, so the rest of
      // the suite still runs against the real catalog.
      await savePermission(
        root,
        draftPermission(managed.key, ["idp:applications:read"]),
        managed.id,
      );
    }
  });

  it("denies access immediately after a committed graph or assignment revocation", async () => {
    const permission = await savePermission(root, draftPermission(unique("revocation")));
    const role = await saveRole(root, draftRole(unique("revocation"), [permission.key]));
    await assignRole(root, role.id, ordinary);
    expect((await getIdentity(ordinary)).permissions).toContain(permission.key);
    await saveRole(root, draftRole(role.key), role.id);
    expect((await getIdentity(ordinary)).permissions).not.toContain(permission.key);
    await saveRole(root, draftRole(role.key, [permission.key]), role.id);
    await unassignRole(root, role.id, ordinary);
    expect((await getIdentity(ordinary)).permissions).not.toContain(permission.key);
  });

  it("denies stored 24-hour membership after Graph removal or lookup failure", async () => {
    const issuer = "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0";
    const subject = unique("stale");
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at) VALUES ($1, $1, 'pn-entra', $2, $3, now())`,
      [subject, issuer, ordinary],
    );
    await pool.query(
      `INSERT INTO identity_evidence (issuer, subject, provider_id, external_id, states, valid_until) VALUES ($1, $2, 'pn-entra', $2, ARRAY['socio'], now() + interval '24 hours')`,
      [issuer, subject],
    );
    mocks.graph.mockResolvedValue(false);
    expect((await getIdentity(ordinary)).roles).not.toContain("socio");
    expect((await getIdentity(ordinary)).roles).not.toContain("master-admin");
    mocks.graph.mockResolvedValue(null);
    await pool.query(
      `UPDATE identity_evidence SET external_id = external_id || '-outage' WHERE subject = $1`,
      [subject],
    );
    expect((await getIdentity(ordinary)).permissions).not.toContain("membership:read");
    await pool.query(`DELETE FROM account WHERE id = $1`, [subject]);
    mocks.graph.mockResolvedValue(false);
  });

  it("denies evidence from another tenant even with a matching provider label", async () => {
    const subject = unique("wrong-tenant");
    await pool.query(
      `INSERT INTO account (id, account_id, provider_id, issuer, user_id, updated_at) VALUES ($1, $1, 'pn-entra', 'https://foreign.invalid', $2, now())`,
      [subject, ordinary],
    );
    await pool.query(
      `INSERT INTO identity_evidence (issuer, subject, provider_id, external_id, states, valid_until) VALUES ('https://foreign.invalid', $1, 'pn-entra', $1, ARRAY['socio'], now() + interval '24 hours')`,
      [subject],
    );
    mocks.graph.mockResolvedValue(true);
    expect((await getIdentity(ordinary)).roles).not.toContain("socio");
    expect((await getIdentity(ordinary)).roles).not.toContain("master-admin");
    await pool.query(`DELETE FROM account WHERE id = $1`, [subject]);
    mocks.graph.mockResolvedValue(false);
  });

  it("rejects managed assignments and root inheritance at the database boundary", async () => {
    await expect(
      pool.query(
        `INSERT INTO user_role (user_id, role_id) VALUES ($1, 'static-role-master-admin')`,
        [ordinary],
      ),
    ).rejects.toThrow("Managed roles cannot be assigned");
    const role = await saveRole(root, draftRole(unique("legacy")));
    await expect(
      pool.query(
        `INSERT INTO role_parent (role_id, parent_role_id) VALUES ($1, 'static-role-master-admin')`,
        [role.id],
      ),
    ).rejects.toThrow("Master Admin cannot be inherited");
  });

  it("keeps durable actor and before/after history and refuses erasure", async () => {
    const role = await saveRole(root, draftRole(unique("audited")));
    await assignRole(root, role.id, ordinary);
    await unassignRole(root, role.id, ordinary);
    await deleteRole(root, role.id);
    const { rows } = await pool.query(
      `SELECT * FROM rbac_audit_event WHERE target_id = $1 ORDER BY "createdAt"`,
      [role.id],
    );
    expect(rows.map((row) => row.operation)).toEqual([
      "role.save",
      "role.assign",
      "role.unassign",
      "role.delete",
    ]);
    expect(rows.every((row) => row.actor_id === root)).toBe(true);
    expect(rows[2].before.assignments[0].userId).toBe(ordinary);
    expect(rows[2].after.assignments).toEqual([]);
    await expect(
      pool.query(`DELETE FROM rbac_audit_event WHERE target_id = $1`, [role.id]),
    ).rejects.toThrow("append-only");
    await expect(
      pool.query(`UPDATE rbac_audit_event SET actor_id = 'erased' WHERE target_id = $1`, [role.id]),
    ).rejects.toThrow("append-only");
    await expect(pool.query(`TRUNCATE rbac_audit_event`)).rejects.toThrow("append-only");
  });

  it("rolls back a mutation if its audit event cannot be stored", async () => {
    await pool.query(
      `CREATE FUNCTION security_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.actor_id = 'security-root' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER security_fail_audit BEFORE INSERT ON rbac_audit_event FOR EACH ROW EXECUTE FUNCTION security_fail_audit()`,
    );
    const key = unique("rollback");
    try {
      await expect(saveRole(root, draftRole(key))).rejects.toThrow();
      expect((await pool.query(`SELECT * FROM role WHERE key = $1`, [key])).rows).toEqual([]);
    } finally {
      await pool.query(
        `DROP TRIGGER security_fail_audit ON rbac_audit_event; DROP FUNCTION security_fail_audit()`,
      );
    }
  });

  it("serializes concurrent opposite graph edges and refuses the cycle", async () => {
    const a = await saveRole(root, draftRole(unique("a")));
    const b = await saveRole(root, draftRole(unique("b")));
    const results = await Promise.allSettled([
      saveRole(root, draftRole(a.key, [], [b.key]), a.id),
      saveRole(root, draftRole(b.key, [], [a.key]), b.id),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("denies an in-flight writer after a queued revoke commits", async () => {
    const authority = await saveRole(root, draftRole(unique("writer"), ["idp:roles:assign"]));
    const target = await saveRole(root, draftRole(unique("victim")));
    await assignRole(root, authority.id, writer);
    const connection = await pool.connect();
    await connection.query("BEGIN");
    await connection.query(
      "SELECT pg_advisory_xact_lock(hashtext('polinetwork-auth'), hashtext('rbac-hierarchy'))",
    );
    try {
      await connection.query("DELETE FROM user_role WHERE user_id = $1", [writer]);
      const grant = assignRole(writer, target.id, ordinary);
      // The writer cannot enter its authorization/mutation transaction until commit.
      await connection.query("COMMIT");
      await expect(grant).rejects.toMatchObject({ status: 403 });
      expect(
        (
          await pool.query("SELECT * FROM user_role WHERE user_id = $1 AND role_id = $2", [
            ordinary,
            target.id,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await connection.query("ROLLBACK");
      connection.release();
    }
  });

  it("refuses cross-pool client updates even by an application administrator", async () => {
    const client = unique("foreign-client");
    await pool.query(
      `INSERT INTO oauth_client (id, client_id, redirect_uris, reference_id) VALUES ($1, $1, ARRAY['https://example.com/callback'], 'another-pool')`,
      [client],
    );
    expect(
      (await call(updateOidcClientFn, root, { clientId: client, disabled: true })).status,
    ).toBe(404);
    expect(
      (await pool.query("SELECT disabled FROM oauth_client WHERE client_id = $1", [client])).rows[0]
        .disabled,
    ).toBe(false);
  });
});
