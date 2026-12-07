# PoliNetwork Auth prototype

A standalone TanStack Start and Better Auth identity provider. As of RFC v3 Phase 6 (October 2026), every PoliNetwork service signs people in through this IdP; no applications still use the backend's removed login (see [Backend login removal](#backend-login-removal)). This repository does not migrate production data or grant Telegram moderation access.

## Run locally

Use Node and pnpm through Vite+. [CONTRIBUTING.md](CONTRIBUTING.md) walks through the setup step by step, including how to run Auth together with the backend and the admin dashboard.

The quickest way in needs only Docker and no provider credentials:

1. Run `vp install` and copy `.env.local.example` to `.env.local`.
2. Run `vp run dev:setup`. It starts PostgreSQL with `compose.yaml` (on `localhost:55432`), applies the migrations, and seeds four test personas plus 60 fake people. Run `vp run dev:seed` again whenever you want them back; it updates them in place.
3. Run `vp run dev`, open `http://localhost:3003`, and pick a persona under **Dev sign-in** on the login page.

The personas are Ada Admin (Master Admin, through `IDP_ADMIN_USER_IDS=dev-admin`), Sam Staff (a role with only `idp:users:read` and `idp:roles:read`), Stella Student (a verified Polimi student with Telegram linked) and Nico Newcomer (Google only, nothing else). Socio and Direttivo cannot be personas: they are always checked live against Entra, never trusted from the database. Scripts and agents can skip the page: opening `/api/dev/login?as=staff&redirect=/users` signs in and redirects, `/api/dev/login` alone lists the personas, and with curl `curl -c jar 'localhost:3003/api/dev/login?as=admin'` stores the session cookie. An OpenID Connect sign-in started from an application resumes after picking a persona.

The dev sign-in exists only in `vp dev`. Production builds do not contain it, and `vp run build` fails if they ever do. It also stays off unless `.env.local` sets `DEV_LOGIN=1`, which startup refuses unless `BETTER_AUTH_URL` is localhost. Startup likewise refuses the public example secret from `.env.local.example` anywhere but localhost.

`dev:setup` and `dev:seed` refuse to start, before Compose, migrations or the seed touch anything, unless `NODE_ENV` is not `production`, `DB_HOST` is `localhost`, `127.0.0.1`, `::1` or the Compose `db` service, and `BETTER_AUTH_URL` is localhost. Reseeding reconciles the fixtures: accounts follow a changed issuer (for example once `PN_ENTRA_TENANT_ID` is set) together with their evidence, and an identity or Telegram ID that belongs to someone else is refused rather than taken over. The PostgreSQL tests for this run when `DEV_SEED_TEST_DATABASE_URL` points at a migrated dev database, such as `postgresql://postgres:postgres@localhost:55432/polinetwork_auth`.

To use your own database or real providers instead:

1. Run `vp install`.
2. Copy `.env.example` to `.env.local`, set a random secret, point `DB_*` at a **new, separate PostgreSQL database**, and configure an explicit admin group or `IDP_ADMIN_USER_IDS` bootstrap allowlist.
3. Set `BETTER_AUTH_URL=http://localhost:3003` for local development.
4. Run `vp run db:migrate` to apply the checked-in migration to that database.
5. Run `vp run dev` and open the origin set in `BETTER_AUTH_URL`.

Providers are disabled until their credentials are configured. The page shows which methods are available. Production uses `vp run build` and `vp run start`, with environment variables supplied by the host. The start command takes a PostgreSQL advisory lock, applies the checked-in Drizzle migrations, and starts the web server only after they succeed. This keeps simultaneous container replicas from applying the same migration. A migration failure stops the process instead of serving against an outdated schema. Use HTTPS in production.

The included `Dockerfile` builds the app and runs the same migration-first startup command as an unprivileged user. Supply the `DB_*` variables and the other production variables at runtime; do not bake an environment file into the image. The migration connection must go directly to PostgreSQL or through a session-pooling endpoint because PostgreSQL advisory locks belong to a database session. If the deployment platform supports a single migration job before rollout, running this bootstrap there is preferable to making every replica wait for the lock.

### Rate limits and client addresses

Better Auth rate-limits every `/api/auth` request per client address and path, in the shared `rate_limit` table, so all replicas enforce the same counts. Each key gets a fixed window that starts at its first request and is not extended by later or refused requests; any window admits at most twice the limit, at a boundary. Sign-in keeps Better Auth's 3 requests per 10 seconds and authorization the provider's 30 per minute. Token requests get 60 per minute: an app's backend exchanges and refreshes for all its users from one address, and every grant needs a high-entropy credential, so this bounds load rather than guessing. Refused requests get `429` with `Retry-After` and `Cache-Control: no-store`; browsers that navigated get a short page that never retries on its own.

Production startup requires `AUTH_CLIENT_IP_HEADER`, the header your edge overwrites with the client address:

- `cf-connecting-ip` behind Cloudflare, including a Cloudflare Tunnel through Traefik. Cloudflare overwrites it on every request, and Traefik passes it through unless a middleware changes it.
- `x-forwarded-for` with `AUTH_TRUSTED_PROXIES` set to the exact addresses or CIDR ranges of the proxies in front of this process. The chain is read from the right, skipping those proxies. Without `AUTH_TRUSTED_PROXIES` only a single-value header is accepted, and a chain gives no address.
- `x-real-ip` when the proxy in front sets it from the connecting address.

The header is only trustworthy if clients cannot reach this process without passing that edge: keep the origin off the public internet (Tunnel only, or a firewall allowing only the proxy), and make sure no route lets a client set the header itself. Never trust a whole private range that also contains clients. Requests that resolve no address, such as servers calling the cluster-internal URL, share one bucket per path; Better Auth logs a warning the first time. IPv6 addresses are grouped by /64.

Google and PoliNetwork Entra create accounts. Once signed in, users can add a passkey from the account page and use it for future logins. Signed-out visitors see a login form with configured providers and passkey sign-in. There is no separate sign-up: the page tells newcomers that continuing with Google (or PoliNetwork APS, for association members) creates their account. Google and PoliNetwork APS come first and passkey sign-in follows as a secondary action, unless the browser holds the `pn-identity.passkeys` cookie: a non-identifying flag (always `1`, kept for 400 days) set after a passkey sign-in or registration, and cleared once the account page shows no passkey left on the account. With it, the passkey button leads. Email/password login is disabled. The server rejects direct Telegram sign-in requests and protects the last Google or PoliNetwork Entra account from being disconnected, including when passkeys or verifier accounts remain linked.

Roles and permissions require the checked-in `0004` through `0009` migrations, which also move each account's single proven state into a list so one Entra identity can prove both Socio and Direttivo. `0004` carries the old `state` column into the new `states` list and seeds the built-in roles before `0005` drops it, so apply them in order and never `0005` alone. `0006` adds Master Admin and the `idp:*` permissions. `0007` adds immutable RBAC audit history and rejects/quarantines unsafe managed-role links. `0008` adds the `idp:users:read` permission behind the user directory, and `0009` adds `idp:users:delete`. Passkeys require the checked-in `0003` database migration. Run `vp run db:migrate` before using them. Their relying-party ID and origin come from `BETTER_AUTH_URL`; use that exact origin in your browser, with HTTPS in production or localhost in development. Register a passkey after signing in with Google or PoliNetwork Entra. The account page lists and removes registered passkeys.

New registrations send `PoliNetwork Auth` as the relying-party name. The username uses the user's real email, then an email from stored Google or Microsoft ID-token claims, and falls back to the user's name if neither is available. These claims are display metadata only. Passkey labels use the authenticator's AAGUID to recognize password managers such as 1Password; unknown authenticators display `Passkey`. Existing default labels are resolved when listed, while custom names are preserved. Password managers control their own vault item titles and may still show `localhost` during development. Previously saved vault metadata is not updated by the app.

### Upgrading an existing deployment to RBAC

Merge #6 into #4 before merging #4 to `main`, and deploy the resulting code together.
The base feature alone does not include the security fixes.

Back up the database, configure the admin bootstrap, stop every old replica, and then
start the new release with the normal migration-first command. This upgrade requires a
maintenance window: migration `0005` removes the `state` column still used by the old
server, so a mixed-version rolling deployment is incompatible. Rollback requires restoring
the database backup as well as the old image. The migration lock prevents simultaneous
migrators; it does not make old server code compatible with the new schema.

The environment changes are:

| Setting                         | RBAC behavior                                                                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PN_ENTRA_DIRETTIVO_GROUP_ID`   | New, optional group object ID for Direttivo. Unset grants nobody that evidence-backed role.                                                        |
| `PN_ENTRA_OIDC_ADMIN_GROUP_ID`  | Existing setting now grants Master Admin. Without it, PN accounts are not administrators. Requires complete PN tenant/client credentials when set. |
| `IDP_ADMIN_USER_IDS`            | Existing comma-separated local user IDs remain the explicit break-glass administrators. Configure at least this or the admin group before startup. |
| `PN_ENTRA_MEMBER_REFRESH_HOURS` | Still controls persisted sign-in evidence, defaults to 24. It no longer determines authorization freshness.                                        |

Authorization uses a fixed one-minute Graph cache and five-second lookup deadline, with
no new environment knobs. Configure the PN application with Graph `GroupMember.Read.All`
application permission and tenant admin consent (and `User.Read.All`, or the name optional
claims, for [names](#names)). A failed lookup grants no group access;
the local break-glass IDs remain usable. Partial provider/mail credentials and malformed
security settings now fail validation before migrations run.

## Connect identities

Sign in with Google or PoliNetwork Entra, then connect Telegram and a Polimi student email from the account page. Accounts are keyed by verified issuer and subject, with a database uniqueness constraint. Matching emails never merge users: [merging two users](#merging-two-users) takes proof of owning both. Account links can have different email addresses. The last login method cannot be disconnected. Applications can send a person to link one method and get them back through `/link` ([integration guide, §7](docs/service-integration-guide.md#7-ask-someone-to-link-a-login-method)).

The prototype uses synthetic, unverified addresses under `identity.invalid` when an OAuth provider does not provide a usable login email. Email login is disabled. Email delivery is only used to prove ownership of a `@mail.polimi.it` address.

Register these callback URLs, replacing the origin with your deployment:

| Provider          | Callback                                                  |
| ----------------- | --------------------------------------------------------- |
| Google            | `https://auth.polinetwork.org/api/auth/callback/google`   |
| PoliNetwork Entra | `https://auth.polinetwork.org/api/auth/callback/pn-entra` |
| Telegram          | `https://auth.polinetwork.org/api/auth/callback/telegram` |

PoliNetwork Entra uses a tenant-specific registration, not the `common` tenant. Only members of the tenant can use it: B2B guests (for example someone invited with a `@mail.polimi.it` address) get tokens from our tenant too, so the app registration must add the `acct` optional claim to the ID token, and sign-ins whose token lacks `acct: 0` are refused. Add the claim before deploying, or every PoliNetwork Entra sign-in fails. Google and PoliNetwork Entra are login providers. Telegram uses the official OIDC authorization-code flow with PKCE and RS256 ID tokens, but the server only permits it through the account-linking flow. Configure its allowed origin and callback in BotFather. Its bot user ID comes from the signed `id` claim, separately from its OIDC `sub`.

Polimi verification accepts only the exact `mail.polimi.it` domain. Codes contain six digits, expire after 10 minutes, allow five attempts, and cannot be resent for 60 seconds. The cooldown applies to both the user and recipient and survives failed guesses, consumption, and failed delivery. The database stores only an HMAC of each code. Successful verification creates a `polimi-email` account link and grants student status for `STUDENT_VERIFICATION_TTL_DAYS`.

### Merging two users

One person can end up with two users, for example after signing in once with PoliNetwork APS and once with Google. Matching emails still never merge them. Instead, when someone signed in as user **A** links a Google or PoliNetwork APS login that belongs to user **B**, from the account page or `/link`, Auth offers to merge B into A (`src/auth/account-merge.ts`) instead of refusing:

- **Proof of both.** The provider round-trip for B's login just happened, and owning any login of a user means being able to sign in as them, so this is as strong as signing in twice. A's session must be fresh (signed in within the last 24 hours, Better Auth's fresh age); otherwise `/merge` asks to sign in again as A. The offer lasts 10 minutes and works once, only for A.
- **Telegram never starts a merge.** It can't be used to sign in, so owning B's Telegram doesn't prove B is yours. Linking it still fails as before, and the page says to link B's Google or PoliNetwork APS instead, which merges B's Telegram too.
- **Confirmation.** `/merge` lists what moves from B: login methods, Telegram and Polimi email with the evidence they carry, passkeys, roles (those A already holds aren't added twice) and applications. It says B stops existing and that A's [name rules](#names) apply afterwards: a PoliNetwork APS account that came from B sets A's names from the directory.
- **Refused, with an explanation,** when A and B each have a different account of the same method (Google, PoliNetwork APS, Telegram or Polimi email: a person has at most one of each; unlink one first), or when B is a Master Admin or holds any `idp:*` permission through a role, given by hand or built in (such as Direttivo). Such an account can't be merged into another; the person can merge the other way round (signed in as B, linking A's login) or ask the IT team. B's administrators group membership is checked with Graph at that moment; if Graph can't answer, the page offers to try again.
- **One transaction,** under the lock RBAC and account changes take, with the rules checked again (and A's accounts once more after the move, because Better Auth links accounts without that lock): B's accounts, passkeys and applications move to A; B's roles move with their `assignedBy`; B's sessions end through Better Auth, revoking the apps' tokens from them; B's subject is written to `merged_subject` as an alias of A (aliases of earlier merges into B follow it); B is deleted; and a `user.merge` audit event on A records both IDs and what moved.
- **The backend** gets an `account-merged` event through the access dispatcher, which holds back the access change the merge causes until that event is accepted (or has failed 5 times); a snapshot poll may still see the merge first ([integration guide, §5.1](docs/service-integration-guide.md#51-account-merges)).

B's old ID keeps resolving to A: the user page and the MCP `get_user` tool show A for it (listing it under merged IDs), role assignments and People commands sent for it land on A, and `assignedBy` names whoever it is now.

### Names

Every person has a first name (`given_name`), a last name (`family_name`) and a `name_source`; `name` stays their join. The rules are in `src/auth/names.ts`:

- **PoliNetwork APS (`entra`):** while a PoliNetwork Entra account is linked, the names are the directory's `givenName` and `surname`, set again when the account is linked and at every sign-in (a PoliNetwork Entra sign-in reads the directory each time; Google and passkey sign-ins read it through Graph when the last read is over an hour old). Only names the directory supplied are verified (`name_confirmed_at` set); until then the stored parts are an unverified guess. The person can't edit them here: the account page shows them as managed by PoliNetwork APS. Unlinking the account keeps the name, as self-declared.
- **Self-declared (`self`):** everyone else. Google's profile name is only a suggestion. The first app sign-in stops at `/setup` (before the passkey offer, keeping the app's sign-in going) to confirm a real first and last name, prefilled from Google's `given_name`/`family_name`; someone signing in to this site directly confirms it on the account page. Afterwards **Edit name** on the account page changes it at most 3 times in 30 days. `/update-user` stays closed.

Names typed by people accept letters of any script with their accents, spaces, apostrophes, hyphens and periods, up to 50 characters each. Every change is in the audit log with the names before and after: `user.name.confirm` and `user.name.edit` by the person, `user.name.entra` (actor `system`) when the directory set it, `user.name.release` on unlinking.

The directory's names come from the ID token's `given_name` and `family_name` optional claims when the app registration adds them (Token configuration › Add optional claim › ID), otherwise from Microsoft Graph (`/users/{id}?$select=givenName,surname`), which needs the **User.Read.All** application permission with admin consent on the PN app. Configure at least one. When neither answers, the stored names stay, and a new account starts from a guess at Entra's display name, unverified until a later sign-in reads the directory.

The `0027` migration splits every existing `name` as a best guess (the last word, with particles such as "De" or "van der", is the last name). People with a PoliNetwork Entra account become `entra`, unverified: the first sign-in whose directory read succeeds (ID token claims or Graph) replaces the guess with the directory's names and marks them verified. Until then the guess stays. Everyone else confirms theirs at their next app sign-in.

Email delivery uses the same Microsoft Graph client-credential setup as the current backend. The Azure application needs the Graph `Mail.Send` application permission and permission to send as `AZURE_EMAIL_SENDER`. These Azure credentials belong to the mail sender; they do not require access to Polimi Entra.

## Roles and permissions

Access is modelled as permissions bundled into roles. A **permission** is one thing an
application can check for, addressed by a key such as `membership:read`. A **role** is a
named bundle of permissions that someone can hold. Administrators create both at `/access`,
and both support a hierarchy:

- A permission can **also grant** other permissions. Holding `membership:write` can grant
  `membership:read` without listing it everywhere.
- A role can **inherit from** other roles. It then carries every permission of its parents,
  including what those inherit in turn.

Both hierarchies are transitive, and the editor refuses an edge that would make two roles
inherit from each other or two permissions grant each other.

### Roles the identity provider defines itself

Six roles always exist and are never created or deleted by an administrator. Four of them
are conferred by the identity provider itself and never handed out:

| Role           | Key            | Granted by                                                                                          |
| -------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `Master Admin` | `master-admin` | `IDP_ADMIN_USER_IDS`; otherwise the configured administrators group, never an unconfigured fallback |
| `Socio`        | `socio`        | Direct membership of the `Soci` group in PoliNetwork Entra ID                                       |
| `Direttivo`    | `direttivo`    | Direct membership of `PN_ENTRA_DIRETTIVO_GROUP_ID` in PoliNetwork Entra ID                          |
| `Student`      | `student`      | A verification code delivered to an `@mail.polimi.it` address                                       |

The other two are the board offices, `Presidente` (`presidente`) and `Segretario`
(`segretario`). They are given and taken back by hand, like a created role, but only by a
Master Admin: holding `idp:roles:assign` is not enough. Both always inherit from
`Direttivo`, so whoever holds one gets everything Direttivo grants, and the editor refuses
to remove that parent. Holding an office does not add the `direttivo` state: that still
comes only from the Entra group.

**Master Admin holds every permission that exists**, including ones created after it was
last looked at, because it is a wildcard rather than a stored list. It therefore has no
grant list of its own to edit, and no role may inherit from it: that would launder a
wildcard nobody can be given into a role an administrator could hand to anyone.
Unlike Socio, Direttivo and Student it is not proven by identity evidence and never appears among the
`states`: it comes from the deployment's own configuration, which is what keeps the service
from being locked out of its own administration. `IDP_ADMIN_USER_IDS` is always honored.
Set `PN_ENTRA_OIDC_ADMIN_GROUP_ID` to limit everyone else to that Microsoft Entra group.
If the group is unset, only the explicit allowlist can confer Master Admin. Startup fails
without either an admin group plus complete PN Entra credentials or a nonempty allowlist.

What the other built-in roles grant is still yours to choose: give them permissions, rename them,
describe them, and place them in the hierarchy like any other role. Only their key, their
deletion, and (except for the board offices) who holds them are fixed. The checked-in migrations seed them alongside the
two permissions this service already issued, so existing consumers keep working: `socio`
grants `membership:read` and `student` grants `student:verified`.

`PN_ENTRA_DIRETTIVO_GROUP_ID` is optional and has no default. Until you set it to the
board's Entra group object ID, nobody is inferred as Direttivo. Both group checks reuse the
`PN_ENTRA_*` Graph credentials. Authorization rechecks membership with a fixed 60-second
cache measured from lookup start. Stored sign-in evidence and `PN_ENTRA_MEMBER_REFRESH_HOURS`
do not extend authorization. Failed or overlong checks grant nothing.

Membership of the evidence-backed built-in roles is not a role assignment: nothing is written to
`user_role` for them, and evidence contributes only when joined to an account owned by the
user. States accumulate independently, so a socio is not automatically a student. Signature,
issuer, audience, expiration, and Entra tenant are checked before evidence is recorded.

Note that inheritance crosses this line in one direction. If you make a role you created
inherit from `Socio`, everyone holding your role also reports the `socio` role and its
permissions, whether or not Entra says they are a member. Inherit from a built-in role only
when that is what you mean.

So only a Master Admin can make a role inherit from a built-in role, directly or through
another role, give or take back a role that does, here or from People, or bind one to People.
Holding `idp:roles:write`, `idp:roles:assign` and `idp:people:bind` is not enough. People
still lets anyone give up a role they hold themselves, and anyone who may bind roles may
unbind one, since neither gives anything.

### Permissions the identity provider defines itself

Administering this service is expressed as permissions like any other capability, so it can
be delegated to a role instead of being wired to a single group. These twelve always exist
and can never be created, deleted, or rekeyed, because the code checks for these exact
keys; which roles carry them is entirely up to you.

| Permission               | Covers                                                            |
| ------------------------ | ----------------------------------------------------------------- |
| `idp:people:read`        | Searching the people registered here                              |
| `idp:users:read`         | Browsing the user directory at `/users`                           |
| `idp:users:delete`       | Permanently deleting someone's account                            |
| `idp:permissions:read`   | Seeing permissions in the `/access` section                       |
| `idp:permissions:write`  | Creating, changing, and deleting permissions                      |
| `idp:roles:read`         | Seeing roles, what they grant, and who holds them                 |
| `idp:roles:write`        | Creating, changing, and deleting roles                            |
| `idp:roles:assign`       | Giving roles to people and taking them away                       |
| `idp:people:bind`        | Choosing which roles the [People register](#people-roles) manages |
| `idp:applications:read`  | Seeing the OIDC applications at `/applications`                   |
| `idp:applications:write` | Registering and editing applications, and rotating secrets        |
| `idp:mcp`                | Connecting an AI agent through the [MCP server](#mcp-server)      |

They use the permission hierarchy themselves: each `write` grants its `read`,
`idp:roles:assign` grants `idp:roles:read` and `idp:people:read` so an assigner can see the
role and find who to give it to, `idp:roles:write` also grants `idp:people:read`, `idp:users:read` grants `idp:people:read` because browsing everyone includes finding them, and `idp:roles:read` grants `idp:permissions:read` because a role is meaningless
without seeing the permissions it carries. A role with `idp:roles:write` therefore ends up
with four permissions and still cannot touch applications. `idp:roles:write` granting
`idp:roles:read`, `idp:roles:assign` and `idp:people:bind` granting `idp:roles:read`, `idp:permissions:write`
granting `idp:permissions:read` and
`idp:users:delete` granting `idp:users:read` are fixed in code: they apply even if the stored edge is missing, and cannot be removed, because
changing either without seeing what already exists makes no sense. The other implications
are seeded defaults you can edit.

The permissions that other PoliNetwork services check during the IdP–Telegram migration
(`admin:access`, `tg:*`, `wa:groups:manage`, `groups:labels:write`, `web:*` and
`azure:members:create`, see [RFC §4.1](docs/idp-telegram-integration-rfc-v3.md)) are seeded
as ordinary permissions, with `tg:immune` granting `tg:trusted`. No role is given them,
except `admin:access`, which `direttivo` gets from `0029` to approve association
representatives: Master Admin holds them through its wildcard, and administrators choose
which roles grant them.

Every administration endpoint and every page checks the specific permission it needs, and
the navigation only offers what you hold. Because Master Admin is a wildcard over every
permission, whoever the deployment configures as an administrator holds all of these, which
is the bootstrap and break-glass path: there is no second kind of check beside RBAC.

Editing roles and assigning them are separate: `idp:roles:write` changes what roles grant,
`idp:roles:assign` gives and removes them, and neither implies the other.

Write and assign permissions authorize bounded delegation. Only Master Admin can edit managed roles
or permissions, including through custom ancestors or implications. Other writers can
change, assign, revoke or delete only access within their current effective permissions;
none of them permits self-escalation. A new permission definition confers
nothing: Master Admin must first grant it before others can delegate it. All checks use
current authority inside the same serialized transaction as the mutation. Graph lookups
finish before a database transaction starts. Inside the transaction, authorization rereads
the actor's accounts, evidence, assigned roles and graph, using only still-valid cached
membership answers. An account unlinked while Graph is pending cannot authorize the write.

Every RBAC mutation records its actor, operation, target and before/after state in
`rbac_audit_event`. These events commit atomically with the change and reject updates,
deletes and truncation. The privacy policy keeps them for five years: from `0020` on, the
database lets a delete through only when every row it touches is older than that, and the
production server deletes those rows daily. The same daily job deletes sessions, verification
values and OAuth tokens 30 days after they expire. Database owners remain trusted and can
disable triggers; export audit events to separately controlled storage if protection from
database owners is needed.

### The user directory

`/users` lists everyone registered here, 50 at a time, for anyone holding `idp:users:read`.
Each row shows Socio, Direttivo and Student status, the linked Telegram ID, which sign-in
methods the person has (Google, PoliNetwork Entra, passkey) and, for role readers, the
roles given to them by hand. Search matches name, email, Polimi address, Telegram ID or
user ID, and every property can be filtered to "yes" or "no"; the filters live in the URL,
so a filtered view can be shared or bookmarked.

Socio and Direttivo come from listing each Entra group once through Graph, cached for at
most 60 seconds like the per-person checks, and matched against people's linked accounts
from the configured tenant. If Graph cannot list a group, the directory falls back to what
each person's last PoliNetwork sign-in recorded and says so on the page. A person's own
page at `/users/<id>` always checks them live, the same way their next token would, and
shows every linked account, the roles and permissions they end up with, and who gave them
each hand-made role.

Who holds a role is role data, so the roles column, the role filter and a person's roles
and permissions are only returned to someone holding `idp:roles:read`
(`idp:permissions:read` is enough for the permission list). With `idp:roles:assign`, the same
page gives and removes roles through the same endpoint and bounded delegation as a role's
member list: nobody can hand out, or take away, access they do not hold themselves.

### Deleting an account

Someone holding `idp:users:delete` can permanently delete a person from their page in the
directory. It is a separate permission from everything else, only Master Admin holds it
until it is granted, and it is guarded more strictly than any other change:

- Nobody can delete their own account, and the request must repeat the person's name.
- Master Admins cannot be deleted, whether configured through `IDP_ADMIN_USER_IDS` or the
  administrators group. Remove them from the configuration first.
- Anyone other than a Master Admin can only delete people whose permissions they already
  hold themselves, so deletion never removes access from someone more privileged.
- The person's PoliNetwork groups are confirmed with Graph at that moment rather than read
  from a cache. If Graph cannot answer, nothing is deleted. An Entra account linked while
  checking also stops the deletion.
- The permission is rechecked inside the same serialized transaction as the deletion.

Deletion removes the person with their linked accounts, the identity evidence those
accounts carried, passkeys, sessions, OAuth tokens and consents, role assignments, and the
IDs of other users [merged into them](#merging-two-users).
Applications stay in the shared pool. Tokens already issued expire within minutes. The
`rbac_audit_event` row records the actor, which kinds of account were linked, and the
states, roles and permissions removed, without names, emails or external identifiers,
since the append-only history must not keep the personal data the deletion erases.

### Assigning a role

Roles you create are given to people from the role's page at `/access/roles`, which lists
who holds it in pages of 100 and searches for someone to add. Searching requires
`idp:people:read`; removing an existing member does not. An assignment lasts until it is removed.
Deleting a role removes it from everyone who held it and from every role that inherited it.

Changes take effect on the next token. Already-issued OIDC tokens expire after five
minutes, so consumers must account for that revocation delay; `/api/identity` and UserInfo
compute current access on each request. The role graph and assignments are read from one committed snapshot without a catalog
cache. Requests starting after a database revocation commits see it. Group removal takes
at most 60 seconds to affect new authorization decisions (subject to Graph propagation);
a token issued just before expiry can remain valid for another five minutes.

A linked Telegram identity grants no role and no permission. The backend still uses its
existing Telegram assignments during this phase. The IdP now publishes a separate access
snapshot for the future backend integration; no current caller uses it yet.

## OIDC clients

The production issuer is `https://auth.polinetwork.org/api/auth`. Discovery is available at `https://auth.polinetwork.org/api/auth/.well-known/openid-configuration`.

Supported scopes are `openid`, `profile`, `polinetwork:identity`, and `offline_access`. `profile` gives `name`, `picture`, and `given_name` and `family_name` from the stored names ([Names](#names)), not a split of `name`. The custom scope adds the identity endpoint URL from `BETTER_AUTH_URL` to ID tokens, access tokens, and UserInfo. It also adds top-level claims for consumers that cannot read the URL-named object. Access tokens carry them only when they are JWTs, which happens when the request names a resource (audience); without one the access token is opaque and clients cannot read it, so read the claims from the ID token (request `openid`) or from UserInfo instead. With the default public origin, the claims are:

```json
{
  "https://auth.polinetwork.org/api/identity": {
    "states": ["socio", "student"],
    "roles": ["socio", "student"],
    "permissions": ["membership:read", "student:verified"],
    "telegramId": "123456789"
  },
  "polinetwork_states": "socio student",
  "polinetwork_roles": "socio student",
  "polinetwork_permissions": "membership:read student:verified",
  "polinetwork_permission_list": ["membership:read", "student:verified"],
  "polinetwork_telegram_id": "123456789",
  "polinetwork_name_verified": true,
  "groups": ["socio", "student"]
}
```

`states` is the raw evidence: what the person's linked accounts proved. `roles` and
`permissions` are the result of resolving that evidence and their assignments through both
hierarchies, so `roles` includes inherited parent roles and `permissions` includes
everything granted indirectly. Applications should check `permissions` for a specific
capability and treat `roles` as a coarser label. The string `polinetwork_*` claims use
spaces between values and are empty strings when no values apply, as is
`polinetwork_telegram_id` when no Telegram account is linked. The `/api/identity` response
keeps the object format shown inside the URL-named claim.

`polinetwork_name_verified` is `true` only when the name was read from the association's directory (PoliNetwork APS), and `false` when the person declared it or it's still a guess: show such a name as self-declared wherever it matters who someone is.

`polinetwork_permission_list` repeats `permissions` as a top-level array for consumers
that can match only a flat list claim, such as oauth2-proxy (`--oidc-groups-claim`), which
can neither split a string nor reach into the URL-named claim.

`groups` repeats `roles` as an array under the claim name that apps such as Cloudflare
Access read for group-based policies. It holds role keys, not display names. Built-in role
keys cannot change; renaming a custom role's key breaks policies that match the old key.

Managing applications needs the `idp:applications:write` permission, so it can be given to any role. Master Admin holds it only through explicit deployment configuration. To use a Microsoft 365 administrators group distinct from Soci, set `PN_ENTRA_OIDC_ADMIN_GROUP_ID` to that group's object ID: only its direct members, checked through the same Graph credentials, keep it. Graph answers are cached for at most 60 seconds from lookup start per user; a failed check denies access instead of caching. `IDP_ADMIN_USER_IDS` remains a break-glass allowlist of local user IDs that always pass. Being a socio never confers administration by itself.

Dynamic registration is open to AI agents only, for the [MCP server](#mcp-server). Client-credentials grants are available when both OAuth resource identifiers are configured. Administrators manage every client at `/applications`. New applications go through a step-by-step wizard (Basics, Usage, Authentication, Access, then a review) with a summary that fills in as each step is completed; existing ones are edited on a settings page with a save bar. The app either signs people in, acts as itself (client credentials), or both, and that choice decides the credentials it may use: a client secret (shown once), a private key (a public Ed25519 or P-256 JWKS for `private_key_jwt`), or, for apps that only sign people in, none (public, PKCE only). Redirect URIs, the scopes people are asked for, and the PoliNetwork API scopes granted for signed-in people and for the app itself are chosen separately. Resource links follow the granted API scopes automatically. Everything except the client ID can be changed after creation, including the credential type: switching to a secret issues a new one, shown once, and switching away from a secret or key revokes it. Administrators can also rotate secrets, pause sign-ins by disabling an app, skip the consent screen for first-party apps, and delete apps. All administrators share one client pool (the plugin's `clientReference` is a fixed value), so clients are not tied to whoever created them. Redirect URIs follow the provider's rules, chosen per application as "Public https URLs only" (`application_type: web`) or "Also localhost and app schemes" (`native`: `http://localhost`, `http://127.0.0.1`, `http://[::1]`, or a reverse-domain custom scheme). Server functions in `src/auth/oidc.functions.ts` back the pages, including secret rotation and deletion. API access (backend and `idp:access:read` scopes, the client-credentials grant, and resource links) requires Master Admin, and so does any change to a client that has it. Creating a client and every change to an existing one check that rule and write in one transaction that holds the RBAC write lock, so a writer's rotation or deletion either finishes before a concurrent promotion or is refused after it. New clients are inserted directly, in the row format the provider uses, because its admin create endpoint needs a browser session and writes outside the lock. The provider's own client mutation endpoints (`/oauth2/create-client`, `/oauth2/update-client`, `/oauth2/delete-client`, `/oauth2/client/rotate-secret`, `/oauth2/client/rotate-keys`) are disabled over HTTP and refused to server-side callers, because they check and write in separate statements outside that lock; resources are linked only by saving an application.

### Phase 1 backend access snapshot

Set `OAUTH_BACKEND_RESOURCE_URI` and `OAUTH_INTERNAL_RESOURCE_URI` to distinct HTTPS audience identifiers, then set `OAUTH_BACKEND_CLIENT_ID` to the registered backend snapshot-pull client's ID. A client-credentials token for the internal resource needs `idp:access:read`; the authenticated client ID selects the reviewed `backend` projection. `GET /api/internal/access-snapshot` returns a versioned list of subjects with backend permissions and effective roles, their individual expiry times, linked Telegram IDs and Microsoft 365 object IDs, whether their name is verified (`nameVerified`), plus the names of every role and backend permission. An exact `If-None-Match` match returns `304`; a new Graph observation changes the ETag even if membership is unchanged. Unknown clients and missing audience or scope are rejected.

Entra direct-membership observations are stored by group. A pull lists a group through Graph only if no replica has observed it in the last 15 seconds, and concurrent pulls on one replica share that listing. A failed Graph request preserves the last observation, marks that source degraded, and lets its permissions expire one hour after the last success. Student rights expire at the verification timestamp. Manual assignments do not expire. Telegram IDs are included only while the linked account exists, regardless of the Telegram ID token's expiry. Duplicate Telegram IDs are excluded from the projection.

Each subject's `entraObjectId` is the Entra object ID (`oid`) of the PoliNetwork Microsoft 365 account it signed in with: the `externalId` of its `pn-entra` proof, the same ID that proves `socio` and `direttivo`. The backend uses it to find the person's own register entry. Like `telegramId`, it is `null` when the account has no Microsoft 365 sign-in, when it is linked to several Microsoft 365 accounts, or when one Microsoft 365 account is linked to several accounts here. It stays while the linked account exists, whatever the group membership, so it identifies former soci too, but only subjects holding a backend permission appear in the snapshot.

Database triggers enqueue changes to the snapshot's inputs in `access_outbox`. Rewrites that leave the projected columns unchanged, such as sign-ins, are ignored, and at most one undelivered row is kept per projection, so the table stays small while no receiver is configured. Once the backend receiver exists, set `OAUTH_BACKEND_EVENTS_URL` to its `/internal/events` endpoint. The production server then claims the queued rows, sends one IdP-signed security-event token for them and retries with backoff until the receiver replies `202`; the backend must still poll the snapshot because push delivery is best-effort. Leave the URL unset until the receiver is deployed. JWT signing keys rotate every seven days and public keys overlap for thirty days. Audit rows record Telegram links, client changes and student verification without storing client secrets.

Master Admin registers the four Phase 1 clients on `/applications/new`, each with a private key (its public Ed25519 or P-256 JWKS) and the grants and scopes reviewed in [RFC §9](docs/idp-telegram-integration-rfc-v3.md): Telegram Bot and Website call APIs as themselves with their `backend:tg:*` and `backend:public:read` scopes, Backend snapshot pull with `idp:access:read`, and Admin Dashboard signs people in with `openid profile email offline_access` and calls `backend:admin` for them, with sign-out ending the PoliNetwork session. The resources those scopes belong to are linked on save. The application page edits the JWKS with overlap during rotation: add the new public key, deploy the matching private key to the owning service, then remove the old public key after the overlap. Other application writers cannot edit or delete clients with API access. Record the generated client IDs in deployment configuration; the backend snapshot-pull ID must match `OAUTH_BACKEND_CLIENT_ID`. Private keys belong in the owning service's Key Vault secret and must never be pasted into this IdP.

During a sign-in the login page names the requesting application. The consent page at `/consent` shows the app, who is signed in (with a switch-account option), each requested scope in plain language, any requested profile claims, and where the browser will be sent; it supports allow and deny and explains expired or disabled requests.

New services follow [docs/service-integration-guide.md](docs/service-integration-guide.md). Future clients that sign people in should use authorization code with PKCE; service clients use client credentials, as the guide describes. All of them validate token signatures, issuer, audience, and expiration, and request `polinetwork:identity` only when needed. APIs must check their own permissions. An ID token or a linked Telegram ID alone is not permission to moderate a group.

### People roles

The admin dashboard's People register gives people predetermined roles: those bound, on the role's page (People register card), to what holding them means in People. A role's holders are admins of the Telegram groups (`admin`), Capo Admins (`capo`), representatives of a student association (`association`, see [Association representatives](#association-representatives)), or members or the Lead of a team (`team:<key>:member`, `team:<key>:lead`, where the key is the dashboard's team key: `it`, `hr`, `design` or `events`). Binding a role needs `idp:people:bind`, and, as when editing a role, only Master Admin can bind or unbind a role granting permissions they don't hold. Only Master Admin can bind a role that inherits a built-in role (`socio`, `direttivo`, …), though anyone with `idp:people:bind` may unbind it. Managed roles, and roles that carry any `idp:*` permission directly, through a parent or through an implication, can't be bound, and saving a role or permission that would give a bound role one is refused. Bind only one role to each meaning: `trusted-admin` inherits `admin`, so binding it as `admin` too makes giving `admin` ambiguous (409).

`GET /api/internal/people-roles` (backend client, `idp:access:read`) lists the bound roles, each with every permission it grants (`permissions`, through parent roles too), its own binding followed by those it inherits (`bindings`) and the built-in roles it also gives through inheritance (`builtInRoles`, sorted, usually empty), and everyone holding them by hand or through a parent role, with their name, first and last name (`givenName`, `familyName`), whether that name is verified (`nameVerified`: false when self-declared), directory email, Telegram ID and username, which of those roles they were given directly, and since when they hold each one (`since`, `YYYY-MM-DD`: the earliest of their current assignments conferring it). Unlike the access snapshot it includes roles that grant no permission. People without a login account are the backend's own: they never appear here. `merged` lists, oldest first, the merges whose `account-merged` event the backend hasn't accepted yet, as `{ from, into }` exactly as the events say: `users` already shows their result, so the backend applies them first (see [Merging two users](#merging-two-users)).

`POST /api/internal/people-roles` (backend client, `idp:people:roles`) applies one People command `{ id, actor, sub, reason, changes }` on behalf of the dashboard user the backend authenticated. `sub` is always a login account. Each change names a desired state: `{ kind: "admin" | "capo" | "association", active }` or `{ kind: "team", team, role: "member" | "lead" | null }`. This IdP plans the concrete assignments against its own role graph and applies all of them or none: a concept with no bound role stays People's own and is skipped, except approving a representative (`association` with `active: true`), which is refused with 409 (see [Association representatives](#association-representatives)); it refuses with 409 when the mapping is ambiguous (not exactly one bound role to give), or when the requested state would still be held through another role (ending `admin` for a Capo Admin, say), rather than reporting a change that did not happen.

The backend only names the actor; this IdP resolves the actor's own access and refuses every assignment, before any write, unless:

- the actor isn't giving themselves a role (giving one up is allowed). When an invitee accepts an invite, the backend sends whoever made each assignment as the actor;
- the rule for the role's binding, and for every bound role it inherits, allows it (`PEOPLE_RULES` in `src/auth/people-binding.ts`):

  | Binding             | Who may give or take it back                                             |
  | ------------------- | ------------------------------------------------------------------------ |
  | `admin`             | `admin:access` + `people:write`                                          |
  | `capo`              | `admin:access` + `people:appoint` (and, through `admin`, `people:write`) |
  | `team:<key>:member` | `admin:access` + `people:write`, or the Lead of that team                |
  | `team:<key>:lead`   | `admin:access` + `people:appoint`                                        |
  | `association`       | `admin:access` + `associations:review`                                   |

- unless Master Admin, the actor holds every permission the role grants, and the role does not inherit a built-in role.

The backend applies the same rules to assignments it keeps for records that aren't linked yet, which this IdP only sees when the record is linked: that is what each bound role's `permissions`, `bindings` and `builtInRoles` are for. A role whose `builtInRoles` isn't empty may be given or taken back only by a Master Admin (anyone may still give up their own), so the backend should refuse those assignments from anyone else rather than accept one this IdP will refuse at link time.

The response is the person's bound roles after the command (`held`, `assigned`) and the bound role list. Each assignment is audited as `role.assign`/`role.unassign` with `via: "people"`, the reason and the command ID, and the command itself as `people.roles` under `people-command:<id>`: repeating an ID with the same command, for example after a lost response, applies nothing again and returns the current roles, and repeating it with a different command is refused with 409.

#### Deploying People roles

Deploy this before the backend and dashboard that use it, then (PoliNetworkOrg/auth#79):

1. Migrate (`0023_role_people_binding`). It adds the binding column and `idp:people:bind`, which only Master Admin holds until you grant it to a role.
2. Grant `idp:people:bind` to whoever should configure People, if anyone besides Master Admin.
3. Bind the roles. Team keys must match the backend's team list:

   | Role                            | Binding                                   |
   | ------------------------------- | ----------------------------------------- |
   | `admin`                         | `admin`                                   |
   | `capo-admin`                    | `capo`                                    |
   | `hr-member` / `hr-lead`         | `team:hr:member` / `team:hr:lead`         |
   | `design-member` / `design-lead` | `team:design:member` / `team:design:lead` |
   | `events-member` / `events-lead` | `team:events:member` / `team:events:lead` |

   Leave `trusted-admin` unbound: it inherits `admin` and stays assigned by hand. `it-core` and `it-lead` carry `idp:*` permissions, so they can't be bound; the IT team needs plain team roles of its own (see #79).

4. Grant the internal scope `idp:people:roles` to the backend client on its application page. Reads work without it.
5. Send one role command from the backend for a test account, and check that the audit log shows `via: people`.

#### Association representatives

Representatives of student associations open the association portal in the admin dashboard. Most have no PoliNetwork APS account and sign in with Google. Their access is a role here, like any other permission; which association each one represents is the backend's record, and the backend checks both (PoliNetworkOrg/admin#207).

- `associations:manage` opens the portal. `associations:review` approves registrations, access requests and collaborators, and implies `associations:manage`, so an approver always holds what the representative role grants.
- `associations:credits:manage` is for the rules, grants and adjustments of promotion credits. The permission does not imply review access; approving promotions still uses `associations:review`.
- Nothing is granted automatically: migration `0029` only creates the permissions (and the implication), and administrators decide who approves. Approving needs `admin:access` (the dashboard is where approvals happen, and the `association` rule needs both) and `associations:review`.
- When an approver approves a representative, the backend sends a People command `{ kind: "association", active: true }` with the approver as actor; when the person no longer represents any association, `active: false`. Every representative is approved, collaborators included.
- The `association` rule also holds on the RBAC page and through the MCP server: assigning or revoking a role bound to `association`, or a role inheriting one, needs `admin:access` + `associations:review` besides `idp:roles:assign`, so holding `idp:roles:assign` and `associations:manage` doesn't skip the approval. Anyone may still give up their own role. Roles bound to the other kinds stay assignable there with `idp:roles:assign` and bounded delegation alone. Outside the Master Admin override, nobody gives themselves such a role there either.
- Editing the role graph is held to the same rule: making a role people already hold inherit the representative role, or stop inheriting it, binding or unbinding such a role to `association`, or deleting it, needs `admin:access` + `associations:review` (Master Admin aside), and a reviewer cannot give the binding to a role they already hold.
- While no role is bound to `association`, approving (`{ kind: "association", active: true }`) applies nothing, so Auth refuses it with `409` and exactly `{ "error": "No role is bound to association in Auth, so the representative was not approved." }`, and the backend records a role issue. A locally approved representative still has no portal access until Auth grants the role. `active: false` succeeds: there is nothing to take back.

To deploy (PoliNetworkOrg/auth#116):

1. Deploy and migrate (`0029_association_binding`). It allows the `association` binding and creates the permissions `associations:manage`, `associations:review` and `associations:credits:manage`, with `associations:review` implying `associations:manage`. It grants them to no role, and Master Admin holds them through its wildcard. Don't remove the implication: approvals would then be refused with "This role grants permissions you do not hold".
2. As Master Admin, create the role "Referente associazione" with `associations:manage` only (no `admin:access`), and bind it to `association`. Bind exactly one role.
3. As Master Admin, give `admin:access` and `associations:review` to whoever approves representatives, plus `associations:credits:manage` for whoever administers credits. Either add them to the built-in `direttivo` role (only Master Admin can edit roles inheriting built-ins; Presidente and Segretario inherit it, and every Direttivo member then gets `admin:access` into the dashboard), or create a separate approvers role and assign it.
4. Check that Google sign-in is configured (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`): without it, representatives without a PoliNetwork APS account can't sign in.

## MCP server

`/api/mcp` is an MCP server, so an AI agent such as Claude Code or Codex can read and change this identity provider for you: debug an application that cannot sign people in, register or edit applications, and set up roles, permissions and who holds them. It only works for people holding `idp:mcp`, and the agent can only do what that person could do on the website.

### Connect an agent

Your account page shows the server URL and these commands when you hold `idp:mcp`. For production:

| Agent       | Command                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `claude mcp add --scope user --transport http polinetwork-auth https://auth.polinetwork.org/api/mcp`, then `/mcp` to sign in |
| Codex       | `codex mcp add polinetwork-auth --url https://auth.polinetwork.org/api/mcp` (signs in right away)                            |
| Gemini CLI  | `gemini mcp add --scope user --transport http polinetwork-auth https://auth.polinetwork.org/api/mcp`                         |
| VS Code     | `code --add-mcp '{"name":"polinetwork-auth","type":"http","url":"https://auth.polinetwork.org/api/mcp"}'`                    |

Claude Desktop, claude.ai and ChatGPT add it as a custom connector with the same URL. The agent opens a browser, you sign in and approve it once, and it stays connected: it refreshes its access every few minutes, survives signing out of this website, and stops after 30 days without use. Cursor does not work yet: it registers a `cursor://` callback that is not a valid app scheme, so sign-in is refused. Agents that run inside a web page, such as the MCP Inspector in direct mode, do not work either: the token endpoint does not answer cross-origin requests.

### What an agent can do

Every tool calls the same code as the matching page, which checks the permission again, keeps the bounded delegation rules, takes the RBAC write lock, and writes the audit log under your name. Tools you have no permission for are not offered.

| Permission               | Tools                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idp:mcp`                | `whoami`, `get_server_info` (endpoints, token formats, rules), `inspect_token` (decode and verify a JWT)                                                                              |
| `idp:applications:read`  | `list_applications`, `get_application`, `diagnose_application` (finds bad settings and, given the authorization URL an app sends, says what `/oauth2/authorize` would answer and why) |
| `idp:applications:write` | `create_application`, `update_application`, `rotate_application_secret`, `delete_application`                                                                                         |
| `idp:people:read`        | `search_people`                                                                                                                                                                       |
| `idp:users:read`         | `list_users`, `get_user`; with `idp:roles:read` also `explain_access` (why someone holds a permission)                                                                                |
| `idp:roles:read`         | `list_roles`, `get_role`                                                                                                                                                              |
| `idp:permissions:read`   | `list_permissions`                                                                                                                                                                    |
| `idp:roles:write`        | `create_role`, `update_role`, `delete_role`                                                                                                                                           |
| `idp:roles:assign`       | `assign_role`, `unassign_role`                                                                                                                                                        |
| `idp:permissions:write`  | `create_permission`, `update_permission`, `delete_permission`                                                                                                                         |
| `idp:people:bind`        | `set_role_people_binding`                                                                                                                                                             |
| Master Admin             | `list_audit_events`                                                                                                                                                                   |

Deleting people is left to the website. Deletes ask the agent to repeat the name or key. New client secrets go back to the agent once, like on the page, so it can hand them over.

### How sign-in works

The server follows the MCP authorization spec. `/.well-known/oauth-protected-resource/api/mcp` names this identity provider as its authorization server, and the authorization server metadata is also served at `/.well-known/oauth-authorization-server/api/auth` and `/.well-known/openid-configuration/api/auth`, where agents look first. Agents register themselves through dynamic client registration (`/api/auth/oauth2/register`), which is open but only to agents:

- A registration must redirect to `http://localhost`, `http://127.0.0.1` or `http://[::1]` (any port), or exactly to a hosted agent's callback (`claude.ai`, `claude.com`, `chatgpt.com`, `vscode.dev`). Someone who tricks you into approving their client cannot collect the code on their own machine.
- It may use only the authorization code grant with refresh tokens, as a public client or with a secret, never with keys. A request with a browser session is refused: applications for people are registered from `/applications`.
- Its scopes are limited to `idp:mcp` and `offline_access`, and agents that ask for more get only these. Without `openid` it gets no ID token and cannot call UserInfo. It is linked to the MCP server alone, and a request that names no `resource` gets a token for the MCP server, so its tokens are useless anywhere else.
- Its logo, links and logout addresses are dropped, because PoliNetwork would seem to vouch for them. The consent page shows its name and where it redirects.

Tokens are EdDSA JWTs addressed to `/api/mcp`, valid five minutes. Every request checks the token, that the agent's client still exists with your consent, and that you still hold `idp:mcp`, so taking the permission away or disconnecting the agent from your account page ends access on the next request. People without `idp:mcp` are stopped on the consent page. Registrations nobody approves within a day are deleted, and so are agents nobody has used for 60 days; each use is recorded on the agent's consent, at most hourly. Registration is rate-limited to five a minute per address.

## Backend login removal

The backend's own login (better-auth with email OTP, passkeys and Telegram link codes) was removed in RFC v3 Phase 6: every PoliNetwork service signs people in through this IdP. Browsers may still hold the backend's old `better-auth` cookies on `.polinetwork.org` until they expire; this service's `pn-identity` cookie prefix (`src/auth/cookies.ts`) keeps them from shadowing its session.

To connect a new service, follow [docs/service-integration-guide.md](docs/service-integration-guide.md).

Still open: confirm the PN membership rule and how often students must reverify their Polimi email.

## Validation

`vp check`, `vp test`, and `vp run build` check the code. Integration tests are opt-in and create/delete fixed test fixtures. Run them only with a disposable, migrated database and a running build that uses the same test secret:

```sh
IDENTITY_TEST_URL=http://localhost:35439 \
IDENTITY_TEST_DATABASE_URL=postgresql://postgres:test@localhost:55439/identity \
IDENTITY_TEST_SECRET=your-test-server-secret \
vp test
```

Set `RATE_LIMIT_TEST_DATABASE_URL` to a disposable migrated database to also run the rate-limit suite: it drives the real Better Auth handler and races requests through separate connection pools.

The integration suite covers discovery, anonymous rejection, current identity claims, denied client registration, unique account ownership, unlink revocation, and last-account protection. Role and permission resolution, hierarchy expansion, cycle refusal, and the protections around the built-in roles are covered by the unit tests in `src/auth/rbac.test.ts`. Live Google, Entra, Telegram, and Microsoft Graph email delivery require actual app registrations and have not been validated here.

The auth schema was generated with the Better Auth CLI. `account.issuer` and its issuer/subject unique index are this app's own: Better Auth 1.7.0 to 1.7.2 wrote them, but from 1.7.3 it identifies accounts by provider and account ID (unique together in `account_provider_account_uidx`) and the app fills in the issuer itself (`src/auth/account-issuer.ts`), because identity evidence is keyed by it. Regenerating with the CLI drops the column, so review regeneration diffs. Generate Drizzle SQL with `vp run db:generate` after any schema change.

References: [Better Auth OAuth provider](https://better-auth.com/docs/plugins/oauth-provider), [Generic OAuth](https://better-auth.com/docs/plugins/generic-oauth), [Telegram OIDC](https://core.telegram.org/bots/telegram-login).

The full RBAC security audit, findings, deployment changes and verification limits are in
[docs/rbac-security-review.md](docs/rbac-security-review.md). The additional PostgreSQL suite
runs when `RBAC_TEST_DATABASE_URL` points to a disposable migrated database. To run all tests
without skips, provide that variable together with the HTTP integration variables above and
the matching `DB_*`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` and admin bootstrap configuration.
The suites that share `RBAC_TEST_DATABASE_URL` search the whole user table, so run them with
`vp test --no-file-parallelism`, as CI does: in parallel, one suite's fixtures appear in
another's results.

Set `ACCOUNT_MERGE_TEST_DATABASE_URL` to a separate disposable migrated database for
`account-merge.integration.test.ts`. That suite clears and drains the event queues to verify
delivery order and retries.
