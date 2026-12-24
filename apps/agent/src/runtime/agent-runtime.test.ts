import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateId, LAUNCHWAY_LABELS } from '@launchway/contracts';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentRuntime } from './agent-runtime.js';
import type { Runner, RunResult } from './exec.js';
import { writeRecord } from './image-cleanup.js';
import { Workspace } from './workspace.js';

const logger = pino({ level: 'silent' });
const IMAGE = `sha256:${'1'.repeat(64)}`;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'launchway-runtime-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ok = (stdout = ''): RunResult => ({
  code: 0,
  signal: null,
  stdout,
  aborted: false,
  timedOut: false,
});

describe('shutdown', () => {
  it('aborts the image removal of a remove that is held, within the grace', async () => {
    const app = { appId: generateId('app'), slug: 'demo' };
    const deploymentId = generateId('dep');
    await mkdir(join(root, 'apps', app.appId), { recursive: true });
    await writeRecord(new Workspace(root).imageRecordPath(app.appId), [
      { deploymentId, imageIds: [IMAGE], names: [] },
    ]);
    let rmSignal: AbortSignal | undefined;
    let started!: () => void;
    const rmStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run: Runner = (_command, args, options) => {
      if (args[0] === 'image' && args[1] === 'ls') return Promise.resolve(ok(IMAGE));
      if (args[0] === 'image' && args[1] === 'inspect') {
        return Promise.resolve(
          ok(
            JSON.stringify([
              {
                Id: IMAGE,
                Config: {
                  Labels: {
                    [LAUNCHWAY_LABELS.app]: app.appId,
                    [LAUNCHWAY_LABELS.deployment]: deploymentId,
                  },
                },
                RepoTags: [],
              },
            ]),
          ),
        );
      }
      if (args[0] === 'image' && args[1] === 'rm') {
        rmSignal = options?.signal;
        started();
        return new Promise<RunResult>((resolve) => {
          options?.signal?.addEventListener(
            'abort',
            () => resolve({ ...ok(), code: null, aborted: true }),
            { once: true },
          );
        });
      }
      return Promise.resolve(ok());
    };
    const runtime = createAgentRuntime({ logger, workspace: root, run, trySend: () => true });

    runtime.handle({
      id: 'remove-1',
      type: 'remove',
      payload: { ...app, removeVolumes: false, removeImages: true },
    });
    await rmStarted;
    const began = Date.now();
    await runtime.shutdown(5_000);

    expect(Date.now() - began).toBeLessThan(2_000);
    expect(rmSignal?.aborted).toBe(true);
  });
});
