import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Runner, RunOptions, RunResult } from './exec.js';
import {
  appendBuilt,
  CLOSE_PHASE,
  COMMAND_TIMEOUT_MS,
  DEPLOY_PHASE,
  MAX_IDS_PER_ENTRY,
  MAX_NAMES_PER_ENTRY,
  MAX_RECORD_ENTRIES,
  MIN_COMMAND_MS,
  parseIds,
  planRemovals,
  RECORD_TIMEOUT_MS,
  type RecordEntry,
  readRecord,
  recordArgs,
  recordBuilt,
  removeRecorded,
  summaryLine,
  warningLine,
  writeRecord,
} from './image-cleanup.js';

const fsCalls = vi.hoisted(() => ({
  writeFile: [] as string[],
  rename: [] as [string, string][],
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      fsCalls.writeFile.push(String(args[0]));
      return actual.writeFile(...args);
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      fsCalls.rename.push([String(args[0]), String(args[1])]);
      return actual.rename(...args);
    },
  };
});

const id = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const APP = 'app_1';
const entry = (deploymentId: string, ...numbers: number[]): RecordEntry => ({
  deploymentId,
  imageIds: numbers.map(id),
  names: [],
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'launchway-images-'));
  fsCalls.writeFile.length = 0;
  fsCalls.rename.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe('the record', () => {
  it('reads a missing record as empty', async () => {
    expect(await readRecord(join(dir, 'images.json'))).toEqual({ entries: [] });
  });

  it('reads a corrupt record as empty and reports it', async () => {
    const path = join(dir, 'images.json');
    await writeFile(path, '{not json');
    const broken = await readRecord(path);
    expect(broken.entries).toEqual([]);
    expect(broken.problem).toBeTruthy();
    await writeFile(path, JSON.stringify({ version: 2, entries: [] }));
    expect((await readRecord(path)).problem).toBeTruthy();
    await writeFile(path, JSON.stringify({ version: 1, entries: [entry('dep_1', 1)].concat() }));
    expect((await readRecord(path)).problem).toBeUndefined();
    await writeFile(
      path,
      JSON.stringify({ version: 1, entries: [{ deploymentId: 'dep_1', imageIds: ['nope'] }] }),
    );
    expect(await readRecord(path)).toMatchObject({ entries: [], problem: expect.any(String) });
  });

  it('writes through a temporary file and a rename', async () => {
    const path = join(dir, 'images.json');
    await writeRecord(path, [entry('dep_1', 1)]);
    expect(fsCalls.writeFile).toHaveLength(1);
    const [temporary] = fsCalls.writeFile;
    expect(temporary).not.toBe(path);
    expect(temporary?.startsWith(dir)).toBe(true);
    expect(fsCalls.rename).toEqual([[temporary, path]]);
    expect(await readdir(dir)).toEqual(['images.json']);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readRecord(path)).toEqual({ entries: [entry('dep_1', 1)] });
  });

  it('keeps at most 100 entries, dropping the oldest', () => {
    const entries = Array.from({ length: MAX_RECORD_ENTRIES }, (_, i) =>
      entry(`dep_${String(i + 1).padStart(3, '0')}`, i + 1),
    );
    const result = appendBuilt(entries, 'dep_999', [id(1000)]);
    expect(result.entries).toHaveLength(MAX_RECORD_ENTRIES);
    expect(result.entries.at(-1)?.deploymentId).toBe('dep_999');
    expect(result.entries.some((e) => e.deploymentId === 'dep_001')).toBe(false);
    expect(result.warnings).toHaveLength(1);
  });

  it('keeps at most 50 ids per deployment and warns once', () => {
    const many = Array.from({ length: MAX_IDS_PER_ENTRY + 7 }, (_, i) => id(i + 1));
    const result = appendBuilt([], 'dep_1', many);
    expect(result.entries[0]?.imageIds).toHaveLength(MAX_IDS_PER_ENTRY);
    expect(result.warnings).toHaveLength(1);
    const again = appendBuilt(result.entries, 'dep_1', many);
    expect(again.entries[0]?.imageIds).toHaveLength(MAX_IDS_PER_ENTRY);
    expect(again.warnings).toHaveLength(1);
  });

  it('merges ids of the same deployment and drops duplicates', () => {
    const first = appendBuilt([], 'dep_1', [id(1), id(2), id(1)]);
    const second = appendBuilt(first.entries, 'dep_1', [id(2), id(3)]);
    expect(second.entries).toEqual([entry('dep_1', 1, 2, 3)]);
    expect(second.warnings).toEqual([]);
  });

  it('accepts only sha256 ids of 64 hex digits', () => {
    const bad = [
      'sha256:abc',
      `sha256:${'g'.repeat(64)}`,
      id(1).replace('sha256:', ''),
      `${id(1)}0`,
    ];
    expect(parseIds([id(2), ...bad, id(2), id(3), ''].join('\n'))).toEqual([id(2), id(3)]);
    expect(appendBuilt([], 'dep_1', bad).entries[0]?.imageIds).toEqual([]);
    expect(recordArgs(APP, 'dep_1')).toEqual([
      'image',
      'ls',
      '--no-trunc',
      '--quiet',
      '--filter',
      'label=launchway.app=app_1',
      '--filter',
      'label=launchway.deployment=dep_1',
    ]);
  });
});

describe('planning', () => {
  it("plans only ids from the record although the image listing shows more images with the app's label", () => {
    // The listing would also show id(9); the planner only ever sees the record.
    const plan = planRemovals([entry('dep_1', 1), entry('dep_2', 2)], [], 'dep_3', 25);
    expect(plan.map((p) => p.imageId)).toEqual([id(1), id(2)]);
  });

  it('never plans an id that also sits in a kept or the current entry', () => {
    const entries = [
      entry('dep_1', 1, 2),
      entry('dep_2', 2, 3),
      entry('dep_3', 3, 4),
      entry('dep_4', 4),
    ];
    const plan = planRemovals(entries, ['dep_2'], 'dep_4', 25);
    expect(plan).toEqual([{ deploymentId: 'dep_1', imageId: id(1) }]);
  });

  it('plans oldest deployments first', () => {
    const plan = planRemovals(
      [entry('dep_3', 3), entry('dep_1', 1), entry('dep_2', 2, 4)],
      [],
      'dep_9',
      25,
    );
    expect(plan.map((p) => p.deploymentId)).toEqual(['dep_1', 'dep_2', 'dep_2', 'dep_3']);
  });
});

interface Call {
  args: string[];
  options: RunOptions;
}
type Handler = (call: Call) => Partial<RunResult> | Promise<Partial<RunResult>>;

const result = (over: Partial<RunResult> = {}): RunResult => ({
  code: 0,
  signal: null,
  stdout: '',
  aborted: false,
  timedOut: false,
  ...over,
});

/** A fake docker: handlers by the first two words ("image ls"), recording every call. */
function fake(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const run: Runner = async (command, args, options = {}) => {
    expect(command).toBe('docker');
    const call = { args: [...args], options };
    calls.push(call);
    const handler = handlers[`${args[0]} ${args[1]}`];
    return handler ? result(await handler(call)) : result();
  };
  const keys = () => calls.map((c) => c.args.slice(0, 2).join(' '));
  return { run, calls, keys };
}

const labels = (deploymentId: string) => ({
  'launchway.app': APP,
  'launchway.deployment': deploymentId,
});
interface FakeImage {
  id: string;
  deploymentId: string;
  tags?: string[];
  digests?: string[];
}
const inspectOf = (items: FakeImage[]) =>
  JSON.stringify(
    items.map((item) => ({
      Id: item.id,
      Config: { Labels: labels(item.deploymentId) },
      RepoTags: item.tags ?? [],
      RepoDigests: item.digests ?? [],
    })),
  );
/** The names of a build of two services. */
const BUILD: ReadonlySet<string> = new Set(['app-web:latest', 'app-worker:latest']);
const ls = (...ids: string[]) => ({ stdout: `${ids.join('\n')}\n` });
const containerLine = (name: string, image: string, mounts: object[] = [], asked?: object[]) =>
  `${JSON.stringify({ id: name.repeat(64), image, mounts, asked: asked ?? null })}\n`;
const OPTIONS = { budgetMs: 45_000 };

function setUp(entries: RecordEntry[], handlers: Record<string, Handler>) {
  const docker = fake(handlers);
  const plan = planRemovals(entries, [], 'dep_9', 25);
  const run = (options = OPTIONS, extra: { now?: () => number } = {}) =>
    removeRecorded({ run: docker.run, appId: APP, entries, ...extra }, plan, options);
  return { docker, run };
}

/** The usual healthy daemon for one older deployment holding the given image numbers. */
function healthy(deploymentId: string, ...numbers: number[]): Record<string, Handler> {
  return {
    'image ls': () => ls(...numbers.map(id)),
    'image inspect': () => ({
      stdout: inspectOf(numbers.map((n) => ({ id: id(n), deploymentId }))),
    }),
  };
}

describe('removal', () => {
  it('builds rm arguments with --no-prune, one id after a double dash, never --force', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 2)], healthy('dep_1', 1, 2));
    const outcome = await run();
    const rms = docker.calls.filter((c) => c.args[1] === 'rm').map((c) => c.args);
    expect(rms).toEqual([
      ['image', 'rm', '--no-prune', '--', id(1)],
      ['image', 'rm', '--no-prune', '--', id(2)],
    ]);
    expect(docker.calls.flatMap((c) => c.args)).not.toContain('--force');
    expect(docker.calls.flatMap((c) => c.args)).not.toContain('-f');
    expect(outcome.counts.removed).toBe(2);
    expect(outcome.entries).toEqual([]);
  });

  it('an id the inspect does not return is gone when the engine answered', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 2)], {
      ...healthy('dep_1', 2),
      'image inspect': () => ({
        code: 1,
        stdout: inspectOf([{ id: id(2), deploymentId: 'dep_1' }]),
      }),
    });
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ gone: 1, removed: 1 });
    expect(outcome.entries).toEqual([]);
    expect(docker.keys()).toEqual([
      'image inspect',
      'image ls',
      'container ls',
      'image inspect',
      'image rm',
    ]);
    expect(docker.calls[1]?.args).toEqual(['image', 'ls', '--all', '--quiet', '--no-trunc']);
  });

  it('an inspect that misses ids and a listing that fails make nothing gone and keep every entry', async () => {
    const entries = [entry('dep_1', 1), entry('dep_2', 2)];
    for (const failing of [
      () => ({ code: 1 }),
      () => ({ timedOut: true }),
      () => Promise.reject(new Error('no docker')),
    ]) {
      const { docker, run } = setUp(entries, {
        'image inspect': () => ({ code: 1, stdout: '[]' }),
        'image ls': failing as Handler,
      });
      const outcome = await run();
      expect(outcome.entries).toEqual(entries);
      expect(outcome.counts).toEqual({ removed: 0, inUse: 0, gone: 0, stillTagged: 0, unknown: 0 });
      expect(outcome.warnings).toEqual(['the engine did not answer; nothing was removed']);
      expect(docker.keys()).toEqual(['image inspect', 'image ls']);
    }
  });

  it('makes no listing call when the inspect returned every planned id', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 2)], healthy('dep_1', 1, 2));
    await run();
    expect(docker.keys()).toEqual([
      'image inspect',
      'container ls',
      'image inspect',
      'image rm',
      'image inspect',
      'image rm',
    ]);
  });

  it('reads the inspect output whatever its exit code', async () => {
    const { run } = setUp([entry('dep_1', 1)], {
      ...healthy('dep_1', 1),
      'image inspect': () => ({
        code: 1,
        stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1' }]),
      }),
    });
    expect((await run()).counts).toMatchObject({ removed: 1, gone: 0 });
  });

  it('an id the inspect misses but the listing holds is unknown and stays', async () => {
    const { docker, run } = setUp([entry('dep_1', 1)], {
      'image inspect': () => ({ code: 1, stdout: '[]' }),
      'image ls': () => ls(id(1)),
    });
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ unknown: 1, gone: 0 });
    expect(outcome.entries).toEqual([entry('dep_1', 1)]);
    expect(outcome.warnings).toEqual([
      `image ${id(1).slice(7, 19)} is listed but inspect did not return it; kept`,
    ]);
    expect(docker.keys()).toEqual(['image inspect', 'image ls']);
  });

  it("never removes an image the listing shows with the app's label when it is not planned", async () => {
    const { docker, run } = setUp([entry('dep_1', 1)], {
      'image ls': () => ls(id(1), id(9)),
      'image inspect': () => ({
        stdout: inspectOf([
          { id: id(1), deploymentId: 'dep_1' },
          { id: id(9), deploymentId: 'dep_1' },
        ]),
      }),
    });
    const outcome = await run();
    const removed = docker.calls.filter((c) => c.args[1] === 'rm').map((c) => c.args.at(-1));
    expect(removed).toEqual([id(1)]);
    expect(outcome.entries).toEqual([]);
  });

  it('inspects all planned ids in one call before any listing', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 2), entry('dep_2', 3)], {
      'image ls': () => ls(id(1), id(3)),
      'image inspect': () => ({
        code: 1,
        stdout: inspectOf([
          { id: id(1), deploymentId: 'dep_1' },
          { id: id(3), deploymentId: 'dep_2' },
        ]),
      }),
    });
    await run();
    expect(docker.calls[0]?.args).toEqual(['image', 'inspect', '--', id(1), id(2), id(3)]);
    expect(docker.calls.filter((c) => c.args[1] === 'inspect').map((c) => c.args)).toEqual([
      ['image', 'inspect', '--', id(1), id(2), id(3)],
      ['image', 'inspect', '--', id(1)],
      ['image', 'inspect', '--', id(3)],
    ]);
  });

  it('skips an id whose labels differ from its entry', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 3, 4), entry('dep_2', 5)], {
      'image inspect': () => ({
        stdout: JSON.stringify([
          { Id: id(1), Config: { Labels: labels('dep_1') } },
          { Id: id(3), Config: { Labels: labels('dep_other') } },
          { Id: id(4), Config: { Labels: { ...labels('dep_1'), 'launchway.app': 'app_2' } } },
          { Id: id(5), Config: { Labels: null } },
        ]),
      }),
    });
    const outcome = await run();
    const removed = docker.calls.filter((c) => c.args[1] === 'rm').map((c) => c.args.at(-1));
    expect(removed).toEqual([id(1)]);
    expect(outcome.counts).toMatchObject({ removed: 1, unknown: 3 });
    expect(outcome.entries.flatMap((e) => e.imageIds)).toEqual([id(3), id(4), id(5)]);
    expect(outcome.warnings).toHaveLength(3);
  });

  const named = (tags: string[], names: string[]) =>
    setUp([{ ...entry('dep_1', 1), names }], {
      'image inspect': () => ({
        stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1', tags }]),
      }),
    });

  it('skips an id that carries a name its entry does not hold, without an rm call', async () => {
    const { docker, run } = named(['app-web:latest', 'other:test'], ['app-web:latest']);
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ stillTagged: 1, removed: 0 });
    expect(outcome.warnings).toEqual([
      `image ${id(1).slice(7, 19)} carries a name its build did not give it; kept`,
    ]);
    expect(outcome.entries).toHaveLength(1);
    expect(docker.keys()).toEqual(['image inspect']);
  });

  it('removes an id whose names are all held by its entry', async () => {
    const { run } = named(['app-web:latest'], ['app-web:latest', 'app-worker:latest']);
    expect((await run()).counts).toMatchObject({ removed: 1, stillTagged: 0 });
  });

  it('removes an id that carries no name', async () => {
    const { run } = named([], ['app-web:latest']);
    expect((await run()).counts).toMatchObject({ removed: 1 });
  });

  it('never asks a command for its error output', async () => {
    const { docker, run } = setUp([entry('dep_1', 1, 2)], {
      'image inspect': () => ({
        code: 1,
        stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1' }]),
      }),
      'image rm': () => ({ code: 1 }),
      'container ls': () => ({ stdout: `${'a'.repeat(64)}\n` }),
      'container inspect': () => ({ stdout: containerLine('a', id(9)) }),
    });
    await run();
    await recordBuilt(docker.run, join(dir, 'images.json'), APP, 'dep_1', BUILD);
    expect(docker.keys()).toContain('container inspect');
    for (const call of docker.calls) expect(call.options).not.toHaveProperty('onStderrLine');
  });
});

describe('recording', () => {
  const built = (inspect: Handler) =>
    fake({ 'image ls': () => ls(id(1), id(2)), 'image inspect': inspect });
  const tagged = () => ({
    stdout: inspectOf([
      { id: id(1), deploymentId: 'dep_1', tags: ['app-web:latest'] },
      { id: id(2), deploymentId: 'dep_1', tags: ['app-worker:latest'] },
    ]),
  });

  it('records the names the build gave its images', async () => {
    const docker = built(tagged);
    const path = join(dir, 'images.json');
    expect(await recordBuilt(docker.run, path, APP, 'dep_1', BUILD)).toEqual([]);
    expect(docker.calls[1]?.args).toEqual(['image', 'inspect', '--', id(1), id(2)]);
    expect(docker.calls[1]?.options.timeoutMs).toBeLessThanOrEqual(RECORD_TIMEOUT_MS);
    expect((await readRecord(path)).entries).toEqual([
      { ...entry('dep_1', 1, 2), names: ['app-web:latest', 'app-worker:latest'] },
    ]);
  });

  it('records nothing when the names cannot be read and warns', async () => {
    const path = join(dir, 'images.json');
    for (const failing of [
      () => ({ code: 1, stdout: '[]' }),
      () => Promise.reject(new Error('no docker')),
    ]) {
      const docker = built(failing as Handler);
      expect(await recordBuilt(docker.run, path, APP, 'dep_1', BUILD)).toEqual([
        'the names of 2 built images could not be read; not recorded',
      ]);
      expect(await readdir(dir)).toEqual([]);
    }
    const silent = fake({ 'image ls': () => ({ code: 1 }) });
    expect(await recordBuilt(silent.run, path, APP, 'dep_1', BUILD)).toEqual([
      'the built images could not be recorded (the listing failed)',
    ]);
    expect(silent.keys()).toEqual(['image ls']);
  });

  /** Records a build whose listing and inspect hold exactly `images`. */
  async function record(images: Omit<FakeImage, 'deploymentId'>[]) {
    const docker = fake({
      'image ls': () => ls(...images.map((image) => image.id)),
      'image inspect': () => ({
        stdout: inspectOf(images.map((image) => ({ ...image, deploymentId: 'dep_1' }))),
      }),
    });
    const path = join(dir, 'images.json');
    const warnings = await recordBuilt(docker.run, path, APP, 'dep_1', BUILD);
    return { warnings, entries: (await readRecord(path)).entries };
  }

  const foreign = (n: number) =>
    `${n} images carry this deployment's labels but none of the names its build gives; not recorded`;

  it('records only ids that carry a name the build gives, and only those names', async () => {
    const outcome = await record([
      { id: id(1), tags: ['app-web:latest', 'other/keep:1'] },
      { id: id(2), tags: ['other/commit:1'] },
      { id: id(3) },
    ]);
    expect(outcome.entries).toEqual([{ ...entry('dep_1', 1), names: ['app-web:latest'] }]);
    expect(outcome.warnings).toEqual([foreign(2)]);
  });

  it('is quiet about an id its entry already holds', async () => {
    const path = join(dir, 'images.json');
    await writeRecord(path, [entry('dep_1', 1, 2)]);
    const docker = built(() => ({
      code: 1,
      stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1' }]),
    }));
    expect(await recordBuilt(docker.run, path, APP, 'dep_1', BUILD)).toEqual([]);
    expect((await readRecord(path)).entries).toEqual([entry('dep_1', 1, 2)]);
  });

  it('keeps at most 50 names per deployment and warns once', () => {
    const many = Array.from({ length: MAX_NAMES_PER_ENTRY + 7 }, (_, i) => `x:${i}`);
    const result = appendBuilt([], 'dep_1', [id(1)], [...many, 'x:0']);
    expect(result.entries[0]?.names).toHaveLength(MAX_NAMES_PER_ENTRY);
    expect(result.warnings).toEqual([
      'more than 50 names recorded for one deployment; extra ignored',
    ]);
  });

  it('leaves out a name over 256 characters and still reads the record', async () => {
    const [fitting, long] = ['a'.repeat(256), 'b'.repeat(257)];
    const path = join(dir, 'images.json');
    await writeRecord(path, appendBuilt([], 'dep_1', [id(1)], [fitting, long]).entries);
    expect(await readRecord(path)).toEqual({
      entries: [{ ...entry('dep_1', 1), names: [fitting] }],
    });
  });

  /** A recording whose listing takes `listingMs` of a faked clock. */
  async function slowListing(listingMs: number) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const docker = fake({
      'image ls': () => {
        vi.setSystemTime(Date.now() + listingMs);
        return ls(id(1));
      },
    });
    const path = join(dir, 'images.json');
    const warnings = await recordBuilt(docker.run, path, APP, 'dep_1', BUILD);
    return { docker, warnings, path };
  }

  it('the two recording calls share ten seconds', async () => {
    const { docker } = await slowListing(7_000);
    expect(docker.calls.map((call) => call.options.timeoutMs)).toEqual([10_000, 3_000]);
  });

  it('does not start the second recording call with under two seconds left', async () => {
    const { docker, warnings, path } = await slowListing(8_500);
    expect(docker.keys()).toEqual(['image ls']);
    expect(warnings).toEqual(['the names of 1 built images could not be read; not recorded']);
    expect((await readRecord(path)).entries).toEqual([]);
  });

  it('reads an entry without names as one with none', async () => {
    const path = join(dir, 'images.json');
    const bare = { deploymentId: 'dep_1', imageIds: [id(1)] };
    await writeFile(path, JSON.stringify({ version: 1, entries: [bare] }));
    expect(await readRecord(path)).toEqual({ entries: [entry('dep_1', 1)] });
  });
});

describe('refusals', () => {
  /** The first look and the one before the rm return the image; the second look only if `present`. */
  const inspects = (present: boolean, tags: string[] = []): Handler => {
    let n = 0;
    return () => {
      n += 1;
      return n <= 2 || present
        ? { stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1', tags }]) }
        : { code: 1, stdout: '[]' };
    };
  };
  const refusing = (second: Record<string, Handler>): Record<string, Handler> => ({
    'image inspect': inspects(true),
    'image rm': () => ({ code: 1, stdout: '' }),
    ...second,
  });
  /** No container at the first listing; `names` at the second. */
  const appearing = (...names: string[]): Handler => {
    let n = 0;
    return () => {
      n += 1;
      return n === 1 ? {} : ls(...names.map((name) => name.repeat(64)));
    };
  };

  it('a refused id used by a stopped container is in use', async () => {
    const { docker, run } = setUp(
      [entry('dep_1', 1)],
      refusing({
        'container ls': appearing('a'),
        'container inspect': () => ({ stdout: containerLine('a', id(1)) }),
      }),
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ inUse: 1, removed: 0 });
    expect(outcome.warnings).toEqual([]);
    expect(outcome.entries).toEqual([entry('dep_1', 1)]);
    expect(docker.calls.find((c) => c.args[1] === 'ls' && c.args[0] === 'container')?.args).toEqual(
      ['container', 'ls', '--all', '--quiet', '--no-trunc'],
    );
    expect(docker.calls.at(-1)?.args).toEqual([
      'container',
      'inspect',
      '--format',
      '{"id":{{json .ID}},"image":{{json .Image}},"mounts":{{json .Mounts}},"asked":{{json .HostConfig.Mounts}}}',
      '--',
      'a'.repeat(64),
    ]);
  });

  it('a refused id the second inspect does not return is gone when the engine answered', async () => {
    const { run } = setUp(
      [entry('dep_1', 1)],
      refusing({ 'image inspect': inspects(false), 'image ls': () => ls() }),
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ gone: 1 });
    expect(outcome.entries).toEqual([]);
    expect(outcome.warnings).toEqual([]);
  });

  it('a refused id still present without a container is a warning', async () => {
    const both = ['a:1', 'b:1'];
    const tagged = setUp(
      [{ ...entry('dep_1', 1), names: both }],
      refusing({ 'image inspect': inspects(true, both) }),
    );
    const one = await tagged.run();
    expect(one.counts).toMatchObject({ stillTagged: 1 });
    expect(one.warnings).toEqual([
      `image ${id(1).slice(7, 19)} still carries names in more than one repository; kept`,
    ]);
    expect(one.entries).toHaveLength(1);
    const untagged = setUp([entry('dep_1', 1)], refusing({}));
    const two = await untagged.run();
    expect(two.counts).toMatchObject({ unknown: 1 });
    expect(two.warnings).toHaveLength(1);
  });

  it('a container inspect that exits 1 still counts the containers it returned', async () => {
    let listed = 0;
    const { run } = setUp(
      [entry('dep_1', 1)],
      refusing({
        'container ls': () => {
          listed += 1;
          // Nothing at first; then two containers, of which one is gone by the next listing.
          if (listed === 1) return {};
          return listed === 2 ? ls('a'.repeat(64), 'b'.repeat(64)) : ls('a'.repeat(64));
        },
        'container inspect': () => ({ code: 1, stdout: containerLine('a', id(1)) }),
      }),
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ inUse: 1 });
    expect(outcome.warnings).toEqual([]);
  });

  it('a second look that cannot answer makes every refused id unknown', async () => {
    let listed = 0;
    const { run } = setUp(
      [entry('dep_1', 1)],
      refusing({
        'container ls': () => {
          listed += 1;
          return listed === 1 ? {} : { code: 1 };
        },
      }),
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ unknown: 1, gone: 0 });
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.entries).toEqual([entry('dep_1', 1)]);
  });

  it('a second inspect that misses the id and a listing that fails leave it unknown and in the record', async () => {
    const { run } = setUp(
      [entry('dep_1', 1)],
      // The listing exits 1 with nothing, which must not read as gone.
      refusing({ 'image inspect': inspects(false), 'image ls': () => ({ code: 1 }) }),
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ unknown: 1, gone: 0 });
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.entries).toEqual([entry('dep_1', 1)]);
  });

  it('a runner that rejects counts as a failure and keeps the entry', async () => {
    const { run } = setUp([entry('dep_1', 1)], {
      ...healthy('dep_1', 1),
      'image rm': () => Promise.reject(new Error('spawn failed')),
    });
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ unknown: 1, removed: 0 });
    expect(outcome.entries).toEqual([entry('dep_1', 1)]);
    expect(outcome.warnings).toHaveLength(1);
  });
});

describe('references and uses', () => {
  const IMAGE = `sha256:${'ab12'.repeat(16)}`;
  const DIGEST = `sha256:${'cd'.repeat(32)}`;
  const NAME = 'app-web:latest';
  const recorded: RecordEntry = { deploymentId: 'dep_1', imageIds: [IMAGE], names: [NAME] };
  const image = (over: Partial<FakeImage> = {}) => ({
    stdout: inspectOf([{ id: IMAGE, deploymentId: 'dep_1', ...over }]),
  });
  const one = (over: Partial<FakeImage>, handlers: Record<string, Handler> = {}) =>
    setUp([recorded], { 'image inspect': () => image(over), ...handlers });
  const mounting = (mounts: object[], asked?: object[]): Record<string, Handler> => ({
    'container ls': () => ls('a'.repeat(64)),
    'container inspect': () => ({ stdout: containerLine('a', id(9), mounts, asked) }),
  });

  it("a name of another deployment's entry does not count", async () => {
    const entries = [
      { ...entry('dep_1', 1), names: ['a:1'] },
      { ...entry('dep_2', 2), names: ['b:1'] },
    ];
    const docker = fake({
      'image inspect': () => ({
        stdout: inspectOf([{ id: id(1), deploymentId: 'dep_1', tags: ['b:1'] }]),
      }),
    });
    const outcome = await removeRecorded(
      { run: docker.run, appId: APP, entries },
      planRemovals(entries, ['dep_2'], 'dep_9', 25),
      OPTIONS,
    );
    expect(outcome.counts).toMatchObject({ stillTagged: 1, removed: 0 });
    expect(docker.keys()).toEqual(['image inspect']);
  });

  it('keeps an image that another repository references by digest', async () => {
    const { docker, run } = one({ digests: [`other/app@${DIGEST}`] });
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ stillTagged: 1, removed: 0 });
    expect(outcome.warnings).toEqual([
      `image ${IMAGE.slice(7, 19)} carries a name its build did not give it; kept`,
    ]);
    expect(docker.keys()).toEqual(['image inspect']);
  });

  it("removes an image whose digest references are in its build's own repository", async () => {
    const { run } = one({ tags: [NAME], digests: [`app-web@${DIGEST}`] });
    expect((await run()).counts).toMatchObject({ removed: 1, stillTagged: 0 });
  });

  it('keeps an image that a container mounts', async () => {
    const references = [
      IMAGE,
      IMAGE.slice(7, 19),
      `app-web@${DIGEST}`,
      `other/app@${IMAGE}`,
      // A name of the entry that has moved on: the image no longer carries it.
      'docker.io/library/app-web',
    ];
    for (const reference of references) {
      for (const handlers of [
        mounting([{ Type: 'image', Name: reference, Source: '' }]),
        mounting([], [{ Type: 'image', Source: reference }]),
      ]) {
        const { docker, run } = one({ digests: [`app-web@${DIGEST}`] }, handlers);
        const outcome = await run();
        expect(outcome.counts).toMatchObject({ inUse: 1, removed: 0 });
        expect(outcome.warnings).toEqual([]);
        expect(outcome.entries).toEqual([recorded]);
        expect(docker.keys()).not.toContain('image rm');
      }
    }
  });

  it('a mount of another image, or a volume with the same name, does not count', async () => {
    const { run } = one(
      {},
      mounting(
        [
          { Type: 'image', Name: 'other:latest', Source: '1234567890ab' },
          { Type: 'volume', Name: 'app-web', Source: IMAGE },
        ],
        [{ Type: 'volume', Source: 'app-web' }],
      ),
    );
    expect((await run()).counts).toMatchObject({ removed: 1, inUse: 0 });
  });

  it('removes nothing when the containers cannot be read', async () => {
    const failing: Record<string, Handler>[] = [
      { 'container ls': () => ({ code: 1 }) },
      { 'container ls': () => ls('a'.repeat(64)), 'container inspect': () => ({ code: 1 }) },
    ];
    for (const handlers of failing) {
      const { docker, run } = one({}, handlers);
      const outcome = await run();
      expect(outcome.counts).toMatchObject({ unknown: 1, removed: 0 });
      expect(outcome.warnings).toEqual(['the containers could not be read; nothing was removed']);
      expect(outcome.entries).toEqual([recorded]);
      expect(docker.keys()).not.toContain('image rm');
    }
  });

  it('a container that is gone by the second listing does not stop the removal', async () => {
    let listed = 0;
    const { run } = one(
      {},
      {
        'container ls': () => {
          listed += 1;
          return listed === 1 ? ls('a'.repeat(64)) : {};
        },
        'container inspect': () => ({ code: 1 }),
      },
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ removed: 1 });
    expect(outcome.warnings).toEqual([]);
  });

  it('reads the containers once, before the first removal, and not at all when nothing may go', async () => {
    const both = setUp([entry('dep_1', 1, 2)], healthy('dep_1', 1, 2));
    await both.run();
    expect(both.docker.keys()).toEqual([
      'image inspect',
      'container ls',
      'image inspect',
      'image rm',
      'image inspect',
      'image rm',
    ]);
    const none = one({ tags: ['other:latest'] });
    await none.run();
    expect(none.docker.keys()).toEqual(['image inspect']);
  });

  it('keeps an image that gets a name between the look and its removal', async () => {
    let looks = 0;
    const { docker, run } = one(
      {},
      {
        'image inspect': () => {
          looks += 1;
          return image(looks === 1 ? {} : { tags: ['other/app:1'] });
        },
      },
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ stillTagged: 1, removed: 0 });
    expect(outcome.warnings).toHaveLength(1);
    expect(docker.keys()).toEqual(['image inspect', 'container ls', 'image inspect']);
  });

  it('an id that is missing right before its removal is left to the second look', async () => {
    let looks = 0;
    const { docker, run } = one(
      {},
      {
        'image inspect': () => {
          looks += 1;
          return looks === 1 ? image() : { code: 1, stdout: '[]' };
        },
      },
    );
    const outcome = await run();
    expect(outcome.counts).toMatchObject({ gone: 1, removed: 0 });
    expect(outcome.entries).toEqual([]);
    expect(docker.keys()).not.toContain('image rm');
  });
});

describe('limits', () => {
  it('gives a command at most 15 seconds, and never more than the phase has left', async () => {
    let clock = 0;
    const { docker, run } = setUp([entry('dep_1', 1, 2)], {
      ...healthy('dep_1', 1, 2),
      'image rm': () => {
        clock = 38_000;
        return {};
      },
    });
    await run(OPTIONS, { now: () => clock });
    expect(docker.calls.map((call) => call.options.timeoutMs)).toEqual([
      15_000, 15_000, 15_000, 15_000, 7_000, 7_000,
    ]);
  });

  it('stops at the removal cap', async () => {
    const entries = [entry('dep_1', 1, 2, 3, 4)];
    const docker = fake(healthy('dep_1', 1, 2, 3, 4));
    const outcome = await removeRecorded(
      { run: docker.run, appId: APP, entries },
      planRemovals(entries, [], 'dep_9', 2),
      { budgetMs: 45_000 },
    );
    expect(docker.calls.filter((c) => c.args[1] === 'rm')).toHaveLength(2);
    expect(outcome.counts.removed).toBe(2);
    expect(outcome.entries).toEqual([entry('dep_1', 3, 4)]);
  });

  it('stops at the time budget and says so in the info line', async () => {
    let clock = 0;
    const { docker, run } = setUp([entry('dep_1', 1, 2, 3)], {
      ...healthy('dep_1', 1, 2, 3),
      'image rm': () => {
        clock += 44_000;
        return {};
      },
    });
    const outcome = await run(OPTIONS, { now: () => clock });
    expect(outcome.stoppedBy).toBe('time');
    expect(outcome.counts.removed).toBe(1);
    expect(docker.calls.filter((c) => c.args[1] === 'rm')).toHaveLength(1);
    expect(outcome.entries).toEqual([entry('dep_1', 2, 3)]);
    expect(summaryLine({ recorded: 1, result: outcome, spared: 2 })).toContain(
      'stopped at the time limit',
    );
  });

  it('stops when the signal aborts without a warning', async () => {
    const controller = new AbortController();
    const { docker, run } = setUp([entry('dep_1', 1, 2)], {
      ...healthy('dep_1', 1, 2),
      'image rm': () => {
        controller.abort();
        return { code: null, aborted: true };
      },
    });
    const outcome = await run({ ...OPTIONS, signal: controller.signal } as typeof OPTIONS);
    expect(outcome.stoppedBy).toBe('abort');
    expect(outcome.warnings).toEqual([]);
    expect(docker.calls.filter((c) => c.args[1] === 'rm')).toHaveLength(1);
    expect(docker.calls.every((c) => c.options.signal === controller.signal)).toBe(true);
  });

  it('a phase cut by time or abort writes only what it saw removed or gone', async () => {
    const controller = new AbortController();
    let removals = 0;
    const { run } = setUp([entry('dep_1', 1, 2, 3)], {
      ...healthy('dep_1', 1, 2, 3),
      'image rm': () => {
        removals += 1;
        if (removals === 2) {
          controller.abort();
          return { code: null, aborted: true };
        }
        return {};
      },
    });
    const outcome = await run({ ...OPTIONS, signal: controller.signal } as typeof OPTIONS);
    expect(outcome.entries).toEqual([entry('dep_1', 2, 3)]);
    expect(outcome.counts.removed).toBe(1);
    const path = join(dir, 'images.json');
    await writeRecord(path, outcome.entries);
    expect((await readRecord(path)).entries).toEqual([entry('dep_1', 2, 3)]);
    expect(await readFile(path, 'utf8')).toContain(id(2));
  });
});

describe('constants', () => {
  it('holds the limits of the design', () => {
    expect(DEPLOY_PHASE).toEqual({ cap: 25, budgetMs: 45_000 });
    expect(CLOSE_PHASE).toEqual({ cap: 100, budgetMs: 30_000 });
    expect([COMMAND_TIMEOUT_MS, MIN_COMMAND_MS, RECORD_TIMEOUT_MS]).toEqual([
      15_000, 2_000, 10_000,
    ]);
  });
});

describe('lines', () => {
  it('writes one summary and one warning line', () => {
    const counts = { removed: 3, inUse: 1, gone: 0, stillTagged: 1, unknown: 0 };
    expect(
      summaryLine({ recorded: 2, result: { counts, entries: [], warnings: [] }, spared: 2 }),
    ).toBe(
      'image cleanup: recorded 2 images of this deployment; removed 3 of older deployments (1 in use, 0 gone, 1 still tagged, 0 unknown); spared: the newest 2 deployments',
    );
    expect(warningLine([])).toBeUndefined();
    expect(warningLine(['a', 'b'])).toBe('image cleanup warning: a (and 1 more)');
  });
});
