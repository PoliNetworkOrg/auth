-- Association representatives (PoliNetworkOrg/auth#116): a role bound to `association` is given
-- and taken back by the backend when the Direttivo approves or ends a representation. Which
-- association a person represents stays the backend's record.
ALTER TABLE "role" DROP CONSTRAINT "role_people_binding_check";--> statement-breakpoint
ALTER TABLE "role" ADD CONSTRAINT "role_people_binding_check" CHECK ("role"."people_binding" is null or (not "role"."managed" and "role"."people_binding" ~ '^(admin|capo|association|team:[a-z0-9-]{1,32}:(member|lead))$'));--> statement-breakpoint
-- A permission created by hand under one of these keys would keep its grants and implications,
-- and whoever holds them would have access outside the intended role. An administrator
-- must remove those grants and implications before migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "permission" p
    WHERE p.key IN ('associations:manage', 'associations:review', 'associations:credits:manage')
      AND (
        EXISTS (SELECT 1 FROM "role_permission" rp WHERE rp.permission_id = p.id)
        OR EXISTS (
          SELECT 1 FROM "permission_implication" pi
          WHERE pi.permission_id = p.id OR pi.implied_permission_id = p.id
        )
      )
  ) THEN
    RAISE EXCEPTION 'Remove the role grants and implications of the existing associations:manage, associations:review or associations:credits:manage permissions before migrating: the migration now decides who holds them.';
  END IF;
END $$;--> statement-breakpoint
-- Ordinary permissions, like the migration catalog (0016): Master Admin covers them through its
-- wildcard, and an unused permission created by hand is kept as it is.
INSERT INTO "permission" ("id", "key", "name", "description", "managed") VALUES
	('migration-permission-associations-manage', 'associations:manage', 'Manage your association', 'Open the association portal in the admin dashboard, for the associations the backend records you as representing.', false),
	('migration-permission-associations-review', 'associations:review', 'Approve association representatives', 'Approve or end association registrations, access requests and collaborators. Also grants Manage your association.', false),
	('migration-permission-associations-credits-manage', 'associations:credits:manage', 'Manage association credits', 'Change credit rules and grant or adjust promotion credits for associations.', false)
ON CONFLICT ("key") DO NOTHING;--> statement-breakpoint
-- An approver gives the representative role, so they must hold what it grants (bounded delegation).
INSERT INTO "permission_implication" ("permission_id", "implied_permission_id")
SELECT review.id, manage.id
FROM "permission" review
JOIN "permission" manage ON manage.key = 'associations:manage'
WHERE review.key = 'associations:review'
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- The Direttivo approves representatives. The association rule also needs admin:access, since
-- approvals happen in the admin dashboard. Credit administration has its own permission, also held by the board.
-- Administrators can still change what Direttivo grants from here on.
INSERT INTO "role_permission" ("role_id", "permission_id")
SELECT board.id, granted.id
FROM "role" board
JOIN "permission" granted ON granted.key IN ('admin:access', 'associations:review', 'associations:credits:manage')
WHERE board.key = 'direttivo'
ON CONFLICT DO NOTHING;
