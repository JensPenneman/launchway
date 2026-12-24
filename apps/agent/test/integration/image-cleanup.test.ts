import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  AGENT_PROTOCOL_VERSION,
  type AgentToServerMessage,
  type AppId,
  composeProjectName,
  type DeploymentId,
  type DeployPayload,
  generateId,
  parseAgentToServerMessage,
  type ServerToAgentMessage,
} from '@launchway/contracts';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { AgentConnection } from '../../src/connection.js';
import { createAgentRuntime } from '../../src/runtime/agent-runtime.js';
import { type Runner, runProcess } from '../../src/runtime/exec.js';
import { readRecord } from '../../src/runtime/image-cleanup.js';

/**
 * Proof of the image cleanup against a real daemon, on the classic and on the containerd image
 * store. Every case asserts the same on both. The stores differ in what they do with an image whose
 * name moves to a newer build (the classic store keeps it unnamed, the containerd store may drop
 * it), so the cases that need an older image to stay use `compose.named.yaml`, which names each
 * build per deployment. It deletes images, so it only runs on a throwaway GitHub-hosted runner, and
 * only when the `image-cleanup` CI job opts in. The `integration` job skips the whole file.
 */

const exec = promisify(execFile);
const logger = pino({ level: process.env.LOG_LEVEL ?? 'silent' });

const optedIn = process.env.LAUNCHWAY_IMAGE_CLEANUP_IT === '1';
const gate =
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.CI === 'true' && optedIn;

const suffix = randomBytes(4).toString('hex');
const proxyNetwork = `launchway-it-proxy-${suffix}`;
const cloneUrl = 'https://git.example.test/acme/image-cleanup-fixture.git';
const BUILD_BASE = 'alpine:3.22';
const PULLED_IMAGE = 'busybox:1.37.0';
/** A tag no registry has, so that a pull of it fails the deployment after the build. */
const MISSING_IMAGE = 'busybox:0-launchway-it-missing';
const REGISTRY_IMAGE = 'registry:2.8.3';
/** The repository's own (losing) deployment label on the worker service. */
const repositoryDeploymentLabel = generateId('dep');
const LONG = 900_000;

let tmp: string;
let bareRepo: string;
let commitSha: string;

interface TestApp {
  id: AppId;
  slug: string;
  project: string;
}
const apps: TestApp[] = [];
const containers: string[] = [];
const ownTags: string[] = [];
let counter = 0;

function newApp(): TestApp {
  const slug = `ic-${randomBytes(4).toString('hex')}`;
  const app = { id: generateId('app'), slug, project: composeProjectName(slug) };
  apps.push(app);
  return app;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Launchway Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Launchway Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await exec('docker', args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

const COMPOSE = `services:
  web:
    build: ./web
    stop_grace_period: 1s
  worker:
    build:
      context: ./web
      labels:
        - launchway.deployment=${repositoryDeploymentLabel}
    stop_grace_period: 1s
  side:
    image: ${PULLED_IMAGE}
    command: ["sleep", "3600"]
    stop_grace_period: 1s
`;

const DOCKERFILE = `FROM ${BUILD_BASE}\nRUN echo built > /built\nCMD ["sleep", "3600"]\n`;

/** The same services, with each build named per deployment, so that older images keep a name. */
const COMPOSE_NAMED = COMPOSE.replace(
  '    build: ./web\n',
  `    build: ./web\n    image: launchway-it-\${LAUNCHWAY_APP_ID}-web:\${LAUNCHWAY_DEPLOYMENT_ID}\n`,
).replace(
  '  worker:\n',
  `  worker:\n    image: launchway-it-\${LAUNCHWAY_APP_ID}-worker:\${LAUNCHWAY_DEPLOYMENT_ID}\n`,
);

/** The same services, with the pulled image chosen per deploy message. */
const COMPOSE_RETRY = COMPOSE.replace(
  `image: ${PULLED_IMAGE}\n`,
  `image: \${LAUNCHWAY_IT_SIDE_IMAGE}\n`,
);

async function createFixtureRepository(): Promise<void> {
  const src = join(tmp, 'src');
  await mkdir(join(src, 'web'), { recursive: true });
  await writeFile(join(src, 'compose.yaml'), COMPOSE);
  await writeFile(join(src, 'compose.named.yaml'), COMPOSE_NAMED);
  await writeFile(join(src, 'compose.retry.yaml'), COMPOSE_RETRY);
  await writeFile(join(src, 'web', 'Dockerfile'), DOCKERFILE);
  await git(src, 'init', '--quiet', '--initial-branch', 'main');
  await git(src, 'add', '.');
  await git(src, 'commit', '--quiet', '-m', 'fixture');
  await git(src, 'tag', 'v1.0.0');
  commitSha = await git(src, 'rev-parse', 'HEAD');
  bareRepo = join(tmp, 'fixture.git');
  await git(tmp, 'clone', '--quiet', '--bare', src, bareRepo);
}

/** An image built outside the platform, with the given labels; returns its id. */
async function buildOutside(appId: string, deploymentId: string): Promise<string> {
  counter += 1;
  const context = join(tmp, `outside-${counter}`);
  await mkdir(context, { recursive: true });
  await writeFile(join(context, 'Dockerfile'), `FROM ${BUILD_BASE}\nRUN echo outside > /outside\n`);
  const tag = `launchway-it-${suffix}-outside-${counter}:test`;
  ownTags.push(tag);
  await docker(
    'build',
    '--quiet',
    '--tag',
    tag,
    '--label',
    `launchway.app=${appId}`,
    '--label',
    `launchway.deployment=${deploymentId}`,
    context,
  );
  return docker('image', 'inspect', '--format', '{{.Id}}', tag);
}

/** Whether the engine has this very image; asked by its id, not read from a listing. */
async function exists(id: string): Promise<boolean> {
  return docker('image', 'inspect', '--format', '{{.Id}}', '--', id).then(
    (out) => out === id,
    () => false,
  );
}

/** Which of the images exist, in the order given. */
const existing = (ids: readonly string[]) => Promise.all(ids.map(exists));

async function imageLabels(id: string): Promise<Record<string, string>> {
  const out = await docker('image', 'inspect', '--format', '{{json .Config.Labels}}', id);
  return (JSON.parse(out) ?? {}) as Record<string, string>;
}

// --- The agent under test, with a fake control plane ---

interface Agent {
  workspace: string;
  plane: { received: AgentToServerMessage[]; socket?: WebSocket; server: WebSocketServer };
  runtime: ReturnType<typeof createAgentRuntime>;
  connection: AgentConnection;
  request: (message: ServerToAgentMessage) => void;
}
const agents: Agent[] = [];

async function startAgent(run?: Runner): Promise<Agent> {
  const dir = await mkdtemp(join(tmp, 'agent-'));
  const workspace = join(dir, 'workspace');
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const plane: Agent['plane'] = { received: [], server };
  server.on('connection', (socket) => {
    plane.socket = socket;
    socket.on('message', (data) => {
      const parsed = parseAgentToServerMessage(data.toString());
      if (!parsed.ok) throw new Error(`agent sent an invalid message: ${parsed.error}`);
      plane.received.push(parsed.message);
      if (parsed.message.type === 'hello') {
        socket.send(
          JSON.stringify({
            id: parsed.message.id,
            type: 'hello.ok',
            payload: {
              protocolVersion: AGENT_PROTOCOL_VERSION,
              nodeId: generateId('node'),
              serverVersion: 'test',
              heartbeatIntervalMs: 60_000,
            },
          }),
        );
      }
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent/ws`;
  const runtime = createAgentRuntime({
    logger,
    workspace,
    // Clone over file:// in place of https; everything else is the production path.
    gitConfig: [
      [`url.file://${bareRepo}.insteadOf`, cloneUrl],
      ['protocol.file.allow', 'always'],
    ],
    trySend: (message) => connection.connected && connection.send(message),
    ...(run ? { run } : {}),
  });
  const connection: AgentConnection = new AgentConnection({
    url,
    logger,
    token: () => `lwya_${'c'.repeat(43)}`,
    hello: async () => ({
      protocolVersion: AGENT_PROTOCOL_VERSION,
      agentVersion: 'test',
      hostname: 'it-node',
      platform: { os: process.platform, arch: process.arch },
      lanIp: '127.0.0.1',
      docker: null,
      dockerError: null,
    }),
    onHelloOk: async () => {},
    onReady: () => runtime.onConnected(),
    onRequest: (message) => runtime.handle(message),
    activeDeployments: () => runtime.activeDeploymentIds(),
  });
  connection.start();
  const agent: Agent = {
    workspace,
    plane,
    runtime,
    connection,
    request: (message) => {
      if (!plane.socket) throw new Error('agent not connected');
      plane.socket.send(JSON.stringify(message));
    },
  };
  agents.push(agent);
  await waitFor(() => connection.connected, 10_000);
  return agent;
}

async function waitFor<T>(find: () => T | undefined, timeoutMs = 240_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the agent');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const repliesTo = (agent: Agent, id: string) => agent.plane.received.filter((m) => m.id === id);
const recordPath = (agent: Agent, app: TestApp) =>
  join(agent.workspace, 'apps', app.id, 'images.json');
const readEntries = async (agent: Agent, app: TestApp) =>
  (await readRecord(recordPath(agent, app))).entries;

interface LogLine {
  line: string;
  stream: string;
  afterResult: boolean;
}

function logLinesOf(agent: Agent, requestId: string): LogLine[] {
  const lines: LogLine[] = [];
  let afterResult = false;
  for (const message of repliesTo(agent, requestId)) {
    if (message.type === 'deployment.result') afterResult = true;
    if (message.type === 'deployment.log') {
      for (const entry of message.payload.lines) {
        lines.push({ line: entry.line, stream: entry.stream, afterResult });
      }
    }
  }
  return lines;
}

const cleanupLines = (lines: LogLine[]) =>
  lines.filter((l) => l.stream === 'system' && l.line.startsWith('image cleanup:'));
const warningLines = (lines: LogLine[]) =>
  lines.filter((l) => l.stream === 'system' && l.line.startsWith('image cleanup warning:'));

interface Deployed {
  deploymentId: DeploymentId;
  requestId: string;
  webContainerId: string;
  lines: LogLine[];
}

interface DeployOptions {
  deploymentId?: DeploymentId;
  retention?: unknown;
  /** Default `compose.yaml`, whose builds take the default names. */
  composeFile?: 'compose.yaml' | 'compose.named.yaml' | 'compose.retry.yaml';
  /** Variables of the app, merged over the two the platform sends. */
  env?: Record<string, string>;
  /** Default `deploy-<deployment id>`; a second attempt of a deployment takes its own. */
  requestId?: string;
  /** Wait for the cleanup line after the result when a retention part is given. Default true. */
  waitForCleanup?: boolean;
}

function sendDeploy(agent: Agent, app: TestApp, options: DeployOptions): DeploymentId {
  const deploymentId = options.deploymentId ?? generateId('dep');
  const payload: DeployPayload = {
    deploymentId,
    app: { id: app.id, slug: app.slug },
    source: {
      cloneUrl,
      ref: 'v1.0.0',
      commitSha,
      authorization: 'basic dGVzdDp0ZXN0LXRva2VuLXZhbHVl',
    },
    build: { kind: 'compose', composeFiles: [options.composeFile ?? 'compose.yaml'] },
    // The two platform variables the compose files read, as the server sends them.
    env: { LAUNCHWAY_APP_ID: app.id, LAUNCHWAY_DEPLOYMENT_ID: deploymentId, ...options.env },
    routes: [],
    attach: [],
    network: { proxyNetwork, publishOnIp: '127.0.0.1' },
    ...(options.retention === undefined ? {} : { retention: options.retention }),
  };
  const id = options.requestId ?? `deploy-${deploymentId}`;
  agent.request({ id, type: 'deploy', payload });
  return deploymentId;
}

const resultOf = (agent: Agent, requestId: string) =>
  waitFor(() => repliesTo(agent, requestId).find((m) => m.type === 'deployment.result'));

async function finishDeploy(agent: Agent, requestId: string): Promise<{ web: string }> {
  const result = await resultOf(agent, requestId);
  if (result.type !== 'deployment.result' || result.payload.outcome !== 'succeeded') {
    const lines = logLinesOf(agent, requestId).map((l) => l.line);
    throw new Error(`deployment failed: ${JSON.stringify(result.payload)}\n${lines.join('\n')}`);
  }
  const web = result.payload.services.find((s) => s.service === 'web');
  if (!web) throw new Error('the deployment has no web service');
  if (!web.containerId) throw new Error('the web service has no container');
  return { web: web.containerId };
}

async function failDeploy(agent: Agent, app: TestApp, options: DeployOptions): Promise<void> {
  const deploymentId = sendDeploy(agent, app, options);
  const result = await resultOf(agent, options.requestId ?? `deploy-${deploymentId}`);
  expect(result).toMatchObject({ payload: { deploymentId, outcome: 'failed' } });
}

async function deploy(agent: Agent, app: TestApp, options: DeployOptions = {}): Promise<Deployed> {
  const deploymentId = sendDeploy(agent, app, options);
  const requestId = options.requestId ?? `deploy-${deploymentId}`;
  const { web } = await finishDeploy(agent, requestId);
  if (options.retention !== undefined && options.waitForCleanup !== false) {
    // The cleanup after a success writes its line after the result.
    await waitFor(
      () => cleanupLines(logLinesOf(agent, requestId)).some((l) => l.afterResult) || undefined,
      120_000,
    );
  }
  return { deploymentId, requestId, webContainerId: web, lines: logLinesOf(agent, requestId) };
}

/** What the server would send: the newest `keep` earlier deployments (newest first). */
function retentionFor(keep: number, earlierNewestFirst: readonly string[]) {
  return { keep, keepDeploymentIds: earlierNewestFirst.slice(0, keep) };
}

/** A runner that holds every `image rm` until its signal aborts. */
function holdingRunner(state: { held: boolean; aborted: boolean }): Runner {
  return (command, args, options) => {
    if (command === 'docker' && args[0] === 'image' && args[1] === 'rm') {
      const signal = options?.signal;
      if (!signal) return Promise.reject(new Error('image rm ran without a signal'));
      state.held = true;
      return new Promise((resolve) => {
        const done = () => {
          state.aborted = true;
          resolve({ code: null, signal: null, stdout: '', aborted: true, timedOut: false });
        };
        if (signal.aborted) done();
        else signal.addEventListener('abort', done, { once: true });
      });
    }
    return runProcess(command, args, options);
  };
}

/** A runner that runs every command and keeps its arguments. */
function recordingRunner(calls: string[][]): Runner {
  return (command, args, options) => {
    calls.push([command, ...args]);
    return runProcess(command, args, options);
  };
}

async function runningContainers(app: TestApp): Promise<string> {
  return docker('ps', '--quiet', '--filter', `label=com.docker.compose.project=${app.project}`);
}

const idsOf = (entries: { deploymentId: string; imageIds: string[] }[], deploymentId: string) =>
  entries.find((e) => e.deploymentId === deploymentId)?.imageIds ?? [];

/** The recorded image of one service of a deployment. */
async function imageOfService(ids: readonly string[], service: string): Promise<string> {
  for (const id of ids) {
    if ((await imageLabels(id))['launchway.service'] === service) return id;
  }
  throw new Error(`no recorded image of the service ${service}`);
}

const removalsIn = (calls: string[][]) => calls.filter((c) => c[1] === 'image' && c[2] === 'rm');

const idOf = (reference: string) =>
  docker('image', 'inspect', '--format', '{{.Id}}', '--', reference);

/** A registry of this file on a free port of 127.0.0.1; returns its address. */
async function startRegistry(): Promise<string> {
  const name = `launchway-it-${suffix}-registry`;
  containers.push(name);
  await docker('run', '--detach', '--name', name, '--publish', '127.0.0.1::5000', REGISTRY_IMAGE);
  const [address = ''] = (await docker('port', name, '5000/tcp')).split('\n');
  const started = Date.now();
  while (
    !(await fetch(`http://${address}/v2/`).then(
      (response) => response.ok,
      () => false,
    ))
  ) {
    if (Date.now() - started > 60_000) throw new Error('the registry did not answer');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return address;
}

const afterResultLine = (lines: LogLine[]) =>
  cleanupLines(lines).find((l) => l.afterResult)?.line ?? '';

async function forceRemove(id: string): Promise<void> {
  await exec('docker', ['image', 'rm', '--force', '--no-prune', '--', id]).catch(() => undefined);
}

beforeAll(async () => {
  if (!gate) return;
  await docker('version', '--format', '{{.Server.Version}}');
  tmp = await mkdtemp(join(tmpdir(), 'launchway-image-cleanup-it-'));
  await createFixtureRepository();
  await docker('pull', '--quiet', BUILD_BASE);
  await docker('pull', '--quiet', PULLED_IMAGE);
}, LONG);

afterAll(async () => {
  if (!gate) return;
  for (const agent of agents) {
    await agent.runtime.shutdown(1_000).catch(() => undefined);
    await agent.connection.stop().catch(() => undefined);
    await new Promise<void>((resolve) => agent.plane.server.close(() => resolve()));
  }
  for (const name of containers)
    await exec('docker', ['rm', '--force', name]).catch(() => undefined);
  for (const app of apps) {
    await exec(
      'docker',
      ['compose', '-p', app.project, 'down', '--volumes', '--remove-orphans', '--timeout', '1'],
      { cwd: tmpdir() },
    ).catch(() => undefined);
  }
  await exec('docker', ['network', 'rm', proxyNetwork]).catch(() => undefined);
  // Images this file made, then every image that carries one of its generated app ids. By id or
  // tag of its own only; no prune of any kind.
  for (const tag of ownTags)
    await exec('docker', ['image', 'rm', '--force', '--no-prune', tag]).catch(() => undefined);
  for (let pass = 0; pass < 2; pass += 1) {
    for (const app of apps) {
      const listed = await docker(
        'image',
        'ls',
        '--all',
        '--quiet',
        '--no-trunc',
        '--filter',
        `label=launchway.app=${app.id}`,
      ).catch(() => '');
      for (const id of new Set(listed.split('\n').filter((line) => line.length > 0))) {
        await forceRemove(id);
      }
    }
  }
  if (tmp) await rm(tmp, { recursive: true, force: true });
}, LONG);

it.runIf(optedIn)(
  'fails instead of skipping when the opt-in is set off a GitHub-hosted runner',
  () => {
    expect(gate).toBe(true);
  },
);

describe.runIf(gate)('image cleanup against a real daemon', () => {
  describe('three deployments at keep 2, with images the platform did not build', () => {
    const app = newAppLazily();
    let agent: Agent;
    let x: string;
    let r1: string;
    let sideId: string;
    let ids: string[] = [];
    /** The labels of the first deployment's images, read before the third deployment removes them. */
    let firstLabels: Record<string, string>[] = [];
    let first: Deployed;
    let afterFirst: { deploymentId: string; imageIds: string[]; names: string[] }[];
    let afterThird: { deploymentId: string; imageIds: string[] }[];
    let second: Deployed;
    let third: Deployed;

    beforeAll(async () => {
      agent = await startAgent();
      const other = newApp();
      x = await buildOutside(app().id, generateId('dep'));
      const firstId = generateId('dep');
      // The deployment id of the first deployment is known before it exists: R1 forges it.
      r1 = await buildOutside(other.id, firstId);
      sideId = await docker('image', 'inspect', '--format', '{{.Id}}', PULLED_IMAGE);
      const composeFile = 'compose.named.yaml';
      first = await deploy(agent, app(), {
        composeFile,
        deploymentId: firstId,
        retention: retentionFor(2, []),
      });
      afterFirst = await readEntries(agent, app());
      ids = [...idsOf(afterFirst, firstId)];
      firstLabels = await Promise.all(ids.map(imageLabels));
      second = await deploy(agent, app(), {
        composeFile,
        retention: retentionFor(2, [first.deploymentId]),
      });
      third = await deploy(agent, app(), {
        composeFile,
        retention: retentionFor(2, [second.deploymentId, first.deploymentId]),
      });
      afterThird = await readEntries(agent, app());
    }, LONG);

    it('records only the images its own build made', async () => {
      expect(ids).toHaveLength(2);
      const services: string[] = [];
      for (const labels of firstLabels) {
        expect(labels['launchway.app']).toBe(app().id);
        expect(labels['launchway.deployment']).toBe(first.deploymentId);
        services.push(labels['launchway.service'] ?? '');
      }
      expect(services.sort()).toEqual(['web', 'worker']);
      expect(afterFirst.map((e) => e.deploymentId)).toEqual([first.deploymentId]);
      for (const foreign of [sideId, x, r1]) expect(ids).not.toContain(foreign);
      expect([...(afterFirst[0]?.names ?? [])].sort()).toEqual(
        ['web', 'worker'].map(
          (service) => `launchway-it-${app().id}-${service}:${first.deploymentId}`,
        ),
      );
    });

    it("the override's build labels win over the repository's, short and list form", async () => {
      for (const labels of firstLabels) {
        expect(labels['launchway.deployment']).toBe(first.deploymentId);
        expect(labels['launchway.deployment']).not.toBe(repositoryDeploymentLabel);
      }
    });

    it("an image with this deployment's id but another app's label is not recorded", () => {
      for (const entry of afterFirst) expect(entry.imageIds).not.toContain(r1);
    });

    it("an image with this app's label but another deployment's id is not recorded", () => {
      for (const entry of afterFirst) expect(entry.imageIds).not.toContain(x);
    });

    it('only recorded ids are removed', async () => {
      expect(await existing(ids)).toEqual([false, false]);
      expect(await existing([x, r1])).toEqual([true, true]);
      expect(afterThird.map((e) => e.deploymentId)).not.toContain(first.deploymentId);
      expect(afterResultLine(third.lines)).toContain(
        'removed 2 of older deployments (0 in use, 0 gone, 0 still tagged, 0 unknown)',
      );
    });

    it('the newest deployments are spared', async () => {
      for (const deployed of [second, third]) {
        const recorded = idsOf(afterThird, deployed.deploymentId);
        expect(recorded).toHaveLength(2);
        expect(await existing(recorded)).toEqual([true, true]);
      }
      expect(afterResultLine(third.lines)).toMatch(/spared: the newest 2 deployments/);
    });

    it('a pulled image stays and is never recorded', async () => {
      expect(await exists(sideId)).toBe(true);
      for (const entry of afterThird) expect(entry.imageIds).not.toContain(sideId);
      for (const entry of afterFirst) expect(entry.imageIds).not.toContain(sideId);
    });
  });

  describe('three deployments at keep 2, with builds that take the default names', () => {
    it(
      'an older default-named build leaves the node and the record whichever way the engine treats it',
      async () => {
        const agent = await startAgent();
        const app = newApp();
        const first = await deploy(agent, app, { retention: retentionFor(2, []) });
        const firstIds = idsOf(await readEntries(agent, app), first.deploymentId);
        expect(firstIds).toHaveLength(2);
        const second = await deploy(agent, app, {
          retention: retentionFor(2, [first.deploymentId]),
        });
        const third = await deploy(agent, app, {
          retention: retentionFor(2, [second.deploymentId, first.deploymentId]),
        });

        expect(await existing(firstIds)).toEqual([false, false]);
        const recorded = (await readEntries(agent, app)).map((e) => e.deploymentId);
        expect(recorded).not.toContain(first.deploymentId);
        expect(recorded).toContain(second.deploymentId);
        // The platform removes them, or the engine dropped them already: the split is its own.
        const counts = afterResultLine(third.lines).match(
          /removed (\d+) of older deployments \(\d+ in use, (\d+) gone, \d+ still tagged, (\d+) unknown\)/,
        );
        expect(counts).not.toBeNull();
        expect(Number(counts?.[1]) + Number(counts?.[2])).toBe(2);
        expect(Number(counts?.[3])).toBe(0);
        for (const deployed of [first, second, third]) {
          expect(warningLines(deployed.lines)).toEqual([]);
        }
      },
      LONG,
    );
  });

  describe('a committed image', () => {
    it(
      'an image committed from a platform container stays',
      async () => {
        const agent = await startAgent();
        const app = newApp();
        const composeFile = 'compose.named.yaml';
        const first = await deploy(agent, app, { composeFile, retention: retentionFor(1, []) });
        counter += 1;
        const tag = `launchway-it-${suffix}-commit-${counter}:test`;
        ownTags.push(tag);
        await docker('commit', first.webContainerId, tag);
        const committed = await docker('image', 'inspect', '--format', '{{.Id}}', tag);
        // On the classic store the commit also makes the source image a parent, so its removal is
        // refused and warned; the containerd store removes it. Neither is asserted.
        const second = await deploy(agent, app, {
          composeFile,
          retention: retentionFor(1, [first.deploymentId]),
        });
        expect(second.deploymentId).not.toBe(first.deploymentId);
        expect(await exists(committed)).toBe(true);
        for (const entry of await readEntries(agent, app)) {
          expect(entry.imageIds).not.toContain(committed);
        }
      },
      LONG,
    );
  });

  describe('images in use by containers, with keep 1', () => {
    const app = newAppLazily();
    let agent: Agent;
    let stoppedName: string;
    let runningName: string;
    let webId: string;
    let workerId: string;
    let first: Deployed;
    let second: Deployed;
    let third: Deployed;

    const composeFile = 'compose.named.yaml';

    beforeAll(async () => {
      agent = await startAgent();
      first = await deploy(agent, app(), { composeFile, retention: retentionFor(1, []) });
      const recorded = idsOf(await readEntries(agent, app()), first.deploymentId);
      webId = await imageOfService(recorded, 'web');
      workerId = await imageOfService(recorded, 'worker');
      stoppedName = `launchway-it-${suffix}-stopped`;
      runningName = `launchway-it-${suffix}-running`;
      containers.push(stoppedName, runningName);
      // S: created, never started. U: running, outside the platform.
      await docker('create', '--name', stoppedName, webId);
      await docker('run', '--detach', '--name', runningName, workerId, 'sleep', '3600');
      second = await deploy(agent, app(), {
        composeFile,
        retention: retentionFor(1, [first.deploymentId]),
      });
    }, LONG);

    it('an image of a stopped container is refused quietly and removed once the container is gone', async () => {
      const line = afterResultLine(second.lines);
      expect(line).toMatch(/\(2 in use, 0 gone, 0 still tagged, 0 unknown\)/);
      expect(warningLines(second.lines)).toEqual([]);
      expect(await exists(webId)).toBe(true);

      await docker('rm', '--force', stoppedName);
      third = await deploy(agent, app(), {
        composeFile,
        retention: retentionFor(1, [second.deploymentId]),
      });
      expect(await exists(webId)).toBe(false);
      expect(warningLines(third.lines)).toEqual([]);
    });

    it('an image of a running container outside the platform is refused quietly', async () => {
      expect(await exists(workerId)).toBe(true);
      expect(await docker('inspect', '--format', '{{.State.Running}}', runningName)).toBe('true');
      expect(warningLines(second.lines)).toEqual([]);
      expect(warningLines(third.lines)).toEqual([]);
    });
  });

  describe('a cleanup step that is held', () => {
    async function holdAfterSecondDeployment() {
      const state = { held: false, aborted: false };
      const agent = await startAgent(holdingRunner(state));
      const app = newApp();
      const composeFile = 'compose.named.yaml';
      const first = await deploy(agent, app, { composeFile, retention: retentionFor(1, []) });
      const before = idsOf(await readEntries(agent, app), first.deploymentId);
      const secondId = sendDeploy(agent, app, {
        composeFile,
        retention: retentionFor(1, [first.deploymentId]),
      });
      await finishDeploy(agent, `deploy-${secondId}`);
      await waitFor(() => state.held || undefined, 120_000);
      return { state, agent, app, before };
    }

    it(
      'stop reaches a running cleanup step',
      async () => {
        const { state, agent, app, before } = await holdAfterSecondDeployment();
        expect(before).toHaveLength(2);
        agent.request({
          id: 'stop-held',
          type: 'stop',
          payload: { appId: app.id, slug: app.slug },
        });
        // The Stop reaches the held step at once; the compose stop after it takes as long as the
        // containers need (the request's own 60 s shutdown timeout), so its reply gets longer.
        await waitFor(() => state.aborted || undefined, 20_000);
        await waitFor(
          () => repliesTo(agent, 'stop-held').find((m) => m.type === 'app.status'),
          180_000,
        );
        expect(await runningContainers(app)).toBe('');
        const kept = (await readEntries(agent, app)).flatMap((e) => e.imageIds);
        for (const id of before) expect(kept).toContain(id);
      },
      LONG,
    );

    it(
      'shutdown ends a running cleanup step at once',
      async () => {
        const { state, agent, app, before } = await holdAfterSecondDeployment();
        const started = Date.now();
        await agent.runtime.shutdown(15_000);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(state.aborted).toBe(true);
        const kept = (await readEntries(agent, app)).flatMap((e) => e.imageIds);
        for (const id of before) expect(kept).toContain(id);
      },
      LONG,
    );
  });

  describe('previews', () => {
    it(
      'removing a preview with removeImages removes its recorded images',
      async () => {
        const agent = await startAgent();
        const app = newApp();
        // A preview's deploy message carries no retention.
        const deployed = await deploy(agent, app);
        const ids = idsOf(await readEntries(agent, app), deployed.deploymentId);
        expect(ids).toHaveLength(2);
        expect(await existing(ids)).toEqual([true, true]);

        agent.request({
          id: 'remove-preview',
          type: 'remove',
          payload: { appId: app.id, slug: app.slug, removeVolumes: true, removeImages: true },
        });
        await waitFor(
          () => repliesTo(agent, 'remove-preview').find((m) => m.type === 'app.status'),
          180_000,
        );
        expect(await existing(ids)).toEqual([false, false]);
        await expect(stat(join(agent.workspace, 'apps', app.id))).rejects.toThrow();
      },
      LONG,
    );
  });

  describe('messages without a usable retention part', () => {
    const app = newAppLazily();
    let agent: Agent;
    let first: Deployed;
    let second: Deployed;
    let third: Deployed;
    let firstIds: string[] = [];

    beforeAll(async () => {
      agent = await startAgent();
      const composeFile = 'compose.named.yaml';
      first = await deploy(agent, app(), { composeFile });
      firstIds = idsOf(await readEntries(agent, app()), first.deploymentId);
      second = await deploy(agent, app(), { composeFile });
      // Unreadable: it writes a skip line before the build and no cleanup line at all.
      third = await deploy(agent, app(), {
        composeFile,
        retention: { keep: 'two' },
        waitForCleanup: false,
      });
    }, LONG);

    it('nothing is removed without retention in the deploy message', async () => {
      expect(firstIds).toHaveLength(2);
      expect(cleanupLines(first.lines)).toEqual([]);
      expect(cleanupLines(second.lines)).toEqual([]);
      expect(await existing(firstIds)).toEqual([true, true]);
    });

    it('an unreadable retention part leaves its line in the log', async () => {
      const skipped = third.lines.filter(
        (l) =>
          l.stream === 'system' &&
          l.line.startsWith(
            'image cleanup skipped: the retention part of this message could not be read',
          ),
      );
      expect(skipped).toHaveLength(1);
      expect(cleanupLines(third.lines)).toEqual([]);
      expect(await existing(firstIds)).toEqual([true, true]);
    });
  });

  describe('an image that someone else named', () => {
    it(
      'an image that carries a name its build did not give it stays, and no removal is asked for it',
      async () => {
        const calls: string[][] = [];
        const agent = await startAgent(recordingRunner(calls));
        const app = newApp();
        const composeFile = 'compose.named.yaml';
        const first = await deploy(agent, app, { composeFile, retention: retentionFor(1, []) });
        const recorded = idsOf(await readEntries(agent, app), first.deploymentId);
        const webId = await imageOfService(recorded, 'web');
        const foreign = `launchway-it-${suffix}-foreign:test`;
        ownTags.push(foreign);
        await docker('tag', webId, foreign);
        // The build's own name goes, so the name given outside the platform is the only one left.
        await docker('image', 'rm', `launchway-it-${app.id}-web:${first.deploymentId}`);

        const second = await deploy(agent, app, {
          composeFile,
          retention: retentionFor(1, [first.deploymentId]),
        });

        const removals = calls.filter((c) => c[1] === 'image' && c[2] === 'rm');
        expect(removals).toHaveLength(1);
        expect(removals.flat()).not.toContain(webId);
        expect(await exists(webId)).toBe(true);
        expect(idsOf(await readEntries(agent, app), first.deploymentId)).toEqual([webId]);
        expect(afterResultLine(second.lines)).toContain(
          'removed 1 of older deployments (0 in use, 0 gone, 1 still tagged, 0 unknown)',
        );
        const warned = warningLines(second.lines);
        expect(warned).toHaveLength(1);
        expect(warned[0]?.line).toContain('carries a name its build did not give it');
      },
      LONG,
    );
  });

  describe('a deployment that takes two attempts, with keep 1', () => {
    const app = newAppLazily();
    const calls: string[][] = [];
    const given = `launchway-it-${suffix}-between:test`;
    let agent: Agent;
    let deploymentId: DeploymentId;
    let webId: string;
    let commits: string[] = [];
    let attempt: Deployed;
    let afterAttempt: { deploymentId: string; imageIds: string[] }[];
    let afterNext: { deploymentId: string; imageIds: string[]; names: string[] }[];

    beforeAll(async () => {
      agent = await startAgent(recordingRunner(calls));
      deploymentId = generateId('dep');
      const composeFile = 'compose.retry.yaml';
      await failDeploy(agent, app(), {
        composeFile,
        deploymentId,
        requestId: 'attempt-1',
        env: { LAUNCHWAY_IT_SIDE_IMAGE: MISSING_IMAGE },
        retention: retentionFor(1, []),
      });
      webId = await imageOfService(idsOf(await readEntries(agent, app()), deploymentId), 'web');

      // Between the attempts: a name of someone's own, and two commits of a container of the image.
      const committed = `launchway-it-${suffix}-between-commit:test`;
      const source = `launchway-it-${suffix}-between-source`;
      ownTags.push(given, committed);
      containers.push(source);
      await docker('tag', webId, given);
      await docker('create', '--name', source, webId);
      await docker('commit', source, committed);
      // Without a name; it carries the app's label, by which the clean-up of this file finds it.
      const unnamed = await docker('commit', source);
      await docker('rm', source);
      commits = [await idOf(committed), unnamed];

      attempt = await deploy(agent, app(), {
        composeFile,
        deploymentId,
        requestId: 'attempt-2',
        env: { LAUNCHWAY_IT_SIDE_IMAGE: PULLED_IMAGE },
        retention: retentionFor(1, []),
      });
      afterAttempt = await readEntries(agent, app());
      await deploy(agent, app(), {
        composeFile,
        env: { LAUNCHWAY_IT_SIDE_IMAGE: PULLED_IMAGE },
        retention: retentionFor(1, [deploymentId]),
      });
      afterNext = await readEntries(agent, app());
    }, LONG);

    it('a name given between two attempts of a deployment keeps its image', async () => {
      expect(await exists(webId)).toBe(true);
      expect(await idOf(given)).toBe(webId);
      expect(removalsIn(calls).flat()).not.toContain(webId);
      const entry = afterNext.find((e) => e.deploymentId === deploymentId);
      expect([...(entry?.names ?? [])].sort()).toEqual(
        ['web', 'worker'].map((service) => `${app().project}-${service}:latest`),
      );
    });

    it('an image committed between two attempts is never recorded or removed', async () => {
      expect(await existing(commits)).toEqual([true, true]);
      for (const id of commits) {
        for (const entry of [...afterAttempt, ...afterNext])
          expect(entry.imageIds).not.toContain(id);
        expect(removalsIn(calls).flat()).not.toContain(id);
      }
      expect(warningLines(attempt.lines).map((l) => l.line)).toContainEqual(
        expect.stringContaining(
          "carry this deployment's labels but none of the names its build gives",
        ),
      );
    });
  });

  describe('references and uses from outside the platform, with keep 1', () => {
    const composeFile = 'compose.named.yaml';

    async function firstDeployment() {
      const calls: string[][] = [];
      const agent = await startAgent(recordingRunner(calls));
      const app = newApp();
      const first = await deploy(agent, app, { composeFile, retention: retentionFor(1, []) });
      const recorded = idsOf(await readEntries(agent, app), first.deploymentId);
      const webId = await imageOfService(recorded, 'web');
      const workerId = await imageOfService(recorded, 'worker');
      const nameOf = (service: string) => `launchway-it-${app.id}-${service}:${first.deploymentId}`;
      const next = (earlier: Deployed) =>
        deploy(agent, app, { composeFile, retention: retentionFor(1, [earlier.deploymentId]) });
      return { calls, first, webId, workerId, nameOf, next };
    }

    it(
      'an image that another repository references by digest stays',
      async () => {
        const { calls, first, webId, nameOf, next } = await firstDeployment();
        const repository = `${await startRegistry()}/launchway-it-${suffix}/other`;
        const pushed = `${repository}:test`;
        ownTags.push(pushed);
        await docker('tag', webId, pushed);
        await docker('push', '--quiet', pushed);
        const digests = JSON.parse(
          await docker('image', 'inspect', '--format', '{{json .RepoDigests}}', '--', webId),
        ) as string[];
        const reference = digests.find((digest) => digest.startsWith(`${repository}@`)) ?? '';
        expect(reference).not.toBe('');
        ownTags.push(reference);
        await docker('image', 'rm', pushed);
        await docker('pull', '--quiet', reference);
        // The build's own name goes, so the digest reference is the only one left.
        await docker('image', 'rm', nameOf('web'));
        expect(await idOf(reference)).toBe(webId);

        const second = await next(first);

        expect(removalsIn(calls)).toHaveLength(1);
        expect(removalsIn(calls).flat()).not.toContain(webId);
        expect(await exists(webId)).toBe(true);
        expect(afterResultLine(second.lines)).toContain(
          'removed 1 of older deployments (0 in use, 0 gone, 1 still tagged, 0 unknown)',
        );
        const warned = warningLines(second.lines);
        expect(warned).toHaveLength(1);
        expect(warned[0]?.line).toContain('carries a name its build did not give it');
      },
      LONG,
    );

    it(
      'an image that a container mounts stays until the container is gone',
      async () => {
        const { calls, first, webId, workerId, nameOf, next } = await firstDeployment();
        const running = `launchway-it-${suffix}-mount-running`;
        const created = `launchway-it-${suffix}-mount-created`;
        containers.push(running, created);
        const mount = (source: string) => ['--mount', `type=image,source=${source},target=/m`];
        await docker(
          ...['run', '--detach', '--name', running, ...mount(webId)],
          ...[PULLED_IMAGE, 'sleep', '3600'],
        );
        await docker(
          ...['create', '--name', created, ...mount(nameOf('worker'))],
          ...[PULLED_IMAGE, 'sleep', '3600'],
        );

        const second = await next(first);

        expect(removalsIn(calls)).toEqual([]);
        expect(await existing([webId, workerId])).toEqual([true, true]);
        expect(afterResultLine(second.lines)).toContain(
          'removed 0 of older deployments (2 in use, 0 gone, 0 still tagged, 0 unknown)',
        );
        expect(warningLines(second.lines)).toEqual([]);

        await docker('rm', '--force', running, created);
        await next(second);
        expect(await existing([webId, workerId])).toEqual([false, false]);
      },
      LONG,
    );
  });
});

/** An app created when first used inside a hook, so a skipped describe creates none. */
function newAppLazily(): () => TestApp {
  let app: TestApp | undefined;
  return () => {
    app ??= newApp();
    return app;
  };
}
