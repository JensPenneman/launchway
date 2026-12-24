import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCHWAY_LABELS, type RemovePayload } from '@launchway/contracts';
import type { Logger } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppOps, ComposeCommandError } from './app-ops.js';
import type { Runner, RunOptions, RunResult } from './exec.js';
import { type RecordEntry, writeRecord } from './image-cleanup.js';
import { Workspace } from './workspace.js';

const APP_ID = 'app_01jz0000000000000000000000';
const SLUG = 'demo';
const NEW_DEPLOYMENT = 'dep_new';
const OLD_DEPLOYMENT = 'dep_old';
const IMAGE_A = `sha256:${'1'.repeat(64)}`;
const IMAGE_B = `sha256:${'2'.repeat(64)}`;

let root: string;
let workspace: Workspace;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'launchway-appops-'));
  workspace = new Workspace(root);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

function payload(extra: Partial<RemovePayload> = {}): RemovePayload {
  return {
    appId: APP_ID,
    slug: SLUG,
    removeVolumes: false,
    ...extra,
  } as RemovePayload;
}

/** A logger that keeps the messages of the calls it gets. */
function recordingLogger() {
  const warnings: string[] = [];
  const infos: string[] = [];
  const collect =
    (list: string[]) =>
    (...args: unknown[]) => {
      const message = args.find((arg) => typeof arg === 'string');
      if (typeof message === 'string') list.push(message);
    };
  const logger = {
    info: collect(infos),
    warn: collect(warnings),
    error: collect([]),
    debug: collect([]),
    child: () => logger,
  } as unknown as Logger;
  return { logger, warnings, infos };
}

/** Writes the record of an app: one deployment's images, the old one. */
async function seedRecord(entries: RecordEntry[]): Promise<void> {
  await mkdir(workspace.appDir(APP_ID), { recursive: true });
  await writeRecord(workspace.imageRecordPath(APP_ID), entries);
}

interface FakeDocker {
  run: Runner;
  calls: string[][];
}

/**
 * A fake Docker: compose down exits with `downCode`; the listing and inspect answer from the
 * images present; `image rm` removes an image unless `rmCode` refuses it, or holds until the call's
 * signal aborts when `holdRm` is set.
 */
function fakeDocker(
  images: { id: string; deployment: string }[],
  options: { downCode?: number; rmCode?: number; holdRm?: () => void } = {},
): FakeDocker {
  const calls: string[][] = [];
  const present = new Map(images.map((image) => [image.id, image.deployment]));
  const ok = (stdout = '', code = 0): RunResult => ({
    code,
    signal: null,
    stdout,
    aborted: false,
    timedOut: false,
  });
  const run: Runner = (command, args, runOptions?: RunOptions) => {
    calls.push([command, ...args]);
    if (args[0] === 'compose') return Promise.resolve(ok('', options.downCode ?? 0));
    if (args[0] === 'container') return Promise.resolve(ok(''));
    if (args[0] === 'image' && args[1] === 'ls') {
      return Promise.resolve(ok([...present.keys()].join('\n')));
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const ids = args.slice(args.indexOf('--') + 1);
      const found = ids
        .filter((id) => present.has(id))
        .map((id) => ({
          Id: id,
          Config: {
            Labels: {
              [LAUNCHWAY_LABELS.app]: APP_ID,
              [LAUNCHWAY_LABELS.deployment]: present.get(id),
            },
          },
          RepoTags: [],
        }));
      return Promise.resolve(ok(JSON.stringify(found)));
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      if (options.holdRm) {
        options.holdRm();
        return new Promise<RunResult>((resolve) => {
          runOptions?.signal?.addEventListener(
            'abort',
            () => resolve({ ...ok(), code: null, aborted: true }),
            { once: true },
          );
        });
      }
      if (options.rmCode) return Promise.resolve(ok('', options.rmCode));
      present.delete(args[args.length - 1] ?? '');
      return Promise.resolve(ok());
    }
    return Promise.resolve(ok());
  };
  return { run, calls };
}

const imageCalls = (calls: string[][]) => calls.filter((call) => call[1] === 'image');
const rmCalls = (calls: string[][]) =>
  calls.filter((call) => call[1] === 'image' && call[2] === 'rm');

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('AppOps.remove', () => {
  it('removes the recorded images after down when asked, then deletes the app directory', async () => {
    await seedRecord([
      { deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A, IMAGE_B], names: [] },
      { deploymentId: NEW_DEPLOYMENT, imageIds: [], names: [] },
    ]);
    const fake = fakeDocker([
      { id: IMAGE_A, deployment: OLD_DEPLOYMENT },
      { id: IMAGE_B, deployment: OLD_DEPLOYMENT },
    ]);
    const { logger, infos } = recordingLogger();
    const ops = new AppOps({ logger, workspace, run: fake.run });

    await ops.remove(payload({ removeImages: true }));

    const downAt = fake.calls.findIndex((call) => call.includes('down'));
    const rmIds = rmCalls(fake.calls).map((call) => call[call.length - 1]);
    expect(downAt).toBeGreaterThanOrEqual(0);
    expect(rmIds.sort()).toEqual([IMAGE_A, IMAGE_B].sort());
    for (const call of rmCalls(fake.calls)) {
      expect(call.slice(2, 5)).toEqual(['rm', '--no-prune', '--']);
      expect(fake.calls.indexOf(call)).toBeGreaterThan(downAt);
    }
    expect(infos).toEqual(['image cleanup on remove']);
    expect(await exists(workspace.appDir(APP_ID))).toBe(false);
  });

  /** `count` images over entries of at most 50 ids, all present in the daemon. */
  async function seedImages(count: number) {
    const sha = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
    const images = Array.from({ length: count }, (_, i) => ({
      id: sha(i + 1),
      deployment: `dep_${Math.floor(i / 50)}`,
    }));
    const entries = [...new Set(images.map((image) => image.deployment))].map((deploymentId) => ({
      deploymentId,
      imageIds: images.filter((image) => image.deployment === deploymentId).map((i) => i.id),
      names: [],
    }));
    await seedRecord(entries);
    return images;
  }

  it('removes at most 100 recorded images', async () => {
    const fake = fakeDocker(await seedImages(101));
    const ops = new AppOps({ logger: recordingLogger().logger, workspace, run: fake.run });

    await ops.remove(payload({ removeImages: true }));

    expect(rmCalls(fake.calls)).toHaveLength(100);
  });

  it('stops removing images at its time limit of 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fake = fakeDocker(await seedImages(2));
    // The inspect takes longer than the budget.
    const run: Runner = (command, args, options) => {
      if (args[0] === 'image' && args[1] === 'inspect') vi.setSystemTime(Date.now() + 30_001);
      return fake.run(command, args, options);
    };
    const ops = new AppOps({ logger: recordingLogger().logger, workspace, run });

    await ops.remove(payload({ removeImages: true }));

    expect(rmCalls(fake.calls)).toEqual([]);
  });

  it('removes no image when the remove does not ask for it', async () => {
    await seedRecord([{ deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A], names: [] }]);
    const fake = fakeDocker([{ id: IMAGE_A, deployment: OLD_DEPLOYMENT }]);
    const { logger, warnings } = recordingLogger();
    const ops = new AppOps({ logger, workspace, run: fake.run });

    await ops.remove(payload());

    expect(imageCalls(fake.calls)).toEqual([]);
    expect(warnings).toEqual([]);
    expect(await exists(workspace.appDir(APP_ID))).toBe(false);
  });

  it('a non-boolean removeImages gets a logger warning and removes nothing', async () => {
    await seedRecord([{ deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A], names: [] }]);
    const fake = fakeDocker([{ id: IMAGE_A, deployment: OLD_DEPLOYMENT }]);
    const { logger, warnings } = recordingLogger();
    const ops = new AppOps({ logger, workspace, run: fake.run });

    await ops.remove(payload({ removeImages: 'yes' }));

    expect(imageCalls(fake.calls)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(await exists(workspace.appDir(APP_ID))).toBe(false);
  });

  it('a failing image removal does not fail the remove', async () => {
    await seedRecord([{ deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A], names: [] }]);
    const fake = fakeDocker([{ id: IMAGE_A, deployment: OLD_DEPLOYMENT }], { rmCode: 1 });
    const { logger } = recordingLogger();
    const ops = new AppOps({ logger, workspace, run: fake.run });

    await expect(ops.remove(payload({ removeImages: true }))).resolves.toBeUndefined();

    expect(rmCalls(fake.calls)).toHaveLength(1);
    expect(await exists(workspace.appDir(APP_ID))).toBe(false);
  });

  it('removes nothing when down fails', async () => {
    await seedRecord([{ deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A], names: [] }]);
    const fake = fakeDocker([{ id: IMAGE_A, deployment: OLD_DEPLOYMENT }], { downCode: 1 });
    const { logger } = recordingLogger();
    const ops = new AppOps({ logger, workspace, run: fake.run });

    await expect(ops.remove(payload({ removeImages: true }))).rejects.toBeInstanceOf(
      ComposeCommandError,
    );

    expect(imageCalls(fake.calls)).toEqual([]);
    expect(await exists(workspace.appDir(APP_ID))).toBe(true);
  });

  it('shutdown ends the removal on remove', async () => {
    await seedRecord([{ deploymentId: OLD_DEPLOYMENT, imageIds: [IMAGE_A], names: [] }]);
    const stopping = new AbortController();
    let holding!: () => void;
    const rmStarted = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const fake = fakeDocker([{ id: IMAGE_A, deployment: OLD_DEPLOYMENT }], {
      holdRm: () => holding(),
    });
    const { logger } = recordingLogger();
    const ops = new AppOps({
      logger,
      workspace,
      run: fake.run,
      signal: stopping.signal,
    });

    const removal = ops.remove(payload({ removeImages: true }));
    await rmStarted;
    stopping.abort();
    await expect(removal).resolves.toBeUndefined();

    expect(rmCalls(fake.calls)).toHaveLength(1);
    expect(await exists(workspace.appDir(APP_ID))).toBe(false);
  });
});
