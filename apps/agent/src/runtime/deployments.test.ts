import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentToServerMessage, type DeployPayload, generateId } from '@launchway/contracts';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeploymentManager, Semaphore } from './deployments.js';
import type { Runner, RunOptions, RunResult } from './exec.js';
import { readRecord, writeRecord } from './image-cleanup.js';
import { Workspace } from './workspace.js';

const logger = pino({ level: 'silent' });
const SHA = '3f786850e387550fdab836ed7e6dc881de23001b';
const AUTH = `basic ${Buffer.from('x-access-token:ghs_supersecrettoken123').toString('base64')}`;

interface Call {
  command: string;
  args: string[];
  options: RunOptions;
}

interface FakeDocker {
  run: Runner;
  calls: Call[];
  /** Overrides per compose subcommand (config, build, pull, up, ps) and for image, container. */
  on: Partial<Record<string, (call: Call) => Promise<Partial<RunResult>> | Partial<RunResult>>>;
  head: string;
  /** Content of the checkout's compose.yaml. */
  composeYaml: string;
}

const ok = (stdout = ''): RunResult => ({
  code: 0,
  signal: null,
  stdout,
  aborted: false,
  timedOut: false,
});

const defaultConfig = (
  services: Record<string, unknown> = { web: { image: 'nginx', networks: { default: null } } },
) => JSON.stringify({ name: 'launchway-trail', services });

function fakeDocker(): FakeDocker {
  const fake: FakeDocker = {
    calls: [],
    on: {},
    head: SHA,
    composeYaml: 'services: {}',
    run: async (command, args, options = {}) => {
      const call = { command, args: [...args], options };
      fake.calls.push(call);
      if (command === 'git') {
        if (args[0] === 'clone') {
          const dir = args.at(-1) as string;
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, 'compose.yaml'), fake.composeYaml);
          options.onStderrLine?.(`Cloning into '${dir}'... using ${AUTH}`);
        }
        if (args[0] === 'rev-parse') return ok(`${fake.head}\n`);
        return ok();
      }
      // `image` and `container` calls first: the generic route below also catches `inspect`.
      if (args[0] === 'image' || args[0] === 'container') {
        const handler = fake.on[args[0]];
        return handler ? { ...ok(), ...(await handler(call)) } : ok();
      }
      const sub = ['config', 'build', 'pull', 'up', 'ps', 'inspect', 'create'].find((name) =>
        args.includes(name),
      );
      const handler = sub ? fake.on[sub] : undefined;
      if (handler) return { ...ok(), ...(await handler(call)) };
      if (sub === 'config') return ok(defaultConfig());
      if (sub === 'ps') {
        return ok(
          `${JSON.stringify({ ID: 'c1', Name: 'launchway-trail-web-1', Service: 'web', State: 'running', Health: '', Publishers: [] })}\n`,
        );
      }
      if (sub === 'build') options.onStdoutLine?.('#1 building');
      return ok();
    },
  };
  return fake;
}

/** Resolves when the call's abort signal fires, like a killed process. */
const blockUntilAborted = (call: Call): Promise<Partial<RunResult>> =>
  new Promise((resolve) => {
    call.options.signal?.addEventListener('abort', () => resolve({ code: null, aborted: true }), {
      once: true,
    });
  });

let root: string;
let messages: AgentToServerMessage[];
let managers: DeploymentManager[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'launchway-deploy-'));
  messages = [];
  managers = [];
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

/**
 * Resolves when the app's queue is idle: its deployment and the cleanup after it have ended.
 * It aborts nothing, so the order of events in a case is the case's own.
 */
const settled = (appId: string) =>
  Promise.all(managers.map((m) => m.exclusive(appId, async () => undefined)));

function manager(fake: FakeDocker, maxConcurrentBuilds = 2, log = logger) {
  const created = new DeploymentManager({
    logger: log,
    send: (message) => messages.push(message),
    workspace: new Workspace(root),
    run: fake.run,
    env: { PATH: process.env.PATH ?? '' },
    maxConcurrentBuilds,
    imageRetryDelaysMs: [0, 0, 0],
  });
  managers.push(created);
  return created;
}

function payload(overrides: Partial<DeployPayload> = {}): DeployPayload {
  return {
    deploymentId: generateId('dep'),
    app: { id: generateId('app'), slug: 'trail' },
    source: {
      cloneUrl: 'https://github.com/acme/trail.git',
      ref: 'v1.0.0',
      commitSha: SHA,
      authorization: AUTH,
    },
    build: { kind: 'compose', composeFiles: ['compose.yaml'] },
    env: { SECRET: 'hunter2-very-secret' },
    routes: [{ service: 'web', port: 80, alias: 'trail-web' }],
    attach: [{ service: 'web', alias: 'trail-web' }],
    network: { proxyNetwork: 'launchway-proxy', publishOnIp: null },
    ...overrides,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const results = () => messages.filter((m) => m.type === 'deployment.result');
const logLines = () =>
  messages.flatMap((m) => (m.type === 'deployment.log' ? m.payload.lines.map((l) => l.line) : []));

describe('DeploymentManager', () => {
  it('acknowledges deploy requests at once, duplicates included', async () => {
    const fake = fakeDocker();
    const deployments = manager(fake);
    const job = payload();
    deployments.deploy('req-1', job);
    deployments.deploy('req-2', job);
    const acks = messages.filter((m) => m.type === 'deployment.log');
    expect(acks.map((m) => m.id)).toEqual(['req-1', 'req-2']);
    expect(logLines().slice(0, 2)).toEqual([
      'Received by the node',
      expect.stringMatching(/^Already /),
    ]);
    await waitFor(() => results().length === 1);
  });

  it('runs a deployment end to end and reports progress, logs and services', async () => {
    const fake = fakeDocker();
    const deployments = manager(fake);
    const job = payload();
    deployments.deploy('req-1', job);
    expect(deployments.activeDeploymentIds()).toEqual([job.deploymentId]);
    await waitFor(() => results().length === 1);

    expect(messages.every((m) => m.id === 'req-1')).toBe(true);
    expect(
      messages.filter((m) => m.type === 'deployment.progress').map((m) => m.payload.status),
    ).toEqual(['cloning', 'building', 'building', 'starting']);
    expect(results()[0]?.payload).toEqual({
      deploymentId: job.deploymentId,
      outcome: 'succeeded',
      services: [
        { service: 'web', containerId: 'c1', state: 'running', health: null, publishedPorts: [] },
      ],
    });
    const seqs = messages.flatMap((m) =>
      m.type === 'deployment.log' ? m.payload.lines.map((l) => l.seq) : [],
    );
    expect(seqs).toEqual(seqs.map((_, i) => i));
    expect(logLines()).toContain('#1 building');

    const steps = fake.calls.map((c) =>
      c.command === 'git'
        ? `git ${c.args[0]}`
        : c.args
            .filter(
              (a) =>
                /^[a-z]+$/.test(a) &&
                a !== 'compose' &&
                a !== 'never' &&
                a !== 'plain' &&
                a !== 'json',
            )
            .join(' '),
    );
    expect(steps).toEqual([
      'git clone',
      'git rev-parse',
      'config',
      'network inspect',
      'build',
      'image ls',
      'pull',
      'up',
      'ps',
    ]);
    const up = fake.calls.find((c) => c.args.includes('up'));
    expect(up?.args).toEqual(
      expect.arrayContaining(['-p', 'launchway-trail', '--detach', '--wait', '--remove-orphans']),
    );
    expect(up?.args.filter((a) => a.endsWith('.yaml')).map((a) => a.split('/').at(-1))).toEqual([
      'compose.yaml',
      'compose.launchway.yaml',
    ]);

    const dir = join(root, 'apps', job.app.id, job.deploymentId);
    const env = await stat(join(dir, '.env'));
    expect(env.mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, '.env'), 'utf8')).toBe("SECRET='hunter2-very-secret'\n");
    const override = JSON.parse(await readFile(join(dir, 'compose.launchway.yaml'), 'utf8'));
    expect(override.services.web.networks['launchway-proxy']).toEqual({ aliases: ['trail-web'] });

    // Never leak credentials or env values into logs; never put them in argv.
    const everything = JSON.stringify(messages);
    expect(everything).not.toContain('ghs_supersecrettoken123');
    expect(everything).not.toContain(AUTH);
    expect(everything).not.toContain('hunter2');
    expect(logLines().some((line) => line.includes('[redacted]'))).toBe(true);
    expect(JSON.stringify(fake.calls.map((c) => c.args))).not.toContain('Authorization');
    const clone = fake.calls[0];
    expect(Object.values(clone?.options.env ?? {})).toContain(`Authorization: ${AUTH}`);
    expect(deployments.activeDeploymentIds()).toEqual([]);
  });

  it('fails with policy-violation before building', async () => {
    const fake = fakeDocker();
    fake.on.config = () => ({ stdout: defaultConfig({ web: { image: 'x', privileged: true } }) });
    const deployments = manager(fake);
    deployments.deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({
      outcome: 'failed',
      error: { code: 'policy-violation', retryable: false },
      reason: 'policy',
    });
    expect(fake.calls.some((c) => c.args.includes('build'))).toBe(false);
  });

  it('applies the payload mount policy: trusted binds pass and are logged', async () => {
    const bindConfig = () => ({
      stdout: defaultConfig({
        web: {
          image: 'nginx',
          networks: { default: null },
          volumes: [{ type: 'bind', source: '/srv/data/trail', target: '/data', bind: {} }],
        },
      }),
    });
    const refused = fakeDocker();
    refused.on.config = bindConfig;
    manager(refused).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({ error: { code: 'policy-violation' } });

    messages = [];
    const trusted = fakeDocker();
    trusted.on.config = bindConfig;
    manager(trusted).deploy(
      'req-2',
      payload({ policy: { trustedMounts: true, allowedBindRoots: ['/srv/data'] } }),
    );
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({ outcome: 'succeeded' });
    expect(logLines()).toContain('trusted mount: service web bind-mounts /srv/data/trail');
  });

  it.each<[string, string, RegExp]>([
    [
      'an include of a file outside the checkout',
      'include:\n  - path: compose.yaml\n    env_file: /var/lib/launchway/apps/app_1/dep_1/.env\n',
      /^compose\.yaml: include env_file ".*" must be a relative path inside the repository/,
    ],
    [
      'an extends of a file out of the checkout',
      'services:\n  web:\n    extends: {file: ../../other/compose.yaml, service: web}\n',
      /^compose\.yaml: service "web" extends file "\.\.\/\.\.\/other\/compose\.yaml" leaves the repository/,
    ],
  ])('refuses %s before Compose reads anything', async (_label, compose, pattern) => {
    const fake = fakeDocker();
    fake.composeYaml = compose;
    manager(fake).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    const result = results()[0]?.payload;
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { code: 'policy-violation', retryable: false },
      reason: 'policy',
    });
    if (result?.outcome !== 'failed') throw new Error('expected failure');
    expect(result.error.message).toMatch(pattern);
    expect(fake.calls.filter((c) => c.command === 'docker')).toEqual([]);
  });

  it('reports a Compose file that is no valid YAML as a build failure, as before', async () => {
    const fake = fakeDocker();
    fake.composeYaml = 'services: [\n';
    manager(fake).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({
      outcome: 'failed',
      error: { code: 'internal-error', retryable: false },
      reason: 'build',
    });
    expect(fake.calls.filter((c) => c.command === 'docker')).toEqual([]);
  });

  it("masks file content quoted by compose config and redacts the agent's secrets", async () => {
    const credential = `lwya_${'n'.repeat(43)}`;
    const fake = fakeDocker();
    fake.on.config = (call) => {
      call.options.onStderrLine?.(
        `failed to read /var/lib/launchway/agent/credentials.json: line 1: unexpected character "{" in variable name ${JSON.stringify(`{"credential":"${credential}","x":"s3cr3t-value-123"}`)}`,
      );
      return { code: 1 };
    };
    fake.on.build = (call) => {
      call.options.onStdoutLine?.(`token ${credential}`);
      return {};
    };
    const deployments = new DeploymentManager({
      logger,
      send: (message) => messages.push(message),
      workspace: new Workspace(root),
      run: fake.run,
      env: { PATH: process.env.PATH ?? '' },
      secrets: () => [credential, null],
    });
    deployments.deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(logLines()).toEqual(
      expect.arrayContaining([
        'failed to read /var/lib/launchway/agent/credentials.json: line 1: unexpected character "{" in variable name "…"',
        'Quoted text in the output of docker compose config is masked: it may quote files outside the repository',
      ]),
    );
    expect(results()[0]?.payload).toMatchObject({ outcome: 'failed', reason: 'build' });
    const everything = JSON.stringify(messages);
    expect(everything).not.toContain('s3cr3t-value-123');
    expect(everything).not.toContain(credential);

    messages = [];
    fake.on.config = undefined;
    deployments.deploy('req-2', payload());
    await waitFor(() => results().length === 1);
    expect(logLines()).toContain('token [redacted]');
    expect(JSON.stringify(messages)).not.toContain(credential);
  });

  it('fails with the last log lines when a command fails', async () => {
    const fake = fakeDocker();
    fake.on.build = (call) => {
      call.options.onStderrLine?.(
        'ERROR: failed to solve: process "/bin/sh -c make" did not complete',
      );
      return { code: 1 };
    };
    const deployments = manager(fake);
    deployments.deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    const result = results()[0]?.payload;
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { code: 'internal-error', retryable: false },
      reason: 'build',
    });
    if (result?.outcome !== 'failed') throw new Error('expected failure');
    expect(result.error.message).toMatch(/docker compose build/);
    expect(result.error.message).toMatch(/failed to solve/);
  });

  it('reports image-not-found when the registry does not have the image yet', async () => {
    const fake = fakeDocker();
    fake.on.pull = (call) => {
      call.options.onStderrLine?.(' web Error manifest unknown');
      call.options.onStderrLine?.('Error response from daemon: manifest unknown');
      return { code: 18 };
    };
    manager(fake).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    const result = results()[0]?.payload;
    expect(result).toMatchObject({
      outcome: 'failed',
      error: {
        retryable: true,
        message: expect.stringMatching(/^Image not found in the registry/),
      },
      reason: 'image-not-found',
    });
    expect(fake.calls.some((c) => c.args.includes('up'))).toBe(false);
  });

  it('tries a pull again that failed like a daemon error, and not a pull that was denied', async () => {
    const fake = fakeDocker();
    let pulls = 0;
    fake.on.pull = (call) => {
      if (++pulls === 1) {
        call.options.onStderrLine?.(
          'Error response from daemon: unable to lease content: lease does not exist: not found',
        );
        return { code: 1 };
      }
      return {};
    };
    manager(fake).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(pulls).toBe(2);
    expect(results()[0]?.payload).toMatchObject({ outcome: 'succeeded' });

    const denied = fakeDocker();
    let attempts = 0;
    denied.on.pull = (call) => {
      attempts += 1;
      call.options.onStderrLine?.('pull access denied for acme/app');
      return { code: 1 };
    };
    manager(denied).deploy('req-2', payload());
    await waitFor(() => results().length === 2);
    expect(attempts).toBe(1);
  });

  it('reports start when compose up fails', async () => {
    const fake = fakeDocker();
    fake.on.up = (call) => {
      call.options.onStderrLine?.('dependency failed to start: container web is unhealthy');
      return { code: 1 };
    };
    manager(fake).deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({ outcome: 'failed', reason: 'start' });
  });

  it('fails cleanly when a program cannot be started', async () => {
    const fake = fakeDocker();
    fake.on.config = () => {
      throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    };
    const deployments = manager(fake);
    deployments.deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toMatchObject({
      outcome: 'failed',
      error: {
        code: 'internal-error',
        retryable: true,
        message: expect.stringMatching(/Could not start docker \(ENOENT\)/),
      },
    });
  });

  it('fetches the commit when the ref moved since it was resolved', async () => {
    const fake = fakeDocker();
    fake.head = 'b'.repeat(40);
    fake.on.config = () => {
      fake.head = SHA;
      return { stdout: defaultConfig() };
    };
    let revParses = 0;
    const run = fake.run;
    fake.run = async (command, args, options) => {
      if (command === 'git' && args[0] === 'rev-parse' && ++revParses === 2) fake.head = SHA;
      return run(command, args, options);
    };
    const deployments = manager(fake);
    deployments.deploy('req-1', payload());
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload.outcome).toBe('succeeded');
    expect(fake.calls.filter((c) => c.command === 'git').map((c) => c.args[0])).toEqual([
      'clone',
      'rev-parse',
      'fetch',
      'checkout',
      'rev-parse',
    ]);
  });

  it('cancels a running deployment by killing its process', async () => {
    const fake = fakeDocker();
    fake.on.up = blockUntilAborted;
    const deployments = manager(fake);
    const job = payload();
    deployments.deploy('req-1', job);
    await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
    expect(deployments.cancel(job.deploymentId)).toBe(true);
    await waitFor(() => results().length === 1);
    expect(results()[0]?.payload).toEqual({ deploymentId: job.deploymentId, outcome: 'cancelled' });
    expect(deployments.cancel(job.deploymentId)).toBe(false);
  });

  it('stops reporting a deployment as active once its result is sent', async () => {
    const fake = fakeDocker();
    fake.on.up = blockUntilAborted;
    let releasePrune: () => void = () => {};
    const pruning = new Promise<void>((resolve) => {
      releasePrune = resolve;
    });
    class SlowPruneWorkspace extends Workspace {
      override async prune(...args: Parameters<Workspace['prune']>): Promise<string[]> {
        await pruning;
        return super.prune(...args);
      }
    }
    const deployments = new DeploymentManager({
      logger,
      send: (message) => messages.push(message),
      workspace: new SlowPruneWorkspace(root),
      run: fake.run,
      env: { PATH: process.env.PATH ?? '' },
    });
    const job = payload();
    deployments.deploy('req-1', job);
    await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
    expect(deployments.cancel(job.deploymentId)).toBe(true);
    await waitFor(() => results().length === 1);
    // The run is still pruning old checkouts, but the deployment is already terminal.
    expect(deployments.cancel(job.deploymentId)).toBe(false);
    expect(deployments.activeDeploymentIds()).toEqual([]);
    releasePrune();
    await deployments.cancelApp(job.app.id);
    expect(results()).toHaveLength(1);
  });

  it('queues deployments of the same app and cancels queued ones immediately', async () => {
    const fake = fakeDocker();
    fake.on.up = blockUntilAborted;
    const deployments = manager(fake);
    const app = { id: generateId('app'), slug: 'trail' };
    const first = payload({ app });
    const second = payload({ app });
    const third = payload({ app });
    deployments.deploy('req-1', first);
    deployments.deploy('req-2', second);
    deployments.deploy('req-3', third);
    deployments.deploy('req-dup', third);
    await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
    expect(fake.calls.filter((c) => c.args[0] === 'clone')).toHaveLength(1);
    expect(deployments.activeDeploymentIds()).toHaveLength(3);

    deployments.cancel(second.deploymentId);
    expect(results().map((m) => m.payload)).toEqual([
      { deploymentId: second.deploymentId, outcome: 'cancelled' },
    ]);

    deployments.cancel(first.deploymentId);
    await waitFor(() => fake.calls.filter((c) => c.args.includes('up')).length === 2);
    expect(fake.calls.filter((c) => c.args[0] === 'clone')).toHaveLength(2);
    deployments.cancel(third.deploymentId);
    await waitFor(() => results().length === 3);
    expect(results().map((m) => m.id)).toEqual(['req-2', 'req-1', 'req-3']);
  });

  it('limits concurrent builds per node', async () => {
    const fake = fakeDocker();
    let running = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    fake.on.build = () =>
      new Promise((resolve) => {
        running += 1;
        peak = Math.max(peak, running);
        releases.push(() => {
          running -= 1;
          resolve({});
        });
      });
    const deployments = manager(fake, 2);
    for (let i = 0; i < 3; i += 1)
      deployments.deploy(`req-${i}`, payload({ app: { id: generateId('app'), slug: `app${i}` } }));
    await waitFor(() => releases.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(running).toBe(2);
    releases.shift()?.();
    await waitFor(() => releases.length === 2);
    for (const release of releases.splice(0)) release();
    await waitFor(() => releases.length === 0 && results().length === 3);
    expect(peak).toBe(2);
  });

  it('on shutdown fails queued deployments and interrupts running ones after the grace period', async () => {
    const fake = fakeDocker();
    fake.on.up = blockUntilAborted;
    const deployments = manager(fake);
    const app = { id: generateId('app'), slug: 'trail' };
    const running = payload({ app });
    const queued = payload({ app });
    deployments.deploy('req-1', running);
    deployments.deploy('req-2', queued);
    await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
    await deployments.shutdown(20);
    expect(results().map((m) => [m.id, m.payload.outcome])).toEqual([
      ['req-2', 'failed'],
      ['req-1', 'failed'],
    ]);
    expect(
      results().every((m) => m.payload.outcome === 'failed' && m.payload.error.retryable),
    ).toBe(true);
    deployments.deploy('req-3', payload());
    expect(results().at(-1)?.payload).toMatchObject({ outcome: 'failed', error: { code: 'busy' } });
  });

  it('keeps only the newest checkouts of an app', async () => {
    const fake = fakeDocker();
    const deployments = manager(fake);
    const app = { id: generateId('app'), slug: 'trail' };
    const jobs: DeployPayload[] = [];
    for (let i = 0; i < 3; i += 1) {
      jobs.push(payload({ app }));
      // Deployment ids sort by creation time only across milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    for (const [i, job] of jobs.entries()) deployments.deploy(`req-${i}`, job);
    await waitFor(() => results().length === 3);
    // The app's queue is idle once the last run has pruned its old checkouts.
    await deployments.exclusive(app.id, async () => {});
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(join(root, 'apps', app.id))).sort()).toEqual(
      jobs
        .slice(1)
        .map((job) => job.deploymentId)
        .sort(),
    );
  });
});

const imageId = (char: string) => `sha256:${char.repeat(64)}`;
const listing = (...ids: string[]) => `${ids.join('\n')}\n`;

/** A pino logger that keeps the warnings it is given. */
function warningLogger() {
  const warnings: string[] = [];
  const log = pino({ level: 'warn' }, { write: (line: string) => warnings.push(line) });
  return { log, warnings };
}

/** The `image` handler of a daemon that holds `images` (id -> labels) and removes on request. */
function imageDaemon(fake: FakeDocker, images: Map<string, Record<string, string>>) {
  fake.on.image = (call) => {
    const [, sub] = call.args;
    if (sub === 'ls' && call.args.includes('--all')) return { stdout: listing(...images.keys()) };
    if (sub === 'inspect') {
      const ids = call.args.slice(call.args.indexOf('--') + 1);
      return {
        stdout: JSON.stringify(
          ids
            .filter((id) => images.has(id))
            .map((id) => ({ Id: id, Config: { Labels: images.get(id) }, RepoTags: [] })),
        ),
      };
    }
    if (sub === 'rm') {
      images.delete(call.args.at(-1) as string);
      return {};
    }
    return {};
  };
}

const imageCalls = (fake: FakeDocker, sub: string) =>
  fake.calls.filter((c) => c.args[0] === 'image' && c.args[1] === sub);

/** The name Compose gives the web build of `builtConfig`. */
const WEB_NAME = 'launchway-trail-web:latest';
const builtConfig = () =>
  ok(defaultConfig({ web: { build: { context: '.' }, networks: { default: null } } }));

/** A project whose web service is built, and an `image` handler that lists and names `ids`. */
function builds(fake: FakeDocker, ids: string[], stdout = listing(...ids)) {
  fake.on.config = builtConfig;
  fake.on.image = (call) =>
    call.args[1] === 'inspect'
      ? {
          stdout: JSON.stringify(
            ids.map((id) => ({ Id: id, Config: { Labels: {} }, RepoTags: [WEB_NAME] })),
          ),
        }
      : { stdout };
}

interface EngineImage {
  labels: Record<string, string>;
  tags: string[];
}

/** A daemon that keeps images across deployments: builds name them, `rm` removes them. */
function statefulEngine(fake: FakeDocker) {
  const images = new Map<string, EngineImage>();
  fake.on.config = builtConfig;
  fake.on.image = (call) => {
    const [, sub] = call.args;
    if (sub === 'ls') {
      const wanted = call.args
        .filter((arg) => arg.startsWith('label='))
        .map((arg) => arg.slice('label='.length).split('='));
      const matching = [...images].filter(([, image]) =>
        wanted.every(([key, value]) => image.labels[key as string] === value),
      );
      return { stdout: listing(...matching.map(([id]) => id)) };
    }
    if (sub === 'inspect') {
      const ids = call.args.slice(call.args.indexOf('--') + 1);
      return {
        stdout: JSON.stringify(
          ids.flatMap((id) => {
            const image = images.get(id);
            return image
              ? [{ Id: id, Config: { Labels: image.labels }, RepoTags: image.tags }]
              : [];
          }),
        ),
      };
    }
    if (sub === 'rm') images.delete(call.args.at(-1) as string);
    return {};
  };
  const labelsOf = (appId: string, deploymentId: string) => ({
    'launchway.app': appId,
    'launchway.deployment': deploymentId,
  });
  /** What a build does: the build's name moves to `id`; a cached rebuild keeps the other names. */
  const build = (job: DeployPayload, id: string) => {
    fake.on.build = () => {
      for (const image of images.values()) {
        image.tags = image.tags.filter((tag) => tag !== WEB_NAME);
      }
      const tags = images.get(id)?.tags ?? [];
      images.set(id, {
        labels: labelsOf(job.app.id, job.deploymentId),
        tags: [WEB_NAME, ...tags],
      });
      return {};
    };
  };
  return { images, build, labelsOf };
}

describe('DeploymentManager images', () => {
  const retention = (keepDeploymentIds: string[] = []) => ({ keep: 2, keepDeploymentIds });
  const recordOf = async (appId: string) =>
    (await readRecord(new Workspace(root).imageRecordPath(appId))).entries;

  /** An older deployment's recorded image, as the record and the daemon hold it. */
  async function seed(appId: string, deploymentId: string, id: string, fake: FakeDocker) {
    const images = new Map([
      [id, { 'launchway.app': appId, 'launchway.deployment': deploymentId }],
    ]);
    imageDaemon(fake, images);
    await mkdir(join(root, 'apps', appId), { recursive: true });
    await writeRecord(new Workspace(root).imageRecordPath(appId), [
      { deploymentId, imageIds: [id], names: [] },
    ]);
    return images;
  }

  it('records after every build, without retention too', async () => {
    const fake = fakeDocker();
    builds(
      fake,
      [imageId('a'), imageId('b')],
      listing(imageId('a'), imageId('a'), imageId('b'), 'junk'),
    );
    const job = payload();
    manager(fake).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    const [call] = imageCalls(fake, 'ls');
    expect(call?.args).toEqual([
      'image',
      'ls',
      '--no-trunc',
      '--quiet',
      '--filter',
      `label=launchway.app=${job.app.id}`,
      '--filter',
      `label=launchway.deployment=${job.deploymentId}`,
    ]);
    expect(call?.options.signal).toBeUndefined();
    expect(fake.calls.indexOf(call as Call)).toBeGreaterThan(
      fake.calls.findIndex((c) => c.args.includes('build')),
    );
    expect(await recordOf(job.app.id)).toEqual([
      {
        deploymentId: job.deploymentId,
        imageIds: [imageId('a'), imageId('b')],
        names: [WEB_NAME],
      },
    ]);
    expect(results()[0]?.payload.outcome).toBe('succeeded');
  });

  it('records the images of a build that failed', async () => {
    const fake = fakeDocker();
    fake.on.build = () => ({ code: 1 });
    builds(fake, [imageId('c')]);
    const job = payload();
    manager(fake).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    expect(results()[0]?.payload.outcome).toBe('failed');
    expect(await recordOf(job.app.id)).toEqual([
      { deploymentId: job.deploymentId, imageIds: [imageId('c')], names: [WEB_NAME] },
    ]);
  });

  it('a runner that rejects while recording leaves the deployment succeeded', async () => {
    const fake = fakeDocker();
    fake.on.image = () => {
      throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    };
    const job = payload();
    manager(fake).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    expect(results()[0]?.payload.outcome).toBe('succeeded');
    expect(logLines().filter((line) => line.startsWith('image cleanup warning:'))).toHaveLength(1);
    expect(await recordOf(job.app.id)).toEqual([]);
  });

  it('an unreadable retention part writes one system line and a logger warning and removes nothing', async () => {
    const fake = fakeDocker();
    const job = payload({ retention: { keep: 99, keepDeploymentIds: [] } });
    const { log, warnings } = warningLogger();
    manager(fake, 2, log).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    expect(results()[0]?.payload.outcome).toBe('succeeded');
    expect(
      logLines().filter((line) => line.startsWith('image cleanup skipped: the retention part')),
    ).toHaveLength(1);
    expect(warnings.filter((line) => line.includes('retention part'))).toHaveLength(1);
    expect(imageCalls(fake, 'rm')).toEqual([]);
    expect(imageCalls(fake, 'ls').every((c) => !c.args.includes('--all'))).toBe(true);
  });

  it('removes before the build the recorded images of deployments outside the keep list', async () => {
    const fake = fakeDocker();
    const app = { id: generateId('app'), slug: 'trail' };
    const old = generateId('dep');
    const kept = generateId('dep');
    const images = await seed(app.id, old, imageId('d'), fake);
    await writeRecord(new Workspace(root).imageRecordPath(app.id), [
      { deploymentId: old, imageIds: [imageId('d')], names: [] },
      { deploymentId: kept, imageIds: [imageId('e')], names: [] },
    ]);
    images.set(imageId('e'), { 'launchway.app': app.id, 'launchway.deployment': kept });
    const job = payload({ app, retention: retention([kept]) });
    manager(fake).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(app.id);
    const rm = imageCalls(fake, 'rm');
    expect(rm.map((c) => c.args)).toEqual([['image', 'rm', '--no-prune', '--', imageId('d')]]);
    expect(fake.calls.indexOf(rm[0] as Call)).toBeLessThan(
      fake.calls.findIndex((c) => c.args.includes('build')),
    );
    expect([...images.keys()]).toEqual([imageId('e')]);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: kept, imageIds: [imageId('e')], names: [] },
    ]);
    const lines = logLines();
    const beforeBuild = lines.slice(0, lines.indexOf('#1 building'));
    expect(beforeBuild.filter((line) => line.startsWith('image cleanup: removed'))).toHaveLength(1);
  });

  it('makes no docker call before the build when the record has nothing to plan', async () => {
    const fake = fakeDocker();
    const job = payload({ retention: retention() });
    manager(fake).deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    const build = fake.calls.findIndex((c) => c.args.includes('build'));
    expect(
      fake.calls.slice(0, build).filter((c) => c.args[0] === 'image' || c.args[0] === 'container'),
    ).toEqual([]);
  });

  it('a runner that rejects in the before phase leaves the deployment unaffected', async () => {
    const fake = fakeDocker();
    const app = { id: generateId('app'), slug: 'trail' };
    const old = generateId('dep');
    await seed(app.id, old, imageId('f'), fake);
    fake.on.image = (call) => {
      if (call.args.includes('--all')) throw new Error('daemon gone');
      return {};
    };
    manager(fake).deploy('req-1', payload({ app, retention: retention() }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(results()[0]?.payload.outcome).toBe('succeeded');
    expect(imageCalls(fake, 'rm')).toEqual([]);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('f')], names: [] },
    ]);
  });

  it('stop during the before phase ends the deployment as cancelled with one result and leaves its folder unprepared', async () => {
    const fake = fakeDocker();
    const app = { id: generateId('app'), slug: 'trail' };
    const old = generateId('dep');
    await seed(app.id, old, imageId('9'), fake);
    fake.on.image = (call) => (call.args.includes('--all') ? blockUntilAborted(call) : {});
    const deployments = manager(fake);
    const job = payload({ app, retention: retention() });
    deployments.deploy('req-1', job);
    await waitFor(() => imageCalls(fake, 'ls').length === 1);
    expect(deployments.cancel(job.deploymentId)).toBe(true);
    await waitFor(() => results().length === 1);
    await deployments.cancelApp(app.id);
    expect(results().map((m) => m.payload)).toEqual([
      { deploymentId: job.deploymentId, outcome: 'cancelled' },
    ]);
    await expect(stat(join(root, 'apps', app.id, job.deploymentId))).rejects.toThrow();
    expect(fake.calls.some((c) => c.command === 'git' || c.args.includes('build'))).toBe(false);
  });

  /** Seeds one recorded image per deployment id and a daemon that holds them all. */
  async function seedMany(appId: string, ids: string[], fake: FakeDocker) {
    const images = new Map(
      ids.map((id, index) => [
        imageId(String(index + 1)),
        { 'launchway.app': appId, 'launchway.deployment': id },
      ]),
    );
    imageDaemon(fake, images);
    await mkdir(join(root, 'apps', appId), { recursive: true });
    await writeRecord(
      new Workspace(root).imageRecordPath(appId),
      ids.map((id, index) => ({
        deploymentId: id,
        imageIds: [imageId(String(index + 1))],
        names: [],
      })),
    );
    return images;
  }

  const infoLines = () => logLines().filter((line) => line.startsWith('image cleanup: '));
  const newApp = () => ({ id: generateId('app'), slug: 'trail' });

  it('after success keeps the current deployment and the newest keep-1 listed ones', async () => {
    const fake = fakeDocker();
    const app = newApp();
    const [b, c, d] = [generateId('dep'), generateId('dep'), generateId('dep')].sort();
    const images = await seedMany(app.id, [b as string, c as string, d as string], fake);
    const job = payload({ app, retention: { keep: 3, keepDeploymentIds: [c, b, d] as string[] } });
    const deployments = manager(fake);
    deployments.deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(imageCalls(fake, 'rm').map((call) => call.args.at(-1))).toEqual([imageId('1')]);
    expect([...images.keys()]).toEqual([imageId('2'), imageId('3')]);
    expect((await recordOf(app.id)).map((entry) => entry.deploymentId)).toEqual([c, d]);
    expect(infoLines()).toHaveLength(1);
    expect(infoLines()[0]).toContain('spared: the newest 3 deployments');
    expect(results()).toHaveLength(1);
  });

  it('plans at most 25 images in each phase', async () => {
    const fake = fakeDocker();
    const app = newApp();
    const ids = Array.from({ length: 26 }, () => generateId('dep'));
    const sha = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
    const images = new Map(
      ids.map((id, i) => [sha(i + 1), { 'launchway.app': app.id, 'launchway.deployment': id }]),
    );
    imageDaemon(fake, images);
    // The daemon refuses every removal, so each phase meets the whole record again.
    const base = fake.on.image;
    fake.on.image = (call) => (call.args[1] === 'rm' ? { code: 1 } : (base?.(call) ?? {}));
    await mkdir(join(root, 'apps', app.id), { recursive: true });
    await writeRecord(
      new Workspace(root).imageRecordPath(app.id),
      ids.map((id, i) => ({ deploymentId: id, imageIds: [sha(i + 1)], names: [] })),
    );
    manager(fake).deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [] } }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    const build = fake.calls.findIndex((c) => c.args.includes('build'));
    const rm = imageCalls(fake, 'rm').map((c) => fake.calls.indexOf(c));
    expect(rm.filter((at) => at < build)).toHaveLength(25);
    expect(rm.filter((at) => at > build)).toHaveLength(25);
  });

  it('stops each phase at its time limit of 45 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fake = fakeDocker();
    const app = newApp();
    const old = generateId('dep');
    await seedMany(app.id, [old], fake);
    const base = fake.on.image;
    fake.on.image = (call) => {
      // The inspect takes longer than the phase's budget.
      if (call.args[1] === 'inspect') vi.setSystemTime(Date.now() + 45_001);
      return base?.(call) ?? {};
    };
    manager(fake).deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [] } }));
    // No waitFor here: it reads the clock this case moves.
    await settled(app.id);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(imageCalls(fake, 'rm')).toEqual([]);
    expect(infoLines()).toHaveLength(2);
    for (const line of infoLines()) expect(line).toContain('stopped at the time limit');
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('1')], names: [] },
    ]);
  });

  it('does not run the after phase after a failed or a cancelled deployment', async () => {
    for (const how of ['failed', 'cancelled'] as const) {
      messages = [];
      const fake = fakeDocker();
      const app = newApp();
      const old = generateId('dep');
      await seedMany(app.id, [old], fake);
      if (how === 'failed') fake.on.up = () => ({ code: 1 });
      else fake.on.up = blockUntilAborted;
      const deployments = manager(fake);
      const job = payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } });
      deployments.deploy('req-1', job);
      if (how === 'cancelled') {
        await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
        deployments.cancel(job.deploymentId);
      }
      await waitFor(() => results().length === 1);
      await settled(app.id);
      expect(results()[0]?.payload.outcome).toBe(how);
      expect(imageCalls(fake, 'rm')).toEqual([]);
      expect(infoLines()).toEqual([]);
      expect(await recordOf(app.id)).toEqual([
        { deploymentId: old, imageIds: [imageId('1')], names: [] },
      ]);
    }
  });

  it('a failing removal leaves the deployment succeeded and sends no second result', async () => {
    const fake = fakeDocker();
    const app = newApp();
    const old = generateId('dep');
    await seedMany(app.id, [old], fake);
    const base = fake.on.image;
    fake.on.image = (call) => (call.args[1] === 'rm' ? { code: 1 } : (base?.(call) ?? {}));
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(imageCalls(fake, 'rm')).toHaveLength(1);
    expect(logLines().filter((line) => line.startsWith('image cleanup warning:'))).toHaveLength(1);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('1')], names: [] },
    ]);
  });

  it('a runner that rejects in the after phase sends no second result', async () => {
    const fake = fakeDocker();
    const app = newApp();
    const old = generateId('dep');
    await seedMany(app.id, [old], fake);
    fake.on.image = (call) => {
      if (call.args.includes('--all')) throw new Error('daemon gone');
      return {};
    };
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    // The after phase was reached: its listing is the only one that asks for all images.
    expect(imageCalls(fake, 'ls').filter((c) => c.args.includes('--all'))).toHaveLength(1);
    expect(logLines().filter((line) => line.startsWith('image cleanup warning:'))).toHaveLength(1);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('1')], names: [] },
    ]);
  });

  it('writes exactly one info line after a successful deployment', async () => {
    const fake = fakeDocker();
    const deployments = manager(fake);
    const job = payload({ retention: retention() });
    deployments.deploy('req-1', job);
    await waitFor(() => results().length === 1);
    await settled(job.app.id);
    expect(infoLines()).toHaveLength(1);
    expect(infoLines()[0]).toContain('removed 0 of older deployments');
  });

  /** An after phase whose `rm` is held until `release` is called or its signal aborts. */
  async function heldRemoval() {
    const fake = fakeDocker();
    const app = newApp();
    const old = generateId('dep');
    await seedMany(app.id, [old], fake);
    const base = fake.on.image;
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.on.image = (call) => {
      if (call.args[1] !== 'rm') return base?.(call) ?? {};
      return Promise.race([blockUntilAborted(call), released.then(() => base?.(call) ?? {})]);
    };
    return { fake, app, old, release };
  }

  it('stop of the app aborts a running after phase', async () => {
    const { fake, app, old } = await heldRemoval();
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    await waitFor(() => results().length === 1 && imageCalls(fake, 'rm').length === 1);
    await deployments.cancelApp(app.id);
    expect(results()).toHaveLength(1);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('1')], names: [] },
    ]);
  });

  it('shutdown aborts a running after phase', async () => {
    const { fake, app, old } = await heldRemoval();
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    await waitFor(() => results().length === 1 && imageCalls(fake, 'rm').length === 1);
    await deployments.shutdown(60_000);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(await recordOf(app.id)).toEqual([
      { deploymentId: old, imageIds: [imageId('1')], names: [] },
    ]);
  });

  it('stop after a successful build still records its images', async () => {
    const fake = fakeDocker();
    fake.on.up = blockUntilAborted;
    builds(fake, [imageId('a')]);
    const deployments = manager(fake);
    const job = payload();
    deployments.deploy('req-1', job);
    await waitFor(() => fake.calls.some((c) => c.args.includes('up')));
    deployments.cancel(job.deploymentId);
    await waitFor(() => results().length === 1);
    await deployments.cancelApp(job.app.id);
    expect(results()[0]?.payload.outcome).toBe('cancelled');
    expect(await recordOf(job.app.id)).toEqual([
      { deploymentId: job.deploymentId, imageIds: [imageId('a')], names: [WEB_NAME] },
    ]);
  });

  it('stop during the build still records its images', async () => {
    const fake = fakeDocker();
    fake.on.build = blockUntilAborted;
    builds(fake, [imageId('a')]);
    const deployments = manager(fake);
    const job = payload();
    deployments.deploy('req-1', job);
    await waitFor(() => fake.calls.some((c) => c.args.includes('build')));
    deployments.cancel(job.deploymentId);
    await waitFor(() => results().length === 1);
    await deployments.cancelApp(job.app.id);
    expect(results()[0]?.payload.outcome).toBe('cancelled');
    expect(await recordOf(job.app.id)).toEqual([
      { deploymentId: job.deploymentId, imageIds: [imageId('a')], names: [WEB_NAME] },
    ]);
  });

  /** A daemon whose removal replaces the record by a folder, so the record's write must fail. */
  async function writeFailingRemoval() {
    const fake = fakeDocker();
    const app = newApp();
    const old = generateId('dep');
    await seedMany(app.id, [old], fake);
    const base = fake.on.image;
    const path = new Workspace(root).imageRecordPath(app.id);
    fake.on.image = async (call) => {
      const answer = (await base?.(call)) ?? {};
      if (call.args[1] === 'rm') {
        await rm(path, { force: true });
        await mkdir(join(path, 'blocked'), { recursive: true });
      }
      return answer;
    };
    return { fake, app, old };
  }

  it('a failing record write in the before phase leaves the deployment succeeded', async () => {
    const { fake, app } = await writeFailingRemoval();
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [] } }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(imageCalls(fake, 'rm')).toHaveLength(1);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(
      logLines().filter((line) => line.startsWith('image cleanup warning: the cleanup before')),
    ).toHaveLength(1);
  });

  it('a failing record write in the after phase sends no second result', async () => {
    const { fake, app, old } = await writeFailingRemoval();
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(imageCalls(fake, 'rm')).toHaveLength(1);
    expect(results().map((m) => m.payload.outcome)).toEqual(['succeeded']);
    expect(
      logLines().filter((line) => line.startsWith('image cleanup warning: the cleanup after')),
    ).toHaveLength(1);
  });

  it('a queued second deployment of the app starts after the after phase', async () => {
    const { fake, app, old, release } = await heldRemoval();
    const deployments = manager(fake);
    deployments.deploy('req-1', payload({ app, retention: { keep: 1, keepDeploymentIds: [old] } }));
    deployments.deploy('req-2', payload({ app }));
    await waitFor(() => results().length === 1 && imageCalls(fake, 'rm').length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.calls.filter((c) => c.command === 'git' && c.args[0] === 'clone')).toHaveLength(1);
    release();
    await waitFor(() => results().length === 2);
    await settled(app.id);
    expect(results().map((m) => m.id)).toEqual(['req-1', 'req-2']);
  });

  const warningLines = () => logLines().filter((line) => line.startsWith('image cleanup warning:'));

  /**
   * A deployment whose first attempt fails at the pull, `between` the attempts, and the second
   * attempt under the same id; then a later deployment at keep 1.
   */
  async function retried(
    between: (engine: ReturnType<typeof statefulEngine>, job: DeployPayload) => void,
  ) {
    const fake = fakeDocker();
    const engine = statefulEngine(fake);
    const deployments = manager(fake);
    const app = newApp();
    const first = payload({ app });
    engine.build(first, imageId('a'));
    fake.on.pull = () => ({ code: 1 });
    deployments.deploy('req-1', first);
    await waitFor(() => results().length === 1);
    await settled(app.id);
    expect(results()[0]?.payload.outcome).toBe('failed');
    between(engine, first);
    delete fake.on.pull;
    deployments.deploy('req-2', first);
    await waitFor(() => results().length === 2);
    await settled(app.id);
    const warnedByAttempts = warningLines();
    const later = payload({
      app,
      retention: { keep: 1, keepDeploymentIds: [first.deploymentId] },
    });
    engine.build(later, imageId('b'));
    deployments.deploy('req-3', later);
    await waitFor(() => results().length === 3);
    await settled(app.id);
    expect(results().map((m) => m.payload.outcome)).toEqual(['failed', 'succeeded', 'succeeded']);
    const removed = imageCalls(fake, 'rm').map((call) => call.args.at(-1));
    return { engine, app, first, removed, warnedByAttempts };
  }

  it('a name given between two attempts of a deployment keeps its image', async () => {
    const { engine, app, first, removed } = await retried(({ images }) => {
      images.get(imageId('a'))?.tags.push('operator/keep:1');
    });
    expect(removed).toEqual([]);
    expect(engine.images.has(imageId('a'))).toBe(true);
    expect((await recordOf(app.id))[0]).toEqual({
      deploymentId: first.deploymentId,
      imageIds: [imageId('a')],
      names: [WEB_NAME],
    });
    expect(warningLines()).toHaveLength(1);
  });

  it('an image committed between two attempts is never recorded or removed', async () => {
    const commits = [imageId('c'), imageId('d')];
    const { engine, app, removed, warnedByAttempts } = await retried(
      ({ images, labelsOf }, job) => {
        const labels = labelsOf(job.app.id, job.deploymentId);
        images.set(imageId('c'), { labels, tags: ['operator/commit:1'] });
        images.set(imageId('d'), { labels, tags: [] });
      },
    );
    expect(removed).toEqual([imageId('a')]);
    for (const id of commits) expect(engine.images.has(id)).toBe(true);
    expect((await recordOf(app.id)).flatMap((entry) => entry.imageIds)).toEqual([imageId('b')]);
    expect(warnedByAttempts).toEqual([
      "image cleanup warning: 2 images carry this deployment's labels but none of the names its build gives; not recorded",
    ]);
  });
});

describe('Semaphore', () => {
  it('tells whether every slot is taken', async () => {
    const slots = new Semaphore(1);
    expect(slots.full).toBe(false);
    let release = () => {};
    const holder = slots.use(() => new Promise<void>((resolve) => (release = resolve)));
    expect(slots.full).toBe(true);
    const waiting = slots.use(() => Promise.resolve());
    release();
    await holder;
    // The freed slot went to the waiter.
    expect(slots.full).toBe(true);
    await waiting;
    expect(slots.full).toBe(false);
  });

  it('lets a waiter leave the queue when its signal aborts', async () => {
    const slots = new Semaphore(1);
    let release = () => {};
    const holder = slots.use(() => new Promise<void>((resolve) => (release = resolve)));
    const controller = new AbortController();
    const waiting = slots.use(() => Promise.resolve('never'), controller.signal);
    controller.abort('cancel');
    await expect(waiting).rejects.toBe('cancel');
    release();
    await holder;
    // The aborted waiter did not take the freed slot.
    await expect(slots.use(() => Promise.resolve('next'))).resolves.toBe('next');
  });
});
