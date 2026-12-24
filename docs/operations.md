# Operations

How to install, set up, extend, upgrade, back up, restore and troubleshoot a
Launchway installation.

The installation, first-run setup, a deployment with a domain, and a backup
followed by a restore into a fresh installation were run end to end on Docker
Desktop for macOS with images built from this repository. Linux and Windows
use the same Compose file and equivalent installers.

## What gets installed

The installer copies `deploy/compose.yaml` and the bootstrap `Caddyfile` into
the install directory and generates `.env` next to them. The Compose project
`launchway` runs on one machine, the *edge node*:

| Service | Image | Role |
|---|---|---|
| `launchway` | `ghcr.io/jenspenneman/launchway` | API and web UI; published on host port 3000 by default |
| `launchway-agent` | `ghcr.io/jenspenneman/launchway-agent` | Agent of the local node; uses the Docker socket |
| `caddy` | `caddy:2-alpine` | Edge proxy; owns ports 80 and 443 (and 443/UDP) |
| `db` | `postgres:18-alpine` | PostgreSQL |

- **Networks:** the external network `launchway-proxy` (`10.210.0.0/24`, Caddy
  at `10.210.0.2`), which routed app services join under the alias
  `<app-slug>-<service>`; and the internal network `database`, shared only by
  `launchway` and `db`.
- **Volumes:** `db-data` (PostgreSQL), `caddy-data` (certificates and ACME
  account), `caddy-config` (Caddy's last loaded configuration) and
  `agent-data` (the agent's `/var/lib/launchway`: checkouts and the node
  credential).
- **Apps:** each app is a separate Compose project, `launchway-<app-slug>`,
  managed by the agent of the app's node.

The installer replaces `compose.yaml` on every run. Put local changes in
`compose.override.yaml` next to it; the installer and `docker compose` pick it
up automatically.

## Requirements

- Linux (`amd64` or `arm64`) with Docker Engine and the Compose plugin, or
  Docker Desktop on macOS or Windows (Linux containers).
- Free ports 80 and 443 for Caddy, and a free port for the web UI (3000 by
  default).
- For public domains: a public IPv4 address, with TCP ports 80 and 443
  (and UDP 443 for HTTP/3) forwarded to the edge node.
- Outbound HTTPS to GitHub, `ghcr.io`, your DNS provider and Let's Encrypt.

## Install

### Linux and macOS

```sh
curl -fsSL https://raw.githubusercontent.com/JensPenneman/launchway/main/deploy/install.sh | sh -s -- --email you@example.com
```

To read the script first, download it and run `sh install.sh --email
you@example.com`. Run it as root (or a user in the `docker` group) on Linux.

| Flag | Purpose |
|---|---|
| `--dir <path>` | Install directory. Default: `/opt/launchway` when run as root on Linux, otherwise `~/launchway`. |
| `--email <address>` | E-mail address of the Let's Encrypt (ACME) account. Required on the first install; asked for when a terminal is available. Let's Encrypt refuses addresses at `example.com`. |
| `--port <port>` | Host port of the API and web UI. Default: `3000`. Not 80 or 443. |
| `--version <version>` | Image tag to install, for example `0.1.0`. Default: `latest`. |

`LAUNCHWAY_DIR`, `LAUNCHWAY_ACME_EMAIL`, `LAUNCHWAY_PORT` and `LAUNCHWAY_VERSION` stand
in for the flags. The installer:

1. checks that Docker, the Compose plugin and the daemon are available;
2. creates the `launchway-proxy` network (`10.210.0.0/24`, dynamic addresses
   from `10.210.0.128/25` so nothing takes Caddy's `10.210.0.2`);
3. copies `compose.yaml` and the `Caddyfile` from next to the script (when run
   from a checkout) or downloads them from GitHub (`LAUNCHWAY_REF`; default
   the release tag `vX.Y.Z` when a release version is pinned, `main` for
   `latest` and `edge`);
4. writes `.env` (mode `0600`) and generates `LAUNCHWAY_SECRET_KEY`,
   `POSTGRES_PASSWORD`, `LAUNCHWAY_LOCAL_JOIN_TOKEN` and `LAUNCHWAY_SETUP_TOKEN`;
   values already in `.env` are kept;
5. pulls the images and runs `docker compose up -d --wait`;
6. prints the web UI address on the chosen port and, on a fresh install, the
   one-time setup link (`/setup#token=...`). The first-run setup refuses to
   create the owner without that token.

Running the installer again is safe: it keeps the secrets and upgrades the
images. It refuses to continue when a Launchway database volume exists but
`.env` lacks its secrets, instead of generating keys that cannot open it.

### Windows with Docker Desktop

Requirements: Docker Desktop with the WSL 2 backend in **Linux containers**
mode, and Windows PowerShell 5.1 or PowerShell 7. In PowerShell:

```powershell
$env:LAUNCHWAY_ACME_EMAIL = 'you@example.com'
irm https://raw.githubusercontent.com/JensPenneman/launchway/main/deploy/install.ps1 | iex
```

Or download `install.ps1` and run `.\install.ps1 -Email you@example.com`, with
the optional parameters `-Dir` (default `%USERPROFILE%\launchway`), `-Port`
(default `3000`) and `-Version`. The installer does the same as `install.sh`;
`.env` is readable by the current user only.

Windows specifics:

- Ports 80 and 443 must be free on Windows itself. Stop IIS or any other web
  server that holds them, and allow Docker Desktop through the Windows
  firewall when asked.
- Routes of kind `external` can reach services on the Windows host as
  `host.docker.internal:<port>`.
- The bundled agent runs inside Docker Desktop's VM and cannot see the
  machine's LAN address, so it reports none and logs a warning. That does not
  matter on the edge node. When a Windows machine is an *additional* node, set
  `LAUNCHWAY_NODE_LAN_IP` to its LAN address (see [Add a node](#add-a-node)).
- Keep the machine from sleeping; the platform stops with Docker Desktop.

### Running images you built yourself

From a checkout, build the images and point the stack at them with an
override, then run the installer from the checkout:

```sh
docker build -f apps/api/Dockerfile -t launchway:local .
docker build -f apps/agent/Dockerfile -t launchway-agent:local .
mkdir -p ~/launchway && cat > ~/launchway/compose.override.yaml <<'YAML'
services:
  launchway:
    image: launchway:local
    pull_policy: never
  launchway-agent:
    image: launchway-agent:local
    pull_policy: never
YAML
sh deploy/install.sh --dir ~/launchway --email you@example.com
```

## First-run setup

Port 3000 serves plain HTTP so that the first setup works before any domain
exists. Do not forward it on your router; once the platform domain works, use
its HTTPS URL. To stop serving the API on the LAN over plain HTTP afterwards,
bind the port to the loopback interface in `compose.override.yaml` (reach it
through an SSH tunnel when you need it):

```yaml
services:
  launchway:
    ports: !override
      - "127.0.0.1:3000:3000"
```

### In the browser

1. Open the setup link the installer printed (`http://<host>:3000/setup#token=…`)
   and create the owner account in the setup wizard (name, e-mail, password),
   then enter the platform URL and the ACME e-mail. Setup requires the token
   in that link (`LAUNCHWAY_SETUP_TOKEN` in `.env`), so nobody else who reaches
   the port can claim the instance.
2. **Account:** add a passkey (Settings → Account). Passkeys are bound to the
   platform URL, so register them on the URL you will keep using.
3. **GitHub** (Settings → GitHub): connect with a fine-grained personal access
   token (`Contents: read`, `Metadata: read`), or let Launchway create its GitHub
   App. The App flow needs the public URL to be set, because GitHub sends your
   browser back to it; after creating the App, install it on your account and
   pick the repositories. Release webhooks only arrive when GitHub can reach
   that URL; token connections poll for new releases every 5 minutes
   instead.
4. **DNS** (Settings → DNS): add a provider account, for example Cloudflare
   with an API token that can read zones and edit DNS, or `manual` (Launchway
   then only verifies the records you create). In Settings → Platform, set the
   anchor hostname (the name whose `A` record follows your public IPv4) and
   enable dynamic DNS.
5. **Nodes:** the local node (`local`) is online and is the edge node.
6. **Apps → New app:** pick the connection, the repository, the Compose files
   or the `Dockerfile` and build context, and the node. Deploy a release from
   the Deployments tab, then add a domain under Domains & routes and redeploy
   (routed services join the edge network when they are deployed).

### With the API

Everything the UI does is available over HTTP. The same steps with `curl`,
as run in the smoke test (the OpenAPI document is at `/api/openapi.json`, the
interactive reference at `/api/docs`):

```sh
API=http://localhost:3000/api/v1
curl -fsS "$API/setup"                                      # {"setupRequired":true,"setupTokenRequired":true}
curl -fsS -H 'content-type: application/json' -d '{"email":"you@example.com","name":"You","password":"…","setupToken":"lwys_…"}' "$API/setup"
# Sign in; cookie-authenticated changes must carry the platform Origin (CSRF protection).
curl -fsS -c cookies -H 'content-type: application/json' -d '{"email":"you@example.com","password":"…"}' "$API/auth/login"
curl -fsS -b cookies -H 'origin: http://localhost:3000' -H 'content-type: application/json' \
  -d '{"name":"cli","scopes":["admin"]}' "$API/tokens"           # .secret is the lwy_… token, shown once
H="authorization: Bearer lwy_…"
curl -fsS -X PATCH -H "$H" -H 'content-type: application/json' \
  -d '{"publicUrl":"https://deploy.example.com","acmeEmail":"you@example.com"}' "$API/settings"
curl -fsS -H "$H" "$API/nodes"                                # the local node is online
curl -fsS -H "$H" -H 'content-type: application/json' -d '{"name":"GitHub","token":"github_pat_…"}' "$API/github/connections/pat"
curl -fsS -H "$H" "$API/github/repos/traefik/whoami/releases?connectionId=gh_…"
curl -fsS -H "$H" -H 'content-type: application/json' \
  -d '{"name":"whoami","connectionId":"gh_…","repository":{"owner":"traefik","name":"whoami"},"dockerfile":"Dockerfile","context":".","nodeId":"node_…"}' "$API/apps"
curl -fsS -X PUT -H "$H" -H 'content-type: application/json' -d '{"value":"hello","secret":false}' "$API/apps/app_…/env/WHOAMI_NAME"
curl -fsS -H "$H" -H 'content-type: application/json' -d '{"ref":"v1.12.0"}' "$API/apps/app_…/deployments"
curl -fsSN -H "$H" "$API/deployments/dep_…/logs?follow=true"    # SSE until event: end
curl -fsS -H "$H" -H 'content-type: application/json' -d '{"hostname":"whoami.example.com"}' "$API/domains"
curl -fsS -H "$H" -H 'content-type: application/json' \
  -d '{"domainId":"dom_…","target":{"kind":"app","appId":"app_…","service":"app","port":80}}' "$API/routes"
curl -fsS -H "$H" "$API/edge/config"                          # rendered Caddyfile, inSync, lastError
```

A domain without a DNS zone is served once `POST /domains/{id}/verify` finds
its record pointing at your public IPv4 or anchor, or right away with
`"force": true`.

## Configuration

Docker Compose reads `.env` from the install directory:

| Variable | Purpose |
|---|---|
| `LAUNCHWAY_VERSION` | Image tag to run: `latest` (default), a release version or `edge`. |
| `LAUNCHWAY_PORT` | Host port of the API and web UI (default `3000`). |
| `LAUNCHWAY_PUBLIC_URL` | Optional. Overrides the public URL from the settings. |
| `LAUNCHWAY_ACME_EMAIL` | Required. Default ACME e-mail address; also used by Caddy's bootstrap configuration. |
| `LAUNCHWAY_SECRET_KEY` | Generated. 32 random bytes, base64. All encryption and cookie-signing keys are derived from it. Never change it, never lose it. |
| `LAUNCHWAY_LOCAL_JOIN_TOKEN` | Generated. Lets the bundled agent join, and rejoin, as the local node. Keep it secret. |
| `LAUNCHWAY_SETUP_TOKEN` | Generated. Required to create the owner account in the first-run setup; unused afterwards. |
| `POSTGRES_PASSWORD` | Generated. The database only accepts the password it was created with. |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info` (default), `debug` or `trace`. |
| `LAUNCHWAY_NODE_LAN_IP` | Optional. This machine's LAN address, reported by the bundled agent, which cannot detect it from the proxy network. The edge node works without it. |

All API and agent variables are described in section 13 of the architecture
and in [ADR 0009](adr/0009-v0-1-specification-interpretations.md). After
editing `.env`, apply the change with `docker compose up -d --wait`.

## Forward auth and extra directives

Protected routes ask a gate whether a request may pass. Set it under
Settings → Platform → Forward auth, either as an external URL or as a service
of a Launchway app. A passkey gate built from Pocket ID and oauth2-proxy runs
as one app (here with the slug `login`) and is wired up like this:

1. In the app's settings, an admin adds `oauth2-proxy` to **Proxy network
   services**. The service then joins the proxy network as
   `login-oauth2-proxy` without a public route.
2. Route the login host name (for example `login.example.com`) to the
   `pocket-id` service.
3. Under Settings → Platform, choose **App service**: app `login`, service
   `oauth2-proxy`, port `4180`, URI `/oauth2/auth`. The answer says when the
   app has to be redeployed before the edge can reach the service.
4. Redeploy the app if asked, then mark routes as protected.

Over the API, step 1 is `PATCH /api/v1/apps/{id}` with `proxyServices`
(admin role) and step 3 is `PATCH /api/v1/settings` with `forwardAuthTarget`
(`{appId, service, port, uri}`). `forwardAuthTarget` and `forwardAuthUrl`
exclude each other: set the one you do not use to `null`. The answer carries
`hints` (`redeploy-required`, `gate-unreachable`). While the target cannot be
reached (app deleted, app not on the edge node), protected routes are not
served. Nodes need the matching agent version before services without a route
are attached.

Admins can add **extra Caddy directives** to a route (route editor → Extra
Caddy directives). They go verbatim inside the site block, after the option
directives and before the upstream, and Caddy checks them when you save. For
the login host:

```caddy
# oauth2-proxy answers its own endpoints; everything else goes to Pocket ID.
handle /oauth2/* {
	reverse_proxy login-oauth2-proxy:4180
}

# Close the sign-up and setup pages to the internet.
@closed path /setup* /signup* /api/signup*
respond @closed 404

# Never pass a client-supplied API key through.
request_header -X-API-KEY
```

`respond` only takes one path, so several paths need a named matcher
(`@closed`) as above. Over the API the same text is the route's
`extraDirectives` (`PATCH /api/v1/routes/{id}`, admin role). The answer
lists `warnings` when Caddy could not be reached and only the structural
check ran.

## Pull request previews

Every pull request from a branch of an app's repository can run as its own
copy of the app at its own host name, for example
`trail-pr-42.preview.example.com`. Each push redeploys it; closing or merging
the pull request removes it. Setting it up once:

1. **Base domain.** Pick a name below a zone of a DNS provider account
   Launchway manages (not a `manual` one), for example `preview.example.com`,
   and enter it under Settings → Platform → Previews (or `PATCH
   /api/v1/settings` with `previewBaseDomain`). The save fails when no managed
   zone contains it. Nothing has to exist in DNS yet: every preview gets its
   own `CNAME` to the anchor host name. The limits (10 open previews per app,
   20 in total) are on the same card.
2. **GitHub App permission.** Previews follow the `pull_request` webhook, which
   needs the `pull_requests: read` permission and the *Pull request* event. A
   GitHub App created before previews existed lacks both: on GitHub, open the
   app's settings → Permissions & events, set *Pull requests* to *Read-only*,
   tick *Pull request* under events, save, and accept the new permission on
   the installation (GitHub asks the account owner). Personal access token
   connections get no webhooks; open previews through the app's Previews tab
   or `POST /api/v1/apps/{id}/previews` with `{ "prNumber": 42 }`.
3. **App.** In the app's settings → Previews, turn previews on. The app needs a
   route: a preview serves the service and port of the app's first route, with
   its protection, compression and HSTS options. Optionally:
   - keep **Skip pull requests from bots** on (the default): pull requests by
     Dependabot, Renovate and other bot accounts get no preview. Their CI often
     fails before it builds an image, and the preview would wait for that image
     until the retries run out;
   - set **Only pull requests with label**, e.g. `preview`, to preview only
     pull requests that carry it: adding the label opens the preview, removing
     it closes it (matched without regard to case);
   - change the **host name template** (`{slug}`, `{number}`, `{base}`; it
     must contain `{number}` and end with `.{base}`);
   - add **environment overrides**, e.g. `BASE_URL={{previewUrl}}` or
     `DATABASE_NAME=trail_pr_{{prNumber}}` (placeholders `{{previewUrl}}`,
     `{{previewHost}}`, `{{prNumber}}`, `{{branch}}`, `{{sha}}`). Previews
     otherwise get all app variables, secrets included, so point anything that
     must not touch production data elsewhere here. Overrides are visible to
     every member; keep secrets in the app's environment;
   - name **Compose files for previews**. Previews never get trusted mounts,
     so an app whose production Compose file bind-mounts host paths or reuses
     an external volume (a database volume, a backup folder) needs a file
     without them, e.g. `compose.preview.yaml` with project-owned named
     volumes. Published host `ports:` collide with production; leave them out
     of the preview file as well.

Only pull requests from branches of the same repository get previews; pull
requests from forks are ignored, since their code would run with the app's
environment. The bot and label filters apply to the webhook only: the
Previews tab (or `POST /api/v1/apps/{id}/previews`) opens a preview for any
open pull request, but pushes the filters skip do not update it; open it again
for the new head. Turning a filter on leaves open previews alone; close them
on the Previews tab. Every skipped pull request leaves an info line
`pull request ignored for previews` with the reason in the API log. A preview runs as Compose project `launchway-<slug>-pr-<n>`, so
`docker compose -p launchway-trail-pr-42 ps` on the node shows it. Its named
volumes are removed together with the preview. Closed previews stay listed
for seven days.

**Let's Encrypt limits.** Each preview host name gets its own certificate
through HTTP-01, and Let's Encrypt issues at most 50 certificates per
registered domain (for example `example.com`, including production names) per
week, and at most 5 identical ones. Reopening the same preview often or
running many short-lived previews counts against that; the default limits stay
well below it. The preview domain skips the DNS preflight (`force`), so a
broken anchor record shows up as failed ACME attempts in the Caddy log
(`docker compose logs caddy` in the installation directory).

## Platform variables

Every deployment writes these variables into the app's environment, next to
the variables you set: `LAUNCHWAY_APP` (slug), `LAUNCHWAY_APP_ID`,
`LAUNCHWAY_DEPLOYMENT_ID`, `LAUNCHWAY_REF`, `LAUNCHWAY_COMMIT_SHA`,
`LAUNCHWAY_COMMIT_SHA_SHORT`, `LAUNCHWAY_NODE` (node name),
`LAUNCHWAY_ENVIRONMENT` (`production` or `preview`), `LAUNCHWAY_PREVIEW_NUMBER`
(the pull request number, empty in production) and `LAUNCHWAY_PUBLIC_URL`
(`https://` plus the host name of the app's first route, or of the preview). The
`LAUNCHWAY_` prefix is reserved: the API refuses app variables that start with
it. They reach the containers the same way as your own variables: a
single-`Dockerfile` app gets them in its environment, and Compose files can
reference them like any other variable (for example `${LAUNCHWAY_REF}`).

## Deployments on GitHub

Launchway records each deployment on GitHub (the repository's *Environments*
and *Deployments*), with its status, the app's URL and a link back to the
deployment page. It needs the `deployments: write` permission; nothing fails
without it. Turn it off per app under **Settings -> Show deployments on
GitHub**.

GitHub Apps created by Launchway 0.1 lack that permission (and the *Pull
requests* permission and *Pull request* / *Push* events that previews and
branch deploys use). The GitHub
connection card in **Settings -> GitHub** then shows *Grant in GitHub* with
the missing items. To grant them:

1. Click **App permissions** (or open GitHub -> Settings -> Developer settings
   -> GitHub Apps -> your Launchway app -> *Permissions & events*).
2. Under *Repository permissions* set **Deployments** to *Read and write*,
   **Pull requests** to *Read-only* and **Commit statuses** to *Read and
   write* (checks, see *Checks*). Under *Subscribe to events* tick
   **Pull request** and **Push** (branch auto-deploys and checks, see
   *Automatic deployments*). Save; GitHub asks for a reason, any text will
   do.
3. Click **Approve on the installation** (or GitHub -> Settings ->
   Applications -> *Installed GitHub Apps* -> the app -> *Configure*) and
   accept the new permissions. For an organization, an owner has to do this.
4. Back in Launchway, click **Check again**. The hint disappears once the
   installation has approved the permissions; the next deployment shows on
   GitHub.

```sh
# The same check from a script (cached for 5 minutes unless refresh=true):
curl -s -H "Authorization: Bearer $LAUNCHWAY_TOKEN" \
  "https://deploy.example.com/api/v1/github/connections/<id>/capabilities?refresh=true"
```

For a fine-grained personal access token, edit the token on GitHub and add
**Deployments: Read and write** (and **Pull requests: Read-only** for
previews, **Commit statuses: Read and write** for checks) for the
repositories it deploys. Classic tokens cannot be used for
this. Deployments that finished before the permission was granted are not
added to GitHub afterwards.

## Checks

Checks run an app's test commands on its node (or the node its checks name, see *Run checks on another node*), in containers of the app's own
development container (its Compose project), for every push and every pull
request from a branch of its repository, and report each one to GitHub as the
commit status `launchway/<name>`. Branch protection can require them like the
checks of GitHub Actions
([ADR 0020](adr/0020-checks-run-app-test-commands-on-the-node.md)). They suit
CI jobs that need nothing but the repository and containers: linting, type
checks, unit, integration and end-to-end tests. Keep on GitHub what needs
GitHub itself, such as code scanning, Dependabot and publishing releases or
images.

### Set up checks

1. **Permission.** Checks report through GitHub's commit statuses, which need
   the *Commit statuses* permission:
   - A GitHub App created by an earlier Launchway version: the connection card
     under **Settings → GitHub** lists `statuses: write` under *Grant in
     GitHub*. Click **App permissions** (GitHub → Settings → Developer
     settings → GitHub Apps → your Launchway app → *Permissions & events*),
     set **Commit statuses** to *Read and write* under *Repository
     permissions* and save, then click **Approve on the installation** and
     accept the new permission (for an organization, an owner has to). Back in
     Launchway, **Check again**. Apps created now request it from the start.
   - A fine-grained personal access token: add **Commit statuses: Read and
     write** for the repositories. Token connections get no webhooks, so their
     checks only run by hand (the app's **Checks** tab → **Run checks**, or
     `POST /api/v1/apps/{id}/checks` with `{ "ref": "main" }`).

   Without the permission checks still run and show in Launchway; GitHub does
   not see them, and the API logs `GitHub refused commit statuses for this
   connection` once an hour.
2. **The checks of the app.** In the app's **Settings → Checks** (members),
   or `PATCH /api/v1/apps/{id}` with `checks`:
   - turn checks on;
   - **Compose files**: the development container by default
     (`.devcontainer/compose.yaml`), merged in order;
   - **Branches**: empty runs the checks for every branch. With names (exact,
     for example `main`), pushes to those branches and pull requests into them
     run the checks;
   - **Skip bots**: off by default. Pull requests of Dependabot need the
     checks too when branch protection requires them;
   - **Schedule (UTC)**: optional, a cron expression (`minute hour
     day-of-month month day-of-week`, in UTC, one minute, so at most once an
     hour) on which the checks also run for the head of the default branch,
     for example `0 6 * * 1` on Mondays at 06:00 UTC (*On a schedule*,
     below);
   - the checks themselves, at most ten: a **name** (lowercase letters,
     digits and dashes; it becomes `launchway/<name>`), the **command**,
     the **service** it runs in (default `dev`), the **timeout** in minutes
     (1-120, default 30) and, optionally, a Compose file of its own.
3. **Limits** (admins): **Settings → Platform → Checks** sets the memory,
   CPUs and processes every service of a check gets (`checkMemoryMb`,
   `checkCpus`, `checkPidsLimit`; defaults 2048 MiB, 2 and 4096), how many
   checks a node runs at once (`checkConcurrency`, **At once per node**; 1 to
   8, default 1) and how many checks may wait (`checkMaxQueuedPerApp`,
   `checkMaxQueuedPerNode`; defaults 30 and 100). The limits apply to every
   service of every check, so a dev container with a database may use twice
   as much, and a node that runs two such checks at once four times as much:
   the memory and CPUs a node gives checks are *`checkConcurrency` × services
   × limits*. The card shows the totals; size them with *Resources on a 16 GB
   node* below.

Trail, whose development container has a `dev` service with Node and
Chromium and a `db` service, runs the jobs of its CI workflow like this:

```sh
curl -fsS -X PATCH "https://deploy.example.com/api/v1/apps/<app id>" \
  -H "Authorization: Bearer $LAUNCHWAY_TOKEN" -H 'Content-Type: application/json' \
  -d '{
    "checks": {
      "enabled": true,
      "composeFiles": [".devcontainer/compose.yaml"],
      "branches": ["main"],
      "skipBots": false,
      "schedule": "0 6 * * 1",
      "items": [
        { "name": "quality", "command": "npm ci --no-audit --no-fund && npm run check", "timeoutMinutes": 20 },
        { "name": "integration", "command": "npm ci --no-audit --no-fund && npm run test:integration", "timeoutMinutes": 20 },
        { "name": "e2e", "command": "npm ci --no-audit --no-fund && npm run build && npm run test:e2e", "timeoutMinutes": 30 }
      ]
    }
  }'
```

Every run starts from empty volumes, so the commands install their
dependencies first.

### What a check runs with

- **The commit and nothing else.** The agent fetches the exact commit and
  runs `sh -c <command>` in the check's service with `docker compose run`;
  services it depends on start first. The exit code decides: `0` passes,
  anything else fails, and so does a timeout.
- **No app variables, no secrets.** The environment has only `CI=true`,
  `COMPOSE_PROJECT_NAME`, `LAUNCHWAY_APP`, `LAUNCHWAY_CHECK=1`,
  `LAUNCHWAY_CHECK_RUN_ID`, `LAUNCHWAY_COMMIT_SHA` and `LAUNCHWAY_REF`, next
  to what the Compose file sets itself. Pull requests from forks never run.
- **The repository as a volume.** The checkout is copied into a volume of
  the run and handed to the user of the check's image. Bind mounts of paths
  inside the repository mount that volume (a bind of the repository root
  mounts all of it); read-only bind mounts of small text files become files
  in the container. Bind mounts of other host paths, `include` and Compose
  files outside the repository are refused.
- **Images from their registry.** Images a check does not build are pulled
  from their registry for every run, so a check cannot run an image that only
  exists on the node, such as another app's build, and cannot mount images.
  Builds and Compose of checks do not see the agent's proxy variables; a node
  behind a proxy needs it in Docker's own configuration.
- **A builder of its own.** Images of checks are built by a BuildKit of
  their own, not by the engine's builder that deployments use: a buildx
  `docker-container` builder named after the limits and its settings
  (`launchway-check-build-2048m-2c-<hash>`), with the memory (no swap), CPUs
  and processes of a check service, on its own network
  `launchway-check-build`. The agent creates it with the first build, keeps
  it and its cache between runs, replaces it when the limits or its settings
  change, and removes it after a day without check builds. Checks that run
  at once take turns to build in it (their commands then run side by side),
  so every build starts with empty cache mounts that no other build writes
  to. A check that waits for its turn logs "waiting for the check builder:
  another check is building"; the wait counts as running time (the check
  shows *running* and its duration includes the wait), while the time limit
  of its command starts with the command. A build step that needs more memory fails with "cannot allocate
  memory". Run one agent per Docker daemon: an agent removes the check
  builders it does not know.
- **What builds reach.** Build steps resolve names through Docker's DNS and
  reach the internet, but not the containers of the default bridge or of
  other networks. Like check containers, they do reach the ports the node
  publishes, through any bridge gateway such as 172.17.0.1, Launchway's API
  on port 3000 included, and on Docker Desktop the host through
  `host.docker.internal`, its loopback included. `# syntax=` lines may only
  name Docker's Dockerfile frontend (`docker/dockerfile`).
- **What builds share.** Cached `RUN` steps are kept per app: a step one app
  built is never reused by another app's build (every check build gets the
  build argument `BUILDKIT_SANDBOX_HOSTNAME=check-<app id>`; a Dockerfile
  that pins a frontend older than `docker/dockerfile:1.2` ignores it). Base
  images and `COPY` layers are shared. Cache mounts
  (`RUN --mount=type=cache`) are emptied before every build and after every
  run.
- **Its own, short-lived project.** Every run is the Compose project
  `launchway-check_<slug>_<run>`: published ports, fixed container names,
  restart policies, `ulimits` and network subnets are removed, container logs
  rotate (at most 30 MB per container), nothing joins the proxy network, and its
  containers, volumes and networks are removed when it ends. Since nothing
  is published on the host, checks of one app can run at once without
  colliding on a port. Images built for checks are tagged with the run
  (`launchway-check/<slug>-<service>:<run>`) and removed with it; later
  builds reuse the check builder's cache.
- **Several at once.** A node runs up to `checkConcurrency` checks at once
  (default 1), oldest first across its apps; the **Checks** tab shows a
  queued run's place ("starts after 3 runs end": the runs of the node, every
  app's, that have to end before it starts). A push or pull request check
  whose same check runs for a commit with the same files waits for it and
  takes its result (*Same files, same result*, below) instead of running
  beside it. A newer push to a branch cancels the queued checks of older
  commits of that branch, whichever commit it is (a force-push back to a
  commit runs its checks again); a push and a pull request of the same
  commit run once, and the run shows both (a pull request's run that a push
  to `main` uses too says "also main"; a pull request's run that the push of
  its own branch uses becomes a push run).
- **Closed pull requests and deleted branches.** When a pull request is
  closed or merged, the queued checks it started (trigger *pull request*,
  queued before it closed) end at once with *cancelled*, reason `closed`,
  and GitHub shows "Pull request closed" on its head commit. A check that
  already runs finishes: the merge commit of an up-to-date pull request has
  the same files and gets its result (next point). These stay: push runs
  (also those a pull request shares), runs of the default branch, runs that
  another open pull request with the same head still needs (they become its
  runs), runs that serve a push of another branch, and runs started by hand.
  When a branch is deleted, its queued checks of the commit it pointed at
  end the same way, with "Branch deleted" on GitHub, unless an open pull
  request from another branch at that commit needs them (they become its
  checks); the default branch's never do.
- **Same files, same result.** A push or pull request whose commit has the
  same tree (the same files) as a commit the same check ran and exited for
  in the last seven days does not run that check again: the run ends at once
  with that run's verdict, reason `same-tree`, and GitHub shows the status on
  the new commit, for example "Same tree as 3f78685, passed in 4m 18s". This
  covers the merge commit of an up-to-date pull request and a release commit
  of the same files. A queued run of such a commit gets the verdict as soon
  as the run of the other commit ends. Only runs of the same app, with the
  same command, service, Compose files and timeout count, and only verdicts
  of commands that exited: a timeout, an error or a cancellation runs again.
  Runs by hand, re-runs and scheduled runs always run. A command that
  behaves differently per branch or commit (`LAUNCHWAY_REF`,
  `LAUNCHWAY_COMMIT_SHA`) is not run for the second commit; run it by hand
  if that matters.
- **On a schedule.** With a schedule, the checks also run for the head of
  the repository's default branch at each slot (trigger `schedule`), whether
  or not pushes run them. GitHub shows them as `launchway/<name>/schedule`,
  so they never replace the verdict of the push (`launchway/<name>`) that
  branch protection and release workflows read, nor hold it at pending
  while they wait. Each slot runs once; slots missed while the control
  plane was down run once, late; a check that is still queued or running
  for that commit is not queued again. **Re-run** of a scheduled run reports
  under `/schedule` as well. Changing the schedule starts it from
  its next slot. When the queue is full at a slot, nothing is queued (no
  *error* on the branch): the slot is used and the **Checks** tab says why,
  until a slot queues runs again. A slot whose GitHub lookups fail is tried
  again after 1, 2, 4 and 8 minutes, then used without runs, with a note.
- **A bounded queue.** An app may have at most `checkMaxQueuedPerApp` (30)
  checks waiting and a node at most `checkMaxQueuedPerNode` (100); both are
  at least 10, since a commit queues all its checks or none. The checks of a
  push beyond that end at once with *error*, reason `queue-full`, and GitHub
  shows, for example, "Not run: 28 queued and 5 new checks would exceed the
  app's limit of 30; run it again later"; pushing the commit again or
  **Re-run** queues them once there is room. Running checks by hand is
  refused instead (409).
- **Logs** stream to the run's drawer on the **Checks** tab and
  `GET /api/v1/checks/{id}/logs?follow=true`, at most 20 000 lines or 16 MiB
  per run, and are deleted after 30 days. The runs stay listed.

### Resources on a 16 GB node

Docker Desktop for Windows runs every container in WSL 2, which gets half of
the machine's memory by default: about 8 GB of a 16 GB laptop (`docker info`
shows it as *Total Memory*). Production apps, the platform itself (at most
2.3 GB: 512 MB each for the API and the agent, 256 MB for Caddy, 1 GB for
PostgreSQL) and the checks share it. Every service of a check is capped
separately, so a check of Trail (`dev` and `db`) may take up to twice
`checkMemoryMb`, and the checks of a node up to `checkConcurrency` times
that: *`checkConcurrency` × services × `checkMemoryMb`* of memory and
*`checkConcurrency` × services × `checkCpus`* CPUs.

- Size the limits so that production plus *`checkConcurrency` × services ×
  `checkMemoryMb`* fits in WSL:
  - one check at a time (the default) with 2048 MiB lets a two-service check
    take 4 GiB, which fits WSL's default 8 GB with production at about 3 GB;
  - two at once (`checkConcurrency` 2) with 2048 MiB take up to 8 GiB: give
    WSL 12 GB (`%UserProfile%\.wslconfig`: `[wsl2]` and `memory=12GB`, then
    `wsl --shutdown`, and Docker Desktop restarts), which leaves Windows 4 GB
    of a 16 GB laptop;
  - heavier suites (4096 MiB per service) want WSL 12 GB one at a time; two
    of them at once (16 GiB) do not fit a 16 GB laptop, so keep
    `checkConcurrency` at 1 for them or lower `checkMemoryMb`.

  Swap is off for checks.
- If memory runs out anyway, the kernel kills check processes first
  (`oom_score_adj` 1000). A check that hits its own limit fails with
  "(out of memory)" in its message.
- 2 CPUs per service leave most of a 12-thread laptop to production with
  one check at a time; two checks of Trail at once may take 8 of its 12
  threads (CPUs are shared, not reserved, so production slows down rather
  than fails). Trail's end-to-end suite uses one Playwright worker
  (`E2E_WORKERS: "1"` in its development container), which fits.
- 4096 processes per service are plenty for Node and Chromium and stop a
  runaway fork.
- The check builder counts as one more service: its builds get at most
  `checkMemoryMb` and `checkCpus` while a check builds, before its own
  services start, and builds one check at a time however many run. On Docker Desktop for Windows it is the container
  `buildx_buildkit_launchway-check-build-<memory>m-<cpus>c-<hash>0` in WSL 2
  (it restarts with Docker Desktop), and the first check build pulls its
  BuildKit image `moby/buildkit` from Docker Hub (about 110 MB).
- Disk: runs remove their volumes and checkouts; images of checks
  (`docker image ls 'launchway-check/*'`) and the check builder's cache stay.
  The builder keeps at most 5000 MB of cache (BuildKit's garbage collection,
  and a prune after every run); that bounds what stays, not what one build
  writes while it runs, so keep room for the largest build. To see the cache
  or free it now, find the builder and ask the agent's buildx, which keeps
  its records in the agent's volume:

  ```sh
  docker ps --filter name=buildx_buildkit_launchway-check-build --format '{{.Names}}'
  # buildx_buildkit_launchway-check-build-2048m-2c-1a2b3c4d0 is the builder
  # launchway-check-build-2048m-2c-1a2b3c4d (without buildx_buildkit_ and the final 0)
  docker exec -e BUILDX_CONFIG=/var/lib/launchway/agent/buildx launchway-launchway-agent-1 \
    docker buildx du --builder launchway-check-build-2048m-2c-1a2b3c4d
  docker exec -e BUILDX_CONFIG=/var/lib/launchway/agent/buildx launchway-launchway-agent-1 \
    docker buildx prune --builder launchway-check-build-2048m-2c-1a2b3c4d --force
  ```

  Removing the builder altogether (`docker rm -f` of its container and
  `docker volume rm` of its `…0_state` volume) is safe: the next check build
  creates it again. The engine's own build cache (`docker builder prune`)
  belongs to deployments; checks no longer add to it.

### Require checks in branch protection

1. Run the checks once (open a pull request, or **Run checks** on the
   **Checks** tab), so GitHub knows the contexts.
2. On GitHub, open the repository → **Settings → Rules → Rulesets** (or
   **Branches**), edit the rule of the default branch and turn on **Require
   status checks to pass**.
3. **Add checks**: `launchway/quality`, `launchway/integration`,
   `launchway/e2e` (the names of your checks). For each, choose your
   Launchway GitHub App as the source instead of *any source*: then nothing
   else that may write commit statuses, such as a workflow or a token, can
   report them. With a token connection the statuses come from the token's
   user; leave the source open there.

A status stays *pending* while its check waits or runs. A check that could
not run reports *error* with the reason (policy, build, node offline,
superseded); run it again from the **Checks** tab (**Re-run**) once the cause
is fixed.

### Troubleshooting checks

- **"The agent of this node does not run checks".** The node runs an agent
  from before checks (its heartbeats do not list check runs); upgrade the
  installation (or that node's agent).
- **A check errors with reason `policy`.** The log names the rule: bind mounts
  of host paths outside the repository, `include` (list the files under
  Compose files instead), a Compose file, `env_file` or `label_file` outside
  the repository, image mounts, or a service that is not part of the project
  (services behind a Compose profile are not).
- **A check errors with reason `build` while pulling.** Images that a check
  does not build must exist in their registry; build the image in the check's
  own Compose file instead of using one that only exists on the node.
- **Checks stay queued.** A node runs `checkConcurrency` checks at once
  (**Settings → Platform → Checks**, default 1); the **Checks** tab shows how
  many runs have to end first. Checks of a node that is offline for 10
  minutes end with *error*.
- **A check says "Same tree as …" but should run.** Its result came from a
  commit with the same files (reason `same-tree`); **Re-run** runs it.
- **"Schedule: Not queued for …" on the Checks tab.** The last slot of the
  schedule queued nothing: the queue was full, or GitHub did not answer. The
  next slot tries again; **Run checks** runs them now.
- **"Not run: … would exceed the app's limit".** The queue of the app or
  its node was full (reason `queue-full`). Wait for the queue to drain, then
  push again or **Re-run**, or raise the limits under **Settings → Platform →
  Checks**.
- **A build fails with "cannot allocate memory" or "Could not create the
  check builder".** Builds of checks get the memory of one check service;
  raise `checkMemoryMb`, or check that the node can pull `moby/buildkit` from
  Docker Hub. The run's log shows what Docker answered.
- **A build fails with "is not an allowed gateway source".** A `# syntax=`
  line names a frontend other than Docker's Dockerfile frontend; use
  `# syntax=docker/dockerfile:1` or drop the line.
- **No status on GitHub.** Grant the permission (above). Statuses are posted
  best effort; after a restart the API posts those of the last seven days
  that GitHub does not show yet.
- **A check times out.** The timeout counts the command only (building the
  images may take up to 60 minutes on top); raise it up to 120 minutes.
- **Leftovers.** `docker ps -a --filter label=launchway.check` is empty when
  no check runs. The agent removes what a crash left behind when it starts.

## Add a node

A node is any machine with Docker that runs the agent. The agent connects
outbound, so the node needs no inbound port for the agent itself. For routed
apps on the node, the edge node must reach the node's LAN address on the
ports Launchway publishes there (ephemeral host ports, one per routed service
port): allow that traffic from the edge in the node's firewall.

1. Set the public URL first (Settings → Platform): it becomes the agent's
   `LAUNCHWAY_SERVER_URL` (`https://…` turns into `wss://…`). A node on the same
   LAN without a public URL can use `ws://<edge-lan-ip>:3000`.
2. In the UI, open **Nodes → Add node**. Launchway shows a one-time join token
   (`lwyn_…`, valid for 15 minutes) with a ready-made `docker run` command and
   a Compose file. Over the API: `POST /api/v1/nodes` with `{"name": "…"}`
   returns `{ node, joinToken: { token, expiresAt, serverUrl,
   dockerRunCommand, composeSnippet } }`; `POST /api/v1/nodes/{id}/join-token`
   issues a new token for an existing node.
3. On the new machine, run the `docker run` command, or save the Compose file
   as `compose.agent.yaml` and start it:

   ```sh
   docker compose -f compose.agent.yaml up -d
   ```

   Optional variables: `LAUNCHWAY_VERSION` (keep it equal to the control
   plane's), `LAUNCHWAY_NODE_LAN_IP` (the address the edge uses to reach this
   node, see below) and `LOG_LEVEL`.

On its first start the agent exchanges the join token for a long-lived node
credential, stores it in its `agent-data` volume at
`/var/lib/launchway/agent/credentials.json` (mode `0600`); it creates the
`launchway-proxy` network on the node with the first deployment. The join token
is not needed after that;
`LAUNCHWAY_SERVER_URL` is needed on every start. The node shows as online once
the handshake completes, and queued deployments for it are sent right away.

The agent reports the node's LAN address each time it connects, taking the
first of:

1. `LAUNCHWAY_NODE_LAN_IP`;
2. a private IPv4 address the Docker daemon reports for its host (the node
   address, when the daemon is in swarm mode, except on Docker Desktop, whose
   daemon runs in a VM);
3. the first IPv4 address of the agent's network interfaces, skipping
   loopback and link-local addresses, Docker, CNI and VPN interfaces, and
   addresses inside the subnet of a Docker bridge network on the node. With
   host networking, as in the commands above, that is the machine's own
   address.

Inside a bridge network (the bundled agent on the proxy network) and in any
container on Docker Desktop, the agent only sees addresses that other
machines cannot reach. It then reports no LAN address and logs a warning that
asks for `LAUNCHWAY_NODE_LAN_IP`. Set it as well when the detected address is
the wrong one (`GET /api/v1/nodes` shows `lanIp`). Without a LAN address,
routes to apps on the node are left out of the edge configuration, and
`GET /api/v1/edge/config` says so; the edge node itself needs none.

Node credentials can be rotated (the agent must be online) and revoked in the
UI. To reconnect a node whose credential was revoked or lost, issue a new join
token, put it in `LAUNCHWAY_JOIN_TOKEN` and restart the agent: when the server
refuses the stored credential, the agent joins again with the token. Whoever
can read the agent's volume can act as that node, and the agent is
root-equivalent on its machine: protect both.

### Run checks on another node

Checks may run on a node other than the one the app runs on, for example a
fast machine on the LAN while the edge node keeps deploying. Add the machine
as a node (steps above), then:

1. Open the app's **Settings → Checks** and choose the node under **Run
   checks on** (default: *The app's node*), or send `PATCH /api/v1/apps/{id}`
   with `{"checks": {"nodeId": "node_…"}}`; `null` goes back to the app's
   node. Changing it cancels the app's queued runs on the old node; running
   ones finish there.
2. Optionally open the node's page and set **Checks at once** (1 to 16; empty
   uses the platform setting under *Settings → Platform → Checks*), or send
   `PATCH /api/v1/nodes/{id}` with `{"checkConcurrency": 6}`.

The check node needs Docker, the agent at the same version as the control
plane (an older agent without checks makes its runs `errored`), access to
GitHub for the checkout, and enough CPU and memory: every service of every
check gets the platform limits, so the node needs *checks at once x services x
limits* (*Resources on a 16 GB node* has the arithmetic). It needs nothing of
the app: checks get no app variables, secrets or volumes. Routed previews
and deployments still run on the app's node. The check node must stay awake and
online: a queued run whose node has been offline for 10 minutes ends `errored`
(`offline`), and it does not fall back to the app's node, so a Mac that sleeps
(or Docker Desktop pausing its VM) makes its queued runs error. A node that an
app names for its checks cannot be deleted while it does so. Once a node has
run a check it cannot be deleted at all (409): runs are kept as history and
reference their node, so revoke its credential and leave it idle instead.

### Trusted mounts (bind mounts and existing volumes)

The Compose policy refuses host bind mounts, `external: true` volumes and
custom volume names. To run a stack that needs them (for example one that
bind-mounts a backup folder and reuses an existing database volume):

1. As an admin, open the node and add its **Allowed bind-mount roots**, one
   absolute directory per line, or `PATCH /api/v1/nodes/{id}` with
   `{"allowedBindRoots": ["/srv/backups"]}`.
2. As an admin, open the app's **Settings → Mounts** and turn on **Trusted
   mounts**, or `PATCH /api/v1/apps/{id}` with `{"trustedMounts": true}`.
3. Deploy again. The deployment log lists each mount that trust allowed; a
   refused mount names the node's allowed roots.

Roots and bind sources are paths **as the Docker daemon sees them**, which is
not always the path on the machine:

- On Linux it is the host path, e.g. `/srv/backups`.
- On Windows with Docker Desktop (WSL 2), a Windows drive is mounted below
  `/run/desktop/mnt/host/<drive letter in lower case>/`: `D:\Backups\trail`
  is `/run/desktop/mnt/host/d/Backups/trail`. Use that form both as the root
  and in the Compose file. To check a path, list it from a container:

  ```powershell
  docker run --rm -v /run/desktop/mnt/host/d/Backups:/probe alpine ls /probe
  ```

To reuse an existing volume, declare it `external: true` with its real name
(`docker volume ls` lists the names), for example
`volumes: { pgdata: { external: true, name: trail_pgdata } }`.

Even trusted apps cannot mount the Docker socket, `/`, `/proc`, `/sys`,
`/dev`, `/etc`, `/var/run` or `/run` (except below a deeper allowed root such
as Docker Desktop's drive path), Docker's data directory, the agent workspace
or the platform's own volumes (the check builders' BuildKit state among
them), and cannot use `shared`/`slave` mount propagation. See
[ADR 0015](adr/0015-trusted-mounts-are-an-explicit-admin-decision.md).

## Automatic deployments

An app deploys by itself in three cases (Settings → Runtime, or `PATCH
/api/v1/apps/{id}`):

- **Releases** (`autoDeployReleases`): every published GitHub release. Drafts
  never deploy; prereleases only with `autoDeployPrereleases`.
- **Branch pushes** (`autoDeployBranch`, e.g. `"main"`): every push to that
  branch deploys the pushed commit. This needs a GitHub App connection whose
  App subscribes to **push** events (GitHub → the App's settings →
  Permissions & events → Subscribe to events → Push). Token connections only
  poll releases.
- **Release polling**: token connections check the latest release every 5
  minutes.

### Apps whose images CI builds

When the Compose file references an image that CI builds, for example
`image: ghcr.io/acme/trail:${LAUNCHWAY_REF}`, the release webhook and the
image build start at the same moment and the deployment can reach
`docker compose pull` before the image exists. Two things handle this:

1. **Publish the release after the image.** Let release-please (or your
   release tool) create the release as a **draft**, build and push the image
   in CI, and publish the draft as the last CI step. GitHub then sends the
   release webhook when the image exists. Launchway ignores drafts and deploys
   when the draft is published.

   In `release-please-config.json`:

   ```json
   { "draft": true, "force-tag-creation": true, "packages": { ".": {} } }
   ```

   `force-tag-creation` makes release-please create the tag for the draft, so
   CI can build `ghcr.io/acme/trail:<tag>` from it. Then, in the workflow:

   ```yaml
   on:
     push:
       branches: [main]
   permissions:
     contents: write
     packages: write
   jobs:
     release:
       runs-on: ubuntu-latest
       outputs:
         created: ${{ steps.rp.outputs.release_created }}
         tag: ${{ steps.rp.outputs.tag_name }}
       steps:
         - id: rp
           uses: googleapis/release-please-action@v4
     image:
       needs: release
       if: needs.release.outputs.created == 'true'
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v5
           with: { ref: "${{ needs.release.outputs.tag }}" }
         - uses: docker/login-action@v3
           with:
             registry: ghcr.io
             username: ${{ github.actor }}
             password: ${{ secrets.GITHUB_TOKEN }}
         - uses: docker/build-push-action@v6
           with:
             push: true
             tags: ghcr.io/${{ github.repository }}:${{ needs.release.outputs.tag }}
         # Last step: publishing the draft sends the webhook that deploys it.
         - run: gh release edit "$TAG" --draft=false --repo "$GITHUB_REPOSITORY"
           env:
             GH_TOKEN: ${{ github.token }}
             TAG: ${{ needs.release.outputs.tag }}
   ```

   A release published by `GITHUB_TOKEN` does trigger the GitHub App's
   webhook (only other workflows are not triggered by it).

2. **Retries as the safety net.** An automatic deployment (release, push or
   poll) that fails because the registry does not know the image
   (`manifest unknown`, `name unknown`, a registry 404) goes back to the queue
   and is retried after 1, 2, 4, 8, 15, 15 and 15 minutes. The Deployments
   tab shows "Waiting for image, retry n at …"; cancelling it there stops the
   retries. After 60 minutes of waiting it fails with the original error. When
   a newer deployment of the app starts meanwhile, the waiting one is
   cancelled. A deployment you start by hand fails at once and asks you to
   deploy again once the image exists. Access errors (`denied`,
   `unauthorized`) are never retried: log the node's Docker in to the registry
   (`docker login ghcr.io`) instead. See
   [ADR 0019](adr/0019-retry-automatic-deployments-until-the-image-exists.md).

For branch pushes, tag the image with the commit
(`ghcr.io/acme/trail:sha-${LAUNCHWAY_COMMIT_SHA_SHORT}` in Compose and
`sha-${GITHUB_SHA::7}` in CI); the retries cover the time the build takes.

## Disk use

Launchway builds the images of a deployment on its node and removes the images
of older deployments, so the images of an app take bounded room on each node. A
rollback rebuilds from source, and the engine's build cache makes that fast;
older images are not what a rollback needs. It removes only images that its own
agent recorded right after a build, for the app that built them, and only while
every name they carry, by tag or by digest, is one their build gave them ([ADR
0024](adr/0024-remove-only-recorded-images.md)). A digest reference in the
repository of one of those names counts as the build's own, so it does not keep
an image. Images that were pulled, committed or built by hand are never
removed, with one exception: an image built by hand or committed that carries
an app's id, the id of its pending deployment and a name that this deployment's
build gives is taken for the build's own image. An image that a container, in
any state, runs from or mounts stays, within the limits below.

**Limits of the checks.** The agent looks at the containers and at an image's
names before it removes the image, not while it does. Three narrow moments are
accepted:

- A container mounts an image through a name its build did not give, and that
  name has since moved to another image. The engine reports only the name, so
  the image can be removed although the container mounts it.
- A container starts to mount an image after the containers were read in that
  removal step. The image can still be removed.
- A name is given to an image between the last look at it and its removal. The
  agent does not see that name.

**What is spared.** The setting `imageKeepPerApp` (**Settings → Platform**,
default 2, from 1 to 10) is the kept number: how many of an app's newest
successful production deployments the cleanup spares on a node. Launchway never
removes their images. It keeps no stock of older images: the engine may remove
an older build by itself (see *Image stores*). Previews are not counted. Before
a build, the cleanup spares that number of earlier deployments, because the new
one has yet to succeed; removing the older images first makes room for the new
build.

**Image stores.** On the classic image store an older build stays on disk as an
unnamed image until Launchway removes it. On the containerd image store the
engine may remove an older build by itself as soon as a newer build takes its
name, even while a container still runs from it; Launchway then finds it gone.
Images named per deployment (for example with `${LAUNCHWAY_DEPLOYMENT_ID}` in
the tag) stay on both stores until Launchway removes them. Launchway asks the
engine about each image by its own id, so both stores lead to the same record.

When two services of an app build under the same image name, only one of the
two builds keeps it. On the classic image store the other stays on disk as an
unnamed image that this cleanup never removes. To remove it, use the engine's
own cleanup of unnamed images, `docker image prune`; it removes every unnamed
image on the node that no container uses, not only Launchway's. On the
containerd image store the engine drops that build itself. Giving each service
its own image name avoids this.

An app that sets `COMPOSE_COMPATIBILITY` gets default image names with `_`,
which the agent does not recognise: the images of its services without an
`image` name of their own stay, with a warning.

**When removal runs.**

- Before a build, the images of deployments outside the kept number are
  removed first. The line for this step is written only when it had work.
- After a successful production deployment, the images of older deployments
  outside the kept number are removed. This runs after the result is reported,
  but it holds the app's queue: the next deployment of the app waits for it,
  for at most 45 s.
- Never after a failed or cancelled deployment.
- A preview's images are removed when the preview closes, after its containers
  are down.
- Deleting an app does not remove its images for now; they stay on the node
  until you remove them.

Each removal step before or after a deployment removes at most 25 images and runs for
at most 45 s. The removal when a preview closes removes at most 100 images and
runs for at most 30 s.

**What the log says.** After a successful deployment the log gets one info line,
for example
`image cleanup: recorded 2 images of this deployment; removed 3 of older
deployments (1 in use, 0 gone, 1 still tagged, 0 unknown); spared: the newest 2
deployments`. The line before a build leaves out the recorded part, because
nothing is recorded yet. The words mean:

- *in use*: a container, in any state, runs from this image or mounts it (a
  mount of type `image`, by the image's id or by a name its build gave it). It
  stays and is checked again next time.
- *gone*: the engine no longer has the image: it was removed outside Launchway,
  or the engine removed it when a newer build took its name. Launchway decides
  this only when the engine answered and an inspect of that very image did not
  return it. It leaves the record quietly.
- *still tagged*: the image carries a name its own build did not give it, by
  tag or by digest, or names in more than one repository (for example extra
  build tags). Launchway leaves it in place and writes a warning line; once the
  other names are gone, a later cleanup removes it. A digest reference in the
  repository of a name the build gave does not count as another name.
- *unknown*: Launchway could not confirm the image's state. It stays, and a
  warning line is written. This also covers images Launchway leaves because it
  could not read the containers.

Each removal step writes at most one warning line in addition to the agent's
logger output. Recording can write one as well: a named image that carries the
deployment's labels but none of the names its build gives, such as one
committed from its container under another name, is not recorded and stays.

**Before this version.** Nothing that exists before the upgrade is removed: the
record starts empty. Images from earlier deployments stay until you remove them
yourself, once, after checking what is in use.

**Build cache.** The build cache is not part of this. The engine's own build
garbage collection (the daemon's `builder.gc` configuration) bounds it.

## Upgrade

In the install directory:

```sh
docker compose pull
docker compose up -d --wait
```

Running the installer again does the same and also refreshes `compose.yaml`
and the `Caddyfile`. With `LAUNCHWAY_VERSION=latest`, this moves to the newest
release. If `.env` pins a version, change `LAUNCHWAY_VERSION` first. Release
images are also tagged with their minor version (for example `0.1`), which
receives patch releases only. Every release is a GPG-signed tag `vX.Y.Z` with
a GitHub release that carries its changelog; its images are built from that
tag and signed with cosign ([SECURITY.md](../SECURITY.md) shows how to verify
them).

The API applies database migrations when it starts. Migrations only move
forward, so take a [backup](#backup) before upgrading: going back to an older
version means restoring that backup. Avoid upgrading while a deployment runs:
deployments in progress when the API restarts are marked failed ("node went
offline") and need to be started again.

Upgrade the agents on other nodes as well, keeping their `LAUNCHWAY_VERSION`
equal to the control plane's:

```sh
docker compose -f compose.agent.yaml pull
docker compose -f compose.agent.yaml up -d
```

The control plane refuses agents that speak an incompatible protocol version;
the UI shows those nodes with an error until they are upgraded.

### Upgrading to the version with image cleanup

- **Order.** Upgrade the server first; its own agent follows within seconds.
  Upgrade the agents on other nodes by hand, as above. In between nothing is
  removed: an agent without the server's part only records.
- **First removal.** The record starts empty at the upgrade. With the default
  kept number of 2, the first cleanup with work comes with the third successful
  deployment after the upgrade. On the containerd image store its line may count
  the older images as gone, because the engine removed them already.
- **Going back.** Migration 0013 (the kept number) has no down path: restore
  the backup taken before the upgrade. An older agent ignores the record and
  the labels, and a later upgrade reads stale entries as gone.

### Upgrading to the version with checks on a chosen node

- **Checks on a chosen node.** Nothing changes until an app names a node under
  **Settings → Checks → Run checks on** ([ADR 0022](adr/0022-checks-on-a-chosen-node.md)).
  Migration 0009 adds the nullable `nodes.check_concurrency`; nodes keep using
  the platform setting. Upgrade the agent of a check node together with the
  control plane.
- **Going back.** Migration 0009 has no down path: restore the backup taken
  before the upgrade.

### Upgrading to 0.7.0

- **Checks at once.** Nodes keep running one check at a time until an admin
  raises `checkConcurrency` (**Settings → Platform → Checks → At once per
  node**); size WSL first (*Resources on a 16 GB node*). Upgrade the agent
  of a node before raising it: an older agent runs the checks it gets one
  after the other.
- **Check images.** Images built for checks are now tagged per run and
  removed with it. The agent removes the per-app images earlier versions
  kept (`launchway-check/<slug>-<service>`) when it starts.
- **Going back.** Migration 0008 has no down path: restore the backup taken
  before the upgrade. An older API started on this schema loses the unique
  index that kept one check running per node, which is harmless while its
  agent serialises the runs, as agents before 0.7.0 do.

### Upgrading to 0.6.0

- **Closed pull requests** cancel their queued checks, and **same-tree
  copies** reuse verdicts of the last seven days for pushes and pull
  requests (*What a check runs with*). Runs from before the upgrade have no
  tree, so they are never reused.
- **Schedules** are off until an app sets one; scheduled runs report as
  `launchway/<name>/schedule`, so branch protection keeps requiring the
  contexts it requires now.
- Nothing changes for GitHub Apps: the tree of a commit is read with the
  *Contents* permission that clones use already, and the open pull requests
  of a commit with *Pull requests: Read*, which Launchway's GitHub App has
  for previews.

### Upgrading to 0.5.0

- **Builds of checks** move to the check builder (*What a check runs with*):
  the first check build after the upgrade pulls `moby/buildkit` and starts
  with an empty cache. The engine's build cache no longer grows with checks;
  what earlier checks left there stays until `docker builder prune`.
- **Queue bounds.** At most 30 queued checks per app and 100 per node
  (**Settings → Platform → Checks**); checks of a push beyond that end at once
  with *error*, reason `queue-full`.
- **Deployments** fail with reason `policy` if a build forwards an SSH agent
  (`build.ssh: [default]`, or an id without a key file): nodes have none, so
  such builds failed anyway, later and less clearly.

### Upgrading to the version with checks

- **Order.** Checks keep the agent protocol at version 1, so the API and the
  agents work together in either order. Upgrade the agents of the nodes that
  run checks together with the API, or before turning checks on: check runs
  for a node whose agent is still older end at once with *error*, reason
  `unsupported`, because such an agent ignores them.
- **GitHub permission.** Reporting checks needs *Commit statuses: Read and
  write* (`statuses: write`) on the GitHub App or token; see *Checks*. Nothing
  changes for apps without checks.
- **Retention.** Check log lines are deleted after 30 days; the runs stay
  listed.

### Changes to deployments

The agent of this version parses Compose files before Compose loads them
(*Checks*, ADR 0020), for deployments and previews as well. A deployment that
worked with an earlier agent fails with reason `policy` if its Compose files:

- name an `extends.file`, `env_file` or `label_file` by an absolute path,
  even one inside the checkout, or use `$` variables in those paths or in
  `include`;
- `include` a file, `env_file` or `project_directory` outside the repository,
  or include a remote (Git, OCI or HTTPS) file;
- use YAML tags other than `!reset`, `!override` and the standard ones, keys
  that are not plain scalars, duplicate keys, or exceed 4 MiB per file;
- run privileged `post_start` or `pre_stop` hooks;
- use an image in the `launchway-check/` namespace, which belongs to checks.

Compose's error output in deployment logs now masks quoted text, and the node
credential and the join token are redacted. Use relative paths inside the
repository instead, and move anything else out of the Compose files.

## Backup

Back up three things.

1. **The database.** From the install directory:

   ```sh
   docker compose exec -T db pg_dump -U launchway -Fc launchway > launchway.dump
   ```

2. **The `.env` file.** It holds `LAUNCHWAY_SECRET_KEY`. Without that key, the
   encrypted values in the database (environment variables, DNS provider
   credentials, GitHub tokens and App credentials) cannot be recovered, even
   from a complete dump. Store the file separately from the dump and treat it
   as a secret.

3. **The `caddy-data` volume**, which holds the certificates and the ACME
   account (mounted at `/data` in the `caddy` container):

   ```sh
   docker compose exec -T caddy tar -czf - -C /data . > caddy-data.tar.gz
   ```

   Without it, Caddy requests new certificates, which can run into Let's
   Encrypt rate limits when you serve many domains.

A daily database dump kept for a few weeks, plus a copy of `.env` taken once,
covers most setups. Launchway v0.1 does not back up the volumes of deployed
apps; use your own tooling for app data. Scheduled, encrypted volume backups
are planned (see [roadmap.md](roadmap.md)).

## Restore

On the target machine:

1. Install the same Launchway version that made the backup (`--version`). The
   fresh installation generates its own secrets; that is expected.
2. Stop the services that use the database:

   ```sh
   docker compose stop launchway launchway-agent
   ```

3. Restore the dump into the new database:

   ```sh
   docker compose exec -T db pg_restore -U launchway -d launchway --clean --if-exists --no-owner < launchway.dump
   ```

4. Replace `LAUNCHWAY_SECRET_KEY` in the new `.env` with the backed-up value.
   Keep the new `POSTGRES_PASSWORD`: it belongs to the new database volume.
5. Optionally restore the certificates:

   ```sh
   docker compose exec -T caddy tar -xzf - -C /data < caddy-data.tar.gz
   ```

6. Start everything with `docker compose up -d --wait`, check
   `/api/health/ready` and sign in with your existing account.

After the restore, users, API tokens, apps, encrypted secrets and settings are
back. The bundled agent rejoins as the restored `local` node with the new
installation's `LAUNCHWAY_LOCAL_JOIN_TOKEN` (the API registers it at start and
the agent falls back to it when its stored credential is refused). Agents on
other nodes keep working with their stored credentials as soon as their
`LAUNCHWAY_SERVER_URL` reaches the new machine, for example once the platform
domain points at it.

## Logs

Platform logs, from the install directory:

```sh
docker compose logs -f launchway    # or launchway-agent, caddy, db
```

The level is set with `LOG_LEVEL`. Container logs are rotated by Docker
(five files of 10 MB per container).

Deployment, check and app logs are shown in the UI and are available from the
API as Server-Sent Events:

- `GET /api/v1/deployments/{id}/logs?follow=true`
- `GET /api/v1/checks/{id}/logs?follow=true` (kept 30 days)
- `GET /api/v1/apps/{id}/logs?service=<service>&tail=200&follow=true`

On a node, the containers of an app belong to the Compose project
`launchway-<app-slug>` and carry the labels `launchway.app`, `launchway.deployment`
and `launchway.service`:

```sh
docker ps --filter label=com.docker.compose.project=launchway-<app-slug>
docker logs -f <container>
```

## Health checks

```sh
curl -fsS http://localhost:3000/api/health/live    # the process is up
curl -fsS http://localhost:3000/api/health/ready   # the database is reachable
docker compose ps                                  # container health
```

## Troubleshooting

- **A node is offline.** A node is marked offline after 45 seconds without a
  heartbeat. Check the agent's logs on that node and whether it can reach
  `LAUNCHWAY_SERVER_URL`. Deployments for an offline node wait in `queued`
  until the node has been gone for 10 minutes, then fail. Deployments in
  progress fail when the node does not reconnect within 45 seconds.
- **The API logs `agent socket refused: invalid token`.** An agent presents a
  join token or credential the server does not know (expired token, revoked
  credential, restored or reset database). Issue a new join token for that
  node, set it as `LAUNCHWAY_JOIN_TOKEN` and restart the agent.
- **A script gets `403 Cross-site request rejected`.** Changes made with the
  session cookie must carry the platform `Origin` (browsers send it). Use an
  API token (`Authorization: Bearer lwy_…`) for scripts.
- **`429 rate-limited`.** Setup, sign-in, passkey, invitation and token
  endpoints are rate-limited per client address; wait for `Retry-After`.
- **A new route answers 502.** Routed services join the edge network when they
  are deployed: redeploy the app after adding its first route. The same
  applies to proxy network services and to the forward-auth app service.
- **Protected routes are not served.** `GET /api/v1/edge/config` says why in
  the Caddyfile comments. `forward auth: unavailable` means the gate app is
  gone or does not run on the edge node.
- **A domain gets no certificate.** Routes are only rendered once their
  domain passes the DNS check, unless it is forced; `active` means the edge
  serves the domain. Certificate errors show in `docker compose logs caddy`
  (look for `tls.obtain`). Check that ports 80 and 443 reach the edge node,
  that the ACME e-mail is a real address, and that the zone's CAA records (if
  any) allow `letsencrypt.org`.
- **A domain is `misconfigured`.** The message names the record that was
  expected (`A <public IPv4>` or `CNAME <anchor>`) and what was found. Fix
  the record, then press Verify (`POST /api/v1/domains/{id}/verify`); domains
  are also re-checked every two minutes.
- **A deployment is rejected by the policy.** The deployment log shows the
  reason. Replace host bind mounts with named volumes or with `configs:` that
  use inline `content`, and remove `privileged`, `network_mode: host`,
  `pid: host` and references to the `launchway-proxy` network.
- **A deployment says "Waiting for image".** The registry did not have the
  image yet; see [Automatic deployments](#automatic-deployments). If CI is
  done, check that the tag in the Compose file matches the one CI pushed.
- **The edge serves something unexpected.** `GET /api/v1/edge/config` returns
  the Caddyfile the API rendered, whether Caddy holds it (`inSync`) and the
  last load error; `POST /api/v1/edge/reload` loads it again.
- **The installer stops with "holds an existing Launchway database".** The
  database volume exists but `.env` is missing its secrets. Restore `.env`
  from your backup, or remove the old containers and the volume to start over.

## Uninstall

1. Delete your apps in the UI first, so their Compose projects are removed from
   the nodes. Choose to delete their data if you also want their volumes gone.
2. In the install directory, `docker compose down` removes the platform
   containers and keeps the volumes; `docker compose down --volumes` also
   deletes the database, the certificates and the agent's data.
3. Remove the network with `docker network rm launchway-proxy`.
4. On other nodes, run `docker compose -f compose.agent.yaml down --volumes`.
