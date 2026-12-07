import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../env", () => {
  const url = new URL(
    process.env.PEOPLE_ROLES_TEST_DATABASE_URL ?? "postgresql://postgres@localhost:55441/postgres",
  );
  return {
    env: {
      DB_HOST: url.hostname,
      DB_PORT: Number(url.port),
      DB_USER: url.username,
      DB_PASS: url.password,
      DB_NAME: url.pathname.slice(1),
      BETTER_AUTH_URL: "http://localhost:35441",
      BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
      STUDENT_VERIFICATION_TTL_DAYS: 365,
      IDP_ADMIN_USER_IDS: ["people-root"],
      PN_ENTRA_TENANT_ID: "11111111-1111-4111-8111-111111111111",
      PN_ENTRA_MEMBER_GROUP_ID: "soci",
      PN_ENTRA_OIDC_ADMIN_GROUP_ID: "admins",
    },
  };
});
vi.mock("./membership", () => ({
  checkEntraGroupMember: vi.fn().mockResolvedValue(false),
  checkPnGroupStates: vi.fn().mockResolvedValue([]),
  listEntraGroupMembers: vi.fn().mockResolvedValue(null),
}));

import { db } from "../db/index";
import { changePeopleRoles, readPeopleDirectory } from "./people-roles";
import { assignRole, deleteRole, saveRole, setRolePeopleBinding, unassignRole } from "./rbac-store";

const root = "people-root";
const hr = "people-hr";
const target = "people-target";
const binder = "people-binder";
const approver = "people-approver";
const board = "people-board";
const representative = "people-representative";
const assigner = "people-assigner";
const handTarget = "people-hand-target";
const handApprover = "people-hand-approver";
const editor = "people-editor";
const users = [
  root,
  hr,
  target,
  binder,
  approver,
  board,
  representative,
  assigner,
  handTarget,
  handApprover,
  editor,
];
const team = `t${randomUUID().slice(0, 8)}`;

describe.skipIf(!process.env.PEOPLE_ROLES_TEST_DATABASE_URL)(
  "People role commands with PostgreSQL",
  () => {
    const pool = new Pool({ connectionString: process.env.PEOPLE_ROLES_TEST_DATABASE_URL });
    const roles: Record<string, string> = {};
    const command = (changes: Parameters<typeof changePeopleRoles>[0]["changes"]) => ({
      id: randomUUID(),
      actor: hr,
      sub: target,
      reason: "Integration test",
      changes,
    });
    const assigned = async (userId = target) =>
      (
        await pool.query<{ key: string }>(
          `SELECT r.key FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = $1 ORDER BY r.key`,
          [userId],
        )
      ).rows.map((row) => row.key);

    beforeAll(async () => {
      await pool.query(
        `INSERT INTO "user" (id, name, email) SELECT id, id, id || '@identity.invalid' FROM unnest($1::text[]) AS id`,
        [users],
      );
      await pool.query(
        `INSERT INTO permission (id, key, name) VALUES ($1, 'people:write', 'people:write'), ($2, 'admin:access', 'admin:access'),
           ($3, 'people:appoint', 'people:appoint'), ($4, $5, $5)
         ON CONFLICT DO NOTHING`,
        [randomUUID(), randomUUID(), randomUUID(), randomUUID(), `${team}:perk`],
      );
      const role = async (key: string, permissions: string[], parents: string[] = []) => {
        const saved = await saveRole(root, {
          key,
          name: key,
          description: "",
          permissions,
          parents,
        });
        roles[key] = saved.id;
        return saved;
      };
      await role(`${team}-hr`, ["people:write", "admin:access"]);
      await role(`${team}-member`, []);
      await role(`${team}-lead`, [], [`${team}-member`]);
      await role(`${team}-admin`, []);
      await role(`${team}-capo`, [], [`${team}-admin`]);
      await role(`${team}-binder`, ["idp:people:bind", "admin:access"]);
      await role(`${team}-perk`, [`${team}:perk`]);
      await role(`${team}-plain`, ["admin:access"]);
      await setRolePeopleBinding(root, roles[`${team}-admin`]!, "admin");
      await setRolePeopleBinding(root, roles[`${team}-capo`]!, "capo");
      await setRolePeopleBinding(root, roles[`${team}-member`]!, `team:${team}:member`);
      await setRolePeopleBinding(root, roles[`${team}-lead`]!, `team:${team}:lead`);
      await assignRole(root, roles[`${team}-hr`]!, hr);
      await assignRole(root, roles[`${team}-binder`]!, binder);
      // associations:* are created by migration 0029, with associations:review implying :manage.
      await role(`${team}-referente`, ["associations:manage"]);
      await role(`${team}-approver`, ["admin:access", "associations:review"]);
      await setRolePeopleBinding(root, roles[`${team}-referente`]!, "association");
      await assignRole(root, roles[`${team}-approver`]!, approver);
      await assignRole(root, roles[`${team}-referente`]!, representative);
      // The migration grants nobody these permissions: administrators give them, here to a board role.
      await role(`${team}-board`, [
        "admin:access",
        "associations:review",
        "associations:credits:manage",
      ]);
      await assignRole(root, roles[`${team}-board`]!, board);
      // Hands out roles on the RBAC page and opens the portal, but approves nobody.
      await role(`${team}-assigner`, ["idp:roles:assign", "admin:access", "associations:manage"]);
      await assignRole(root, roles[`${team}-assigner`]!, assigner);
      await role(`${team}-hand-approver`, [
        "idp:roles:assign",
        "admin:access",
        "associations:review",
      ]);
      await assignRole(root, roles[`${team}-hand-approver`]!, handApprover);
      // Edits roles and bindings and opens the portal, but approves nobody.
      await role(`${team}-editor`, [
        "idp:roles:write",
        "idp:people:bind",
        "admin:access",
        "associations:manage",
      ]);
      await assignRole(root, roles[`${team}-editor`]!, editor);
    });

    afterAll(async () => {
      await pool.query(`DELETE FROM "user" WHERE id = ANY($1)`, [users]);
      await pool.query(`DELETE FROM role WHERE key LIKE $1`, [`${team}-%`]);
      await pool.query(`DELETE FROM permission WHERE key = $1`, [`${team}:perk`]);
      await pool.end();
      await db.$client.end();
    });

    it("applies a command once, replays it after a lost response and refuses a reused ID", async () => {
      const add = command([{ kind: "team", team, role: "member" }]);
      expect(await changePeopleRoles(add)).toMatchObject({ assigned: [`${team}-member`] });
      // A retry returns the current state and writes nothing more.
      const events = await pool.query(`SELECT count(*)::int AS n FROM rbac_audit_event`);
      expect(await changePeopleRoles(structuredClone(add))).toMatchObject({
        assigned: [`${team}-member`],
      });
      expect((await pool.query(`SELECT count(*)::int AS n FROM rbac_audit_event`)).rows[0].n).toBe(
        events.rows[0].n,
      );
      await expect(
        changePeopleRoles({ ...add, changes: [{ kind: "team", team, role: null }] }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await assigned()).toEqual([`${team}-member`]);
    });

    it("writes nothing when one of the assignments is refused", async () => {
      // people:write but not people:appoint: the Lead is refused, so the admin role is too.
      await expect(
        changePeopleRoles(
          command([
            { kind: "admin", active: true },
            { kind: "team", team, role: "lead" },
          ]),
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(await assigned()).toEqual([`${team}-member`]);
    });

    it("refuses to report a revocation that an unbound parent role keeps in place", async () => {
      const wrapper = await saveRole(root, {
        key: `${team}-wrapper`,
        name: "wrapper",
        description: "",
        permissions: [],
        parents: [`${team}-member`],
      });
      await assignRole(root, wrapper.id, target);
      await expect(
        changePeopleRoles(command([{ kind: "team", team, role: null }])),
      ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("inherited") });
      expect(await assigned()).toEqual([`${team}-member`, `${team}-wrapper`]);
      const directory = await readPeopleDirectory();
      expect(directory.users.find((entry) => entry.sub === target)).toMatchObject({
        roles: [`${team}-member`],
        assigned: [`${team}-member`],
      });
    });

    it("applies an accepted invite with the assigner as actor, never the invitee", async () => {
      const invite = command([{ kind: "admin", active: true }]);
      await expect(changePeopleRoles({ ...invite, actor: target })).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining("themselves"),
      });
      expect(await changePeopleRoles(invite)).toMatchObject({
        held: expect.arrayContaining([`${team}-admin`]),
      });
      const [audit] = (
        await pool.query<{ actor_id: string; after: { via: string; userId: string } }>(
          `SELECT actor_id, after FROM rbac_audit_event WHERE operation = 'role.assign' AND after->>'commandId' = $1`,
          [invite.id],
        )
      ).rows;
      expect(audit).toMatchObject({ actor_id: hr, after: { via: "people", userId: target } });
    });

    it("needs people:appoint to appoint a Capo Admin, who then holds admin through Capo", async () => {
      const appoint = command([{ kind: "capo", active: true }]);
      await expect(changePeopleRoles(appoint)).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining("people:appoint"),
      });
      expect(await changePeopleRoles({ ...appoint, actor: root })).toMatchObject({
        held: expect.arrayContaining([`${team}-admin`, `${team}-capo`]),
      });
      // Ending the admin role alone would leave it in place through Capo.
      await expect(
        changePeopleRoles({ ...command([{ kind: "admin", active: false }]), actor: root }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("lists only holders of bound roles, with when they got each one", async () => {
      const directory = await readPeopleDirectory();
      expect(directory.roles.map((entry) => entry.binding)).toEqual(
        expect.arrayContaining(["admin", "capo", `team:${team}:member`, `team:${team}:lead`]),
      );
      expect(directory.roles.find((entry) => entry.key === `${team}-capo`)).toMatchObject({
        permissions: [],
        bindings: ["capo", "admin"],
      });
      const today = new Date().toISOString().slice(0, 10);
      const person = directory.users.find((entry) => entry.sub === target)!;
      expect(person).not.toHaveProperty("azureId");
      expect(person.since).toMatchObject({
        [`${team}-admin`]: today,
        [`${team}-capo`]: today,
        [`${team}-member`]: today,
      });
      expect(directory.users.some((entry) => entry.sub === binder)).toBe(false);
    });

    it("lists the merges the backend hasn't accepted yet, oldest first", async () => {
      // B into A, then A into C: as the account-merged events will say, not as aliases resolve now.
      const [b, a, c] = [`${team}-b`, `${team}-a`, `${team}-c`];
      const { rows } = await pool.query<{ seq: string }>(
        `INSERT INTO account_merge_outbox (event_id, from_subject, into_subject)
         VALUES ($1, $2, $3), ($4, $3, $5) RETURNING seq`,
        [`account-merged-${randomUUID()}`, b, a, `account-merged-${randomUUID()}`, c],
      );
      try {
        const mine = (await readPeopleDirectory()).merged.filter((merge) =>
          merge.from.startsWith(team),
        );
        expect(mine).toEqual([
          { from: b, into: a },
          { from: a, into: c },
        ]);
        // Once the backend accepted the first event, the dispatcher deletes its row.
        await pool.query(`DELETE FROM account_merge_outbox WHERE seq = $1`, [rows[0]!.seq]);
        expect(
          (await readPeopleDirectory()).merged.filter((merge) => merge.from.startsWith(team)),
        ).toEqual([{ from: a, into: c }]);
      } finally {
        await pool.query(`DELETE FROM account_merge_outbox WHERE seq = ANY($1)`, [
          rows.map((row) => row.seq),
        ]);
      }
    });

    it("gives and takes back the association role as an approver, and refuses People writers", async () => {
      const association = (actor: string, active: boolean) => ({
        ...command([{ kind: "association", active }]),
        actor,
      });
      await expect(changePeopleRoles(association(hr, true))).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/associations:review and admin:access/),
      });
      expect(await assigned()).not.toContain(`${team}-referente`);
      // The approver doesn't hold associations:manage directly: the seeded implication covers it.
      expect(await changePeopleRoles(association(approver, true))).toMatchObject({
        assigned: expect.arrayContaining([`${team}-referente`]),
      });
      expect(await changePeopleRoles(association(approver, false))).toMatchObject({
        assigned: expect.not.arrayContaining([`${team}-referente`]),
      });
      expect(await assigned()).not.toContain(`${team}-referente`);
    });

    it("creates the association permissions with the implication and grants them to no role", async () => {
      const keys = ["associations:manage", "associations:review", "associations:credits:manage"];
      const { rows: created } = await pool.query<{ key: string; managed: boolean }>(
        `SELECT key, managed FROM permission WHERE key = ANY($1) ORDER BY key`,
        [keys],
      );
      expect(created.map((row) => row.key)).toEqual([...keys].sort());
      expect(created.every((row) => !row.managed)).toBe(true);
      // Only this suite's own fixtures hold them: no role the migration or the app seeds does.
      const { rows: holders } = await pool.query<{ role: string }>(
        `SELECT r.key AS role FROM role_permission rp
         JOIN role r ON r.id = rp.role_id JOIN permission p ON p.id = rp.permission_id
         WHERE p.key = ANY($1) AND r.key NOT LIKE $2`,
        [keys, `${team}-%`],
      );
      expect(holders).toEqual([]);
      const { rows: implied } = await pool.query<{ key: string }>(
        `SELECT p.key FROM permission_implication pi
         JOIN permission r ON r.id = pi.permission_id AND r.key = 'associations:review'
         JOIN permission p ON p.id = pi.implied_permission_id`,
      );
      expect(implied.map((row) => row.key)).toEqual(["associations:manage"]);
    });

    it("lets a board role holding the approval permissions give and take back the association role, and not a representative", async () => {
      const association = (actor: string, active: boolean) => ({
        ...command([{ kind: "association", active }]),
        actor,
      });
      await expect(changePeopleRoles(association(representative, true))).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/associations:review and admin:access/),
      });
      expect(await assigned()).not.toContain(`${team}-referente`);
      expect(await changePeopleRoles(association(board, true))).toMatchObject({
        assigned: expect.arrayContaining([`${team}-referente`]),
      });
      await expect(changePeopleRoles(association(representative, false))).rejects.toMatchObject({
        status: 403,
      });
      expect(await changePeopleRoles(association(board, false))).toMatchObject({
        assigned: expect.not.arrayContaining([`${team}-referente`]),
      });
    });

    it("holds the association rule on the RBAC page too", async () => {
      const referente = roles[`${team}-referente`]!;
      // idp:roles:assign and associations:manage pass bounded delegation, but approve nobody.
      await expect(assignRole(assigner, referente, handTarget)).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/associations:review and admin:access/),
      });
      expect(await assigned(handTarget)).not.toContain(`${team}-referente`);
      await assignRole(root, referente, handTarget);
      await expect(unassignRole(assigner, referente, handTarget)).rejects.toMatchObject({
        status: 403,
      });
      expect(await assigned(handTarget)).toContain(`${team}-referente`);
      await unassignRole(root, referente, handTarget);
      expect(await assigned(handTarget)).not.toContain(`${team}-referente`);
      // An approver assigns it by hand to someone else, never to themselves.
      await assignRole(handApprover, referente, handTarget);
      await unassignRole(handApprover, referente, handTarget);
      await expect(assignRole(handApprover, referente, handApprover)).rejects.toMatchObject({
        status: 403,
        message: "Nobody can give themselves a role.",
      });
      expect(await assigned(handApprover)).not.toContain(`${team}-referente`);
      // Giving it up stays allowed.
      await assignRole(root, referente, handApprover);
      await unassignRole(handApprover, referente, handApprover);
      expect(await assigned(handApprover)).not.toContain(`${team}-referente`);
      // Other bound roles stay assignable by hand with idp:roles:assign.
      await assignRole(assigner, roles[`${team}-member`]!, handTarget);
      await unassignRole(assigner, roles[`${team}-member`]!, handTarget);
    });

    it("refuses role edits that give or take back the association role to its holders", async () => {
      const key = `${team}-held`;
      const draft = (parents: string[]) => ({
        key,
        name: key,
        description: "",
        permissions: [],
        parents,
      });
      const held = (await saveRole(root, draft([]))).id;
      roles[key] = held;
      await assignRole(root, held, handTarget);
      const needsReview = { status: 403, message: expect.stringMatching(/associations:review/) };
      // Inheriting the representative role would approve the role's holders.
      await expect(saveRole(editor, draft([`${team}-referente`]), held)).rejects.toMatchObject(
        needsReview,
      );
      // So would binding the held role to association.
      await expect(setRolePeopleBinding(editor, held, "association")).rejects.toMatchObject(
        needsReview,
      );
      // Taking it away from them is an end of representation, reviewed too.
      await saveRole(root, draft([`${team}-referente`]), held);
      await expect(saveRole(editor, draft([]), held)).rejects.toMatchObject(needsReview);
      await expect(deleteRole(editor, held)).rejects.toMatchObject(needsReview);
      // Edits that leave the association role where it is stay the editor's.
      await saveRole(editor, { ...draft([`${team}-referente`]), description: "Held" }, held);
      await saveRole(root, draft([]), held);
      await deleteRole(editor, held);
    });

    it("refuses an approval while no role is bound to association", async () => {
      const referente = roles[`${team}-referente`]!;
      await setRolePeopleBinding(root, referente, null);
      try {
        const association = (active: boolean) => ({
          ...command([{ kind: "association", active }]),
          actor: board,
        });
        await expect(changePeopleRoles(association(true))).rejects.toMatchObject({
          status: 409,
          message:
            "No role is bound to association in Auth, so the representative was not approved.",
        });
        // Ending a representation nobody can hold has nothing to take back.
        await expect(changePeopleRoles(association(false))).resolves.toBeDefined();
      } finally {
        await setRolePeopleBinding(root, referente, "association");
      }
    });

    it("lets idp:people:bind holders bind roles, only within the permissions they hold", async () => {
      await expect(
        setRolePeopleBinding(hr, roles[`${team}-plain`]!, `team:${team}x:member`),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        setRolePeopleBinding(binder, roles[`${team}-perk`]!, `team:${team}x:member`),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        await setRolePeopleBinding(binder, roles[`${team}-plain`]!, `team:${team}x:member`),
      ).toMatchObject({ peopleBinding: `team:${team}x:member` });
      await expect(
        setRolePeopleBinding(binder, roles[`${team}-plain`]!, "capo:x"),
      ).rejects.toMatchObject({ status: 400 });
      expect(await setRolePeopleBinding(binder, roles[`${team}-plain`]!, null)).toMatchObject({
        peopleBinding: null,
      });
    });

    it("leaves binding a role that inherits a built-in role to Master Admin", async () => {
      const studentish = await saveRole(root, {
        key: `${team}-studentish`,
        name: `${team}-studentish`,
        description: "",
        permissions: [],
        parents: ["student"],
      });
      // The binder holds everything the role grants, so only the built-in parent stops them.
      const verified = await saveRole(root, {
        key: `${team}-verified`,
        name: `${team}-verified`,
        description: "",
        permissions: ["student:verified"],
        parents: [],
      });
      await assignRole(root, verified.id, binder);
      const binding = `team:${team}y:member`;
      await expect(setRolePeopleBinding(binder, studentish.id, binding)).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/Only a Master Admin.*because it also gives Student/),
      });
      expect(await setRolePeopleBinding(root, studentish.id, binding)).toMatchObject({
        peopleBinding: binding,
      });
      // The backend learns that only a Master Admin may give it.
      expect(
        (await readPeopleDirectory()).roles.find((entry) => entry.key === studentish.key),
      ).toMatchObject({ bindings: [binding], builtInRoles: ["student"] });
      // Moving it to another concept is binding it again; unbinding it gives nothing.
      await expect(
        setRolePeopleBinding(binder, studentish.id, `team:${team}y:lead`),
      ).rejects.toMatchObject({ status: 403 });
      expect(await setRolePeopleBinding(binder, studentish.id, null)).toMatchObject({
        peopleBinding: null,
      });
    });
  },
);
