import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  type App,
  type CheckItemInput,
  type CheckRun,
  type CheckRunId,
  type CheckRunList,
  type CheckRunPage,
  type CreatedNode,
  type GitHubConnectionCapabilities,
  generateId,
  githubStateOfCheck,
  type LogLine,
  type NodeId,
  type PlatformEvent,
  type Settings,
  type UpdateAppChecksSettings,
} from '@launchway/contracts';
import { and, asc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDatabase, type Database } from '../../src/db/client.js';
import {
  apps,
  auditEvents,
  checkLogLines,
  checkRuns,
  deployments,
  githubConnections,
  nodes,
  settings,
  users,
} from '../../src/db/schema.js';
import type { Deps } from '../../src/deps.js';
import {
  AgentUnavailableError,
  createDeferredCheckSink,
  noopDeploymentSink,
} from '../../src/lib/agent-gateway.js';
import {
  createCheckDispatcher,
  NODE_TIMEOUT_MESSAGE,
} from '../../src/modules/checks/dispatcher.js';
import { createChecksMirror } from '../../src/modules/checks/mirror.js';
import { NODE_OFFLINE_MESSAGE, UNSUPPORTED_AGENT_MESSAGE } from '../../src/modules/checks/model.js';
import { createCheckScheduler } from '../../src/modules/checks/scheduler.js';
import {
  APP_DELETED_MESSAGE,
  APP_MOVED_MESSAGE,
  CANCEL_REQUESTED_MESSAGE,
  createChecksService,
} from '../../src/modules/checks/service.js';
import {
  createCheckSink,
  LOST_RUN_MESSAGE,
  MAX_STORED_LINES,
} from '../../src/modules/checks/sink.js';
import { secretContext } from '../../src/modules/github/providers.js';
import { resetConnectionState } from '../../src/modules/github/state.js';
import { createAgentGateway, type NodeAgentGateway } from '../../src/modules/nodes/gateway.js';
import { startTestServer, TestAgent } from '../support/agent-client.js';
import { createTestDeps, fixedAuth, testPrincipal } from '../support/deps.js';
import { FakeAgentGateway } from '../support/fake-agent-gateway.js';
import { FakeGitHub, testPrivateKey } from '../support/fake-github.js';
import { parseSse } from '../support/sse.js';

const PUBLIC_URL = 'https://deploy.example.com';
const quality: CheckItemInput = { name: 'quality', command: '  npm ci && npm run check  ' };
const e2e: CheckItemInput = {
  name: 'e2e',
  command: 'npm run e2e',
  service: 'e2e',
  composeFile: 'compose.e2e.yaml',
  timeoutMinutes: 10,
};
const lint: CheckItemInput = { name: 'lint', command: 'npm run lint' };

/** `UpdateAppChecksSettings` as sent: items may leave out the service and the timeout. */
type ChecksPatch = Omit<UpdateAppChecksSettings, 'items'> & { items?: CheckItemInput[] };
const human = { login: 'octocat', type: 'User' };
const dependabot = { login: 'dependabot[bot]', type: 'Bot' };

const json = (method: string, body?: unknown) => ({
  method,
  headers: { 'content-type': 'application/json', 'user-agent': 'integration-test' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** A full commit SHA for a label (unlike `sha()` of the fixtures, the whole label counts). */
const sha = (label: string) => createHash('sha1').update(label).digest('hex');

let counter = 0;
const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

async function until(condition: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const line = (seq: number, text: string, stream: LogLine['stream'] = 'stdout'): LogLine => ({
  seq,
  timestamp: new Date().toISOString(),
  stream,
  line: text,
});

describe('checks against PostgreSQL', () => {
  let pool: pg.Pool;
  let db: Database;
  let deps: Deps;
  let api: ReturnType<typeof createApp>;
  const github = new FakeGitHub();
  const gateway = new FakeAgentGateway();
  const admin = testPrincipal('admin');
  const ghAppId = randomInt(100_000, 999_999_999);
  const installationId = randomInt(100_000, 999_999_999);
  const webhookSecret = randomBytes(16).toString('hex');
  const connectionId = generateId('gh');
  let originalSettings: Partial<typeof settings.$inferInsert> | undefined;

  function webhook(event: string, payload: unknown) {
    const body = JSON.stringify(payload);
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': randomUUID(),
        'x-github-hook-installation-target-type': 'integration',
        'x-github-hook-installation-target-id': String(ghAppId),
        'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`,
      },
      body,
    };
  }

  async function deliver(event: string, payload: unknown): Promise<void> {
    const res = await api.request('/api/v1/webhooks/github', webhook(event, payload));
    expect(res.status).toBe(204);
  }

  async function newNode(online: boolean): Promise<NodeId> {
    const [node] = await db
      .insert(nodes)
      .values({ name: unique('chk-node') })
      .returning({ id: nodes.id });
    if (!node) throw new Error('node insert failed');
    if (online) gateway.connect(node.id);
    return node.id;
  }

  /** An app of a new (or the given) repository on `nodeId`, with these check settings. */
  async function createTestApp(
    nodeId: NodeId,
    checks?: ChecksPatch,
    options: {
      repo?: string;
      branches?: Record<string, string>;
      extra?: Record<string, unknown>;
      using?: ReturnType<typeof createApp>;
    } = {},
  ): Promise<{ app: App; repo: string; mainSha: string }> {
    const repo = options.repo ?? unique('checked');
    const mainSha = sha(`${repo}-main`);
    if (!options.repo) {
      github.addRepo({
        owner: 'octo',
        name: repo,
        branches: { main: mainSha, ...options.branches },
      });
    }
    const client = options.using ?? api;
    const res = await client.request(
      '/api/v1/apps',
      json('POST', {
        name: unique('App'),
        connectionId,
        repository: { owner: 'octo', name: repo },
        nodeId,
        ...options.extra,
      }),
    );
    expect(res.status).toBe(201);
    let app = (await res.json()) as App;
    if (checks) {
      const patched = await client.request(`/api/v1/apps/${app.id}`, json('PATCH', { checks }));
      expect(patched.status).toBe(200);
      app = (await patched.json()) as App;
    }
    return { app, repo, mainSha };
  }

  const repository = (repo: string) => ({ name: repo, owner: { login: 'octo' } });

  const push = (repo: string, branch: string, after: string, sender = human) => ({
    ref: `refs/heads/${branch}`,
    after,
    deleted: false,
    sender,
    repository: repository(repo),
  });

  function pullRequest(
    repo: string,
    action: string,
    number: number,
    head: string,
    options: {
      base?: string;
      headRef?: string;
      fork?: boolean;
      author?: typeof human;
      merged?: boolean;
      closedAt?: string;
    } = {},
  ) {
    const fullName = `octo/${repo}`;
    return {
      action,
      number,
      pull_request: {
        title: `Change ${number}`,
        state: action === 'closed' ? 'closed' : 'open',
        ...(options.merged === undefined ? {} : { merged: options.merged }),
        ...(options.closedAt === undefined ? {} : { closed_at: options.closedAt }),
        user: options.author ?? human,
        labels: [],
        head: {
          ref: options.headRef ?? `feature/${number}`,
          sha: head,
          repo: { full_name: options.fork ? `forker/${repo}` : fullName },
        },
        base: { ref: options.base ?? 'main', repo: { full_name: fullName } },
      },
      repository: repository(repo),
    };
  }

  async function runsOf(appId: string) {
    return db
      .select()
      .from(checkRuns)
      .where(eq(checkRuns.appId, appId as App['id']))
      .orderBy(asc(checkRuns.createdAt), asc(checkRuns.name));
  }

  async function runRow(id: string) {
    const [row] = await db
      .select()
      .from(checkRuns)
      .where(eq(checkRuns.id, id as CheckRunId));
    if (!row) throw new Error(`no check run ${id}`);
    return row;
  }

  async function auditsOf(id: string) {
    return db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetId, id))
      .orderBy(asc(auditEvents.createdAt));
  }

  async function createRuns(appId: string, body: unknown, using = api): Promise<CheckRun[]> {
    const res = await using.request(`/api/v1/apps/${appId}/checks`, json('POST', body));
    expect(res.status).toBe(201);
    return ((await res.json()) as CheckRunList).items;
  }

  /** Sets `checkConcurrency` through the API for `test`, then back to one check at a time. */
  async function withConcurrency(limit: number, test: () => Promise<void>): Promise<void> {
    const set = async (value: number) => {
      const res = await api.request('/api/v1/settings', json('PATCH', { checkConcurrency: value }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ checkConcurrency: value });
    };
    await set(limit);
    try {
      await test();
    } finally {
      await set(1);
    }
  }

  /** A run inserted as `running` on `nodeId` (the agent's side is played by the test). */
  async function runningRun(appId: App['id'], nodeId: NodeId, startedAt = new Date()) {
    const [row] = await db
      .insert(checkRuns)
      .values({
        appId,
        nodeId,
        name: 'quality',
        command: 'npm test',
        service: 'dev',
        composeFiles: ['.devcontainer/compose.yaml'],
        timeoutMinutes: 30,
        commitSha: sha(unique('running')),
        ref: 'main',
        trigger: 'manual',
        status: 'running',
        startedAt,
      })
      .returning();
    if (!row) throw new Error('run insert failed');
    return row;
  }

  beforeAll(async () => {
    vi.stubGlobal('fetch', github.fetch);
    pool = new pg.Pool({ connectionString: inject('databaseUrl') });
    db = createDatabase(pool);
    const base = createTestDeps({ db, auth: fixedAuth(admin), agents: gateway });
    deps = { ...base, config: { ...base.config, publicUrl: PUBLIC_URL } };
    api = createApp(deps);
    await db.insert(users).values({
      id: admin.user.id,
      email: `${unique('admin')}@example.com`,
      name: 'Admin',
      role: 'admin',
    });
    // The settings row is a singleton shared with other test files: put it back afterwards.
    await db.insert(settings).values({ id: 1 }).onConflictDoNothing();
    const [current] = await db.select().from(settings).where(eq(settings.id, 1));
    originalSettings = {
      checkMemoryMb: current?.checkMemoryMb ?? 4096,
      checkCpus: current?.checkCpus ?? 2,
      checkPidsLimit: current?.checkPidsLimit ?? 4096,
      checkConcurrency: current?.checkConcurrency ?? 1,
      checkMaxQueuedPerApp: current?.checkMaxQueuedPerApp ?? 30,
      checkMaxQueuedPerNode: current?.checkMaxQueuedPerNode ?? 100,
    };
    github.apps.set(ghAppId, {
      id: ghAppId,
      slug: `launchway-checks-${ghAppId}`,
      webhookSecret,
      privateKey: testPrivateKey(),
      installations: new Map([[installationId, { login: 'octo', type: 'User' }]]),
    });
    await db.insert(githubConnections).values({
      id: connectionId,
      kind: 'app',
      name: unique('GitHub App'),
      accountLogin: 'octo',
      accountType: 'User',
      appId: ghAppId,
      appSlug: `launchway-checks-${ghAppId}`,
      privateKeyEncrypted: deps.secrets.encrypt(
        testPrivateKey(),
        secretContext.privateKey(connectionId),
      ),
      webhookSecretEncrypted: deps.secrets.encrypt(
        webhookSecret,
        secretContext.webhookSecret(connectionId),
      ),
      installationId,
    });
  });

  afterAll(async () => {
    if (originalSettings) await db.update(settings).set(originalSettings);
    deps.lifecycle.beginShutdown();
    await pool.end();
    vi.unstubAllGlobals();
  });

  it('stores check settings: partial updates, normalised items, audited', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node);
    expect(app.checks).toEqual({
      enabled: false,
      composeFiles: ['.devcontainer/compose.yaml'],
      branches: null,
      skipBots: false,
      items: [],
      schedule: null,
      nodeId: null,
    });
    const patch = async (checks: unknown) => {
      const res = await api.request(`/api/v1/apps/${app.id}`, json('PATCH', { checks }));
      return { status: res.status, body: (await res.json()) as App };
    };
    const first = await patch({ enabled: true, items: [quality, e2e] });
    expect(first.status).toBe(200);
    expect(first.body.checks).toEqual({
      enabled: true,
      composeFiles: ['.devcontainer/compose.yaml'],
      branches: null,
      skipBots: false,
      items: [
        {
          name: 'quality',
          command: 'npm ci && npm run check',
          service: 'dev',
          timeoutMinutes: 30,
        },
        {
          name: 'e2e',
          command: 'npm run e2e',
          service: 'e2e',
          composeFile: 'compose.e2e.yaml',
          timeoutMinutes: 10,
        },
      ],
      schedule: null,
      nodeId: null,
    });
    // Omitted fields keep their value; items replace the list.
    const second = await patch({ branches: ['main'], items: [lint] });
    expect(second.body.checks).toMatchObject({
      enabled: true,
      branches: ['main'],
      items: [{ name: 'lint', service: 'dev', timeoutMinutes: 30 }],
    });
    expect((await patch({ items: [lint, lint] })).status).toBe(400);
    const [audit] = (await auditsOf(app.id)).filter((a) => a.action === 'app.update');
    expect(audit?.summary).toMatchObject({
      checks: { from: expect.objectContaining({ enabled: false }), to: { enabled: true } },
    });
  });

  it('queues the checks of pushes and same-repository pull requests as the filters allow', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(
      node,
      { enabled: true, branches: ['main'], skipBots: true, items: [quality, e2e] },
      { extra: { autoDeployBranch: 'main' } },
    );
    // Another app of the repository with checks off.
    const { app: quiet } = await createTestApp(node, { items: [quality] }, { repo });
    const pushed = sha(`${repo}-push-1`);

    // One delivery deploys (autoDeployBranch) and runs the checks.
    await deliver('push', push(repo, 'main', pushed));
    const runs = await runsOf(app.id);
    expect(runs.map((r) => r.name).sort()).toEqual(['e2e', 'quality']);
    for (const run of runs) {
      expect(run).toMatchObject({
        nodeId: node,
        commitSha: pushed,
        ref: 'main',
        prNumber: null,
        trigger: 'push',
        status: 'queued',
        triggeredById: null,
      });
    }
    expect(runs.find((r) => r.name === 'quality')).toMatchObject({
      command: 'npm ci && npm run check',
      service: 'dev',
      composeFiles: ['.devcontainer/compose.yaml'],
      timeoutMinutes: 30,
    });
    expect(runs.find((r) => r.name === 'e2e')).toMatchObject({
      service: 'e2e',
      composeFiles: ['compose.e2e.yaml'],
      timeoutMinutes: 10,
    });
    const deployed = await db.select().from(deployments).where(eq(deployments.appId, app.id));
    expect(deployed).toEqual([
      expect.objectContaining({ ref: 'main', commitSha: pushed, trigger: 'auto' }),
    ]);
    expect(await runsOf(quiet.id)).toEqual([]);
    const [created] = await auditsOf(runs[0]?.id ?? '');
    expect(created).toMatchObject({
      action: 'check.create',
      actorType: 'system',
      actorLabel: 'github-webhook',
      summary: expect.objectContaining({ appId: app.id, commitSha: pushed, trigger: 'push' }),
    });

    // Redeliveries, filtered branches, bots, tags and deletions add nothing.
    await deliver('push', push(repo, 'main', pushed));
    await deliver('push', push(repo, 'feature/x', sha(`${repo}-feature`)));
    await deliver('push', push(repo, 'main', sha(`${repo}-bot`), dependabot));
    await deliver('push', { ...push(repo, 'main', sha(`${repo}-tag`)), ref: 'refs/tags/v1.0.0' });
    await deliver('push', { ...push(repo, 'old', '0'.repeat(40)), deleted: true });
    expect(await runsOf(app.id)).toHaveLength(2);

    // A pull request from a branch of the repository into main runs them for its head.
    const head = sha(`${repo}-pr-12`);
    await deliver('pull_request', pullRequest(repo, 'opened', 12, head));
    const prRuns = (await runsOf(app.id)).filter((r) => r.commitSha === head);
    expect(prRuns.map((r) => [r.name, r.trigger, r.ref, r.prNumber]).sort()).toEqual([
      ['e2e', 'pull_request', 'feature/12', 12],
      ['quality', 'pull_request', 'feature/12', 12],
    ]);

    // Forks, bots, other base branches, other actions and invalid head refs run nothing.
    await deliver('pull_request', pullRequest(repo, 'opened', 13, sha('f'), { fork: true }));
    await deliver(
      'pull_request',
      pullRequest(repo, 'opened', 14, sha(`${repo}-14`), { author: dependabot }),
    );
    await deliver(
      'pull_request',
      pullRequest(repo, 'synchronize', 15, sha(`${repo}-15`), { base: 'develop' }),
    );
    await deliver('pull_request', pullRequest(repo, 'edited', 16, sha(`${repo}-16`)));
    await deliver('pull_request', pullRequest(repo, 'closed', 17, sha(`${repo}-17`)));
    await deliver(
      'pull_request',
      pullRequest(repo, 'reopened', 18, sha(`${repo}-18`), { headRef: '-bad' }),
    );
    expect(await runsOf(app.id)).toHaveLength(4);
  });

  it('supersedes queued runs of an older commit of the branch, never running or manual ones', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(
      node,
      { enabled: true, items: [quality] },
      { branches: { 'feature/a': sha('sup-head') } },
    );
    const [manual] = await createRuns(app.id, { ref: 'feature/a' });
    expect(manual).toMatchObject({ commitSha: sha('sup-head'), trigger: 'manual' });

    await deliver('push', push(repo, 'feature/a', sha(`${repo}-1`)));
    const [first] = (await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-1`));
    await deliver('push', push(repo, 'feature/a', sha(`${repo}-2`)));
    const superseded = await runRow(first?.id ?? '');
    expect(superseded).toMatchObject({
      status: 'cancelled',
      reason: 'superseded',
      statusMessage: `Superseded by ${sha(`${repo}-2`).slice(0, 12)}`,
    });
    expect(superseded.finishedAt).not.toBeNull();
    expect((await runRow(manual?.id ?? '')).status).toBe('queued');
    const cancelled = (await auditsOf(first?.id ?? '')).find((a) => a.action === 'check.cancel');
    expect(cancelled?.summary).toMatchObject({ supersededBy: sha(`${repo}-2`) });

    // A run sent to its node is left alone; pull requests of the branch supersede too.
    const [second] = (await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-2`));
    await db
      .update(checkRuns)
      .set({ status: 'running', startedAt: new Date() })
      .where(eq(checkRuns.id, second?.id as CheckRunId));
    await deliver(
      'pull_request',
      pullRequest(repo, 'synchronize', 3, sha(`${repo}-3`), { headRef: 'feature/a' }),
    );
    expect((await runRow(second?.id ?? '')).status).toBe('running');
    const [third] = (await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-3`));
    expect(third).toMatchObject({ trigger: 'pull_request', prNumber: 3, status: 'queued' });
    await deliver('push', push(repo, 'feature/a', sha(`${repo}-4`)));
    expect((await runRow(third?.id ?? '')).reason).toBe('superseded');

    // The newest push of the branch runs, whatever the commit: a commit whose runs were
    // superseded runs again when it is pushed again (a force-push back), and supersedes in turn.
    const [fourth] = (await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-4`));
    await deliver('push', push(repo, 'feature/a', sha(`${repo}-3`)));
    const again = (await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-3`));
    expect(again.map((r) => [r.status, r.reason])).toEqual([
      ['cancelled', 'superseded'],
      ['queued', null],
    ]);
    expect((await runRow(fourth?.id ?? '')).reason).toBe('superseded');
    // The same commit again while it is queued adds nothing and supersedes nothing.
    await deliver('push', push(repo, 'feature/a', sha(`${repo}-3`)));
    await deliver(
      'pull_request',
      pullRequest(repo, 'synchronize', 3, sha(`${repo}-3`), { headRef: 'feature/a' }),
    );
    expect((await runsOf(app.id)).filter((r) => r.commitSha === sha(`${repo}-3`))).toHaveLength(2);
    await db
      .update(checkRuns)
      .set({ status: 'cancelled', finishedAt: new Date() })
      .where(eq(checkRuns.id, second?.id as CheckRunId));
  });

  it('bounds the queue per app and per node: runs beyond end at once as queue-full', async () => {
    const setLimits = async (perApp: number, perNode: number) => {
      const res = await api.request(
        '/api/v1/settings',
        json('PATCH', { checkMaxQueuedPerApp: perApp, checkMaxQueuedPerNode: perNode }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        checkMaxQueuedPerApp: perApp,
        checkMaxQueuedPerNode: perNode,
      } satisfies Partial<Settings>);
    };
    // A commit queues all its checks or none: a bound below the most checks an app may have
    // would keep such an app from ever queueing.
    for (const limit of [{ checkMaxQueuedPerApp: 9 }, { checkMaxQueuedPerNode: 9 }]) {
      expect((await api.request('/api/v1/settings', json('PATCH', limit))).status).toBe(400);
    }
    await setLimits(10, 11);
    try {
      // An offline node: every run stays queued.
      const node = await newNode(false);
      const items = ['a', 'b', 'c', 'd'].map((name) => ({ ...lint, name }));
      const { app, repo } = await createTestApp(node, { enabled: true, items });
      for (const label of ['one', 'two', 'three']) {
        await deliver('push', push(repo, `feature/${label}`, sha(`${repo}-${label}`)));
      }
      const runs = await runsOf(app.id);
      const of = (label: string) => runs.filter((r) => r.commitSha === sha(`${repo}-${label}`));
      expect([...of('one'), ...of('two')].map((r) => r.status)).toEqual(Array(8).fill('queued'));
      // The checks of the third push: all or nothing, ended at once so GitHub shows why.
      expect(of('three')).toHaveLength(4);
      for (const run of of('three')) {
        expect(run).toMatchObject({
          status: 'errored',
          reason: 'queue-full',
          statusMessage:
            "Not run: 8 queued and 4 new checks would exceed the app's limit of 10; run it again later",
        });
        expect(run.finishedAt).not.toBeNull();
        expect((await auditsOf(run.id)).map((a) => [a.action, a.summary])).toEqual([
          ['check.create', expect.objectContaining({ status: 'errored', reason: 'queue-full' })],
        ]);
      }
      expect(
        gateway.checkRuns.filter((r) => of('three').some((t) => t.id === r.payload.runId)),
      ).toEqual([]);

      // By hand the request is refused instead.
      const manual = await api.request(
        `/api/v1/apps/${app.id}/checks`,
        json('POST', { ref: 'main' }),
      );
      expect(manual.status).toBe(409);
      expect(((await manual.json()) as { detail: string }).detail).toBe(
        "Not queued: 8 queued and 4 new checks would exceed the app's limit of 10; wait for them or raise the limit",
      );

      // The node's bound counts the queued runs of all its apps.
      const other = await createTestApp(node, { enabled: true, items });
      await deliver('push', push(other.repo, 'main', sha(`${other.repo}-x`)));
      const others = await runsOf(other.app.id);
      expect(others.map((r) => [r.status, r.reason, r.statusMessage])).toEqual(
        Array(4).fill([
          'errored',
          'queue-full',
          "Not run: 8 queued and 4 new checks would exceed its node's limit of 11; run it again later",
        ]),
      );

      // Once there is room, pushing the commit again queues it: runs that never ran do not count.
      await setLimits(20, 30);
      await deliver('push', push(repo, 'feature/three', sha(`${repo}-three`)));
      const queuedThree = (await runsOf(app.id)).filter(
        (r) => r.commitSha === sha(`${repo}-three`) && r.status === 'queued',
      );
      expect(queuedThree).toHaveLength(4);
    } finally {
      await setLimits(30, 100);
    }
  });

  it('runs checks by hand, re-runs finished runs and cancels queued ones', async () => {
    const node = await newNode(false);
    const { app, mainSha } = await createTestApp(node, { items: [quality, lint] });
    // Runs started through the API do not need checks.enabled.
    expect(app.checks.enabled).toBe(false);
    const created = await createRuns(app.id, { ref: 'main' });
    expect(created.map((r) => r.name).sort()).toEqual(['lint', 'quality']);
    for (const run of created) {
      expect(run).toMatchObject({
        appId: app.id,
        nodeId: node,
        commitSha: mainSha,
        ref: 'main',
        prNumber: null,
        trigger: 'manual',
        status: 'queued',
        triggeredBy: admin.user.id,
        githubState: null,
      });
    }
    const problem = async (body: unknown, appId: string = app.id) => {
      const res = await api.request(`/api/v1/apps/${appId}/checks`, json('POST', body));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect(await problem({ ref: 'main' })).toMatchObject({
      status: 409,
      body: { detail: `Every requested check already runs for ${mainSha.slice(0, 7)}` },
    });
    expect(await problem({ ref: 'main', names: ['nope', 'other'] })).toMatchObject({
      status: 400,
      body: { errors: [{ path: 'body.names', message: 'Unknown checks "nope", "other"' }] },
    });
    expect(await problem({ ref: 'missing' })).toMatchObject({
      status: 400,
      body: { errors: [{ path: 'body.ref' }] },
    });
    github.failRepoRequests = 1;
    expect((await problem({ ref: 'main' })).status).toBe(502);
    const { app: unconfigured } = await createTestApp(node);
    expect((await problem({ ref: 'main' }, unconfigured.id)).status).toBe(409);
    expect((await problem({ ref: 'main' }, generateId('app'))).status).toBe(404);

    const lintRun = created.find((r) => r.name === 'lint') as CheckRun;
    const qualityRun = created.find((r) => r.name === 'quality') as CheckRun;
    const cancel = await api.request(`/api/v1/checks/${lintRun.id}/cancel`, json('POST'));
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
      statusMessage: 'Cancelled',
    });
    expect((await api.request(`/api/v1/checks/${lintRun.id}/cancel`, json('POST'))).status).toBe(
      409,
    );
    expect((await api.request(`/api/v1/checks/${qualityRun.id}/rerun`, json('POST'))).status).toBe(
      409,
    );

    // A re-run takes the check's current configuration.
    await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', {
        checks: { items: [quality, { ...lint, command: 'npm run lint -- --fix' }] },
      }),
    );
    const rerun = await api.request(`/api/v1/checks/${lintRun.id}/rerun`, json('POST'));
    expect(rerun.status).toBe(201);
    const again = (await rerun.json()) as CheckRun;
    expect(again).toMatchObject({
      name: 'lint',
      command: 'npm run lint -- --fix',
      commitSha: mainSha,
      ref: 'main',
      trigger: 'manual',
      status: 'queued',
      triggeredBy: admin.user.id,
    });
    expect((await auditsOf(again.id))[0]).toMatchObject({
      action: 'check.create',
      actorId: admin.user.id,
      summary: expect.objectContaining({ rerunOf: lintRun.id }),
    });
    const conflict = await api.request(`/api/v1/checks/${lintRun.id}/rerun`, json('POST'));
    expect(conflict.status).toBe(409);
    await api.request(`/api/v1/checks/${again.id}/cancel`, json('POST'));
    await api.request(`/api/v1/apps/${app.id}`, json('PATCH', { checks: { items: [quality] } }));
    const gone = await api.request(`/api/v1/checks/${lintRun.id}/rerun`, json('POST'));
    expect(gone.status).toBe(409);
    expect(await gone.json()).toMatchObject({ detail: 'The check "lint" is no longer configured' });

    // Lists: newest first, filters, cursors.
    const list = async (query: string) =>
      (await (await api.request(`/api/v1/apps/${app.id}/checks${query}`)).json()) as CheckRunPage;
    expect((await list('')).items.map((r) => r.id)).toEqual([
      again.id,
      ...created
        .map((r) => r.id)
        .sort()
        .reverse(),
    ]);
    expect((await list('?status=cancelled')).items.map((r) => r.id).sort()).toEqual(
      [lintRun.id, again.id].sort(),
    );
    expect((await list('?name=quality')).items.map((r) => r.id)).toEqual([qualityRun.id]);
    expect((await list(`?commitSha=${sha('other')}`)).items).toEqual([]);
    const pageOne = await list('?limit=2');
    expect(pageOne.items).toHaveLength(2);
    const pageTwo = await list(`?limit=2&cursor=${pageOne.nextCursor}`);
    expect(pageTwo).toMatchObject({ items: [expect.any(Object)], nextCursor: null });
    expect(new Set([...pageOne.items, ...pageTwo.items].map((r) => r.id)).size).toBe(3);
    expect((await api.request(`/api/v1/checks/${qualityRun.id}`)).status).toBe(200);
    expect((await api.request(`/api/v1/checks/${generateId('chk')}`)).status).toBe(404);
    expect((await api.request(`/api/v1/apps/${generateId('app')}/checks`)).status).toBe(404);

    const viewer = createApp({ ...deps, auth: fixedAuth(testPrincipal('viewer')) });
    expect((await viewer.request(`/api/v1/checks/${qualityRun.id}`)).status).toBe(200);
    expect(
      (await viewer.request(`/api/v1/checks/${qualityRun.id}/cancel`, json('POST'))).status,
    ).toBe(403);
    const actions = (await auditsOf(lintRun.id)).map((a) => [a.action, a.actorType]);
    expect(actions).toEqual([
      ['check.create', 'user'],
      ['check.cancel', 'user'],
    ]);
  });

  it('sends one run per node at a time across apps, with the platform limits', async () => {
    const limits = await api.request(
      '/api/v1/settings',
      json('PATCH', { checkMemoryMb: 1024, checkCpus: 1.5, checkPidsLimit: 512 }),
    );
    expect(limits.status).toBe(200);
    expect(await limits.json()).toMatchObject({
      checkMemoryMb: 1024,
      checkCpus: 1.5,
      checkPidsLimit: 512,
    } satisfies Partial<Settings>);
    const audits = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'settings.update'), eq(auditEvents.actorId, admin.user.id)))
      .orderBy(asc(auditEvents.createdAt));
    const audit = audits.find((entry) => entry.summary && 'checkMemoryMb' in entry.summary);
    expect(audit?.summary).toMatchObject({ checkMemoryMb: { to: 1024 }, checkCpus: { to: 1.5 } });

    const node = await newNode(true);
    const sink = createCheckSink(deps);
    const { app: first, repo, mainSha } = await createTestApp(node, { items: [quality] });
    const { app: second } = await createTestApp(node, { items: [quality] });
    const [a] = await createRuns(first.id, { ref: 'main' });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === a?.id));
    const [b] = await createRuns(second.id, { ref: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await runRow(b?.id ?? '')).status).toBe('queued');
    expect(await runRow(a?.id ?? '')).toMatchObject({
      status: 'running',
      startedAt: expect.any(Date),
    });
    const sent = gateway.checkRuns.find((r) => r.payload.runId === a?.id);
    expect(sent).toEqual({
      nodeId: node,
      payload: {
        runId: a?.id,
        app: { id: first.id, slug: first.slug },
        source: {
          cloneUrl: `https://github.com/octo/${repo}.git`,
          ref: 'main',
          sha: mainSha,
          authorization: expect.stringMatching(/^basic [A-Za-z0-9+/=]+$/),
        },
        composeFiles: ['.devcontainer/compose.yaml'],
        check: {
          name: 'quality',
          service: 'dev',
          command: 'npm ci && npm run check',
          timeoutMs: 30 * 60_000,
        },
        limits: { memoryBytes: 1024 * 1024 * 1024, cpus: 1.5, pidsLimit: 512 },
      },
    });
    // A fresh token for this repository only, limited to contents: read.
    expect(github.tokenRequests).toContainEqual({
      repositories: [repo],
      permissions: { contents: 'read' },
    });

    // Lines get gap-free sequence numbers of their own, whatever the agent sends.
    await sink.onLog(node, { runId: a?.id as CheckRunId, lines: [line(7, 'a'), line(8, 'b')] });
    await sink.onLog(node, { runId: a?.id as CheckRunId, lines: [line(3, 'c', 'stderr')] });
    await sink.onResult(node, { runId: a?.id as CheckRunId, reason: 'exit', exitCode: 0 });
    expect(await runRow(a?.id ?? '')).toMatchObject({
      status: 'succeeded',
      reason: 'exit',
      exitCode: 0,
      finishedAt: expect.any(Date),
    });
    const [succeeded] = (await auditsOf(a?.id ?? '')).filter((r) => r.action === 'check.succeed');
    expect(succeeded).toMatchObject({ actorType: 'agent', actorId: node });
    // The node is free: the next run goes.
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === b?.id));
    expect((await runRow(b?.id ?? '')).status).toBe('running');

    // Late lines, results of other nodes and results of finished runs change nothing.
    await sink.onLog(node, { runId: a?.id as CheckRunId, lines: [line(0, 'late')] });
    const stored = await db
      .select({ seq: checkLogLines.seq, line: checkLogLines.line, stream: checkLogLines.stream })
      .from(checkLogLines)
      .where(eq(checkLogLines.runId, a?.id as CheckRunId))
      .orderBy(asc(checkLogLines.seq));
    expect(stored).toEqual([
      { seq: 0, line: 'a', stream: 'stdout' },
      { seq: 1, line: 'b', stream: 'stdout' },
      { seq: 2, line: 'c', stream: 'stderr' },
    ]);
    const other = await newNode(true);
    await sink.onResult(other, { runId: b?.id as CheckRunId, reason: 'exit', exitCode: 1 });
    await sink.onResult(node, { runId: a?.id as CheckRunId, reason: 'exit', exitCode: 1 });
    expect((await runRow(b?.id ?? '')).status).toBe('running');
    expect((await runRow(a?.id ?? '')).status).toBe('succeeded');
    await sink.onResult(node, { runId: b?.id as CheckRunId, reason: 'exit', exitCode: 1 });
    expect(await runRow(b?.id ?? '')).toMatchObject({
      status: 'failed',
      exitCode: 1,
      statusMessage: 'Exited with code 1',
    });
  });

  it('claims at most one run per node by default, also when dispatches race', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, {
      items: [quality, lint, { name: 'unit', command: 'npm run unit' }],
    });
    await createRuns(app.id, { ref: 'main' });
    gateway.connect(node);
    const dispatcher = createCheckDispatcher(deps);
    await Promise.all([1, 2, 3, 4].map(() => dispatcher.dispatchNode(node)));
    const statuses = (await runsOf(app.id)).map((r) => r.status).sort();
    expect(statuses).toEqual(['queued', 'queued', 'running']);
    expect(gateway.checkRuns.filter((r) => r.nodeId === node)).toHaveLength(1);
  });

  it('claims up to checkConcurrency runs per node, oldest first, also when dispatches race', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, {
      items: [quality, lint, { name: 'unit', command: 'npm run unit' }],
    });
    const { app: other } = await createTestApp(node, { items: [quality] });
    await createRuns(app.id, { ref: 'main' });
    await createRuns(other.id, { ref: 'main' });
    const sent = () =>
      gateway.checkRuns.filter((r) => r.nodeId === node).map((r) => r.payload.runId);
    await withConcurrency(2, async () => {
      gateway.connect(node);
      const dispatcher = createCheckDispatcher(deps);
      await Promise.all([1, 2, 3, 4].map(() => dispatcher.dispatchNode(node)));
      // The dispatcher's order: the two oldest runs of the node, whatever their app.
      const rows = await db
        .select()
        .from(checkRuns)
        .where(eq(checkRuns.nodeId, node))
        .orderBy(asc(checkRuns.createdAt), asc(checkRuns.id));
      expect(rows.map((r) => r.status)).toEqual(['running', 'running', 'queued', 'queued']);
      expect(sent().sort()).toEqual([rows[0]?.id, rows[1]?.id].sort());
      // Full: another pass claims nothing.
      await dispatcher.dispatchNode(node);
      expect(sent()).toHaveLength(2);
      // A run ends: its slot goes to the oldest queued run, and only that one.
      await createCheckSink(deps).onResult(node, {
        runId: rows[1]?.id as CheckRunId,
        reason: 'exit',
        exitCode: 0,
      });
      await until(() => sent().includes(rows[2]?.id as CheckRunId));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sent()).toHaveLength(3);
      expect((await runRow(rows[3]?.id ?? '')).status).toBe('queued');
    });
  });

  it("serializes the claims of a node on the node's advisory lock, not those of other nodes", async () => {
    const node = await newNode(false);
    const elsewhere = await newNode(false);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const { app: away } = await createTestApp(elsewhere, { items: [quality] });
    await createRuns(app.id, { ref: 'main' });
    await createRuns(away.id, { ref: 'main' });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    await withConcurrency(2, async () => {
      // Holds the node's lock, as the claim of another dispatch does while it counts and claims.
      const holding = db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('launchway.checks.node:' || ${node}))`,
        );
        locked();
        await held;
      });
      await isLocked;
      gateway.connect(node);
      gateway.connect(elsewhere);
      const dispatcher = createCheckDispatcher(deps);
      const dispatching = dispatcher.dispatchNode(node);
      await dispatcher.dispatchNode(elsewhere);
      expect(gateway.checkRuns.filter((r) => r.nodeId === elsewhere)).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(gateway.checkRuns.some((r) => r.nodeId === node)).toBe(false);
      release();
      await holding;
      await dispatching;
      expect(gateway.checkRuns.filter((r) => r.nodeId === node)).toHaveLength(2);
    });
  });

  it("runs an app's checks on the node chosen in its check settings, deployments stay on its own", async () => {
    const appNode = await newNode(false);
    const checkNode = await newNode(false);
    const { app } = await createTestApp(appNode, { items: [quality] });
    expect(app.checks.nodeId).toBeNull();

    const unknown = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { nodeId: generateId('node') } }),
    );
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ errors: [{ path: 'body.checks.nodeId' }] });

    const set = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { nodeId: checkNode } }),
    );
    expect(set.status).toBe(200);
    expect(((await set.json()) as App).checks).toMatchObject({ nodeId: checkNode, items: [{}] });
    // Other check settings keep the node.
    const other = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { skipBots: true } }),
    );
    expect(((await other.json()) as App).checks.nodeId).toBe(checkNode);

    const [manual] = await createRuns(app.id, { ref: 'main' });
    expect(manual).toMatchObject({ nodeId: checkNode, status: 'queued' });
    expect((await runRow(manual?.id ?? '')).nodeId).toBe(checkNode);
    // The app and its deployments keep the node of the app.
    expect(
      (await db.select({ nodeId: apps.nodeId }).from(apps).where(eq(apps.id, app.id)))[0]?.nodeId,
    ).toBe(appNode);
    const deployed = await api.request(
      `/api/v1/apps/${app.id}/deployments`,
      json('POST', { ref: 'main' }),
    );
    expect(deployed.status).toBe(201);
    expect(await deployed.json()).toMatchObject({ nodeId: appNode });

    // The dispatcher sends the run to the check node only.
    gateway.connect(checkNode);
    await createCheckDispatcher(deps).dispatchNode(checkNode);
    const sentTo = gateway.checkRuns.filter((r) => r.payload.runId === manual?.id);
    expect(sentTo.map((r) => r.nodeId)).toEqual([checkNode]);

    // Back to the node of the app.
    const reset = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { nodeId: null } }),
    );
    expect(((await reset.json()) as App).checks.nodeId).toBeNull();
  });

  it('cancels the queued runs of the old check node when the checks move, and keeps the node in use', async () => {
    const appNode = await newNode(false);
    const first = await newNode(false);
    const second = await newNode(false);
    const { app } = await createTestApp(appNode, { items: [quality], nodeId: first });
    const [run] = await createRuns(app.id, { ref: 'main' });
    expect(run?.nodeId).toBe(first);
    // A node some app checks on cannot be deleted.
    const blocked = await api.request(`/api/v1/nodes/${first}`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);

    const res = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { nodeId: second } }),
    );
    expect(res.status).toBe(200);
    expect(await runRow(run?.id ?? '')).toMatchObject({
      status: 'cancelled',
      statusMessage: APP_MOVED_MESSAGE,
    });
    // No app uses the old check node any more; its cancelled run still keeps it (409, not 500).
    const kept409 = await api.request(`/api/v1/nodes/${first}`, { method: 'DELETE' });
    expect(kept409.status).toBe(409);
    expect(((await kept409.json()) as { detail: string }).detail).toContain('still referenced');
    // Moving the app itself leaves checks that run elsewhere alone.
    const [kept] = await createRuns(app.id, { ref: 'main' });
    expect(kept?.nodeId).toBe(second);
    const to = await newNode(false);
    expect(
      (await api.request(`/api/v1/apps/${app.id}`, json('PATCH', { nodeId: to }))).status,
    ).toBe(200);
    expect((await runRow(kept?.id ?? '')).status).toBe('queued');
  });

  it('locks the check node, not the node of the app, when it counts the queue', async () => {
    const appNode = await newNode(false);
    const checkNode = await newNode(false);
    const { app } = await createTestApp(appNode, { items: [quality], nodeId: checkNode });
    const second = await createTestApp(appNode, { items: [quality], nodeId: checkNode });
    const lockNode = async (id: NodeId) => {
      const client = await pool.connect();
      await client.query('BEGIN');
      await client.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [id]);
      return {
        release: async () => {
          await client.query('ROLLBACK');
          client.release();
        },
      };
    };
    // A lock on the node of the app does not hold the queueing of checks back.
    const appLock = await lockNode(appNode);
    try {
      const [run] = await createRuns(app.id, { ref: 'main' });
      expect(run?.nodeId).toBe(checkNode);
    } finally {
      await appLock.release();
    }
    // A lock on the check node does, until it is released.
    const checkLock = await lockNode(checkNode);
    let done = false;
    const pending = createRuns(second.app.id, { ref: 'main' }).then(() => {
      done = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(done).toBe(false);
    } finally {
      await checkLock.release();
    }
    await pending;
    expect(done).toBe(true);
  });

  it('counts the queue per check node, across apps of other nodes', async () => {
    const setLimits = async (perNode: number) => {
      const res = await api.request(
        '/api/v1/settings',
        json('PATCH', { checkMaxQueuedPerNode: perNode }),
      );
      expect(res.status).toBe(200);
    };
    await setLimits(10);
    try {
      const checkNode = await newNode(false);
      const nodeA = await newNode(false);
      const nodeB = await newNode(false);
      const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ ...lint, name }));
      const first = await createTestApp(nodeA, { items, nodeId: checkNode });
      const second = await createTestApp(nodeB, { items, nodeId: checkNode });
      const own = await createTestApp(nodeA, { items });
      await createRuns(first.app.id, { ref: 'main' });
      // 6 queued on the check node; 6 more of an app of another node exceed its limit of 10.
      const full = await api.request(
        `/api/v1/apps/${second.app.id}/checks`,
        json('POST', { ref: 'main' }),
      );
      expect(full.status).toBe(409);
      expect(((await full.json()) as { detail: string }).detail).toContain(
        "6 queued and 6 new checks would exceed its node's limit of 10",
      );
      // The runs of the first app sit on the check node, not on its own node: that one is free.
      const fits = await createRuns(own.app.id, { ref: 'main' });
      expect(fits).toHaveLength(6);
      expect(fits.every((run) => run.nodeId === nodeA)).toBe(true);
    } finally {
      await setLimits(100);
    }
  });

  it("claims up to the node's own concurrency, else the platform's", async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, {
      items: [quality, lint, { name: 'unit', command: 'npm run unit' }],
    });
    const sent = () =>
      gateway.checkRuns.filter((r) => r.nodeId === node).map((r) => r.payload.runId);
    // Creating runs also nudges the dispatcher without waiting: a run it claimed is running
    // before its send reached the agent, so wait for the sends themselves.
    const sentCount = (total: number) => until(() => sent().length === total);
    const reset = async () => {
      await db
        .update(checkRuns)
        .set({ status: 'cancelled', reason: 'cancelled', finishedAt: new Date() })
        .where(and(eq(checkRuns.nodeId, node), eq(checkRuns.status, 'running')));
      await db
        .update(checkRuns)
        .set({ status: 'cancelled', reason: 'cancelled', finishedAt: new Date() })
        .where(and(eq(checkRuns.nodeId, node), eq(checkRuns.status, 'queued')));
    };
    const runningCount = async () =>
      (await db.select().from(checkRuns).where(eq(checkRuns.nodeId, node))).filter(
        (r) => r.status === 'running',
      ).length;
    gateway.connect(node);
    const dispatcher = createCheckDispatcher(deps);

    // Override 2 above the platform's 1.
    const patch = await api.request(
      `/api/v1/nodes/${node}`,
      json('PATCH', { checkConcurrency: 2 }),
    );
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({ checkConcurrency: 2 });
    await createRuns(app.id, { ref: 'main' });
    await dispatcher.dispatchNode(node);
    await sentCount(2);
    expect(await runningCount()).toBe(2);
    await reset();

    // Override 1 below the platform's 3.
    await withConcurrency(3, async () => {
      await api.request(`/api/v1/nodes/${node}`, json('PATCH', { checkConcurrency: 1 }));
      await createRuns(app.id, { ref: 'main' });
      await dispatcher.dispatchNode(node);
      await sentCount(3);
      expect(await runningCount()).toBe(1);
      await reset();

      // Back to null: the platform's value.
      const cleared = await api.request(
        `/api/v1/nodes/${node}`,
        json('PATCH', { checkConcurrency: null }),
      );
      expect(await cleared.json()).toMatchObject({ checkConcurrency: null });
      await createRuns(app.id, { ref: 'main' });
      await dispatcher.dispatchNode(node);
      await sentCount(6);
      expect(await runningCount()).toBe(3);
    });
    expect(sent()).toHaveLength(6);

    for (const checkConcurrency of [0, 17, 1.5, '2']) {
      const bad = await api.request(`/api/v1/nodes/${node}`, json('PATCH', { checkConcurrency }));
      expect(bad.status).toBe(400);
    }
  });

  it('errors the runs of a check node whose agent does not run checks, for apps of other nodes', async () => {
    const appNode = await newNode(true);
    const checkNode = await newNode(true);
    const { app } = await createTestApp(appNode, { items: [quality], nodeId: checkNode });
    const running = await runningRun(app.id, checkNode);
    await createCheckSink(deps).onHeartbeat(checkNode, undefined);
    expect(await runRow(running.id)).toMatchObject({
      status: 'errored',
      reason: 'unsupported',
      statusMessage: UNSUPPORTED_AGENT_MESSAGE,
    });
    // The node of the app is untouched: it runs deployments and has no check to fail.
    const [queued] = await createRuns(app.id, { ref: 'main', names: ['quality'] });
    await until(async () => (await runRow(queued?.id ?? '')).status === 'errored');
    expect(await runRow(queued?.id ?? '')).toMatchObject({
      nodeId: checkNode,
      reason: 'unsupported',
    });
  });

  it('settles every kind of result', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality] });
    const sink = createCheckSink(deps);
    const cases = [
      [{ reason: 'exit', exitCode: 0 }, 'succeeded', null, 'check.succeed'],
      [{ reason: 'exit', exitCode: 3 }, 'failed', 'Exited with code 3', 'check.fail'],
      [{ reason: 'timeout', exitCode: null }, 'failed', 'Timed out after 30 minutes', 'check.fail'],
      [
        { reason: 'policy', exitCode: null, message: 'Bind mounts are not allowed' },
        'errored',
        'Bind mounts are not allowed',
        'check.error',
      ],
      [
        { reason: 'build', exitCode: null, message: 'Build failed\n--- last log lines ---\nx' },
        'errored',
        'Build failed\n--- last log lines ---\nx',
        'check.error',
      ],
      [{ reason: 'infrastructure', exitCode: null }, 'errored', expect.any(String), 'check.error'],
      [
        { reason: 'interrupted', exitCode: null, message: 'Interrupted: the agent shut down' },
        'errored',
        'Interrupted: the agent shut down',
        'check.error',
      ],
      [{ reason: 'cancelled', exitCode: null }, 'cancelled', 'Cancelled', 'check.cancel'],
    ] as const;
    for (const [result, status, statusMessage, action] of cases) {
      const run = await runningRun(app.id, node);
      await sink.onResult(node, { runId: run.id, ...result });
      expect(await runRow(run.id)).toMatchObject({
        status,
        reason: result.reason,
        exitCode: result.exitCode,
        statusMessage,
      });
      expect((await auditsOf(run.id)).map((a) => a.action)).toEqual([action]);
    }
  });

  it('stores a bounded number of lines per run', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality] });
    const run = await runningRun(app.id, node);
    await db.execute(
      sql`INSERT INTO check_log_lines (run_id, seq, stream, line, logged_at)
          SELECT ${run.id}, g, 'stdout', 'earlier', now()
          FROM generate_series(0, ${MAX_STORED_LINES - 2}) AS g`,
    );
    const sink = createCheckSink(deps);
    await sink.onLog(node, {
      runId: run.id,
      lines: [line(0, 'last'), line(1, 'beyond'), line(2, 'beyond')],
    });
    await sink.onLog(node, { runId: run.id, lines: [line(3, 'beyond')] });
    const [stored] = await db
      .select({ count: sql<number>`count(*)::int`, last: sql<number>`max(${checkLogLines.seq})` })
      .from(checkLogLines)
      .where(eq(checkLogLines.runId, run.id));
    expect(stored).toEqual({ count: MAX_STORED_LINES, last: MAX_STORED_LINES - 1 });
    const [last] = await db
      .select({ line: checkLogLines.line })
      .from(checkLogLines)
      .where(and(eq(checkLogLines.runId, run.id), eq(checkLogLines.seq, MAX_STORED_LINES - 1)));
    expect(last?.line).toBe('last');
    await sink.onResult(node, { runId: run.id, reason: 'exit', exitCode: 0 });
  });

  it('streams the log of a run: history, then live lines until it ends', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality] });
    const sink = createCheckSink(deps);
    const [run] = await createRuns(app.id, { ref: 'main' });
    const runId = run?.id as CheckRunId;
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === runId));
    await sink.onLog(node, { runId, lines: [line(0, 'Received by the node', 'system')] });

    const res = await api.request(`/api/v1/checks/${runId}/logs?follow=true`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (marker: string) => {
      while (!text.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) return;
        text += decoder.decode(value, { stream: true });
      }
    };
    // The stored line arrives once the stream follows the run (it subscribes first).
    await readUntil('Received by the node');
    await sink.onLog(node, { runId, lines: [line(0, 'npm test'), line(1, 'ok')] });
    await sink.onResult(node, { runId, reason: 'exit', exitCode: 0 });
    await readUntil('event: end');
    expect(parseSse(text)).toEqual([
      {
        event: 'log',
        id: '0',
        data: expect.objectContaining({ seq: 0, stream: 'system', line: 'Received by the node' }),
      },
      { event: 'log', id: '1', data: expect.objectContaining({ seq: 1, line: 'npm test' }) },
      { event: 'log', id: '2', data: expect.objectContaining({ seq: 2, line: 'ok' }) },
      { event: 'status', data: { status: 'succeeded' } },
      { event: 'end', data: { status: 'succeeded' } },
    ]);
    const after = parseSse(
      await (await api.request(`/api/v1/checks/${runId}/logs?after=0`)).text(),
    );
    expect(after.map((e) => [e.event, e.id])).toEqual([
      ['log', '1'],
      ['log', '2'],
      ['end', undefined],
    ]);
    expect((await api.request(`/api/v1/checks/${generateId('chk')}/logs`)).status).toBe(404);
  });

  it('reports runs to GitHub as commit statuses launchway/<name>', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    const events: PlatformEvent[] = [];
    const unsubscribe = deps.events.subscribe((event) => events.push(event));
    const node = await newNode(true);
    const sink = createCheckSink(deps);
    const { app, repo, mainSha } = await createTestApp(node, { items: [quality] });
    const [run] = await createRuns(app.id, { ref: 'main' });
    const runId = run?.id as CheckRunId;
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === runId));
    await mirror.idle();
    await sink.onResult(node, { runId, reason: 'exit', exitCode: 0 });
    await mirror.idle();
    const posted = github.commitStatuses.filter((s) => s.repo === `octo/${repo}`);
    expect(posted.every((s) => s.sha === mainSha)).toBe(true);
    expect(posted.slice(0, -1).map((s) => s.body.state)).toEqual(
      expect.arrayContaining(['pending']),
    );
    expect(posted.at(-1)?.body).toEqual({
      state: 'success',
      description: expect.stringMatching(/^Passed in \d+s$/),
      context: 'launchway/quality',
      target_url: `${PUBLIC_URL}/apps/${app.id}?tab=checks&check=${runId}`,
    });
    expect((await runRow(runId)).githubState).toBe('success');
    expect(events).toContainEqual(
      expect.objectContaining({
        topic: 'checks',
        action: 'updated',
        resourceId: runId,
        data: { appId: app.id, githubState: 'success' },
      }),
    );

    // A refusal pauses the statuses of the connection and shows in its capabilities.
    github.denyStatuses = true;
    const [refused] = await createRuns(app.id, { ref: 'main' });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === refused?.id));
    await mirror.idle();
    const capabilities = (await (
      await api.request(`/api/v1/github/connections/${connectionId}/capabilities`)
    ).json()) as GitHubConnectionCapabilities;
    expect(capabilities.lastStatusDeniedAt).not.toBeNull();
    expect(capabilities.lastDeniedAt).toBeNull();
    const attempts = github.calls.filter((call) => call.includes('/statuses/')).length;
    await sink.onResult(node, { runId: refused?.id as CheckRunId, reason: 'exit', exitCode: 1 });
    await mirror.idle();
    expect(github.calls.filter((call) => call.includes('/statuses/'))).toHaveLength(attempts);
    expect(github.commitStatuses.filter((s) => s.repo === `octo/${repo}`)).toHaveLength(
      posted.length,
    );
    expect((await runRow(refused?.id ?? '')).status).toBe('failed');
    github.denyStatuses = false;
    resetConnectionState(deps.events, connectionId);
    stop();
    unsubscribe();

    // At start, runs whose state GitHub may not show are posted again.
    const restarted = createChecksMirror(deps);
    await restarted.resync();
    await restarted.idle();
    expect(
      github.commitStatuses.filter((s) => s.repo === `octo/${repo}`).at(-1)?.body,
    ).toMatchObject({
      state: 'failure',
      description: expect.stringMatching(/^Failed: exit code 1 after \d+s$/),
      context: 'launchway/quality',
    });
    expect((await runRow(refused?.id ?? '')).githubState).toBe(githubStateOfCheck('failed'));
  });

  it('prunes log lines after the retention period and keeps the runs', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, { items: [quality] });
    const run = await runningRun(app.id, node);
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await db.insert(checkLogLines).values([
      { runId: run.id, seq: 0, stream: 'stdout', line: 'old', loggedAt: old },
      { runId: run.id, seq: 1, stream: 'stdout', line: 'recent', loggedAt: new Date() },
    ]);
    expect(await createChecksService(deps).pruneLogs()).toBeGreaterThanOrEqual(1);
    const left = await db
      .select({ line: checkLogLines.line })
      .from(checkLogLines)
      .where(eq(checkLogLines.runId, run.id));
    expect(left).toEqual([{ line: 'recent' }]);
    expect((await runRow(run.id)).status).toBe('running');
    await db
      .update(checkRuns)
      .set({ status: 'cancelled', finishedAt: new Date() })
      .where(eq(checkRuns.id, run.id));
  });

  it('cancels the runs of an app that is deleted', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const created = await createRuns(app.id, { ref: 'main' });
    await until(async () => (await runsOf(app.id)).some((r) => r.status === 'running'));
    const running = (await runsOf(app.id)).find((r) => r.status === 'running');
    const queued = created.find((r) => r.id !== running?.id);
    const res = await api.request(`/api/v1/apps/${app.id}`, json('DELETE'));
    expect(res.status).toBe(204);
    expect(gateway.checkCancels).toContainEqual({ nodeId: node, runId: running?.id });
    expect(await runsOf(app.id)).toEqual([]);
    for (const id of [running?.id, queued?.id]) {
      const cancel = (await auditsOf(id ?? '')).find((a) => a.action === 'check.cancel');
      expect(cancel).toMatchObject({
        actorId: admin.user.id,
        summary: expect.objectContaining({ reason: APP_DELETED_MESSAGE }),
      });
    }
  });

  it('cancels the queued runs of an app that moves to another node', async () => {
    const from = await newNode(false);
    const to = await newNode(false);
    const { app } = await createTestApp(from, { items: [quality] });
    const [run] = await createRuns(app.id, { ref: 'main' });
    const res = await api.request(`/api/v1/apps/${app.id}`, json('PATCH', { nodeId: to }));
    expect(res.status).toBe(200);
    expect(await runRow(run?.id ?? '')).toMatchObject({
      status: 'cancelled',
      reason: 'cancelled',
      statusMessage: APP_MOVED_MESSAGE,
    });
    // New runs go to the new node.
    const [next] = await createRuns(app.id, { ref: 'main' });
    expect(next?.nodeId).toBe(to);
  });

  it('errors runs left by nodes that have been offline too long', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, { items: [quality] });
    const [queued] = await createRuns(app.id, { ref: 'main' });
    const dispatcher = createCheckDispatcher(deps);
    await dispatcher.tick();
    expect((await runRow(queued?.id ?? '')).status).toBe('queued');
    const old = new Date(Date.now() - 11 * 60_000);
    await db
      .update(checkRuns)
      .set({ createdAt: old })
      .where(eq(checkRuns.id, queued?.id as CheckRunId));
    await db.update(nodes).set({ lastSeenAt: old }).where(eq(nodes.id, node));
    await dispatcher.tick();
    expect(await runRow(queued?.id ?? '')).toMatchObject({
      status: 'errored',
      reason: 'offline',
      statusMessage: NODE_TIMEOUT_MESSAGE,
    });
    const audit = (await auditsOf(queued?.id ?? '')).find((a) => a.action === 'check.error');
    expect(audit).toMatchObject({ actorType: 'system', actorLabel: 'check-dispatcher' });

    // A run left running by a node gone that long (its offline report was lost to a restart).
    const stuck = await runningRun(app.id, node);
    await dispatcher.tick();
    expect(await runRow(stuck.id)).toMatchObject({
      status: 'errored',
      reason: 'offline',
      statusMessage: NODE_OFFLINE_MESSAGE,
    });
  });

  it('queues a pushed commit again when its runs ended before their offline node took them', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
    const commit = sha(`${repo}-offline`);
    await deliver('push', push(repo, 'feature/offline', commit));
    const [first] = await runsOf(app.id);
    expect(first).toMatchObject({ status: 'queued', commitSha: commit });
    const old = new Date(Date.now() - 11 * 60_000);
    await db
      .update(checkRuns)
      .set({ createdAt: old })
      .where(eq(checkRuns.id, first?.id as CheckRunId));
    await db.update(nodes).set({ lastSeenAt: old }).where(eq(nodes.id, node));
    await createCheckDispatcher(deps).tick();
    expect(await runRow(first?.id ?? '')).toMatchObject({
      status: 'errored',
      reason: 'offline',
      startedAt: null,
    });
    // Pushed again (or delivered again): it never ran, so it queues once more, and only once.
    await deliver('push', push(repo, 'feature/offline', commit));
    await deliver('push', push(repo, 'feature/offline', commit));
    const runs = await runsOf(app.id);
    expect(runs.map((r) => [r.status, r.reason])).toEqual([
      ['errored', 'offline'],
      ['queued', null],
    ]);
    // A run its node took counts, whatever ended it.
    await db
      .update(checkRuns)
      .set({ status: 'errored', reason: 'offline', startedAt: old, finishedAt: new Date() })
      .where(eq(checkRuns.id, runs[1]?.id as CheckRunId));
    await deliver('push', push(repo, 'feature/offline', commit));
    expect(await runsOf(app.id)).toHaveLength(2);
  });

  it('errors the runs of a node whose agent does not run checks', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const sink = createCheckSink(deps);
    const running = await runningRun(app.id, node);
    const [queued] = await db
      .insert(checkRuns)
      .values({
        appId: app.id,
        nodeId: node,
        name: 'lint',
        command: 'npm run lint',
        service: 'dev',
        composeFiles: ['.devcontainer/compose.yaml'],
        timeoutMinutes: 30,
        commitSha: sha(unique('queued')),
        ref: 'main',
        trigger: 'manual',
      })
      .returning();
    // Agents that run checks always list their runs; a heartbeat without the list proves the
    // agent predates checks, so nothing on that node would ever run or report them.
    await sink.onHeartbeat(node, undefined);
    expect(await runRow(running.id)).toMatchObject({
      status: 'errored',
      reason: 'unsupported',
      statusMessage: UNSUPPORTED_AGENT_MESSAGE,
    });
    await until(async () => (await runRow(queued?.id ?? '')).status === 'errored');
    expect(await runRow(queued?.id ?? '')).toMatchObject({ reason: 'unsupported' });
    expect(gateway.checkRuns.filter((r) => r.payload.runId === queued?.id)).toEqual([]);

    // A new connection may be an upgraded agent: it is asked again.
    await sink.onNodeOnline(node);
    const [next] = await createRuns(app.id, { ref: 'main', names: ['quality'] });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === next?.id));
  });

  it('reconciles the runs a node reports in its heartbeats', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality] });
    const sink = createCheckSink(deps);
    const run = await runningRun(app.id, node, new Date(Date.now() - 60_000));

    // Left out of two heartbeats in a row: its result was lost.
    await sink.onHeartbeat(node, []);
    expect((await runRow(run.id)).status).toBe('running');
    await sink.onHeartbeat(node, []);
    expect(await runRow(run.id)).toMatchObject({
      status: 'errored',
      reason: 'lost',
      statusMessage: LOST_RUN_MESSAGE,
    });

    // Runs the node lists that do not run here are cancelled there; queued ones are kept.
    const [queued] = await createRuns(app.id, { ref: 'main' });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === queued?.id));
    await db
      .update(checkRuns)
      .set({ status: 'queued', startedAt: null })
      .where(eq(checkRuns.id, queued?.id as CheckRunId));
    const stray = generateId('chk');
    await sink.onHeartbeat(node, [stray, run.id, queued?.id as CheckRunId]);
    await until(() => gateway.checkCancels.some((c) => c.runId === stray));
    expect(gateway.checkCancels.filter((c) => c.nodeId === node).map((c) => c.runId)).toEqual([
      stray,
      run.id,
    ]);

    // A run reported again is no longer counted as missing.
    const fresh = await db
      .update(checkRuns)
      .set({ status: 'running', startedAt: new Date(Date.now() - 60_000) })
      .where(eq(checkRuns.id, queued?.id as CheckRunId))
      .returning();
    await sink.onHeartbeat(node, []);
    await sink.onHeartbeat(node, [queued?.id as CheckRunId]);
    await sink.onHeartbeat(node, []);
    expect((await runRow(fresh[0]?.id ?? '')).status).toBe('running');

    // The node is gone: its running runs error.
    await sink.onNodeOffline(node);
    expect(await runRow(queued?.id ?? '')).toMatchObject({
      status: 'errored',
      reason: 'offline',
      statusMessage: NODE_OFFLINE_MESSAGE,
    });
  });

  it('cancels a running run through its node, or here when the node is gone', async () => {
    const node = await newNode(true);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const sink = createCheckSink(deps);
    await createRuns(app.id, { ref: 'main' });
    await until(async () => (await runsOf(app.id)).some((r) => r.status === 'running'));
    const first = (await runsOf(app.id)).find((r) => r.status === 'running');
    // The agent answers the cancel with the run's result.
    gateway.onCancelCheck = async (nodeId, runId) => {
      await sink.onResult(nodeId, { runId, reason: 'cancelled', exitCode: null });
    };
    const res = await api.request(`/api/v1/checks/${first?.id}/cancel`, json('POST'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'cancelled', statusMessage: 'Cancelled' });
    gateway.onCancelCheck = undefined;
    expect((await auditsOf(first?.id ?? '')).map((a) => [a.action, a.actorType])).toEqual([
      ['check.create', 'user'],
      ['check.cancel', 'agent'],
      ['check.cancel', 'user'],
    ]);

    // The next run went to the node; without an answer yet the run shows the request.
    await until(async () => (await runsOf(app.id)).some((r) => r.status === 'running'));
    const second = (await runsOf(app.id)).find((r) => r.status === 'running');
    const pending = await api.request(`/api/v1/checks/${second?.id}/cancel`, json('POST'));
    expect(await pending.json()).toMatchObject({
      status: 'running',
      statusMessage: CANCEL_REQUESTED_MESSAGE,
    });
    await sink.onResult(node, {
      runId: second?.id as CheckRunId,
      reason: 'cancelled',
      exitCode: null,
    });
    expect(await runRow(second?.id ?? '')).toMatchObject({
      status: 'cancelled',
      statusMessage: 'Cancelled',
    });

    // Put back in the queue meanwhile (its node went away before it was sent): cancelled there.
    const [third] = await createRuns(app.id, { ref: 'main', names: ['quality'] });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === third?.id));
    gateway.onCancelCheck = async (nodeId, runId) => {
      await db
        .update(checkRuns)
        .set({ status: 'queued', startedAt: null })
        .where(eq(checkRuns.id, runId));
      throw new AgentUnavailableError(nodeId);
    };
    const requeued = await api.request(`/api/v1/checks/${third?.id}/cancel`, json('POST'));
    expect(await requeued.json()).toMatchObject({
      status: 'cancelled',
      statusMessage: 'Cancelled',
    });
    gateway.onCancelCheck = undefined;

    // The node is gone: cancelled here.
    const [fourth] = await createRuns(app.id, { ref: 'main', names: ['quality'] });
    await until(() => gateway.checkRuns.some((r) => r.payload.runId === fourth?.id));
    gateway.disconnect(node);
    const offline = await api.request(`/api/v1/checks/${fourth?.id}/cancel`, json('POST'));
    expect(await offline.json()).toMatchObject({ status: 'cancelled', statusMessage: 'Cancelled' });
  });
  // --- Queue hygiene: closed pull requests, same-tree copies, schedules ---------------------

  /** The fake repository of an app, to give its commits trees. */
  const fakeRepo = (repo: string) => {
    const found = github.repos.find((r) => r.name === repo);
    if (!found) throw new Error(`no fake repository ${repo}`);
    return found;
  };

  /** Sends the node's next run if it is free, as the dispatcher's pass every 15 s would. */
  const nudge = (node: NodeId) => createCheckDispatcher(deps).dispatchNode(node);

  /** A push whose head commit names its tree, as GitHub's push events do. */
  const pushWithTree = (repo: string, branch: string, after: string, tree: string) => ({
    ...push(repo, branch, after),
    head_commit: { id: after, tree_id: tree },
  });

  it('cancels the queued runs of a closed or merged pull request, in its repository only', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    try {
      // An offline node: the runs stay queued.
      const node = await newNode(false);
      const { app, repo } = await createTestApp(node, { enabled: true, items: [quality, lint] });
      const other = await createTestApp(node, { enabled: true, items: [quality] });
      const head = sha(`${repo}-pr-7`);
      const otherHead = sha(`${other.repo}-pr-7`);
      await deliver('pull_request', pullRequest(repo, 'opened', 7, head));
      await deliver('pull_request', pullRequest(other.repo, 'opened', 7, otherHead));
      const merged = { ...pullRequest(other.repo, 'closed', 7, otherHead) };
      merged.pull_request = { ...merged.pull_request, merged: true } as typeof merged.pull_request;
      await deliver('pull_request', merged);
      // The other repository's pull request 7 closed: these runs are not its runs.
      expect((await runsOf(app.id)).map((r) => r.status)).toEqual(['queued', 'queued']);
      expect(
        (await runsOf(other.app.id)).map((r) => [r.status, r.reason, r.statusMessage]),
      ).toEqual([['cancelled', 'closed', 'Cancelled: pull request #7 was merged']]);

      await deliver('pull_request', pullRequest(repo, 'closed', 7, head));
      const closed = await runsOf(app.id);
      expect(closed.map((r) => [r.status, r.reason, r.statusMessage])).toEqual([
        ['cancelled', 'closed', 'Cancelled: pull request #7 was closed'],
        ['cancelled', 'closed', 'Cancelled: pull request #7 was closed'],
      ]);
      expect((await auditsOf(closed[0]?.id ?? '')).at(-1)).toMatchObject({
        action: 'check.cancel',
        summary: expect.objectContaining({ prNumber: 7, merged: false }),
      });
      await mirror.idle();
      const statuses = github.commitStatuses.filter(
        (s) => s.repo === `octo/${repo}` && s.sha === head,
      );
      expect(statuses.at(-1)?.body).toMatchObject({
        state: 'error',
        description: 'Pull request closed',
      });

      // They never ran: the same commit pushed to a branch queues its checks again.
      await deliver('push', push(repo, 'main', head));
      expect((await runsOf(app.id)).filter((r) => r.status === 'queued')).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it('lets running runs of a closed pull request finish and keeps runs that serve a push', async () => {
    const node = await newNode(true);
    const sink = createCheckSink(deps);
    const { app, repo } = await createTestApp(node, { enabled: true, items: [quality, lint] });
    const head = sha(`${repo}-pr-8`);
    await deliver('pull_request', pullRequest(repo, 'opened', 8, head));
    await until(async () => (await runsOf(app.id)).some((r) => r.status === 'running'));
    const running = (await runsOf(app.id)).find((r) => r.status === 'running');
    // The second pull request's head is pushed to main as it is (a fast-forward merge).
    const head9 = sha(`${repo}-pr-9`);
    await deliver('pull_request', pullRequest(repo, 'opened', 9, head9));
    await deliver('push', push(repo, 'main', head9));
    const runs9 = (await runsOf(app.id)).filter((r) => r.commitSha === head9);
    expect(runs9.map((r) => [r.status, r.trigger, r.prNumber, r.alsoRef])).toEqual([
      ['queued', 'pull_request', 9, 'main'],
      ['queued', 'pull_request', 9, 'main'],
    ]);
    const listed = (await (
      await api.request(`/api/v1/apps/${app.id}/checks?commitSha=${head9}`)
    ).json()) as CheckRunPage;
    expect(listed.items.map((r) => r.alsoRef)).toEqual(['main', 'main']);

    const closed8 = pullRequest(repo, 'closed', 8, head);
    closed8.pull_request = { ...closed8.pull_request, merged: true } as typeof closed8.pull_request;
    await deliver('pull_request', closed8);
    const closed9 = pullRequest(repo, 'closed', 9, head9);
    closed9.pull_request = { ...closed9.pull_request, merged: true } as typeof closed9.pull_request;
    await deliver('pull_request', closed9);
    const after = await runsOf(app.id);
    // Pull request 8: the running run finishes, the queued one is cancelled.
    expect(after.filter((r) => r.commitSha === head).map((r) => [r.name, r.status])).toEqual(
      expect.arrayContaining([
        [running?.name, 'running'],
        [running?.name === 'lint' ? 'quality' : 'lint', 'cancelled'],
      ]),
    );
    // Pull request 9's runs serve main as well: they stay queued.
    expect(after.filter((r) => r.commitSha === head9).map((r) => r.status)).toEqual([
      'queued',
      'queued',
    ]);
    await sink.onResult(node, { runId: running?.id as CheckRunId, reason: 'exit', exitCode: 0 });
    expect((await runRow(running?.id ?? '')).status).toBe('succeeded');
  });

  it('posts the verdict of a run of the same tree on a new commit instead of running again', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    try {
      const node = await newNode(true);
      const sink = createCheckSink(deps);
      const { app, repo } = await createTestApp(node, { enabled: true, items: [quality, lint] });
      const tree = sha(`${repo}-tree`);
      const head = sha(`${repo}-pr-5`);
      const merge = sha(`${repo}-merge-5`);
      fakeRepo(repo).trees = { [head]: tree, [merge]: tree };
      /** Lets the node run the app's runs of a commit, one after the other (lint fails). */
      const finish = async (commit: string, appId: string) => {
        const ofCommit = async (statuses: string[]) =>
          (await runsOf(appId)).filter(
            (r) => r.commitSha === commit && statuses.includes(r.status),
          );
        while ((await ofCommit(['queued', 'running'])).length > 0) {
          await until(async () => {
            await nudge(node);
            const active = await ofCommit(['queued', 'running']);
            return active.length === 0 || active.some((r) => r.status === 'running');
          });
          const [running] = await ofCommit(['running']);
          if (!running) continue;
          const exitCode = running.name === 'lint' ? 1 : 0;
          await sink.onResult(node, { runId: running.id, reason: 'exit', exitCode });
        }
      };
      await deliver('pull_request', pullRequest(repo, 'opened', 5, head));
      await finish(head, app.id);
      const ran = await runsOf(app.id);
      const qualityRun = ran.find((r) => r.name === 'quality');
      const lintRun = ran.find((r) => r.name === 'lint');
      expect(qualityRun).toMatchObject({ status: 'succeeded', reason: 'exit', treeSha: tree });
      expect(lintRun).toMatchObject({ status: 'failed', reason: 'exit', exitCode: 1 });
      // Another app of the same repository: it never gets this app's verdicts.
      const sibling = await createTestApp(node, { enabled: true, items: [quality] }, { repo });
      const dispatched = gateway.checkRuns.length;

      // The merge commit has the same tree: its runs end at once with the pull request's verdicts.
      await deliver('push', pushWithTree(repo, 'main', merge, tree));
      const copies = (await runsOf(app.id)).filter((r) => r.commitSha === merge);
      const short = head.slice(0, 7);
      expect(
        copies.map((r) => [r.name, r.status, r.reason, r.copiedFromId, r.statusMessage]),
      ).toEqual(
        expect.arrayContaining([
          [
            'quality',
            'succeeded',
            'same-tree',
            qualityRun?.id,
            expect.stringMatching(new RegExp(`^Same tree as ${short}, passed in \\d+s$`)),
          ],
          [
            'lint',
            'failed',
            'same-tree',
            lintRun?.id,
            expect.stringMatching(
              new RegExp(`^Same tree as ${short}, failed: exit code 1 after \\d+s$`),
            ),
          ],
        ]),
      );
      expect(copies).toHaveLength(2);
      const fetched = (await (
        await api.request(`/api/v1/checks/${copies[0]?.id}`)
      ).json()) as CheckRun;
      expect(fetched).toMatchObject({ reason: 'same-tree', treeSha: tree, queuedBehind: null });
      expect(fetched.copiedFrom).toBe(copies[0]?.copiedFromId);
      // The sibling app's run of the merge commit runs: no run of its own had that tree.
      expect((await runsOf(sibling.app.id)).filter((r) => r.commitSha === merge)).toMatchObject([
        { reason: null, copiedFromId: null },
      ]);
      // GitHub gets the statuses on the merge commit, which Trail's release workflow waits for.
      await mirror.idle();
      const onMerge = github.commitStatuses.filter(
        (s) => s.repo === `octo/${repo}` && s.sha === merge,
      );
      expect(onMerge.map((s) => [s.body.context, s.body.state])).toEqual(
        expect.arrayContaining([
          ['launchway/quality', 'success'],
          ['launchway/lint', 'failure'],
        ]),
      );
      expect(
        onMerge.filter((s) => s.body.state === 'success').map((s) => s.body.description),
      ).toContainEqual(expect.stringMatching(/^Same tree as [0-9a-f]{7}, passed in \d+s$/));
      await finish(merge, sibling.app.id);
      // Only the sibling's run went to the node.
      expect(
        gateway.checkRuns.slice(dispatched).every((r) => r.payload.app.id === sibling.app.id),
      ).toBe(true);

      // A changed command is another check: quality runs again, lint (unchanged) is copied.
      const patched = await api.request(
        `/api/v1/apps/${app.id}`,
        json('PATCH', { checks: { items: [{ ...quality, command: 'npm test' }, lint] } }),
      );
      expect(patched.status).toBe(200);
      const release = sha(`${repo}-release`);
      await deliver('push', pushWithTree(repo, 'release', release, tree));
      const releaseRuns = (await runsOf(app.id)).filter((r) => r.commitSha === release);
      expect(releaseRuns.map((r) => [r.name, r.reason])).toEqual(
        expect.arrayContaining([
          ['quality', null],
          ['lint', 'same-tree'],
        ]),
      );
      await finish(release, app.id);

      // Runs by hand always run.
      const manual = await createRuns(app.id, { ref: 'main', names: ['lint'] });
      expect(manual.map((r) => [r.trigger, r.reason])).toEqual([['manual', null]]);
      await finish(manual[0]?.commitSha ?? '', app.id);
    } finally {
      stop();
    }
  });

  it('copies only verdicts of runs that exited, within a week', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
    const timedOutTree = sha(`${repo}-tree-timeout`);
    const oldTree = sha(`${repo}-tree-old`);
    const source = (tree: string, fields: Partial<typeof checkRuns.$inferInsert>) => ({
      appId: app.id,
      nodeId: node,
      name: 'quality',
      command: 'npm ci && npm run check',
      service: 'dev',
      composeFiles: ['.devcontainer/compose.yaml'],
      timeoutMinutes: 30,
      commitSha: sha(unique('source')),
      ref: 'main',
      trigger: 'push' as const,
      treeSha: tree,
      startedAt: new Date(Date.now() - 60_000),
      finishedAt: new Date(),
      ...fields,
    });
    await db.insert(checkRuns).values([
      source(timedOutTree, { status: 'failed', reason: 'timeout' }),
      source(oldTree, {
        status: 'succeeded',
        reason: 'exit',
        exitCode: 0,
        startedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000 - 60_000),
        finishedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      }),
    ]);
    const a = sha(`${repo}-a`);
    const b = sha(`${repo}-b`);
    await deliver('push', pushWithTree(repo, 'feature/a', a, timedOutTree));
    await deliver('push', pushWithTree(repo, 'feature/b', b, oldTree));
    const runs = (await runsOf(app.id)).filter((r) => r.commitSha === a || r.commitSha === b);
    expect(runs.map((r) => [r.status, r.reason])).toEqual([
      ['queued', null],
      ['queued', null],
    ]);
  });

  it('turns queued runs of a tree into copies once a run of the tree exits', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    try {
      const node = await newNode(true);
      const sink = createCheckSink(deps);
      const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
      const tree = sha(`${repo}-tree`);
      const head = sha(`${repo}-pr-6`);
      const merge = sha(`${repo}-merge-6`);
      fakeRepo(repo).trees = { [head]: tree };
      await deliver('pull_request', pullRequest(repo, 'opened', 6, head));
      const [prRun] = await runsOf(app.id);
      await until(async () => {
        await nudge(node);
        return gateway.checkRuns.some((r) => r.payload.runId === prRun?.id);
      });
      // Merged while it runs: the merge commit's run waits behind it.
      await deliver('push', pushWithTree(repo, 'main', merge, tree));
      const [waiting] = (await runsOf(app.id)).filter((r) => r.commitSha === merge);
      expect(waiting).toMatchObject({ status: 'queued', treeSha: tree });
      const listed = (await (
        await api.request(`/api/v1/apps/${app.id}/checks?commitSha=${merge}`)
      ).json()) as CheckRunPage;
      expect(listed.items[0]?.queuedBehind).toBe(1);

      await sink.onResult(node, { runId: prRun?.id as CheckRunId, reason: 'exit', exitCode: 0 });
      expect(await runRow(waiting?.id ?? '')).toMatchObject({
        status: 'succeeded',
        reason: 'same-tree',
        copiedFromId: prRun?.id,
        startedAt: null,
      });
      expect(gateway.checkRuns.some((r) => r.payload.runId === waiting?.id)).toBe(false);
      await mirror.idle();
      expect(
        github.commitStatuses.filter((s) => s.repo === `octo/${repo}` && s.sha === merge).at(-1)
          ?.body,
      ).toMatchObject({ state: 'success', context: 'launchway/quality' });

      // A verdict that turns up while a run waits: the dispatcher copies instead of sending it.
      const late = sha(`${repo}-late`);
      const lateTree = sha(`${repo}-tree-late`);
      gateway.disconnect(node);
      await deliver('push', pushWithTree(repo, 'feature/late', late, lateTree));
      const [lateRun] = (await runsOf(app.id)).filter((r) => r.commitSha === late);
      expect(lateRun?.status).toBe('queued');
      await db.insert(checkRuns).values({
        appId: app.id,
        nodeId: node,
        name: 'quality',
        command: lateRun?.command ?? '',
        service: 'dev',
        composeFiles: ['.devcontainer/compose.yaml'],
        timeoutMinutes: 30,
        commitSha: sha(unique('late-source')),
        ref: 'main',
        trigger: 'manual',
        status: 'failed',
        reason: 'exit',
        exitCode: 2,
        treeSha: lateTree,
        startedAt: new Date(Date.now() - 1_000),
        finishedAt: new Date(),
      });
      await mirror.idle();
      gateway.connect(node);
      await createCheckDispatcher(deps).dispatchNode(node);
      expect(await runRow(lateRun?.id ?? '')).toMatchObject({
        status: 'failed',
        reason: 'same-tree',
        exitCode: 2,
      });
      expect(gateway.checkRuns.some((r) => r.payload.runId === lateRun?.id)).toBe(false);
    } finally {
      stop();
    }
  });

  it('runs the checks on their schedule for the head of the default branch, once per slot', async () => {
    const node = await newNode(false);
    const scheduler = createCheckScheduler(deps);
    const { app, mainSha } = await createTestApp(node, { items: [quality] });
    expect(
      (
        await api.request(
          `/api/v1/apps/${app.id}`,
          json('PATCH', { checks: { schedule: '*/5 * * * *' } }),
        )
      ).status,
    ).toBe(400);
    const set = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { schedule: '0 6 * * 1' } }),
    );
    expect(((await set.json()) as App).checks.schedule).toBe('0 6 * * 1');
    const [row] = await db.select().from(apps).where(eq(apps.id, app.id));
    expect(row?.checksLastSlot?.getTime()).toBeGreaterThan(Date.now() - 60_000);

    // Monday 2 November 2026, 06:00 UTC, came after the schedule was set; a pass a minute later
    // queues the checks. Slots before the schedule was set never run.
    const monday = new Date('2026-11-02T06:00:00Z');
    await db
      .update(apps)
      .set({ checksLastSlot: new Date('2026-10-30T12:00:00Z') })
      .where(eq(apps.id, app.id));
    const updatedAt = (await db.select().from(apps).where(eq(apps.id, app.id)))[0]?.updatedAt;
    await scheduler.tick(new Date('2026-11-01T23:00:00Z'));
    expect(await runsOf(app.id)).toEqual([]);
    await scheduler.tick(new Date('2026-11-02T06:00:40Z'));
    await scheduler.tick(new Date('2026-11-02T06:01:40Z'));
    const runs = await runsOf(app.id);
    expect(runs.map((r) => [r.trigger, r.ref, r.commitSha, r.status])).toEqual([
      ['schedule', 'main', mainSha, 'queued'],
    ]);
    expect(runs[0]?.treeSha).toMatch(/^[0-9a-f]{40}$/);
    const after = (await db.select().from(apps).where(eq(apps.id, app.id)))[0];
    expect(after?.checksLastSlot).toEqual(monday);
    // Scheduler state is no change of the app.
    expect(after?.updatedAt).toEqual(updatedAt);

    // The next Monday: the scheduled run still waits, so nothing new queues, but the slot is used.
    await scheduler.tick(new Date('2026-11-09T06:00:10Z'));
    expect(await runsOf(app.id)).toHaveLength(1);
    expect((await db.select().from(apps).where(eq(apps.id, app.id)))[0]?.checksLastSlot).toEqual(
      new Date('2026-11-09T06:00:00Z'),
    );
    // Missed slots (the API was down for two weeks) run once.
    await db
      .update(checkRuns)
      .set({ status: 'cancelled', reason: 'cancelled', finishedAt: new Date() })
      .where(eq(checkRuns.appId, app.id));
    await scheduler.tick(new Date('2026-11-25T10:00:00Z'));
    await scheduler.tick(new Date('2026-11-25T10:01:00Z'));
    expect((await runsOf(app.id)).filter((r) => r.status === 'queued')).toHaveLength(1);

    // A schedule without a starting point (set by an older version, say) starts now.
    await db.update(apps).set({ checksLastSlot: null }).where(eq(apps.id, app.id));
    await db
      .update(checkRuns)
      .set({ status: 'cancelled', reason: 'cancelled', finishedAt: new Date() })
      .where(eq(checkRuns.appId, app.id));
    const start = new Date('2026-11-30T06:30:00Z');
    await scheduler.tick(start);
    expect((await runsOf(app.id)).filter((r) => r.status === 'queued')).toHaveLength(0);
    expect((await db.select().from(apps).where(eq(apps.id, app.id)))[0]?.checksLastSlot).toEqual(
      start,
    );

    // Turned off: nothing more.
    await api.request(`/api/v1/apps/${app.id}`, json('PATCH', { checks: { schedule: null } }));
    await db
      .update(checkRuns)
      .set({ status: 'cancelled', reason: 'cancelled', finishedAt: new Date() })
      .where(eq(checkRuns.appId, app.id));
    await scheduler.tick(new Date('2026-12-07T06:05:00Z'));
    expect((await runsOf(app.id)).filter((r) => r.status === 'queued')).toHaveLength(0);
  });

  it('tells queued runs how many runs of their node are ahead of them', async () => {
    const node = await newNode(false);
    const first = await createTestApp(node, { items: [quality, lint] });
    const second = await createTestApp(node, { items: [quality] });
    await createRuns(first.app.id, { ref: 'main' });
    const [behind] = await createRuns(second.app.id, { ref: 'main' });
    const page = async (appId: string) =>
      ((await (await api.request(`/api/v1/apps/${appId}/checks`)).json()) as CheckRunPage).items;
    expect((await page(first.app.id)).map((r) => r.queuedBehind).sort()).toEqual([0, 1]);
    expect((await page(second.app.id)).map((r) => r.queuedBehind)).toEqual([2]);
    await runningRun(first.app.id, node);
    const one = (await (await api.request(`/api/v1/checks/${behind?.id}`)).json()) as CheckRun;
    expect(one.queuedBehind).toBe(3);
  });

  it("uses the node's own limit for the places in the queue", async () => {
    const big = await newNode(false);
    const small = await newNode(false);
    await db.update(nodes).set({ checkConcurrency: 6 }).where(eq(nodes.id, big));
    await db.update(nodes).set({ checkConcurrency: 1 }).where(eq(nodes.id, small));
    const onBig = await createTestApp(big, { items: [quality] });
    const onSmall = await createTestApp(small, { items: [quality] });
    for (let i = 0; i < 5; i++) await runningRun(onBig.app.id, big);
    await runningRun(onSmall.app.id, small);
    const [waitingBig] = await createRuns(onBig.app.id, { ref: 'main' });
    const [waitingSmall] = await createRuns(onSmall.app.id, { ref: 'main' });
    // Platform limit 1: only the node's own limit puts the run on the big node next.
    expect(waitingBig?.queuedBehind).toBe(0);
    await withConcurrency(4, async () => {
      const got = (await (
        await api.request(`/api/v1/checks/${waitingSmall?.id}`)
      ).json()) as CheckRun;
      expect(got.queuedBehind).toBe(1);
    });
  });

  it('queues pushes and pull requests, re-runs and scheduled runs on the check node', async () => {
    const appNode = await newNode(false);
    const checkNode = await newNode(true);
    const { app, repo, mainSha } = await createTestApp(appNode, {
      enabled: true,
      items: [quality],
      nodeId: checkNode,
    });
    await withConcurrency(8, async () => {
      const sentToCheckNode = (runId: string) =>
        gateway.checkRuns.filter((r) => r.payload.runId === runId).map((r) => r.nodeId);

      await deliver('push', push(repo, 'feature/a', sha(`${repo}-a`)));
      await deliver('pull_request', pullRequest(repo, 'opened', 7, sha(`${repo}-pr`)));
      const runs = await runsOf(app.id);
      expect(runs).toHaveLength(2);
      for (const run of runs) {
        expect(run.nodeId).toBe(checkNode);
        await until(() => sentToCheckNode(run.id).length > 0);
        expect(sentToCheckNode(run.id)).toEqual([checkNode]);
      }

      // A re-run of a finished run.
      const [finished] = runs;
      await db
        .update(checkRuns)
        .set({ status: 'succeeded', exitCode: 0, finishedAt: new Date() })
        .where(eq(checkRuns.id, finished?.id as CheckRunId));
      const rerun = await api.request(`/api/v1/checks/${finished?.id}/rerun`, json('POST'));
      expect(rerun.status).toBe(201);
      const again = (await rerun.json()) as CheckRun;
      expect(again.nodeId).toBe(checkNode);
      await until(() => sentToCheckNode(again.id).length > 0);
      expect(sentToCheckNode(again.id)).toEqual([checkNode]);

      // The schedule pass.
      const set = await api.request(
        `/api/v1/apps/${app.id}`,
        json('PATCH', { checks: { schedule: '0 6 * * 1' } }),
      );
      expect(set.status).toBe(200);
      await db
        .update(apps)
        .set({ checksLastSlot: new Date('2026-10-30T12:00:00Z') })
        .where(eq(apps.id, app.id));
      await createCheckScheduler(deps).tick(new Date('2026-11-02T06:00:40Z'));
      const scheduled = (await runsOf(app.id)).filter((r) => r.trigger === 'schedule');
      expect(scheduled.map((r) => [r.nodeId, r.commitSha])).toEqual([[checkNode, mainSha]]);
      const scheduledRun = scheduled[0];
      await until(() => sentToCheckNode(scheduledRun?.id ?? '').length > 0);
      expect(sentToCheckNode(scheduledRun?.id ?? '')).toEqual([checkNode]);
      // Nothing was ever sent to the node of the app.
      expect(gateway.checkRuns.filter((r) => r.nodeId === appNode)).toEqual([]);
    });
  });

  it('passes over a run whose check runs for its tree, so it still becomes a copy', async () => {
    const node = await newNode(false);
    const sink = createCheckSink(deps);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const tree = sha(unique('tree'));
    const otherTree = sha(unique('tree'));
    /** A queued run of `name` for a new commit of `treeSha`, inserted as a webhook queues it. */
    const queue = async (
      name: string,
      trigger: (typeof checkRuns.$inferInsert)['trigger'],
      treeSha: string,
    ) => {
      const [row] = await db
        .insert(checkRuns)
        .values({
          appId: app.id,
          nodeId: node,
          name,
          command: `npm run ${name}`,
          service: 'dev',
          composeFiles: ['.devcontainer/compose.yaml'],
          timeoutMinutes: 30,
          commitSha: sha(unique('commit')),
          ref: 'main',
          trigger,
          treeSha,
        })
        .returning();
      if (!row) throw new Error('run insert failed');
      return row;
    };
    const sent = () =>
      gateway.checkRuns.filter((r) => r.nodeId === node).map((r) => r.payload.runId);
    const statusOf = async (id: string) => (await runRow(id)).status;
    await withConcurrency(3, async () => {
      gateway.connect(node);
      const dispatcher = createCheckDispatcher(deps);
      const first = await queue('quality', 'push', tree);
      // The same check for another commit of the tree (a merge commit, say): it waits for first.
      const second = await queue('quality', 'push', tree);
      // Another check of the tree, and a manual run of the same check: they run.
      const lintRun = await queue('lint', 'push', tree);
      const manual = await queue('quality', 'manual', tree);
      await dispatcher.dispatchNode(node);
      expect(sent()).toEqual([first.id, lintRun.id, manual.id]);
      expect(await statusOf(second.id)).toBe('queued');
      // A free slot changes nothing while first runs.
      await sink.onResult(node, { runId: lintRun.id, reason: 'exit', exitCode: 0 });
      await dispatcher.dispatchNode(node);
      expect(await statusOf(second.id)).toBe('queued');

      // first exits: second takes its verdict instead of running.
      await sink.onResult(node, { runId: first.id, reason: 'exit', exitCode: 0 });
      expect(await runRow(second.id)).toMatchObject({
        status: 'succeeded',
        reason: 'same-tree',
        copiedFromId: first.id,
        startedAt: null,
      });
      await sink.onResult(node, { runId: manual.id, reason: 'exit', exitCode: 1 });

      // A run of the tree that ends without a verdict lets the next one run.
      const timedOut = await queue('quality', 'pull_request', otherTree);
      const next = await queue('quality', 'push', otherTree);
      await dispatcher.dispatchNode(node);
      await until(() => sent().includes(timedOut.id));
      expect(await statusOf(next.id)).toBe('queued');
      await sink.onResult(node, { runId: timedOut.id, reason: 'timeout', exitCode: null });
      await until(() => sent().includes(next.id));
      expect(await statusOf(next.id)).toBe('running');
      expect(sent()).not.toContain(second.id);
    });
  });

  it('counts the free slots of the node in the place of its queued runs', async () => {
    const node = await newNode(false);
    const first = await createTestApp(node, { items: [quality, lint] });
    const second = await createTestApp(node, { items: [quality] });
    await createRuns(first.app.id, { ref: 'main' });
    const [behind] = await createRuns(second.app.id, { ref: 'main' });
    const page = async (appId: string) =>
      ((await (await api.request(`/api/v1/apps/${appId}/checks`)).json()) as CheckRunPage).items;
    const place = async () =>
      ((await (await api.request(`/api/v1/checks/${behind?.id}`)).json()) as CheckRun).queuedBehind;
    await withConcurrency(2, async () => {
      // Two slots: the two oldest go next, the third once one run has ended.
      expect((await page(first.app.id)).map((r) => r.queuedBehind).sort()).toEqual([0, 0]);
      expect(await place()).toBe(1);
      await runningRun(first.app.id, node);
      const queued = (await page(first.app.id)).filter((r) => r.status === 'queued');
      expect(queued.map((r) => r.queuedBehind).sort()).toEqual([0, 1]);
      expect(await place()).toBe(2);
    });
  });
  it("never cancels a branch's push runs or the default branch's runs when a pull request closes", async () => {
    const node = await newNode(false);
    // Push first: main's push run of C, then pull request 20 from main into production for C.
    const first = await createTestApp(node, { enabled: true, items: [quality] });
    const c = sha(`${first.repo}-c`);
    await deliver('push', push(first.repo, 'main', c));
    await deliver(
      'pull_request',
      pullRequest(first.repo, 'opened', 20, c, { headRef: 'main', base: 'production' }),
    );
    await deliver(
      'pull_request',
      pullRequest(first.repo, 'closed', 20, c, {
        headRef: 'main',
        base: 'production',
        merged: true,
      }),
    );
    expect((await runsOf(first.app.id)).map((r) => [r.status, r.trigger, r.prNumber])).toEqual([
      ['queued', 'push', 20],
    ]);

    // The pull request first: the push of its own branch makes its run a push run.
    const second = await createTestApp(node, { enabled: true, items: [quality] });
    const d = sha(`${second.repo}-d`);
    await deliver('pull_request', pullRequest(second.repo, 'opened', 21, d, { headRef: 'dev' }));
    await deliver('push', push(second.repo, 'dev', d));
    await deliver('pull_request', pullRequest(second.repo, 'closed', 21, d, { headRef: 'dev' }));
    expect((await runsOf(second.app.id)).map((r) => [r.status, r.trigger, r.prNumber])).toEqual([
      ['queued', 'push', 21],
    ]);

    // A pull request from the default branch: its runs are main's, whatever started them.
    const third = await createTestApp(node, { enabled: true, items: [quality], branches: null });
    const e = sha(`${third.repo}-e`);
    await deliver(
      'pull_request',
      pullRequest(third.repo, 'opened', 22, e, { headRef: 'main', base: 'production' }),
    );
    await deliver(
      'pull_request',
      pullRequest(third.repo, 'closed', 22, e, { headRef: 'main', base: 'production' }),
    );
    expect((await runsOf(third.app.id)).map((r) => [r.status, r.trigger])).toEqual([
      ['queued', 'pull_request'],
    ]);
  });

  it('keeps the runs of a closed pull request that another open one with the same head needs', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
    const head = sha(`${repo}-shared`);
    fakeRepo(repo).pulls = {
      30: { title: 'Into main', headRef: 'feature/shared', headSha: head, state: 'open' },
      31: { title: 'Into release', headRef: 'feature/shared', headSha: head, state: 'open' },
    };
    const open = (number: number, base: string) =>
      pullRequest(repo, 'opened', number, head, { headRef: 'feature/shared', base });
    await deliver('pull_request', open(30, 'main'));
    await deliver('pull_request', open(31, 'release'));
    const pulls = fakeRepo(repo).pulls ?? {};
    const close = async (number: number) => {
      const pull = pulls[number];
      if (pull) pull.state = 'closed';
      await deliver(
        'pull_request',
        pullRequest(repo, 'closed', number, head, { headRef: 'feature/shared' }),
      );
    };
    await close(30);
    // Pull request 31 still waits for them: they are its runs now.
    expect((await runsOf(app.id)).map((r) => [r.status, r.prNumber])).toEqual([['queued', 31]]);
    await close(31);
    expect((await runsOf(app.id)).map((r) => [r.status, r.reason])).toEqual([
      ['cancelled', 'closed'],
    ]);
  });

  it('hands the runs of a deleted branch to an open pull request from another branch', async () => {
    const node = await newNode(false);
    // Pushes to other branches than main run no checks: only the pull requests queue them.
    const { app, repo } = await createTestApp(node, {
      enabled: true,
      items: [quality],
      branches: ['main'],
    });
    const recreate = async (head: string, from: number, to: number, deleteFirst: boolean) => {
      const x = `feature/x-${from}`;
      const y = `feature/y-${to}`;
      const pulls = fakeRepo(repo).pulls ?? {};
      pulls[from] = { title: 'First try', headRef: x, headSha: head, state: 'open' };
      pulls[to] = { title: 'Second try', headRef: y, headSha: head, state: 'open' };
      fakeRepo(repo).pulls = pulls;
      await deliver('pull_request', pullRequest(repo, 'opened', from, head, { headRef: x }));
      await deliver('pull_request', pullRequest(repo, 'opened', to, head, { headRef: y }));
      const closeFirst = async () => {
        const pull = pulls[from];
        if (pull) pull.state = 'closed';
        await deliver('pull_request', pullRequest(repo, 'closed', from, head, { headRef: x }));
      };
      const deleteX = () =>
        deliver('push', {
          ref: `refs/heads/${x}`,
          before: head,
          after: '0'.repeat(40),
          deleted: true,
          sender: human,
          repository: { ...repository(repo), default_branch: 'main' },
        });
      if (deleteFirst) {
        await deleteX();
        await closeFirst();
      } else {
        await closeFirst();
        await deleteX();
      }
      const runs = (await runsOf(app.id)).filter((r) => r.commitSha === head);
      expect(runs.map((r) => [r.status, r.trigger, r.prNumber, r.ref])).toEqual([
        ['queued', 'pull_request', to, y],
      ]);
      // They are the second pull request's now: its close cancels them.
      const second = pulls[to];
      if (second) second.state = 'closed';
      await deliver('pull_request', pullRequest(repo, 'closed', to, head, { headRef: y }));
      expect(
        (await runsOf(app.id)).filter((r) => r.commitSha === head).map((r) => r.status),
      ).toEqual(['cancelled']);
    };
    // The pull request closes first, or the branch is deleted first (GitHub closes it then).
    await recreate(sha(`${repo}-recreated-1`), 50, 51, false);
    await recreate(sha(`${repo}-recreated-2`), 52, 53, true);
  });

  it('keeps runs queued after the close, such as those of a reopen delivered first', async () => {
    const node = await newNode(false);
    const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
    const head = sha(`${repo}-reopened`);
    await deliver('pull_request', pullRequest(repo, 'reopened', 40, head));
    const closedAt = new Date(Date.now() - 60_000).toISOString();
    await deliver('pull_request', pullRequest(repo, 'closed', 40, head, { closedAt }));
    expect((await runsOf(app.id)).map((r) => r.status)).toEqual(['queued']);
  });

  it('cancels the queued runs of a deleted branch, never those of the default branch', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    try {
      const node = await newNode(false);
      const { app, repo } = await createTestApp(node, { enabled: true, items: [quality] });
      const head = sha(`${repo}-gone`);
      const main = sha(`${repo}-main-2`);
      await deliver('push', push(repo, 'feature/gone', head));
      await deliver('push', push(repo, 'main', main));
      const deletion = (branch: string, before: string) => ({
        ref: `refs/heads/${branch}`,
        before,
        after: '0'.repeat(40),
        deleted: true,
        sender: human,
        repository: { ...repository(repo), default_branch: 'main' },
      });
      await deliver('push', deletion('feature/gone', head));
      await deliver('push', deletion('main', main));
      const runs = await runsOf(app.id);
      expect(runs.map((r) => [r.ref, r.status, r.reason, r.statusMessage])).toEqual([
        ['feature/gone', 'cancelled', 'closed', 'Cancelled: branch feature/gone was deleted'],
        ['main', 'queued', null, null],
      ]);
      await mirror.idle();
      expect(
        github.commitStatuses.filter((s) => s.repo === `octo/${repo}` && s.sha === head).at(-1)
          ?.body,
      ).toMatchObject({ state: 'error', description: 'Branch deleted' });
    } finally {
      stop();
    }
  });

  it('reports scheduled runs apart and never queues errored runs at a full queue', async () => {
    const mirror = createChecksMirror(deps);
    const stop = mirror.start();
    try {
      const node = await newNode(true);
      const sink = createCheckSink(deps);
      const scheduler = createCheckScheduler(deps);
      const { app, repo, mainSha } = await createTestApp(node, {
        enabled: true,
        items: [quality],
        schedule: '0 6 * * 1',
      });
      await db
        .update(apps)
        .set({ checksLastSlot: new Date('2026-10-30T12:00:00Z') })
        .where(eq(apps.id, app.id));
      await scheduler.tick(new Date('2026-11-02T06:00:30Z'));
      const [scheduled] = await runsOf(app.id);
      await until(async () => {
        await nudge(node);
        return gateway.checkRuns.some((r) => r.payload.runId === scheduled?.id);
      });
      await sink.onResult(node, {
        runId: scheduled?.id as CheckRunId,
        reason: 'exit',
        exitCode: 1,
      });
      await mirror.idle();
      // Its own context: the verdict of main's push (launchway/quality) stays as it is.
      const onMain = github.commitStatuses.filter(
        (s) => s.repo === `octo/${repo}` && s.sha === mainSha,
      );
      expect(new Set(onMain.map((s) => s.body.context))).toEqual(
        new Set(['launchway/quality/schedule']),
      );
      expect(onMain.at(-1)?.body.state).toBe('failure');

      // Its re-run reports there too.
      const again = await api.request(`/api/v1/checks/${scheduled?.id}/rerun`, json('POST'));
      expect(again.status).toBe(201);
      const rerun = (await again.json()) as CheckRun;
      expect(rerun).toMatchObject({ trigger: 'schedule', triggeredBy: admin.user.id });
      await until(async () => {
        await nudge(node);
        return gateway.checkRuns.some((r) => r.payload.runId === rerun.id);
      });
      await sink.onResult(node, { runId: rerun.id, reason: 'exit', exitCode: 0 });
      await mirror.idle();
      const afterRerun = github.commitStatuses.filter(
        (s) => s.repo === `octo/${repo}` && s.sha === mainSha,
      );
      expect(new Set(afterRerun.map((s) => s.body.context))).toEqual(
        new Set(['launchway/quality/schedule']),
      );
      expect(afterRerun.at(-1)?.body.state).toBe('success');

      // A full queue: the slot is used, nothing is queued, the Checks tab says why.
      const limits = await api.request(
        '/api/v1/settings',
        json('PATCH', { checkMaxQueuedPerApp: 10, checkMaxQueuedPerNode: 100 }),
      );
      expect(limits.status).toBe(200);
      try {
        gateway.disconnect(node);
        for (let index = 0; index < 10; index += 1) {
          await deliver('push', push(repo, `feature/${index}`, sha(`${repo}-full-${index}`)));
        }
        expect((await runsOf(app.id)).filter((r) => r.status === 'queued')).toHaveLength(10);
        const before = (await runsOf(app.id)).length;
        const posted = github.commitStatuses.filter(
          (s) => s.repo === `octo/${repo}` && s.sha === mainSha,
        ).length;
        await scheduler.tick(new Date('2026-11-09T06:00:30Z'));
        expect(await runsOf(app.id)).toHaveLength(before);
        const [row] = await db.select().from(apps).where(eq(apps.id, app.id));
        expect(row?.checksLastSlot).toEqual(new Date('2026-11-09T06:00:00Z'));
        const shown = (await (await api.request(`/api/v1/apps/${app.id}`)).json()) as App;
        expect(shown.checksScheduleNote).toBe(
          "Not queued for 2026-11-09 06:00 UTC: 10 queued and 1 new check would exceed the app's limit of 10",
        );
        await mirror.idle();
        // No errored run, so nothing new on the default branch's head.
        expect(
          github.commitStatuses.filter((s) => s.repo === `octo/${repo}` && s.sha === mainSha),
        ).toHaveLength(posted);
      } finally {
        await api.request(
          '/api/v1/settings',
          json('PATCH', { checkMaxQueuedPerApp: 30, checkMaxQueuedPerNode: 100 }),
        );
      }
    } finally {
      stop();
    }
  });

  it('backs off a slot whose GitHub lookups fail, then uses it without runs', async () => {
    const node = await newNode(false);
    const scheduler = createCheckScheduler(deps);
    const { app } = await createTestApp(node, { items: [quality], schedule: '0 6 * * 1' });
    await db
      .update(apps)
      .set({ checksLastSlot: new Date('2026-10-30T12:00:00Z') })
      .where(eq(apps.id, app.id));
    const slot = new Date('2026-11-02T06:00:00Z');
    const at = (minutes: number) => new Date(slot.getTime() + minutes * 60_000 + 10_000);
    const repoCalls = () => github.calls.filter((call) => call.startsWith('GET /repos/')).length;
    github.failRepoRequests = 1000;
    try {
      // Tries after 0, 1, 3, 7 and 15 minutes; passes in between ask GitHub nothing.
      for (const [minutes, asks] of [
        [0, true],
        [0.5, false],
        [1, true],
        [2, false],
        [3, true],
        [7, true],
        [14, false],
      ] as const) {
        const calls = repoCalls();
        await scheduler.tick(at(minutes));
        expect([minutes, repoCalls() > calls]).toEqual([minutes, asks]);
        expect(
          (await db.select().from(apps).where(eq(apps.id, app.id)))[0]?.checksScheduleNote,
        ).toBeNull();
      }
      await scheduler.tick(at(15));
    } finally {
      github.failRepoRequests = 0;
    }
    const [row] = await db.select().from(apps).where(eq(apps.id, app.id));
    expect(row?.checksLastSlot).toEqual(slot);
    expect(row?.checksScheduleNote).toMatch(/^Not queued for 2026-11-02 06:00 UTC: 5 tries failed/);
    expect(await runsOf(app.id)).toEqual([]);
    // The next slot runs again, and the note goes.
    await scheduler.tick(new Date('2026-11-09T06:00:30Z'));
    expect((await runsOf(app.id)).map((r) => r.trigger)).toEqual(['schedule']);
    expect(
      (await db.select().from(apps).where(eq(apps.id, app.id)))[0]?.checksScheduleNote,
    ).toBeNull();
  });

  it('sends the oldest queued run even while another statement holds its row', async () => {
    const node = await newNode(false);
    const { app } = await createTestApp(node, { items: [quality, lint] });
    const created = await createRuns(app.id, { ref: 'main' });
    expect(created).toHaveLength(2);
    // The dispatcher's order.
    const [oldest] = await db
      .select()
      .from(checkRuns)
      .where(eq(checkRuns.appId, app.id))
      .orderBy(asc(checkRuns.createdAt), asc(checkRuns.id))
      .limit(1);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Holds the oldest run's row, as the commit status mirror or a cancel does for a moment.
    const holding = db.transaction(async (tx) => {
      await tx
        .select({ id: checkRuns.id })
        .from(checkRuns)
        .where(eq(checkRuns.id, oldest?.id as CheckRunId))
        .for('update');
      locked();
      await held;
    });
    await isLocked;
    gateway.connect(node);
    const dispatching = nudge(node);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(gateway.checkRuns.some((r) => r.nodeId === node)).toBe(false);
    release();
    await holding;
    await dispatching;
    expect(gateway.checkRuns.filter((r) => r.nodeId === node).map((r) => r.payload.runId)).toEqual([
      oldest?.id,
    ]);
  });
});

describe('checks over the agent socket', () => {
  let pool: pg.Pool;
  let db: Database;
  let deps: Deps;
  let api: ReturnType<typeof createApp>;
  let gateway: NodeAgentGateway;
  let server: Awaited<ReturnType<typeof startTestServer>>;
  const github = new FakeGitHub();
  const admin = testPrincipal('admin');
  const ghAppId = randomInt(100_000, 999_999_999);
  const installationId = randomInt(100_000, 999_999_999);
  const connectionId = generateId('gh');
  const agents: TestAgent[] = [];

  async function runRow(id: string) {
    const [row] = await db
      .select()
      .from(checkRuns)
      .where(eq(checkRuns.id, id as CheckRunId));
    if (!row) throw new Error(`no check run ${id}`);
    return row;
  }

  /** A node joined over the socket by a scripted agent. */
  async function joinNode(): Promise<{ nodeId: NodeId; agent: TestAgent }> {
    const res = await api.request('/api/v1/nodes', json('POST', { name: unique('sock') }));
    expect(res.status).toBe(201);
    const created = (await res.json()) as CreatedNode;
    const agent = await TestAgent.connect(server.url, created.joinToken.token);
    agents.push(agent);
    await agent.handshake();
    return { nodeId: created.node.id, agent };
  }

  async function appOn(nodeId: NodeId, items: CheckItemInput[]): Promise<App> {
    const repo = unique('socket');
    github.addRepo({ owner: 'octo', name: repo, branches: { main: sha(`${repo}-main`) } });
    const res = await api.request(
      '/api/v1/apps',
      json('POST', {
        name: unique('App'),
        connectionId,
        repository: { owner: 'octo', name: repo },
        nodeId,
      }),
    );
    expect(res.status).toBe(201);
    const app = (await res.json()) as App;
    const patched = await api.request(
      `/api/v1/apps/${app.id}`,
      json('PATCH', { checks: { items } }),
    );
    expect(patched.status).toBe(200);
    return app;
  }

  async function queue(appId: string, body: unknown = { ref: 'main' }): Promise<CheckRun[]> {
    const res = await api.request(`/api/v1/apps/${appId}/checks`, json('POST', body));
    expect(res.status).toBe(201);
    return ((await res.json()) as CheckRunList).items;
  }

  beforeAll(async () => {
    vi.stubGlobal('fetch', github.fetch);
    pool = new pg.Pool({ connectionString: inject('databaseUrl') });
    db = createDatabase(pool);
    const base = createTestDeps({ db, auth: fixedAuth(admin) });
    // Wired like src/server.ts, with short timeouts.
    const checks = createDeferredCheckSink();
    gateway = createAgentGateway({
      deps: base,
      sink: noopDeploymentSink,
      checks: checks.sink,
      timeouts: { checkAckMs: 300, offlineGraceMs: 100 },
    });
    deps = { ...base, agents: gateway };
    checks.bind(createCheckSink(deps));
    api = createApp(deps);
    await db.insert(users).values({
      id: admin.user.id,
      email: `${unique('admin')}@example.com`,
      name: 'Admin',
      role: 'admin',
    });
    github.apps.set(ghAppId, {
      id: ghAppId,
      slug: `launchway-socket-${ghAppId}`,
      webhookSecret: 'whsec',
      privateKey: testPrivateKey(),
      installations: new Map([[installationId, { login: 'octo', type: 'User' }]]),
    });
    await db.insert(githubConnections).values({
      id: connectionId,
      kind: 'app',
      name: unique('GitHub App'),
      accountLogin: 'octo',
      accountType: 'User',
      appId: ghAppId,
      appSlug: `launchway-socket-${ghAppId}`,
      privateKeyEncrypted: deps.secrets.encrypt(
        testPrivateKey(),
        secretContext.privateKey(connectionId),
      ),
      webhookSecretEncrypted: deps.secrets.encrypt(
        'whsec',
        secretContext.webhookSecret(connectionId),
      ),
      installationId,
    });
    await gateway.start();
    server = await startTestServer(deps);
  });

  afterAll(async () => {
    for (const agent of agents) agent.close();
    gateway.stop();
    await server.close();
    deps.lifecycle.beginShutdown();
    await pool.end();
    vi.unstubAllGlobals();
  });

  it('errors the runs of an agent without checks once its heartbeat shows it', async () => {
    const { nodeId, agent } = await joinNode();
    const app = await appOn(nodeId, [quality, lint]);
    const runs = await queue(app.id);
    const first = await agent.next('check.run');
    // No answer, as from an agent older than checks: the run waits for the heartbeats.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await runRow(first.payload.runId)).status).toBe('running');
    // Its heartbeat has no activeCheckRunIds: that agent runs no checks.
    agent.heartbeat();
    for (const run of runs) {
      await until(async () => (await runRow(run.id)).status === 'errored');
      expect(await runRow(run.id)).toMatchObject({
        reason: 'unsupported',
        statusMessage: UNSUPPORTED_AGENT_MESSAGE,
      });
    }
    // Nothing more is sent to that agent.
    await expect(agent.next('check.run', 500)).rejects.toThrow(/no check.run message/);
  });

  it('sends a run again that a current agent never acknowledged nor got', async () => {
    const { nodeId, agent } = await joinNode();
    const app = await appOn(nodeId, [quality]);
    const [run] = await queue(app.id);
    const runId = run?.id as CheckRunId;
    await agent.next('check.run');
    // The answer is lost (a dropped link): the run stays sent until the heartbeats tell.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await runRow(runId)).status).toBe('running');
    await db
      .update(checkRuns)
      .set({ startedAt: new Date(Date.now() - 60_000) })
      .where(eq(checkRuns.id, runId));
    agent.heartbeat([], []);
    agent.heartbeat([], []);
    const second = await agent.next('check.run', 5_000);
    expect(second.payload.runId).toBe(runId);

    // A current agent acknowledges at once, streams the output and reports the result.
    agent.acknowledgeCheck(second);
    agent.send('check.log', { runId, lines: [line(0, 'all good')] }, second.id);
    agent.send('check.result', { runId, reason: 'exit', exitCode: 0 }, second.id);
    await until(async () => (await runRow(runId)).status === 'succeeded');
    const lines = await db
      .select({ seq: checkLogLines.seq, stream: checkLogLines.stream, line: checkLogLines.line })
      .from(checkLogLines)
      .where(eq(checkLogLines.runId, runId))
      .orderBy(asc(checkLogLines.seq));
    expect(lines).toEqual([
      { seq: 0, stream: 'system', line: 'Received by the node' },
      { seq: 1, stream: 'stdout', line: 'all good' },
    ]);
  });

  it('cancels a running run through its agent', async () => {
    const { nodeId, agent } = await joinNode();
    const app = await appOn(nodeId, [quality]);
    const [run] = await queue(app.id);
    const runId = run?.id as CheckRunId;
    const request = await agent.next('check.run');
    agent.acknowledgeCheck(request);
    await until(async () => (await runRow(runId)).status === 'running');

    const cancelling = api.request(`/api/v1/checks/${runId}/cancel`, json('POST'));
    const cancel = await agent.next('check.cancel');
    expect(cancel.payload).toEqual({ runId });
    // The agent answers with the run's result, echoing the id of check.run.
    agent.send('check.result', { runId, reason: 'cancelled', exitCode: null }, request.id);
    expect((await cancelling).status).toBe(200);
    await until(async () => (await runRow(runId)).status === 'cancelled');
    expect(await runRow(runId)).toMatchObject({ reason: 'cancelled', statusMessage: 'Cancelled' });
  });

  it('cancels runs the node should not run and errors runs it lost', async () => {
    const { nodeId, agent } = await joinNode();
    const app = await appOn(nodeId, [quality]);
    const [run] = await queue(app.id);
    const runId = run?.id as CheckRunId;
    const request = await agent.next('check.run');
    agent.acknowledgeCheck(request);
    await db
      .update(checkRuns)
      .set({ startedAt: new Date(Date.now() - 60_000) })
      .where(eq(checkRuns.id, runId));
    const stray = generateId('chk');
    agent.heartbeat([], [stray]);
    const cancel = await agent.next('check.cancel');
    expect(cancel.payload).toEqual({ runId: stray });
    agent.send(
      'error',
      { code: 'not-found', message: 'No queued or running check run', retryable: false },
      cancel.id,
    );
    agent.heartbeat([], []);
    await until(async () => (await runRow(runId)).status === 'errored');
    expect(await runRow(runId)).toMatchObject({ reason: 'lost', statusMessage: LOST_RUN_MESSAGE });
  });

  it('errors the running run of a node that goes away', async () => {
    const { nodeId, agent } = await joinNode();
    const app = await appOn(nodeId, [quality]);
    const [run] = await queue(app.id);
    const runId = run?.id as CheckRunId;
    const request = await agent.next('check.run');
    agent.acknowledgeCheck(request);
    await until(async () => (await runRow(runId)).status === 'running');
    agent.close();
    await until(async () => (await runRow(runId)).status === 'errored');
    expect(await runRow(runId)).toMatchObject({
      reason: 'offline',
      statusMessage: NODE_OFFLINE_MESSAGE,
    });
  });
});
