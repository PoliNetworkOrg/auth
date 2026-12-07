-- Association representatives (PoliNetworkOrg/auth#116): a role bound to `association` is given
-- and taken back by the backend when the Direttivo approves or ends a representation. Which
-- association a person represents stays the backend's record.
ALTER TABLE "role" DROP CONSTRAINT "role_people_binding_check";--> statement-breakpoint
ALTER TABLE "role" ADD CONSTRAINT "role_people_binding_check" CHECK ("role"."people_binding" is null or (not "role"."managed" and "role"."people_binding" ~ '^(admin|capo|association|team:[a-z0-9-]{1,32}:(member|lead))$'));--> statement-breakpoint
-- Ordinary permissions, like the migration catalog (0016): Master Admin covers them through its
-- wildcard, and a permission created by hand is kept as it is. No role grant is seeded: the
-- roles and who holds them are left to administrators.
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
ON CONFLICT DO NOTHING;
