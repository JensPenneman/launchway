import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LAUNCHWAY_LABELS } from '@launchway/contracts';
import { z } from 'zod';
import type { Runner, RunResult } from './exec.js';
import { printedName, repositoryOf } from './image-names.js';

/**
 * The record of the images an app's builds produced, and the removal of the recorded ones.
 *
 * The record is one JSON file per agent app id. Only ids that the agent recorded right after a
 * build of that app, under a name that build gives, are ever removed; removal goes by id, one per
 * call, never forced, and looks at every id again first: an id is removed only while every name it
 * carries is one its build gave it. A failure here is reported to the caller as a warning, never thrown.
 */

export const MAX_RECORD_ENTRIES = 100;
export const MAX_IDS_PER_ENTRY = 50;
export const MAX_NAMES_PER_ENTRY = 50;
const MAX_NAME_LENGTH = 256;
/** Limits of the phase after a deployment (and before a build). */
export const DEPLOY_PHASE = { cap: 25, budgetMs: 45_000 } as const;
/** Limits of the removal when a preview closes. */
export const CLOSE_PHASE = { cap: 100, budgetMs: 30_000 } as const;
/** One command gets at most this long, and never starts with less than `MIN_COMMAND_MS` left. */
export const COMMAND_TIMEOUT_MS = 15_000;
export const MIN_COMMAND_MS = 2_000;
/** Time the recording right after a build gets, independent of Stop, cancel and shutdown. */
export const RECORD_TIMEOUT_MS = 10_000;
export const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

const LISTING_BYTES = 4 * 1024 * 1024;
const INSPECT_BYTES = 16 * 1024 * 1024;

export interface RecordEntry {
  deploymentId: string;
  imageIds: string[];
  /** The names the build gave its images. Only ever compared, never passed to a command. */
  names: string[];
}

export interface RecordRead {
  entries: RecordEntry[];
  /** Set when the file exists but could not be read as a record (it then reads as empty). */
  problem?: string;
}

const RecordFile = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      deploymentId: z.string().min(1),
      imageIds: z.array(z.string().regex(IMAGE_ID_PATTERN)),
      names: z.array(z.string().min(1).max(MAX_NAME_LENGTH)).max(MAX_NAMES_PER_ENTRY).default([]),
    }),
  ),
});

/** A missing file is an empty record; an unreadable or misshapen one is empty plus a problem. */
export async function readRecord(path: string): Promise<RecordRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
    return { entries: [], problem: `the record could not be read (${errorText(error)})` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { entries: [], problem: 'the record is not valid JSON' };
  }
  const parsed = RecordFile.safeParse(json);
  if (!parsed.success) return { entries: [], problem: 'the record has an unexpected shape' };
  return { entries: parsed.data.entries };
}

/** Writes through a temporary file in the same directory, then renames it over the record. */
export async function writeRecord(path: string, entries: readonly RecordEntry[]): Promise<void> {
  const temporary = join(dirname(path), `images.json.${randomUUID()}.tmp`);
  const body = `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  try {
    await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export interface AppendResult {
  entries: RecordEntry[];
  warnings: string[];
}

/**
 * Merges the ids and names of a build into the deployment's entry: deduped, at most 50 of each per
 * entry and 100 entries (the oldest, by deployment id, are dropped, so their images are never
 * removed).
 */
export function appendBuilt(
  entries: readonly RecordEntry[],
  deploymentId: string,
  ids: readonly string[],
  names: readonly string[] = [],
): AppendResult {
  const warnings: string[] = [];
  const valid = ids.filter((id) => IMAGE_ID_PATTERN.test(id));
  const next = entries.map((entry) => ({
    ...entry,
    imageIds: [...entry.imageIds],
    names: [...entry.names],
  }));
  let entry = next.find((candidate) => candidate.deploymentId === deploymentId);
  if (!entry) {
    entry = { deploymentId, imageIds: [], names: [] };
    next.push(entry);
  }
  const merged = [...new Set([...entry.imageIds, ...valid])];
  if (merged.length > MAX_IDS_PER_ENTRY) {
    warnings.push(
      `more than ${MAX_IDS_PER_ENTRY} images recorded for one deployment; extra ignored`,
    );
  }
  entry.imageIds = merged.slice(0, MAX_IDS_PER_ENTRY);
  // A name too long for the record is left out: its image then stays as one named otherwise.
  const fitting = names.filter((name) => name.length > 0 && name.length <= MAX_NAME_LENGTH);
  const mergedNames = [...new Set([...entry.names, ...fitting])];
  if (mergedNames.length > MAX_NAMES_PER_ENTRY) {
    warnings.push(
      `more than ${MAX_NAMES_PER_ENTRY} names recorded for one deployment; extra ignored`,
    );
  }
  entry.names = mergedNames.slice(0, MAX_NAMES_PER_ENTRY);
  next.sort((a, b) =>
    a.deploymentId < b.deploymentId ? -1 : a.deploymentId > b.deploymentId ? 1 : 0,
  );
  if (next.length > MAX_RECORD_ENTRIES) {
    warnings.push(`more than ${MAX_RECORD_ENTRIES} deployments recorded; the oldest were dropped`);
  }
  return { entries: next.slice(-MAX_RECORD_ENTRIES), warnings };
}

/** Arguments of the listing that finds the images this deployment's build produced. */
export function recordArgs(appId: string, deploymentId: string): string[] {
  return [
    'image',
    'ls',
    '--no-trunc',
    '--quiet',
    '--filter',
    `label=${LAUNCHWAY_LABELS.app}=${appId}`,
    '--filter',
    `label=${LAUNCHWAY_LABELS.deployment}=${deploymentId}`,
  ];
}

/** The image ids of a `--quiet --no-trunc` listing: valid ones only, deduped, in order. */
export function parseIds(stdout: string): string[] {
  const ids = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => IMAGE_ID_PATTERN.test(line));
  return [...new Set(ids)];
}

/** The ids this deployment's labels are on; undefined when the listing did not answer in time. */
async function listBuilt(
  run: Runner,
  appId: string,
  deploymentId: string,
): Promise<string[] | undefined> {
  const result = await tryRun(() =>
    run('docker', recordArgs(appId, deploymentId), {
      timeoutMs: RECORD_TIMEOUT_MS,
      captureStdoutBytes: LISTING_BYTES,
    }),
  );
  if (result?.code !== 0 || result.timedOut) return undefined;
  return parseIds(result.stdout);
}

/**
 * Records the images a deployment's build produced: lists the ids that carry its labels, inspects
 * them (both calls within one deadline, independent of the job's signal) and merges those of this
 * build into the app's record. An image is of this build when it carries a name the build gives
 * (`buildNames`), and only those names are recorded. Never throws; returns the warnings.
 */
export async function recordBuilt(
  run: Runner,
  path: string,
  appId: string,
  deploymentId: string,
  buildNames: ReadonlySet<string>,
): Promise<string[]> {
  const deadline = Date.now() + RECORD_TIMEOUT_MS;
  try {
    const ids = await listBuilt(run, appId, deploymentId);
    if (ids === undefined) return ['the built images could not be recorded (the listing failed)'];
    if (ids.length === 0) return [];
    const found = await readBuilt(run, ids, deadline - Date.now());
    const record = await readRecord(path);
    const held = new Set(
      record.entries.find((entry) => entry.deploymentId === deploymentId)?.imageIds,
    );
    const recorded: string[] = [];
    const names: string[] = [];
    let unread = 0;
    let foreign = 0;
    for (const id of ids) {
      const image = found.get(id);
      if (!image) {
        if (!held.has(id)) unread += 1;
        continue;
      }
      const given = image.tags.filter((tag) => buildNames.has(tag));
      if (given.length > 0) {
        recorded.push(id);
        names.push(...given);
      } else if (!held.has(id)) {
        foreign += 1;
      }
    }
    let added: string[] = [];
    if (recorded.length > 0) {
      const next = appendBuilt(record.entries, deploymentId, recorded, names);
      await writeRecord(path, next.entries);
      added = next.warnings;
    }
    return [
      ...(record.problem ? [record.problem] : []),
      ...(unread > 0
        ? [`the names of ${unread} built images could not be read; not recorded`]
        : []),
      ...(foreign > 0
        ? [
            `${foreign} images carry this deployment's labels but none of the names its build gives; not recorded`,
          ]
        : []),
      ...added,
    ];
  } catch (error) {
    return [`the built images could not be recorded (${errorText(error)})`];
  }
}

/** The built images an inspect returns within the time left; none when it cannot run. */
async function readBuilt(
  run: Runner,
  ids: readonly string[],
  leftMs: number,
): Promise<Map<string, Inspected>> {
  if (leftMs < MIN_COMMAND_MS) return new Map();
  const result = await tryRun(() =>
    run('docker', ['image', 'inspect', '--', ...ids], {
      timeoutMs: leftMs,
      captureStdoutBytes: INSPECT_BYTES,
    }),
  );
  return result ? parseInspect(result.stdout) : new Map();
}

export interface PlannedRemoval {
  deploymentId: string;
  imageId: string;
}

/**
 * The ids to remove: the record's ids outside the kept entries and the current entry, oldest
 * deployment first, each id once, at most `cap`. An id that also sits in a kept or the current
 * entry is never planned, whichever other entry lists it.
 */
export function planRemovals(
  entries: readonly RecordEntry[],
  keepIds: readonly string[],
  currentId: string,
  cap: number,
): PlannedRemoval[] {
  const protectedDeployments = new Set([...keepIds, currentId]);
  const protectedImages = new Set(
    entries
      .filter((entry) => protectedDeployments.has(entry.deploymentId))
      .flatMap((entry) => entry.imageIds),
  );
  const plan: PlannedRemoval[] = [];
  const seen = new Set<string>();
  const older = entries
    .filter((entry) => !protectedDeployments.has(entry.deploymentId))
    .sort((a, b) =>
      a.deploymentId < b.deploymentId ? -1 : a.deploymentId > b.deploymentId ? 1 : 0,
    );
  for (const entry of older) {
    for (const imageId of entry.imageIds) {
      if (plan.length >= cap) return plan;
      if (protectedImages.has(imageId) || seen.has(imageId)) continue;
      seen.add(imageId);
      plan.push({ deploymentId: entry.deploymentId, imageId });
    }
  }
  return plan;
}

export interface RemovalCounts {
  removed: number;
  inUse: number;
  gone: number;
  stillTagged: number;
  unknown: number;
}

export interface RemovalContext {
  run: Runner;
  appId: string;
  entries: readonly RecordEntry[];
  /** The clock of the budget; tests replace it. */
  now?: () => number;
}

export interface RemovalOptions {
  signal?: AbortSignal;
  budgetMs: number;
}

export interface RemovalResult {
  counts: RemovalCounts;
  /** The record after the phase: what was seen removed or gone is out, everything else stays. */
  entries: RecordEntry[];
  stoppedBy?: 'time' | 'abort' | undefined;
  warnings: string[];
}

type Outcome = 'removed' | 'inUse' | 'gone' | 'stillTagged' | 'unknown';

interface Inspected {
  labels: Record<string, string>;
  tags: string[];
  /** The digest references (`RepoDigests`). */
  digests: string[];
}

class Stop extends Error {
  reason: 'time' | 'abort';
  constructor(reason: 'time' | 'abort') {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Removes the planned images by state, not by the daemon's wording: one inspect of the planned ids,
 * one look at the containers before the first removal, then per id one more inspect right before its
 * `rm`, and after a refusal one second look (inspect and containers). An id is removed only while
 * every name it carries, by tag or by digest, is one its build gave it and no container runs from it
 * or mounts it; without a readable container list nothing is removed. An id is gone only when the
 * engine answered and an inspect of that very id did not return it. Nothing is forced and nothing
 * throws; what was not seen removed or gone stays in the returned record.
 */
export async function removeRecorded(
  ctx: RemovalContext,
  plan: readonly PlannedRemoval[],
  options: RemovalOptions,
): Promise<RemovalResult> {
  const now = ctx.now ?? Date.now;
  const deadline = now() + options.budgetMs;
  const counts: RemovalCounts = { removed: 0, inUse: 0, gone: 0, stillTagged: 0, unknown: 0 };
  const warnings: string[] = [];
  const resolved = new Set<string>();
  let stoppedBy: RemovalResult['stoppedBy'];

  /** Runs one docker command within the budget; throws Stop when none is left or on abort. */
  const docker = async (args: string[], capture: number): Promise<RunResult> => {
    if (options.signal?.aborted) throw new Stop('abort');
    const left = deadline - now();
    if (left < MIN_COMMAND_MS) throw new Stop('time');
    const result = await ctx.run('docker', args, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: Math.min(COMMAND_TIMEOUT_MS, left),
      captureStdoutBytes: capture,
    });
    if (result.aborted) throw new Stop('abort');
    return result;
  };
  const finish = (): RemovalResult => {
    const entries = ctx.entries
      .map((entry) => ({
        ...entry,
        imageIds: entry.imageIds.filter((id) => !resolved.has(id)),
      }))
      .filter((entry) => entry.imageIds.length > 0);
    return { counts, entries, stoppedBy, warnings };
  };
  const settle = (id: string, outcome: Outcome) => {
    counts[outcome] += 1;
    if (outcome === 'removed' || outcome === 'gone') resolved.add(id);
  };

  if (plan.length === 0) return finish();

  const namesOf = new Map(ctx.entries.map((entry) => [entry.deploymentId, new Set(entry.names)]));
  const warn = (id: string, text: string) => warnings.push(`image ${shortId(id)} ${text}`);
  const namesFor = (item: PlannedRemoval) => namesOf.get(item.deploymentId) ?? new Set<string>();
  /** Settles an id that may not go; true when it may. */
  const mayGo = (item: PlannedRemoval, found: Inspected): boolean => {
    const held = holdBack(found, ctx.appId, item.deploymentId, namesFor(item));
    if (!held) return true;
    warn(item.imageId, held.warning);
    settle(item.imageId, held.outcome);
    return false;
  };

  try {
    // 1. One inspect of every planned id; a listing only when it left one out.
    const first = await look(
      docker,
      plan.map((item) => item.imageId),
    );
    if (!first.answered) {
      warnings.push('the engine did not answer; nothing was removed');
      return finish();
    }

    // 2. Judge each id by what the inspect returned.
    const verified: { item: PlannedRemoval; found: Inspected }[] = [];
    for (const item of plan) {
      const found = first.found.get(item.imageId);
      if (found) {
        if (mayGo(item, found)) verified.push({ item, found });
      } else if (!first.listed.has(item.imageId)) {
        settle(item.imageId, 'gone');
      } else {
        warn(item.imageId, 'is listed but inspect did not return it; kept');
        settle(item.imageId, 'unknown');
      }
    }

    // 3. The containers, once, before the first removal.
    const containers = verified.length > 0 ? await readContainers(docker) : [];
    if (!containers) {
      for (const { item } of verified) settle(item.imageId, 'unknown');
      warnings.push('the containers could not be read; nothing was removed');
      return finish();
    }

    // 4. One rm per id that no container uses, each id inspected again right before it.
    const refused: PlannedRemoval[] = [];
    for (const { item, found } of verified) {
      if (usesImage(containers, item.imageId, found, namesFor(item))) {
        settle(item.imageId, 'inUse');
        continue;
      }
      const inspect = await tryRun(() =>
        docker(['image', 'inspect', '--', item.imageId], INSPECT_BYTES),
      );
      const now = parseInspect(inspect?.stdout ?? '').get(item.imageId);
      if (!now) {
        refused.push(item);
        continue;
      }
      if (!mayGo(item, now)) continue;
      const result = await tryRun(() =>
        docker(['image', 'rm', '--no-prune', '--', item.imageId], 0),
      );
      if (!result || result.timedOut) {
        warnings.push(`removing image ${shortId(item.imageId)} did not finish; kept`);
        settle(item.imageId, 'unknown');
      } else if (result.code === 0) {
        settle(item.imageId, 'removed');
      } else {
        refused.push(item);
      }
    }

    // 5. One second look for the refused ids.
    if (refused.length > 0) {
      const second = await look(
        docker,
        refused.map((item) => item.imageId),
      );
      const users = second.answered ? await readContainers(docker) : undefined;
      for (const item of refused) {
        const { imageId } = item;
        const found = second.found.get(imageId);
        if (!second.answered) {
          warn(imageId, 'could not be removed or looked at again; kept');
          settle(imageId, 'unknown');
        } else if (!found && !second.listed.has(imageId)) {
          settle(imageId, 'gone');
        } else if (!found) {
          warn(imageId, 'is listed but inspect did not return it; kept');
          settle(imageId, 'unknown');
        } else if (!users) {
          warn(imageId, 'could not be removed and the containers could not be read; kept');
          settle(imageId, 'unknown');
        } else if (usesImage(users, imageId, found, namesFor(item))) {
          settle(imageId, 'inUse');
        } else if (found.tags.length > 1) {
          warn(imageId, 'still carries names in more than one repository; kept');
          settle(imageId, 'stillTagged');
        } else {
          warn(imageId, 'could not be removed and is not in use; kept');
          settle(imageId, 'unknown');
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stoppedBy = error.reason;
    if (error.reason === 'abort') warnings.length = 0;
  }
  return finish();
}

type Docker = (args: string[], capture: number) => Promise<RunResult>;

interface Look {
  /** The asked ids the inspect returned. */
  found: Map<string, Inspected>;
  /** The image listing, read only when the inspect left an id out. */
  listed: Set<string>;
  /** Whether the engine answered: without that, nothing counts as gone. */
  answered: boolean;
}

/** One inspect of the ids, read whatever its exit code, and a listing when it did not answer all. */
async function look(docker: Docker, ids: readonly string[]): Promise<Look> {
  const inspect = await tryRun(() => docker(['image', 'inspect', '--', ...ids], INSPECT_BYTES));
  const all = inspect ? parseInspect(inspect.stdout) : new Map<string, Inspected>();
  const found = new Map<string, Inspected>();
  for (const id of ids) {
    const image = all.get(id);
    if (image) found.set(id, image);
  }
  if (inspect?.code === 0 && !inspect.timedOut && ids.every((id) => found.has(id))) {
    return { found, listed: new Set(), answered: true };
  }
  const listing = await tryRun(() =>
    docker(['image', 'ls', '--all', '--quiet', '--no-trunc'], LISTING_BYTES),
  );
  const answered = listing?.code === 0 && !listing.timedOut;
  return { found, listed: new Set(answered ? parseIds(listing.stdout) : []), answered };
}

/** Why an image that was inspected stays; undefined when it may go. */
function holdBack(
  found: Inspected,
  appId: string,
  deploymentId: string,
  names: ReadonlySet<string>,
): { outcome: 'unknown' | 'stillTagged'; warning: string } | undefined {
  if (
    found.labels[LAUNCHWAY_LABELS.app] !== appId ||
    found.labels[LAUNCHWAY_LABELS.deployment] !== deploymentId
  ) {
    return { outcome: 'unknown', warning: 'does not match its record entry; kept' };
  }
  // The containerd store lists the build's own name as a digest reference, so repositories count.
  const repositories = new Set([...names].map(repositoryOf));
  if (
    found.tags.some((tag) => !names.has(tag)) ||
    found.digests.some((digest) => !repositories.has(repositoryOf(digest)))
  ) {
    return { outcome: 'stillTagged', warning: 'carries a name its build did not give it; kept' };
  }
  return undefined;
}

interface Container {
  id: string;
  /** The id of the image the container runs from. */
  image: string;
  /** The references of its image mounts, as they were asked for. */
  mounts: string[];
}

/**
 * The fields are named as the CLI's typed object names them (`.ID`). A name that exists only in
 * the raw JSON (`.Id`) makes the CLI read that instead, where the `HostConfig.Mounts` of a
 * container without any is a missing key and fails the line.
 */
const CONTAINER_FORMAT =
  '{"id":{{json .ID}},"image":{{json .Image}},"mounts":{{json .Mounts}},"asked":{{json .HostConfig.Mounts}}}';

/** The containers of every state; undefined when they cannot all be read. */
async function readContainers(docker: Docker): Promise<Container[] | undefined> {
  const list = async () => {
    const result = await tryRun(() =>
      docker(['container', 'ls', '--all', '--quiet', '--no-trunc'], LISTING_BYTES),
    );
    if (result?.code !== 0 || result.timedOut) return undefined;
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{64}$/.test(line));
  };
  const ids = await list();
  if (!ids) return undefined;
  if (ids.length === 0) return [];
  // A container that vanished since the listing fails the call; the other lines still count.
  const inspect = await tryRun(() =>
    docker(['container', 'inspect', '--format', CONTAINER_FORMAT, '--', ...ids], INSPECT_BYTES),
  );
  const containers = (inspect?.stdout.split('\n') ?? []).flatMap(parseContainer);
  const returned = new Set(containers.map((container) => container.id));
  const missing = ids.filter((id) => !returned.has(id));
  if (missing.length > 0) {
    const again = await list();
    if (!again || missing.some((id) => again.includes(id))) return undefined;
  }
  return containers;
}

/** One line of the container inspect; nothing for a line that is not such an object. */
function parseContainer(line: string): Container[] {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof json !== 'object' || json === null) return [];
  const { id, image, mounts, asked } = json as Record<string, unknown>;
  if (typeof id !== 'string' || typeof image !== 'string') return [];
  return [
    {
      id,
      image,
      mounts: [...imageMounts(mounts, ['Name', 'Source']), ...imageMounts(asked, ['Source'])],
    },
  ];
}

/** The non-empty strings under `keys` of the mounts of type `image`. */
function imageMounts(mounts: unknown, keys: readonly string[]): string[] {
  if (!Array.isArray(mounts)) return [];
  return mounts.flatMap((mount) => {
    if (typeof mount !== 'object' || mount === null) return [];
    const fields = mount as Record<string, unknown>;
    if (fields.Type !== 'image') return [];
    return strings(keys.map((key) => fields[key])).filter((value) => value !== '');
  });
}

/** Whether a container runs from the image or mounts it: by id, digest or a name its build gave. */
function usesImage(
  containers: readonly Container[],
  id: string,
  found: Inspected,
  names: ReadonlySet<string>,
): boolean {
  const digests = new Set(found.digests.map((digest) => digest.slice(digest.indexOf('@') + 1)));
  const refersTo = (reference: string): boolean => {
    const hex = reference.replace(/^sha256:/, '');
    if (/^[0-9a-f]{1,64}$/.test(hex) && id.slice(7).startsWith(hex)) return true;
    const at = reference.indexOf('@');
    if (at !== -1) {
      const digest = reference.slice(at + 1);
      if (digest === id || digests.has(digest)) return true;
    }
    const name = printedName(reference);
    return name !== undefined && names.has(name);
  };
  return containers.some((container) => container.image === id || container.mounts.some(refersTo));
}

/** Runs a call; a rejection (the program could not start) is a failed call, not an exception. */
async function tryRun(call: () => Promise<RunResult>): Promise<RunResult | undefined> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Stop) throw error;
    return undefined;
  }
}

/** The images of an `image inspect` JSON array, by id; anything unreadable yields none. */
function parseInspect(stdout: string): Map<string, Inspected> {
  const found = new Map<string, Inspected>();
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return found;
  }
  if (!Array.isArray(json)) return found;
  for (const item of json) {
    if (typeof item !== 'object' || item === null) continue;
    const {
      Id: id,
      Config: config,
      RepoTags: tags,
      RepoDigests: digests,
    } = item as Record<string, unknown>;
    if (typeof id !== 'string') continue;
    const rawLabels = (config as { Labels?: unknown } | null | undefined)?.Labels;
    const labels: Record<string, string> = {};
    if (typeof rawLabels === 'object' && rawLabels !== null) {
      for (const [key, value] of Object.entries(rawLabels)) {
        if (typeof value === 'string') labels[key] = value;
      }
    }
    found.set(id, { labels, tags: strings(tags), digests: strings(digests) });
  }
  return found;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function shortId(id: string): string {
  return id.slice(7, 19);
}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The one info line after a phase. */
export function summaryLine(args: {
  /** The images recorded for this deployment; absent before the build, when none is recorded yet. */
  recorded?: number | undefined;
  result: RemovalResult;
  spared: number;
}): string {
  const { counts } = args.result;
  const detail = `${counts.inUse} in use, ${counts.gone} gone, ${counts.stillTagged} still tagged, ${counts.unknown} unknown`;
  const stop = args.result.stoppedBy === 'time' ? '; stopped at the time limit' : '';
  const recorded =
    args.recorded === undefined
      ? ''
      : `recorded ${plural(args.recorded, 'image')} of this deployment; `;
  return `image cleanup: ${recorded}removed ${counts.removed} of older deployments (${detail}); spared: the newest ${plural(args.spared, 'deployment')}${stop}`;
}

/** At most one warning line per phase; undefined when there was nothing to warn about. */
export function warningLine(warnings: readonly string[]): string | undefined {
  const [first] = warnings;
  if (first === undefined) return undefined;
  const more = warnings.length > 1 ? ` (and ${warnings.length - 1} more)` : '';
  return `image cleanup warning: ${first}${more}`;
}
