# Launchway — architecture

Launchway is a self-hosted deployment platform: link a GitHub repository, pick a
release, and Launchway builds it, runs it on one of your machines, gives it a
domain with TLS, and keeps DNS pointed at your home connection. Everything is
reachable through a REST API; the web UI is only a client of that API.

This document is the design contract of the code base. It describes the
first release (v0.1). Later ideas are listed at the end so that today's
decisions do not block them. The project is licensed under Apache-2.0
([LICENSE](../LICENSE)).

> Naming: the project, packages, labels and environment variables all use the
> name **Launchway** (`launchway`, `LAUNCHWAY_*`, `@launchway/*`). Never describe the
> project by comparing it to a commercial hosting product.

## 1. Principles

1. **One source of truth: the API.** The UI, the CLI (later) and the node agent
   all speak to the same HTTP API. Nothing is possible in the UI that is not
   possible with `curl`. First-run setup included.
2. **Apps come from GitHub.** Every deployable thing is a GitHub repository.
   A deployment is a specific release (tag) of that repository. Third-party
   software (a mail server, a media tool) is deployed the same way: a small
   repository with a Compose file that pulls the upstream images.
3. **Compose is the runtime contract.** An app repository carries a Compose
   file (or just a `Dockerfile`, for which Launchway synthesizes a one-service
   Compose file). Launchway adds routing, networks, environment and lifecycle;
   it does not invent a new app manifest.
4. **Multi-node from day one, one node today.** The control plane manages
   *nodes*; each node runs an *agent* that owns Docker on that machine. The
   first installation runs the control plane and an agent on the same machine.
5. **Generic where providers differ.** DNS providers are plugins behind one
   interface (Cloudflare first). Git hosting is GitHub only for now, but sits
   behind a thin interface as well.
6. **Own your data.** PostgreSQL for state, encrypted secrets, no external
   services besides GitHub, the DNS provider and Let's Encrypt.
7. **Boring, well-trodden tech.** TypeScript end to end, Docker Compose, Caddy,
   PostgreSQL.

## 2. Domain model

| Entity | Purpose |
|---|---|
| **User** | A person with a login. Roles: `owner`, `admin`, `member`, `viewer`. |
| **Session** | Server-side session (cookie) for the UI. |
| **Passkey** | WebAuthn credential of a user. |
| **ApiToken** | Bearer token for scripts/CI; hashed at rest, shown once. |
| **Invitation** | Single-use invite link with a role. |
| **GitHubConnection** | How Launchway talks to GitHub: a GitHub App (preferred) or a fine-grained personal access token. |
| **App** | A deployable unit linked to one repository + Compose/Dockerfile location + target node. Has a URL-safe `slug` and optional `proxyServices` (attached to the proxy network without a route), `previews` settings (enabled, bot and label filters, host template, env overrides, Compose files) and `checks` settings (enabled, Compose files, branch and bot filters, the node that runs them, the checks to run). |
| **EnvVar** | Per-app environment variable; `secret` ones are encrypted and never returned in clear text. |
| **Deployment** | One attempt to run a specific `ref` (tag, branch, or commit) of an app in one environment (`production` or a preview's `preview/pr-<n>`). Has a state machine and logs. |
| **Preview** | The running copy of an app for one pull request: branch, head commit, host name, the domain and route it created, status (section 4). |
| **CheckRun** | One run of one configured check of an app for one commit: the command as configured, trigger (`push`, `pull_request`, `manual`), status, reason, exit code, logs and the commit status posted to GitHub (section 4). |
| **AutomationRun** | The record of one automated subject of an app (a Dependabot pull request, later a release train): the last snapshot, the actions decided in order with their idempotency keys and results, and a state (section 8, [ADR 0023](adr/0023-automation.md)). |
| **Node** | A machine running the agent. Reports Docker info, LAN IP, architecture, health. One node is the `edge` (runs Caddy). |
| **DnsProviderAccount** | Credentials for one DNS provider (kind + encrypted credentials). |
| **DnsZone** | A zone discovered from a provider account (e.g. `example.com`). |
| **Domain** | A fully-qualified name Launchway serves (`trail.example.com`). Optionally bound to a zone so Launchway manages its record. |
| **Route** | What a domain serves: an app service port, an external host:port, or a redirect. Options: `protected` (forward auth), `compress`, `hsts`, and admin-only `extraDirectives` (verbatim Caddyfile). |
| **Setting** | Platform settings: public URL, ACME e-mail, anchor hostname + dynamic DNS, forward-auth gate (external URL or app service), edge node, preview base domain and limits, the ntfy topic URL and access token for notifications (both write-only; the token is encrypted; set from a passkey session only; [ADR 0023](adr/0023-automation.md)). |
| **AuditEvent** | Who changed what, when, from where. Written for every mutation. |

IDs are prefixed type IDs (`typeid-js`, UUIDv7 underneath): `user_…`, `sess_…`,
`pk_…`, `tok_…`, `inv_…`, `gh_…`, `app_…`, `env_…`, `dep_…`, `node_…`, `prov_…`,
`zone_…`, `dom_…`, `rt_…`, `aud_…`, `prv_…`, `chk_…`, `run_…`.

### Deployment state machine

```
queued ──▶ cloning ──▶ building ──▶ starting ──▶ running ──▶ superseded
   │           │           │            │           └──────▶ stopped
   └───────────┴───────────┴────────────┴──────────────────▶ failed
   (any non-terminal state) ───────────────────────────────▶ cancelled
```

*Image retry (ADR 0019): an automatic deployment that fails in `building`
because its image does not exist yet returns to `queued` with `retryCount`
and `nextAttemptAt` (backoff 1, 2, 4, 8, 15, 15, 15 minutes, 60 minutes in
total). Manual deployments fail at once. A newer deployment cancels older ones
of the same environment that are still waiting for their image.*

`App.activeDeploymentId` points at the `running` production deployment. A
newer deployment reaching `running` marks the previous one of the same
environment `superseded` (production and every preview are separate
environments). A rollback is
simply a new deployment of an older ref (the build cache makes it fast; older
images are not needed; see [Disk use](operations.md#disk-use)).

## 3. System architecture

```
                 internet
                    │  80/443 (router forward)        GitHub (webhooks, API, git)
                    ▼                                        ▲
 ┌──────────────────────────────── edge node ────────────────┼──────────────────┐
 │  Caddy (edge)  ◀── Caddyfile via admin API ──  API (control plane)  ─▶ PostgreSQL│
 │     │ launchway-proxy network                      ▲  ws                      │
 │     ├──▶ app containers (same node)                │                          │
 │     └──▶ <lan-ip>:<port> of apps on other nodes    │                          │
 │  Agent (node 1) ── docker socket ── Docker ────────┘                          │
 └───────────────────────────────────────────────────────────────────────────────┘
 ┌──────── node 2 ────────┐   agents connect *outbound* over WebSocket, so
 │ Agent ── Docker        │   nodes behind NAT or on other networks work.
 └────────────────────────┘
```

Components and where they run:

| Component | Package | Runs as | Notes |
|---|---|---|---|
| Control plane API | `apps/api` | container `launchway` | Hono on Node 24. Serves the built UI as static files at `/`, the API at `/api/v1`, OpenAPI at `/api/openapi.json`, docs at `/api/docs`. |
| Web UI | `apps/web` | built into the `launchway` image | React SPA. Same origin as the API — no CORS. |
| Node agent | `apps/agent` | container `launchway-agent` on every node | Mounts the Docker socket and a workspace volume. Clones, builds, runs Compose projects, streams logs. |
| Edge proxy | `caddy:2-alpine` | container on the edge node | Config pushed by the API through the admin API (`POST /load`, `text/caddyfile`). Persists its last config and resumes on restart. |
| Database | `postgres:18-alpine` | container on the control-plane node | Drizzle ORM; migrations run at API start. |

Docker networks: the installer creates the external network `launchway-proxy`
(default subnet `10.210.0.0/24`, Caddy fixed at `10.210.0.2`). Every routed app
service is attached to it under the alias `<app-slug>-<service>`. Compose
project names are `launchway-<app-slug>`. Containers carry labels
`launchway.app`, `launchway.deployment`, `launchway.service`.

The control plane itself (`deploy/compose.yaml`: `launchway`, `launchway-agent`,
`caddy`, `db`) is installed by `deploy/install.sh` (Linux/macOS) or
`deploy/install.ps1` (Windows with Docker Desktop). Upgrades pull newer images
of the same compose file. The API listens on `0.0.0.0:3000` inside the
network and is published on the host (default `3000`) so the first setup
works before any domain exists.

## 4. Deployment model

### Source

An app points at `owner/repo` through a GitHubConnection and declares:

- `composeFiles`: list of paths relative to the repository root
  (default `["compose.yaml"]`; Compose merges them in order), **or**
- `dockerfile` + `context` when there is no Compose file. Launchway then
  synthesizes `services: { app: { build: {context, dockerfile} } }`.
- `nodeId`: the node that runs it (v0.1 placement = explicit choice).

Deployable refs: GitHub **releases** (tags) first-class — list, pick, deploy.
Branch heads and raw commits are accepted too (`ref` is a string; the API
resolves it to a commit SHA at deployment creation). Optional per app:
`autoDeployReleases: true` deploys every published release (drafts never;
prereleases only with `autoDeployPrereleases`), and `autoDeployBranch`
deploys every push to that branch (the pushed commit; ref = the branch).
Automatic deployments retry while their image does not exist yet
([ADR 0019](adr/0019-retry-automatic-deployments-until-the-image-exists.md)).

### What the agent does for one deployment

At the start, before the checkout, the agent removes recorded images outside the
kept number ([Disk use](operations.md#disk-use)).

1. `git clone --depth 1 --branch <ref>` (or fetch a SHA) into
   `/var/lib/launchway/apps/<appId>/<deploymentId>`. Credentials are passed with
   `-c http.extraHeader="Authorization: basic <token>"`, never written to disk.
   *(v0.1 passes the same setting through the `GIT_CONFIG_*` environment of
   the `git` process, which keeps it out of the process list.)*
2. Policy check with `docker compose config` on the merged files. Rejected:
   host bind mounts (named volumes and `configs:` with inline `content` are
   fine), `privileged`, `network_mode: host`, `pid: host`, capabilities beyond
   `cap_add` of a small allow-list. Published `ports:` are allowed (a mail
   server needs 25/465/993) and reported back so the UI can show them.
   *(v0.1's policy refuses more, for example devices and device cgroup rules,
   namespaces and networks outside the project, host-path volume drivers and
   files outside the checkout; see `apps/agent/src/runtime/compose-policy.ts`.
   Reserved service names are only refused for routed services.)*
   *Escape hatch: an admin can mark an app `trustedMounts`; it may then
   bind-mount paths below its node's `allowedBindRoots` and use external
   volumes and custom volume names. The Docker socket, `/`, system paths, the
   agent workspace, mount propagation and the platform's volumes stay refused
   ([ADR 0015](adr/0015-trusted-mounts-are-an-explicit-admin-decision.md)).*
3. Write `.env` (mode 0600) from the app's environment variables plus the
   platform variables (below) and the override file `compose.launchway.yaml`:
   attaches the services in the payload's `attach` list (routed services,
   `App.proxyServices` and the forward-auth target service) to
   `launchway-proxy` with their aliases, adds the labels, and — when the app is
   not on the edge node — publishes each routed service port on the node's
   LAN IP so the edge can reach it. Attach-only services publish nothing. *(While no edge node is set, every app
   counts as on the edge. Routes are applied here, so a route added to a
   running app takes effect with its next deployment;
   [ADR 0011](adr/0011-domain-activation-and-edge-rules.md).)*
4. `docker compose -p launchway-<slug> --project-directory <dir> -f … build --pull`
   then `pull`, then `up -d --wait --remove-orphans`. Every line of output is
   streamed as a log line. Right after the build the agent records the images
   it produced for this deployment ([Disk use](operations.md#disk-use)).
5. Report the result: per service the container ID, state, health and
   published ports. The control plane marks the deployment `running`,
   supersedes the previous one, regenerates the edge config, and prunes old
   checkout directories (keeps the last two).
6. After a successful deployment the agent removes the recorded images of
   older deployments outside the kept number
   ([ADR 0024](adr/0024-remove-only-recorded-images.md)). It sends no result,
   and nothing it does changes the deployment's outcome.

Rollback = redeploy an older ref. Stop/remove an app = `compose down`
(`--volumes` only on explicit "delete data").

### Platform environment variables

Every deployment's environment contains, next to the app's own variables:

| Variable | Value |
|---|---|
| `LAUNCHWAY_APP` | App slug |
| `LAUNCHWAY_APP_ID` | App ID (`app_…`) |
| `LAUNCHWAY_DEPLOYMENT_ID` | Deployment ID (`dep_…`) |
| `LAUNCHWAY_REF` | The deployed ref as requested (tag, branch or SHA) |
| `LAUNCHWAY_COMMIT_SHA` | Resolved commit (40 hex characters) |
| `LAUNCHWAY_COMMIT_SHA_SHORT` | Its first 7 characters |
| `LAUNCHWAY_NODE` | Name of the node that runs the deployment |
| `LAUNCHWAY_ENVIRONMENT` | `production` or `preview` |
| `LAUNCHWAY_PREVIEW_NUMBER` | Pull request number of a preview; empty in production |
| `LAUNCHWAY_PUBLIC_URL` | `https://<host>` of the first route (of the preview's own route); empty without a route |

They are written to `.env`, so Compose files can interpolate them
(`${LAUNCHWAY_COMMIT_SHA}`) and services that load `.env` through `env_file`
receive them (synthesized Dockerfile apps do). User variables may not start
with `LAUNCHWAY_`; the API rejects such keys, and stored rows from before that
rule are left out of the payload
([ADR 0016](adr/0016-proxy-attachment-forward-auth-target-and-extra-directives.md)).

### Proxy network without a route

`App.proxyServices` (admin only) lists services that join `launchway-proxy`
as `<slug>-<service>` without a public route, e.g. an oauth2-proxy that only
the edge's `forward_auth` calls. The service of the forward-auth target
(section 5) is attached the same way. Aliases are unique across apps, whether
they come from a route, `proxyServices` or the forward-auth target. Like
routes, attachments take effect with the app's next deployment.

### Pull request previews

An app with `previews.enabled` gets a running copy for every pull request
whose head is a branch of its repository (fork pull requests are ignored)
([ADR 0018](adr/0018-pull-request-previews.md)):

- **Lifecycle.** The GitHub `pull_request` webhook drives it: `opened`,
  `reopened` and `synchronize` upsert the `Preview` (one per app and pull
  request number), ensure its domain and route and queue a deployment of the
  head commit (trigger `preview`, `ref` = the commit); queued preview
  deployments that no node has yet are cancelled by a newer push. An event
  for the head that an open preview already deploys changes nothing. `closed`
  (merged or not) removes the route, the domain with its DNS record and the
  Compose project with its volumes, and keeps the row as `closed` for seven
  days; then it is purged with its deployments. The API offers the same by
  hand: `POST /apps/{id}/previews` `{prNumber}` (reads the pull request
  through the `GitProvider`), `GET /apps/{id}/previews`, `GET /previews`,
  `GET /previews/{id}`, `POST /previews/{id}/redeploy`, `DELETE
  /previews/{id}`. At most `Setting.previewMaxPerApp` (10) previews per app
  and `previewMaxTotal` (20) in total are open.
- **Filters** (per app, webhook only). `previews.skipBots` (default on)
  ignores pull requests whose author is a bot (`user.type = Bot` or a login
  ending in `[bot]`, such as Dependabot), whose CI often builds no image.
  `previews.requireLabel` (default `null`) ignores pull requests without that
  label (case-insensitive, like GitHub); `labeled` with it opens the preview
  of an open pull request, `unlabeled` closes it like `closed`. Each app that
  ignores a pull request logs one info line with the reason. `closed` always
  closes, and `POST /apps/{id}/previews` applies no filters (an explicit
  request), so pushes the filters skip do not update a preview opened by
  hand. Turning a filter on leaves open previews alone.
- **Status** (`pending → deploying → running`, `failed`, `closing →
  closed`) follows the preview's deployments; a worker re-derives it, retries
  removals that waited for a node or the DNS provider, and purges old rows.
- **Runtime.** A preview deployment is an ordinary deployment with
  `previewId` and `environmentName = preview/pr-<n>`; it shares the app's
  dispatch lane. The agent gets the slug `<slug>-pr-<n>` (Compose project
  `launchway-<slug>-pr-<n>`, aliases `<slug>-pr-<n>-<service>`) and the app
  id `app_<suffix of the preview id>`, which keeps its checkouts and volumes
  apart from production. Previews never get trusted mounts; `previews.
  composeFiles` can name other Compose files for them.
- **Environment.** The app's variables (secrets included), then
  `previews.envOverrides` with `{{previewUrl}}`, `{{previewHost}}`,
  `{{prNumber}}`, `{{branch}}` and `{{sha}}` filled in, then the platform
  variables.
- **Host name.** `previews.hostTemplate` (default
  `{slug}-pr-{number}.{base}`, must end with `.{base}`) with
  `{base} = Setting.previewBaseDomain`, which must lie in a zone of a
  provider Launchway can write to. The domain is managed (`CNAME <anchor>`)
  and forced through the DNS preflight; its route copies the service, port
  and options of the app's first route (no extra directives).

### Checks

An app's checks are its test commands, run in job containers on its node, or the node its checks name ([ADR 0022](adr/0022-checks-on-a-chosen-node.md)), for
every push and every pull request from a branch of its repository, and
reported to GitHub as commit statuses that branch protection can require
([ADR 0020](adr/0020-checks-run-app-test-commands-on-the-node.md)):

- **Settings.** `App.checks`: `enabled`, `composeFiles` (default
  `.devcontainer/compose.yaml`, the app's development container), `branches`
  (exact names; pushes to them and pull requests into them run the checks;
  `null` = every branch), `skipBots`, `schedule` (cron in UTC, at most hourly,
  or null), `nodeId` (the node that runs the checks, null = the app's node;
  [ADR 0022](adr/0022-checks-on-a-chosen-node.md)) and up to ten `items`
  `{ name, command, service (default dev), composeFile?, timeoutMinutes
  (1-120, default 30) }`.
  Members change them with `PATCH /apps/{id}`; the limits every service of a
  check gets are platform settings (`checkMemoryMb`, `checkCpus`,
  `checkPidsLimit`; defaults 2048, 2, 4096), and so are the checks a node
  runs at once (`checkConcurrency`, 1-8, default 1; a node may override it
  with `nodes.check_concurrency`, 1-16, set by `PATCH /nodes/{id}`) and the
  bounds of the queue (`checkMaxQueuedPerApp` 30, `checkMaxQueuedPerNode` 100, each
  10-1000).
- **Triggers.** `push` to a branch (no tags, no deletions) and
  `pull_request` `opened` / `reopened` / `synchronize` from the same
  repository queue one run per item for the head commit; fork pull requests
  never run. Runs are deduplicated per app, commit and name (runs that never
  ran do not count: `superseded`, `queue-full`, `closed`, and `offline`
  before a node took them; a push of another branch deduplicated into a run
  is its `alsoRef`), a newer push of a branch cancels the queued runs of the
  other commits of that branch, and runs beyond the queue bounds end at once
  as `errored` (`queue-full`). `pull_request` `closed` cancels the queued
  runs the pull request started (`closed`; never push runs, the default
  branch's, or runs another open pull request with the same head needs), and
  a deleted branch its queued runs of the commit it pointed at. A push or
  pull request run whose commit has the tree (`treeSha`, from the push event
  or `GET /repos/{owner}/{repo}/git/commits/{sha}`) of a run of the same app
  and check snapshot that exited within seven days ends as its copy
  (`same-tree`, `copiedFrom`), when queued, when that run ends or when the
  dispatcher takes it. The schedule pass (every minute) queues the default
  branch's head once per slot (`schedule`, `apps.checks_last_slot`; reported
  as `launchway/<name>/schedule`; a full queue or failing GitHub lookups
  leave `apps.checks_schedule_note` instead of runs).
  `POST /apps/{id}/checks` `{ ref, names? }` runs them by hand (the only
  webhook-free trigger besides the schedule for token connections); `POST
  /checks/{id}/rerun` and `POST /checks/{id}/cancel` act on one run. Queued
  runs carry their place in the node's queue (`queuedBehind`: the runs of the
  node that have to end before they start).
- **Check node.** A run takes `checkNodeOf(app)` = `App.checks.nodeId ??
  App.nodeId` as its node when it is queued (the row lock and the queue cap
  per node count that node) and keeps it; dispatch, `queuedBehind`,
  same-tree copies, supersede and cancel work per `check_runs.node_id`.
  The agent of that node must run checks, or its runs end `errored`
  (`unsupported`). Deployments and previews always use `App.nodeId`. Writing
  `checks.nodeId` needs an existing node; changing the check node cancels
  the app's queued runs on the old one; a node that apps name cannot be
  deleted.
- **Lifecycle.** `queued → running → succeeded | failed | errored`, or
  `cancelled`. A node runs up to its `check_concurrency` (else the platform's
  `checkConcurrency`) checks at once, oldest first across its apps: the dispatcher's claim counts the node's running
  runs under a transaction-level advisory lock of the node
  ([ADR 0021](adr/0021-concurrent-checks-per-node.md)). `failed` means the command exited
  non-zero or timed out; `errored` that there is no verdict on the code
  (policy, build, Docker, an offline node, an agent without checks). Logs are
  kept 30 days, runs for good.
- **Runtime.** The agent fetches the commit into
  `/var/lib/launchway/checks/<appId>/<runId>`, reads the Compose files with a
  preflight and the policy in checks mode, writes one resolved document
  (labels, limits, no ports, the checkout as a volume) and runs
  `docker compose run <service> sh -c <command>` with no app variables or
  secrets. Section 9 has the details.
- **On GitHub.** Each run posts the status `launchway/<name>`: `pending`,
  then `success`, `failure` or `error`, with a link to the run.

### Automation

Per app, `automation` (`merge` and `train`: `off | shadow | on`, `paused`, the
Dependabot user id, the allowlist of paths, the held images) decides whether
Launchway merges Dependabot pull requests itself. Changing it needs an admin
passkey session (`PUT /apps/{id}/automation`); a token with write scope may
only pause (`POST /apps/{id}/automation/pause`). `merge: shadow` records every
decision and writes nothing to GitHub.

- **Hook before the checks.** On `pull_request` `opened`, `reopened`,
  `synchronize`, `edited`, `converted_to_draft`, `ready_for_review` and
  `closed` of a `dependabot/*` head, and on a push to `dependabot/*`, the
  webhook handler records the head, holds the checks the event would queue
  and returns; it never waits for GitHub. A background pass takes the pull
  request's database lock, disables an auto-merge the App enabled, classifies
  the head (complete commit and file lists, pinned to the head), records it in
  `automation_runs`, enables auto-merge (`mergeMethod: MERGE`,
  `expectedHeadOid` = the head) when the head is eligible (or merges through
  REST with `sha` = the head when GitHub answers "clean status" and every
  configured check succeeded for the head), and then queues the held checks
  for the head the API reports. GitHub never redelivers a failed delivery on
  its own: when the pass fails the checks stay held, the 2-minute reconcile
  runs it again, and one notification goes out after three failed passes. A
  push to `dependabot/*` without a pull request yet waits for its `opened`
  event.
- **Policy and executor.** `policy/decide.ts` is `decide(snapshot) -> actions`:
  pure, with the mode, the pause, the state of the default branch, the head's
  verdict, the newest check run of each name and the outcomes already recorded
  as input. Every action (`github.enableAutoMerge`, `github.disableAutoMerge`,
  `github.merge`, `checks.rerun`, `notify`, `recordState`) has JSON input and an
  idempotency key; one executor (`executor.ts`) performs them and a
  refusal (a "clean status", a head that moved, a merge GitHub declines) is an
  outcome that goes back to `decide`, never a decision of the executor. A
  test fails when a `decide.ts` or a file under `policy/` imports the
  database, dependencies, Hono or Octokit.
- **Notifications** are recorded in the run and sent after the handler
  returned (never awaited inside a webhook, where GitHub allows 10 s and one
  `notify` can take 14 s); the reconcile sends what is still pending.
- **Withdrawing.** An auto-merge the App enabled is disabled whenever the
  head may not merge right now, in every mode (not only `on`): mode `off` or
  `shadow`, paused, a head not classified or not eligible, main red or
  unknown. A pause and every change that moves `merge` away from `on` wait
  for a sweep that disables all of the app's App-enabled auto-merges (about 8
  s at most) and answer with the pull requests confirmed and failed (207 when
  any failed; the reconcile keeps trying and sends an urgent notification).
  While `merge` is not `off`, changing `checks` or `connectionId` needs a
  passkey session.
- **Reconcile** every 2 minutes: open Dependabot pull requests (all pages) are
  handled like an `opened` event, which also re-makes a verdict when the
  policy, the classifier or the base changed; held checks are queued. Main is
  `green` only when every configured check succeeded on its head, `red` when
  one failed (every App-enabled auto-merge is disabled, none enabled), `pending`
  while checks are queued, running or missing (nothing enabled, nothing
  withdrawn), `unknown` after an errored or cancelled check or a GitHub
  failure (nothing enabled, one notification per main sha). An errored check is
  re-run at most twice per head; a failed check sends one notification per
  head, a pull request that conflicts for more than 24 hours one more. In
  `shadow` mode notifications are marked `[shadow]` and sent at the lowest
  priority. There is no update-branch and no queue; one pull request has one
  writer at a time through a database lock.

## 5. Edge, TLS and public exposure

- **Caddy** is the only owner of ports 80/443(+udp) on the edge node. The API
  renders a Caddyfile from the active routes and loads it through the admin
  API (`/adapt` to validate, then `/load`), over a unix socket shared only by
  the `caddy` and `launchway` containers. Per route:

  ```caddy
  trail.example.com {
  	import gate           # only when route.protected
  	encode zstd gzip      # only when route.compress
  	header ?Strict-Transport-Security "max-age=31536000"   # route.hsts
  	reverse_proxy trail-app:8080
  }
  ```

  The platform's own domain (`Setting.publicUrl`) is rendered the same way with
  upstream `launchway:3000`. `(gate)` is `forward_auth <Setting.forwardAuthUrl>`
  or, for `Setting.forwardAuthTarget = { appId, service, port, uri }`,
  `forward_auth http://<slug>-<service>:<port>` with `uri <uri>` — a passkey
  gate such as oauth2-proxy + Pocket ID, deployed as a normal Launchway app and
  reachable on `launchway-proxy`. At most one of the two is set. A target the
  edge cannot reach by alias (app gone or not on the edge node) keeps protected
  routes off the edge, as an unset gate does. Changing either setting
  re-renders the edge; the settings update answers with `hints`, e.g. that the
  gate app must be redeployed before its service is on the proxy network.
- **Extra directives** *(note)*: `Route.extraDirectives` (admin only, at most
  4 KiB) is rendered verbatim inside the site block after the option
  directives and before `reverse_proxy`/`redir`, e.g. `handle /oauth2/* { … }`
  on a login host. On save the API checks the structure (quotes closed, braces
  balanced, the site block is never closed) and validates a throwaway
  Caddyfile with just that site through Caddy's `/adapt`; Caddy's message is
  returned with line numbers of the directives. When Caddy is unreachable, the
  structural check stands and the answer carries a warning. Extra directives
  are trusted admin configuration
  ([ADR 0016](adr/0016-proxy-attachment-forward-auth-target-and-extra-directives.md)).
- **Certificates**: Let's Encrypt through Caddy (`email`, `cert_issuer acme`
  so no fallback CA is tried — the zone's CAA may allow only Let's Encrypt).
  A route is only rendered once its domain passed the **DNS preflight**
  (resolves to the current public IPv4 / to the anchor), unless the user
  forces it. This avoids burning ACME attempts on misconfigured names.
  *(v0.1: a verified domain becomes `active` once the edge serves it. Protected
  routes are skipped while no forward-auth URL is set, and so are routes on
  the platform's own host name; redirects answer 308 or 307;
  [ADR 0011](adr/0011-domain-activation-and-edge-rules.md).)*
- **Anchor hostname + dynamic DNS**: `Setting.anchorHostname`
  (e.g. `home.example.com`) holds the public IPv4 as an `A` record. The
  API detects the public IPv4 every 5 minutes (two independent HTTP services,
  agree-or-skip) and updates the record through the DNS provider of its zone
  when it changed. Managed app domains are created as `CNAME <anchor>`
  (DNS-only / not proxied by default; `proxied` is a per-record option exposed
  by providers that support it).
- **Preview routes** render like app routes with the preview's alias
  (`reverse_proxy <slug>-pr-<n>-<service>:<port>`), or off the edge node the
  port the preview's running deployment publishes. Each preview host name
  gets its own certificate (HTTP-01), like every route.
- **Targets that do not run**: an app or preview route whose app (preview)
  has no `running` deployment, or whose running deployment lacks the routed
  service (renamed), renders a placeholder instead of `reverse_proxy`: a small
  static page answering `503` with `Cache-Control: no-store` and
  `Retry-After: 30`, so requests no longer wait for an alias that does not
  resolve. The gate, HSTS and extra directives stay; `GET /edge/config` names
  the reason above each placeholder site. Every deployment status change
  re-renders the edge.
- Routes to apps on other nodes use upstream `<node.lanIp>:<publishedPort>`.
  Routes of kind `external` use whatever `host:port` the user entered
  (e.g. `host.docker.internal:7878` for a service on the Windows host).

## 6. Domains and DNS providers

```ts
export interface DnsProvider {
  readonly kind: string;                       // "cloudflare", "manual", …
  readonly capabilities: { proxied: boolean; ttl: boolean; };
  listZones(): Promise<DnsZoneInfo[]>;
  listRecords(zoneExternalId: string): Promise<DnsRecord[]>;
  upsertRecord(zoneExternalId: string, record: DnsRecordInput): Promise<DnsRecord>;
  deleteRecord(zoneExternalId: string, recordExternalId: string): Promise<void>;
  verifyCredentials(): Promise<void>;
}
```

- A **registry** maps `kind` → `{ credentialsSchema: ZodSchema, create(creds) => DnsProvider, label, docsUrl }`.
  The API exposes the registry (`GET /dns/providers`) with JSON Schema for the
  credentials so the UI renders the "add provider account" form generically.
- v0.1 providers: `cloudflare` (API token; zones, A/AAAA/CNAME/TXT records,
  `proxied`) and `manual` (no API — the UI shows the records the user must
  create and Launchway only verifies them).
- Adding a provider = one file in `apps/api/src/modules/dns/providers/` plus a
  registry entry and a contract test against the interface.
- Record types in v0.1: `A`, `AAAA`, `CNAME`, `TXT` (TXT for future ACME DNS-01
  and domain verification).

## 7. Accounts and authentication

- **First run**: `GET /api/v1/setup` reports whether an owner exists;
  `POST /api/v1/setup` creates the owner (only while no user exists).
- **Passwords**: argon2id. **Passkeys**: WebAuthn via `@simplewebauthn`
  (registration from the account page, discoverable credentials, sign-in
  without typing an e-mail). Both are available; passkeys are the preferred
  path and the UI leads with them.
- **Sessions**: opaque ID in cookie `launchway_session`
  (HttpOnly, SameSite=Lax, `Secure` when served over HTTPS), stored in
  PostgreSQL, 30-day sliding expiry, revocable from the account page.
- **CSRF**: cookie-authenticated mutating requests must carry an `Origin` /
  `Sec-Fetch-Site` that matches the platform origin. Bearer requests are exempt.
- **API tokens**: `lwy_` + 32 random bytes (base62). SHA-256 hash at rest,
  plaintext returned once. Scopes: `read`, `write`, `admin`; optional expiry;
  last-used timestamp.
- **Roles**: `owner` (everything, cannot be removed), `admin` (everything
  except user/role management of owners), `member` (manage apps, deployments,
  domains), `viewer` (read-only). Enforced in one middleware with a per-route
  declaration.
- **Invitations**: admin creates an invite (role, expiry) → link → invitee sets
  name + password/passkey.
- **Rate limits** on setup, login, passkey and token endpoints.
- **Audit log** for every mutation (actor, action, target, IP, user agent,
  diff summary).

## 8. GitHub integration

- **GitHub App (preferred)**: Launchway creates its own GitHub App through the
  *manifest flow*: the UI posts a manifest to
  `https://github.com/settings/apps/new?state=…`, GitHub redirects back with a
  `code`, the API exchanges it (`POST /app-manifests/{code}/conversions`) and
  stores `appId`, `clientId`, `clientSecret`, `privateKey`, `webhookSecret`
  (encrypted). Then the user installs the app on their account and selects
  repositories; the `installation_id` arrives on the setup redirect. Repository
  listing, release listing, clone tokens and webhooks all use installation
  tokens (`@octokit/app`, `@octokit/rest`).
- **Personal access token (fallback)**: a fine-grained PAT with
  `Contents: read`, `Metadata: read` (plus `Deployments: read and write` to
  show deployments on GitHub and `Commit statuses: read and write` for
  checks). Same interface, no webhooks (polling releases every 5 min when
  `autoDeployReleases` is on; checks only by hand).
- **Webhooks** at `POST /api/v1/webhooks/github`: HMAC `X-Hub-Signature-256`
  verified with timing-safe comparison; events handled: `release`
  (`published`/`released`, or `edited` from draft to published → deployment
  when auto-deploy is on; drafts never, prereleases only with
  `autoDeployPrereleases`), `push` (to `App.autoDeployBranch` → deployment of
  the pushed commit; checks), `pull_request` (previews and checks, section
  4), `installation`,
  `installation_repositories`, `ping`. *(Release and push deployments carry
  the trigger `auto` and are deduplicated per tag or commit.)*
- The GitHub App asks for `contents: write`, `metadata: read`,
  `deployments: write`, `pull_requests: write`, `statuses: write` and
  `checks: read`, and subscribes to `release`, `push` and `pull_request`. The
  write permissions are for the automation only. Every token the API mints
  names its permissions: installation-wide tokens get the set the App had
  before (`contents: read`, `metadata: read`, `deployments: write`,
  `pull_requests: read`, `statuses: write`) limited to what the installation
  granted, never an unscoped token, the clone token for a node gets
  `contents: read` on one repository, and the automation's write token
  (`installationWriteToken`, importable only under `modules/automation/`) gets
  `contents: write`, `pull_requests: write`, `statuses: read`, `checks: read`
  and `metadata: read` on one repository, cached per repository; it has no
  fallback and fails closed when the installation lacks a grant. The
  automation module exports actions, never tokens or clients. An existing
  App keeps working until its owner accepts the new permissions on GitHub;
  the capabilities endpoint lists them as missing until then.
- **Dependabot pull requests** are classified by a pure function
  (`modules/automation/policy/classify.ts`: author id, one verified Dependabot-only
  commit, a per-app file allowlist, manifest fields outside the dependency maps
  unchanged, parseable `updated-dependencies` front matter; Postgres and derived images are held unless a minor or patch) ([ADR 0023](adr/0023-automation.md)).
- **Automation** (section 4): the webhook handler hands `pull_request` and
  `push` events of `dependabot/*` branches to `modules/automation` before it
  queues checks. The module reaches GitHub only through `github.ts`, with the
  App's single-repository write token (REST for reads and the merge, GraphQL
  for `enablePullRequestAutoMerge` and `disablePullRequestAutoMerge`), and an
  app whose connection is a personal access token cannot turn it on. Every
  enable, disable and merge is audited (`automation.*`).
- The GitHub side sits behind `interface GitProvider { listRepos; listReleases;
  resolveRef; cloneCredentials; getPullRequest; }` so another host could be
  added later.
- **Deployments on GitHub**: Launchway mirrors every deployment to GitHub's
  Deployments API (environment `production`, or `preview/pr-<n>` for
  previews, which are transient) and posts its status as it moves
  (`in_progress`, also once per image retry while it waits for its image,
  `success` with the app's first route or the preview host as environment URL
  and the deployment page as log link, `failure`, and `inactive` when
  superseded, stopped or cancelled). The GitHub id is kept in
  `deployments.github_deployment_id`. It is
  best effort: a missing permission or a GitHub outage is logged and never
  fails a deployment. Apps opt out with `App.githubDeployments: false`. Apps
  created before these permissions must be updated on GitHub, and
  `GET /github/connections/{id}/capabilities` (cached 5 minutes) reports what
  is missing ([ADR 0017](adr/0017-github-deployments-mirror.md)).
- **Commit statuses**: every check run posts `launchway/<name>` on its
  commit (`pending` while queued or running, `success`, `failure` for a
  non-zero exit or a timeout, `error` otherwise) with a link to the run
  (`<publicUrl>/apps/<appId>?tab=checks&check=<runId>`). Best effort like the
  deployment mirror, with its own refusal pause; at start the API posts the
  statuses of the last seven days that GitHub does not show yet
  (`check_runs.github_state` holds the last posted state) ([ADR 0020](adr/0020-checks-run-app-test-commands-on-the-node.md)).

## 9. Node agent

- Image `ghcr.io/jenspenneman/launchway-agent`. Runs with `/var/run/docker.sock`
  and a named volume at `/var/lib/launchway`. Needs the `docker` CLI with the
  Compose plugin inside the image, plus `git`.
- **Join**: the UI creates a node and shows a one-time join token
  (`lwyn_…`, 15-minute validity) and a ready-made `docker run …` / compose
  snippet. The agent connects to `wss://<publicUrl>/api/agent/ws` (or an
  internal URL on the same host) with the join token; the server replies with
  a long-lived node credential that the agent persists in
  `/var/lib/launchway/agent/credentials.json` (mode 0600). Credentials can be
  rotated and revoked from the UI. *(v0.1: the bundled agent's bootstrap token
  stays valid, and an agent whose stored credential is refused joins again
  with its join token; [ADR 0010](adr/0010-composition-root-wiring.md).)*
- **Protocol**: JSON messages `{ id, type, payload }` over WebSocket, schemas
  in `@launchway/contracts` (`agent/*`). Agent → server: `hello`, `heartbeat`
  (15 s), `deployment.progress`, `deployment.log`, `deployment.result`,
  `app.status`, `logs.chunk`, `logs.end`, `check.log`, `check.result`.
  Server → agent: `hello.ok`, `deploy`, `stop`, `remove`, `status`,
  `logs.start`, `logs.stop`, `check.run`, `check.cancel`. Request
  types carry the `id` the reply must echo. Unknown message types are
  ignored with a warning (forward compatibility); `hello` carries the
  protocol version and the server refuses incompatible agents with a clear
  error that the UI shows. A failed `deployment.result` carries a classified
  `reason` (`image-not-found`, `policy`, `build`, `start`, `unknown`; absent
  from older agents).
- Reconnects with exponential backoff and jitter; the server marks a node
  `offline` after 45 s without heartbeat. A deployment addressed to an offline
  node stays `queued` until the node has been gone for 10 minutes, then
  `failed`; waiting behind another deployment on an online node never times
  out. *(v0.1: a disconnected node has 45 s to reconnect before its in-progress
  deployments fail, since the agent keeps running them. The agent answers
  `deploy` at once with a log line, and the server compares the heartbeat's
  `activeDeploymentIds` with the database: a deployment left out of two
  heartbeats is failed (its result was lost) or, if never started, re-sent.)*
- **Checks** (protocol version 1, additive;
  [ADR 0020](adr/0020-checks-run-app-test-commands-on-the-node.md)):
  `check.run { runId, app, source { cloneUrl, ref, sha, authorization },
  composeFiles, check { name, service, command, timeoutMs }, limits
  { memoryBytes, cpus, pidsLimit } }` is acknowledged at once with a
  `check.log` line; more `check.log` batches follow (dropped while
  disconnected, at most 20 000 lines per run) and one `check.result
  { runId, reason, exitCode, message? }` ends the run (`reason`: `exit`,
  `timeout`, `policy`, `build`, `infrastructure`, `interrupted`,
  `cancelled`). `check.cancel { runId }` ends a run with `cancelled`.
  Agents that run checks carry `activeCheckRunIds` in every heartbeat.
  Agents without checks ignore `check.run` and send heartbeats without it,
  and the server marks their node's runs `errored` (`unsupported`). A run
  not acknowledged within 30 seconds stays claimed until the heartbeats
  show whether the agent has it; if not, it is sent again. The agent runs
  every run it gets at once, beside the others (the server sends at most
  `checkConcurrency`; sweeps run alone), each one:
  1. fetch the commit into `/var/lib/launchway/checks/<appId>/<runId>/src`
     (credentials as for deployments);
  2. parse the Compose files (YAML) and refuse `include`, a top-level merge
     key and any `extends.file`, `env_file` or `label_file` outside the
     checkout; `docker compose config
     --no-env-resolution` with an environment file holding only `CI`,
     `COMPOSE_PROJECT_NAME`, `LAUNCHWAY_APP`, `LAUNCHWAY_CHECK`,
     `LAUNCHWAY_CHECK_RUN_ID`, `LAUNCHWAY_COMMIT_SHA` and `LAUNCHWAY_REF`;
     the policy in checks mode refuses every bind mount outside the
     checkout, image mounts, additional build contexts outside the
     repository and configs or secrets read from the environment;
  3. write one resolved document `compose.json` next to the checkout and use
     only that afterwards: label `launchway.check=<runId>` on every service,
     volume and network; `mem_limit` = `memswap_limit`, `cpus`,
     `pids_limit`, `oom_score_adj: 1000`, `no-new-privileges` and `json-file`
     logging with rotation (3 × 10 MB) on every service; no `ports`,
     `container_name`, `restart`, `logging`, `deploy`, `ulimits`, `cpuset`,
     `storage_opt` or other resource settings of the project, and no `ipam`
     or `enable_ipv6` on its networks (nor fixed addresses on services); built services tagged
     `launchway-check/<slug>-<service>:<run id suffix>`; directory binds inside the checkout
     turned into mounts of the run's source volume (`volume.subpath`),
     read-only text files of at most 64 KiB into `configs` with inline
     content; environment entries and build arguments without a value
     dropped; every build gets the build argument
     `BUILDKIT_SANDBOX_HOSTNAME=check-<app id>`, which keys the cache of its
     `RUN` steps per app;
  4. `build --pull --builder launchway-check-build-<memory>m-<cpus>c-<hash>`
     (in the node's build slots, shared with deployments, and one build of
     checks at a time in the builder, its prunes included): a buildx
     `docker-container` builder of checks only (the hash covers its BuildKit
     image, network, flags and `buildkitd.toml`), created on demand with the
     memory (no swap), CPUs and processes of a check service, a cache of at
     most 5000 MB whose cache mounts are emptied before every build and after
     every run, its own network `launchway-check-build` with build steps in
     the builder container's network namespace and Docker's DNS, and
     `# syntax=` limited to `docker/dockerfile`; builders unused for a day
     are removed. Then `pull --policy always --ignore-buildable`, so no image
     comes from the node alone; pulls take turns on the node (deployments'
     included) and a pull or build that fails with a daemon or registry error
     such as "unable to lease content" or a timeout is tried again up to three
     times (after 2, 5 and 10 s, within the step's time limit, each retry
     logged as a `system` line); other failures fail once; Compose of checks runs
     without the agent's proxy variables;
  5. create the volume `<project>_source`, `docker cp` the checkout into a
     created (never started) container that mounts it, and `chown` it to the
     user of the check's service in a one-shot container (the agent has no
     `CHOWN` capability);
  6. `docker compose run -T --name <project>-check <service> sh -c
     <command>` within `timeoutMs` (the sidecars start through
     `depends_on`); the run container's exit code decides;
  7. report the result, then clean up what is the run's own: its
     containers, `down --volumes --remove-orphans`, the source volume, other
     volumes and networks labelled with the run, the images tagged with the
     run, the app's dangling images with the `launchway.check` label, the
     checkout. At start the agent removes what earlier runs left behind
     (projects `launchway-check_*` and every image of the check namespace)
     before it starts a run.
- **Compose preflight.** Before `docker compose config`, deployments parse
  their Compose files too: `include` entries (path, `env_file`,
  `project_directory`), `extends.file`, `env_file` and `label_file` must be
  relative paths without `$` that stay inside the checkout from every
  directory Compose might resolve them against, and remote includes are
  refused. Compose reads such
  files while it loads a project, before the policy sees anything.
- All process execution uses `execFile` with argument arrays — never a shell
  string. Refs match `^[A-Za-z0-9._/-]+$` and may not start with `-`.
  Environment values are never logged.
- The agent is root-equivalent on its node (it owns Docker). Protecting the
  node credential and the TLS edge is what protects the node.

## 10. API conventions

- Base path `/api/v1`. JSON only. OpenAPI 3.1 generated from the Zod route
  schemas (`@hono/zod-openapi`), served at `/api/openapi.json`; interactive
  docs (Scalar) at `/api/docs`. Internal endpoints used by the edge
  (`/internal/*`) are not part of the public spec and only accept requests
  from the Docker network. *(v0.1 has no internal endpoints.)*
- Errors are RFC 9457 problem details (`application/problem+json`) with stable
  `type` slugs (`validation-failed`, `not-found`, `forbidden`, `conflict`,
  `rate-limited`, …).
- Lists are cursor-paginated: `?limit=&cursor=` → `{ items, nextCursor }`.
- Streams use Server-Sent Events: `GET /deployments/{id}/logs?follow=true`,
  `GET /checks/{id}/logs?follow=true`, `GET /apps/{id}/logs?service=&follow=true`,
  `GET /events` (platform-wide change feed the UI uses to refresh).
- Authentication: session cookie **or** `Authorization: Bearer lwy_…`.
- Health: `GET /api/health/live` (process up) and `/api/health/ready`
  (database reachable).
- Resource overview (all under `/api/v1`):
  `setup`, `auth/*` (login, logout, passkeys), `me`, `users`, `invitations`,
  `tokens`, `settings`, `audit`, `github/connections`,
  `github/connections/{id}/capabilities`, `github/repos`,
  `github/repos/{owner}/{repo}/releases`, `apps`, `apps/{id}/env`,
  `apps/{id}/deployments`, `apps/{id}/previews`, `previews`, `previews/{id}`,
  `previews/{id}/redeploy`, `apps/{id}/checks`, `checks/{id}`,
  `checks/{id}/logs`, `checks/{id}/cancel`, `checks/{id}/rerun`,
  `deployments/{id}`, `deployments/{id}/logs`,
  `deployments/{id}/cancel`, `domains`, `domains/{id}/verify`, `routes`,
  `dns/providers`, `dns/accounts`, `dns/zones`, `dns/zones/{id}/records`,
  `nodes`, `nodes/{id}/join-token`, `edge/config` (rendered Caddyfile, read-only),
  `webhooks/github`.

## 11. Web UI

React 19 + Vite + TypeScript, TanStack Router (file-based routes) and TanStack
Query, Tailwind CSS v4 + shadcn/ui components, react-hook-form + Zod. The API
client is generated from the OpenAPI document (`openapi-typescript` +
`openapi-fetch`) at build time so the UI cannot drift from the API. *(v0.1:
the UI's resource modules validate every response with the contract schemas
instead; [ADR 0013](adr/0013-web-ui-data-layer.md).)* Dark and
light theme. Pages: setup wizard · sign-in (passkey first, password fallback) ·
overview · apps (list, create wizard: connection → repository → compose
location → node) · app detail (deployments with live logs, previews, checks
with their runs and live logs, environment, domains & routes, settings with
the preview and check settings, danger zone) · domains (zones, records, managed
domains with DNS/TLS status) · nodes (list, add node with join snippet,
detail) · settings (account, passkeys, API tokens, users & invitations, GitHub
connections, DNS provider accounts, platform settings) · audit log.

## 12. Repository, toolchain and delivery

- **Monorepo**: pnpm workspaces + Turborepo. `apps/api`, `apps/agent`,
  `apps/web`, `packages/contracts` (Zod schemas + types shared by all three),
  `packages/tsconfig`. ESM only, Node 24 LTS (`.node-version`, `engines`,
  `packageManager` for corepack).
- **TypeScript** strict (`strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), project references.
- **Lint/format**: Biome (one tool; `biome ci` in CI). **Tests**: Vitest
  (unit; integration against PostgreSQL via Testcontainers), Playwright for
  UI smoke tests. **Dead code**: knip.
- **Database**: Drizzle ORM + drizzle-kit; schema per module, migrations
  committed under `apps/api/drizzle`, applied at API start.
- **Git**: trunk-based on `main`, every change through a pull request,
  squash-merge with a Conventional Commits title. Branch ruleset: PR required,
  CI green, linear history, no force-push. Conventional Commits enforced by
  commitlint (lefthook `commit-msg`); `pre-commit` runs Biome on staged files;
  `pre-push` runs typecheck and unit tests.
- **Releases**: release-please (GitHub Action) opens a release PR from the
  conventional commits. The maintainer publishes it with `scripts/release.sh`
  instead of merging it: a signed cherry-pick of its commit onto `main`, the
  signed tag `vX.Y.Z` and the GitHub Release with the changelog, which
  triggers the image workflow: multi-arch
  (`amd64`, `arm64`) images `ghcr.io/jenspenneman/launchway` and
  `ghcr.io/jenspenneman/launchway-agent`, with SBOM and provenance attestations,
  signed with cosign (keyless). `main` also publishes `:edge` images.
- **Security automation**: CodeQL, Dependabot (grouped weekly updates, incl.
  GitHub Actions and Docker base images), Trivy scan of built images, secret
  scanning + push protection enabled on the repository.
- **Repository hygiene**: `README.md`, `LICENSE` (Apache-2.0),
  `SECURITY.md`, `CONTRIBUTING.md`, `CODEOWNERS`, issue and PR templates,
  `docs/` (this file, `operations.md`, `development.md`, `adr/` with one
  Architecture Decision Record per significant decision), `.editorconfig`,
  `.vscode/` recommendations, `devcontainer.json`.
- **Docker images**: multi-stage, `node:24-alpine`, pnpm deploy with pruned
  production dependencies, no package manager in the runtime stage, non-root
  user, `HEALTHCHECK`, `init: true` in compose, read-only root filesystem
  where possible (not the agent).

## 13. Configuration

API (`launchway` container):

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL connection string |
| `LAUNCHWAY_SECRET_KEY` | — | 32 bytes, base64. AES-256-GCM key for secrets at rest; also derives the cookie signing key. Generated by the installer. |
| `LAUNCHWAY_LISTEN` | `0.0.0.0:3000` | Bind address |
| `LAUNCHWAY_PUBLIC_URL` | (from settings) | Overrides `Setting.publicUrl` (useful before setup) |
| `LAUNCHWAY_CADDY_ADMIN_URL` | `unix:///run/caddy-admin/admin.sock` | Edge admin API (`http://` only for development) |
| `LAUNCHWAY_PROXY_NETWORK` | `launchway-proxy` | Shared Docker network name |
| `LAUNCHWAY_TRUSTED_PROXIES` | `10.210.0.2/32` | CIDRs whose `X-Forwarded-*` are trusted (only Caddy; never the app subnet) |
| `LOG_LEVEL` | `info` | pino level |

Agent (`launchway-agent` container):

| Variable | Default | Purpose |
|---|---|---|
| `LAUNCHWAY_SERVER_URL` | — | `wss://…` or `ws://launchway:3000` on the same host |
| `LAUNCHWAY_JOIN_TOKEN` | — | One-time join token (first start only) |
| `LAUNCHWAY_NODE_LAN_IP` | auto | LAN address other nodes/the edge use to reach this node |
| `LAUNCHWAY_WORKSPACE` | `/var/lib/launchway` | Checkouts, credentials |
| `DOCKER_HOST` | `unix:///var/run/docker.sock` | Docker daemon |

## 14. Security requirements (checklist for reviewers)

- Secrets (env var values, provider credentials, GitHub private key/secrets,
  node credentials) encrypted with AES-256-GCM, random IV, key from
  `LAUNCHWAY_SECRET_KEY`; never returned in clear text after creation (env vars:
  `secret: true` masks the value; non-secret ones are returned).
- The ntfy access token is encrypted like the other secrets, never returned
  (`notifyTokenSet` says whether one is stored), redacted in the audit log and
  writable only from an admin session signed in with a passkey, not with an API
  token or a password session; the topic URL is write-only too (`notifyUrlSet`),
  and a token needs an https URL.
  Notifications carry PR numbers, versions and links, never logs or secrets.
- Automation settings (`PUT /apps/{id}/automation`) need an admin session signed
  in with a passkey; tokens can only pause. A merge is enabled only for a head
  the classifier accepted, pinned to that head, and never before the head is
  recorded; unknown state means no action ([ADR 0023](adr/0023-automation.md)).
- Passwords argon2id; tokens and node credentials hashed (SHA-256) at rest;
  constant-time comparisons.
- Webhook signatures verified before parsing; replay protection by delivery ID.
- Session fixation prevented (new session ID on login), sessions revocable.
- Authorization checked per route; `viewer` cannot read secrets or tokens.
  Route `extraDirectives` and `App.proxyServices` change what the edge serves
  and reaches: admin only.
- No shell string execution anywhere; all external input validated with Zod.
- Compose policy (section 4) enforced on the agent, not only in the UI.
- Checks run untrusted branch code: no app variables or secrets, no bind
  mounts outside the checkout (the checkout reaches containers through a
  volume), no published ports, per-service memory (no swap), CPU and process
  limits, `checkConcurrency` checks per node, fork pull requests never run,
  logs capped and redacted
  ([ADR 0020](adr/0020-checks-run-app-test-commands-on-the-node.md),
  [ADR 0021](adr/0021-concurrent-checks-per-node.md)).
- Internal endpoints (`/internal/*`, agent WebSocket upgrades without a valid
  token) reject requests from outside the Docker networks. *(v0.1 refuses
  upgrades without a valid token with 401 from any network; the network
  restriction is on the [roadmap](roadmap.md).)*
- Logs never contain secrets, tokens or Authorization headers.
- Platform containers run non-root with dropped capabilities except where the
  Docker socket is required.

## 15. Deliberately later

Blue/green deployments with health-gated switch · build cache / image registry
shared between nodes · placement by labels and resources · per-app managed
volumes with scheduled encrypted backups · metrics and alerts · OIDC login
(sign in to Launchway with an external IdP) · a CLI · TCP/UDP routing at the edge (Caddy L4) · Cloudflare Tunnel
as an alternative to port forwarding · a host-native agent (no container) for
machines without Docker Desktop · other Git hosts.
