# Contributing to PoliNetwork Auth

This guide gets a development environment ready for this repository, and then connects it to the
[backend](https://github.com/PoliNetworkOrg/backend) and the [admin dashboard](https://github.com/PoliNetworkOrg/admin)
so the three run together on your machine. The [README](README.md) explains how Auth works; read its
[Run locally](README.md#run-locally) section for the details behind the steps below.

## Prerequisites

- **Git**.
- **Docker** with Compose, for the local PostgreSQL database.
- **[Vite+](https://viteplus.dev/guide/)** (`vp`), which runs Node, pnpm and every project command here:

  ```sh
  curl -fsSL https://vite.plus | bash
  ```

  Open a new shell afterwards. The pnpm version comes from `devEngines` in `package.json` and is downloaded when needed.
  Production images use Node 22. For the full stack, make Node 22 available as `node` to generate the backend key.

## Set up Auth on its own

```sh
git clone git@github.com:PoliNetworkOrg/auth.git
cd auth
vp install
cp .env.local.example .env.local
vp run dev:setup
vp run dev
```

- `vp run dev:setup` starts PostgreSQL with `compose.yaml` (on `localhost:55432`), applies the migrations and seeds four
  test personas plus 60 fake people. It refuses to run against anything but a local database.
- `vp run dev` serves Auth on **http://localhost:3003**. Pick a persona under **Dev sign-in** on the login page:
  **Ada Admin** is Master Admin and holds every permission.
- For a script or agent, use the [README's persona login examples](README.md#run-locally). Run the checks in
  [Validation](README.md#validation) before opening a PR.

No provider credentials (Google, Microsoft, Telegram) are needed: the personas cover sign-in. To try a real provider,
copy its variables from `.env.example` into `.env.local`.

## Everyday commands

| Command              | What it does                                                                  |
| -------------------- | ----------------------------------------------------------------------------- |
| `vp run dev`         | Development server on http://localhost:3003                                   |
| `vp run dev:db`      | Starts the local database again, e.g. after a reboot                          |
| `vp run dev:seed`    | Restores the personas and the fake people, updating them in place             |
| `vp run db:generate` | Generates a Drizzle migration after a change to `src/db/schema.ts`            |
| `vp run db:migrate`  | Applies the migrations to the database in `.env.local`                        |
| `vp check`           | Formatting, lint and type checks                                              |
| `vp test`            | Tests (integration suites are opt-in: see [Validation](README.md#validation)) |
| `vp run build`       | Production build                                                              |

Change the database only through migrations (`db:generate`, then `db:migrate`). `db:push` changes the schema without
recording a migration, so a later `db:migrate` fails on changes that already exist.

## Connect the local stack

The backend verifies access tokens issued by Auth, and the admin dashboard signs people in through Auth. To exercise
that flow with synthetic local data, run all three and register two applications in your local Auth. Do this once; the
[backend](https://github.com/PoliNetworkOrg/backend/blob/main/CONTRIBUTING.md) and
[admin](https://github.com/PoliNetworkOrg/admin/blob/main/CONTRIBUTING.md) guides link here.

If you only work on the backend or the dashboard, the backend also has a stand-in for Auth with fixed accounts that
needs none of this:
[Or use the stand-in for Auth](https://github.com/PoliNetworkOrg/backend/blob/main/CONTRIBUTING.md#or-use-the-stand-in-for-auth).

| Service | URL                   | Its own services (Docker)                               |
| ------- | --------------------- | ------------------------------------------------------- |
| Auth    | http://localhost:3003 | PostgreSQL on 55432                                     |
| Backend | http://localhost:3000 | PostgreSQL on 55433, Redis on 56379                     |
| Admin   | http://localhost:3001 | Redis on 56380, for sessions only (never the backend's) |

Start with [Auth on its own](#set-up-auth-on-its-own), then follow the steps below in order. Setup commands run from the
root of the relevant repository. Keep one terminal open for each development server. For parallel checkouts, see
[Run multiple local stacks](#run-multiple-local-stacks) before choosing your URLs and ports.

### 1. Turn on the backend resources in Auth

Add to Auth's `.env.local`, then restart `vp run dev`:

```sh
OAUTH_BACKEND_RESOURCE_URI=https://backend.internal.polinetwork.org
OAUTH_INTERNAL_RESOURCE_URI=https://localhost:3003/api/internal
```

These are token audiences. Requests go to the configured service origins. Auth requires two distinct HTTPS audience
identifiers. The backend must use both values, and the dashboard must use the backend audience as `BACKEND_RESOURCE`.

### 2. Generate the backend's key pair

Follow [Set up the backend](https://github.com/PoliNetworkOrg/backend/blob/main/CONTRIBUTING.md#set-up-the-backend)
through `bun db:migrate`. Let the server wait until registration is complete. The backend proves who it is to Auth
with a private key. Generate an Ed25519 pair:

```sh
node -e 'const c=require("node:crypto");const{privateKey}=c.generateKeyPairSync("ed25519");const jwk={...privateKey.export({format:"jwk"}),kid:c.randomUUID(),alg:"EdDSA"};const{d,...pub}=jwk;console.log("OAUTH_BACKEND_PRIVATE_JWK=\x27"+JSON.stringify(jwk)+"\x27\n\nPublic JWKS to paste in Auth:\n"+JSON.stringify({keys:[pub]}))'
```

The first line goes into the backend's `.env`. Paste only the **public** JWKS into Auth: the private key never leaves
the backend.

### 3. Register the backend

Sign in as Ada Admin and open **Applications** → new application (`/applications/new`):

1. **Basics**: any name, e.g. `Backend (local)`.
2. **Usage**: **Calls APIs as itself** only.
3. **Authentication**: **Private key**, and paste the public JWKS from step 2.
4. **Access**, under _PoliNetwork APIs it may call as itself_: `idp:access:read` (the access snapshot, required) and
   `idp:people:roles` (only needed to change People roles).
5. Create it and copy its **client ID**.

Put the client ID in Auth's `.env.local`:

```sh
OAUTH_BACKEND_CLIENT_ID=<the backend's client ID>
```

For immediate access-change notifications, you can also set an event URL in the same file. The backend polls the
snapshot every 30 seconds.

```sh
OAUTH_BACKEND_EVENTS_URL=http://localhost:3000/internal/events
```

Restart Auth with `vp run dev`. Then fill in the backend's `.env` as described in
[Connect it to Auth](https://github.com/PoliNetworkOrg/backend/blob/main/CONTRIBUTING.md#connect-it-to-auth) and start
the backend with `bun dev`. Restart the backend after any later change to its `.env`.

### 4. Register the admin dashboard

New application again:

1. **Basics**: any name, e.g. `Admin Dashboard (local)`.
2. **Usage**: **Signs people in** only.
3. **Authentication**: **Client secret**.
4. **Access**:
   - Redirect URI type: **Also localhost and app schemes**, because the dashboard runs on `http://localhost`.
   - **Redirect URIs**: `http://localhost:3001/auth/callback`
   - _What it may ask people for_: `openid`, `profile`, `email`, `offline_access`
   - _PoliNetwork APIs it may call for them_: `backend:admin`
   - **Post-logout redirect URIs**: `http://localhost:3001/login`
   - Under **Logout**, enable **Signing out of the app also ends the PoliNetwork session**.
5. Create it, and copy the **client ID** and the **client secret**: the secret is shown only once.

Follow [Set up the dashboard](https://github.com/PoliNetworkOrg/admin/blob/main/CONTRIBUTING.md#set-up-the-dashboard)
through copying the env example, then [Connect it to Auth](https://github.com/PoliNetworkOrg/admin/blob/main/CONTRIBUTING.md#connect-it-to-auth)
to start the dedicated Redis, add the credentials to `.env` and run `pnpm dev`. Restart Admin after changes to `.env`.

### 5. Check it works

1. Open http://localhost:3001 and sign in as Ada Admin. If Auth offers a passkey, choose **Skip** for this smoke test.
   If Auth asks for consent, allow the dashboard to proceed.
2. Open **Telegram → Groups**. The list loads from the backend and can be empty until you seed the backend.
3. Sign out from the dashboard. If Auth asks for confirmation, choose **Sign out**. The browser should return to
   `http://localhost:3001/login`. Start sign-in again and confirm Auth shows the persona picker, which verifies that
   the IdP session ended.

If the dashboard cannot load backend data, look for `[IDP]` messages in the backend log about scope, client credentials
or the access snapshot.

A persona can only see what its permissions allow, and a permission that does not exist in Auth is held by nobody,
not even Master Admin. If a dashboard page stays hidden for Ada Admin, check that its permission exists at
`/access/permissions`.

## Run multiple local stacks

Use a unique Compose project name per checkout and service. On Naydra, let Docker allocate each dependency's host port.
In the Auth checkout, after copying `.env.local.example`, run:

```sh
export COMPOSE_PROJECT_NAME=auth-my-worktree AUTH_DB_HOST_PORT=0
vp run dev:db
docker compose port db 5432
```

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:dbd77ab7b09686bf3d44adbfcb7969717c416370c05efb7efe5b7c6c28082c65 -->

Set `DB_PORT` in `.env.local` to only the numeric port after the endpoint's final colon, for example `DB_PORT=49160`.

<!-- /coderabbit-ai-generated:v1 -->

Then run `vp run dev:setup`. Keep the exports in the shell
that runs Compose commands, including `docker compose down -v` when removing the disposable database. Use the same
pattern for [Backend](https://github.com/PoliNetworkOrg/backend/blob/main/CONTRIBUTING.md#parallel-checkouts) and
[Admin](https://github.com/PoliNetworkOrg/admin/blob/main/CONTRIBUTING.md#parallel-checkouts).

Choose a free `PORT` for each app process. For Auth, set `BETTER_AUTH_URL` in `.env.local` to its new HTTP origin
and set `PORT` in the shell that runs `vp run dev`. Set Backend's `IDP_PUBLIC_URL` and Admin's `IDP_URL`
to that Auth origin. For a different Backend port, update Admin's `BACKEND_URL` and any `OAUTH_BACKEND_EVENTS_URL` in
Auth. For a different Admin port, use its new origin for `APP_URL`, both registered redirect URLs, and Backend's
`ESIGN_DASHBOARD_URL`. Keep the OAuth audience identifiers identical across their consumers. They can stay at the
values in this guide when the listening ports change.

## Pull requests

- Run `vp check`, `vp test` and `vp run build` before pushing.
- Use [Conventional Commits](https://www.conventionalcommits.org) for commit messages and PR titles:
  `type(scope): summary`, e.g. `feat(auth): …` or `fix(account): …`, with `!` after the scope for breaking changes. A
  squash merge turns the PR title into the commit on `main`.
- A schema change ships with its generated migration in `drizzle/`.
