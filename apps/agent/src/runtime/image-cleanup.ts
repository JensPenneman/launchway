import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LAUNCHWAY_LABELS } from '@launchway/contracts';
import { z } from 'zod';
import type { Runner, RunResult } from './exec.js';

/**
 * The record of the images an app's builds produced, and the removal of the recorded ones.
 *
 * The record is one JSON file per agent app id. Only ids that the agent recorded right after a
 * build of that app are ever removed; removal goes by id, one per call, never forced, and looks at
 * every id again first. A failure here is reported to the caller as a warning, never thrown.
 */

export const MAX_RECORD_ENTRIES = 100;
export const MAX_IDS_PER_ENTRY = 50;
/** Limits of the phase after a deployment (and before a build). */
export const DEPLOY_PHASE = { cap: 25, budgetMs: 45_000 } as const;
/** Limits of the removal when a preview closes. */
export const CLOSE_PHASE = { cap: 100, budgetMs: 30_000 } as const;
/** One command gets at most this long, and never starts with less than `MIN_COMMAND_MS` left. */
export const COMMAND_TIMEOUT_MS = 15_000;
export const MIN_COMMAND_MS = 2_000;
/** Time the listing right after a build gets, independent of Stop, cancel and shutdown. */
export const RECORD_TIMEOUT_MS = 10_000;
export const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;

const LISTING_BYTES = 4 * 1024 * 1024;
const INSPECT_BYTES = 16 * 1024 * 1024;

export interface RecordEntry {
  deploymentId: string;
  imageIds: string[];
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
 * Merges the ids of a build into the deployment's entry: deduped, at most 50 ids per entry and 100
 * entries (the oldest, by deployment id, are dropped, so their images are never removed).
 */
export function appendBuilt(
  entries: readonly RecordEntry[],
  deploymentId: string,
  ids: readonly string[],
): AppendResult {
  const warnings: string[] = [];
  const valid = ids.filter((id) => IMAGE_ID_PATTERN.test(id));
  const next = entries.map((entry) => ({ ...entry, imageIds: [...entry.imageIds] }));
  let entry = next.find((candidate) => candidate.deploymentId === deploymentId);
  if (!entry) {
    entry = { deploymentId, imageIds: [] };
    next.push(entry);
  }
  const merged = [...new Set([...entry.imageIds, ...valid])];
  if (merged.length > MAX_IDS_PER_ENTRY) {
    warnings.push(
      `more than ${MAX_IDS_PER_ENTRY} images recorded for one deployment; extra ignored`,
    );
  }
  entry.imageIds = merged.slice(0, MAX_IDS_PER_ENTRY);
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

/**
 * Records the images a deployment's build produced: lists them (on the listing's own timeout,
 * independent of the job's signal) and merges them into the app's record. Never throws; returns
 * the warnings.
 */
export async function recordBuilt(
  run: Runner,
  path: string,
  appId: string,
  deploymentId: string,
): Promise<string[]> {
  try {
    const result = await run('docker', recordArgs(appId, deploymentId), {
      timeoutMs: RECORD_TIMEOUT_MS,
      captureStdoutBytes: LISTING_BYTES,
    });
    if (result.code !== 0 || result.timedOut) {
      throw new Error(result.timedOut ? 'the listing timed out' : `exit ${result.code}`);
    }
    const ids = parseIds(result.stdout);
    if (ids.length === 0) return [];
    const record = await readRecord(path);
    const next = appendBuilt(record.entries, deploymentId, ids);
    await writeRecord(path, next.entries);
    return [...(record.problem ? [record.problem] : []), ...next.warnings];
  } catch (error) {
    return [`the built images could not be recorded (${errorText(error)})`];
  }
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
  tags: number;
}

class Stop extends Error {
  reason: 'time' | 'abort';
  constructor(reason: 'time' | 'abort') {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Removes the planned images by state, not by the daemon's wording: one listing, one batch inspect,
 * one `rm` per verified id, and after a refusal one second look (listing and containers). Nothing
 * is forced and nothing throws; what was not seen removed or gone stays in the returned record.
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

  try {
    // 1. What exists. Only a listing that answered can make an id gone.
    const listing = await tryRun(() =>
      docker(['image', 'ls', '--all', '--quiet', '--no-trunc'], LISTING_BYTES),
    );
    if (listing?.code !== 0) {
      warnings.push('the image listing failed; nothing was removed');
      return finish();
    }
    const existing = new Set(parseIds(listing.stdout));
    const present: PlannedRemoval[] = [];
    for (const item of plan) {
      if (existing.has(item.imageId)) present.push(item);
      else settle(item.imageId, 'gone');
    }
    if (present.length === 0) return finish();

    // 2. One batch inspect, parsed whatever the exit code.
    const inspectResult = await tryRun(() =>
      docker(['image', 'inspect', '--', ...present.map((item) => item.imageId)], INSPECT_BYTES),
    );
    const inspected = inspectResult
      ? parseInspect(inspectResult.stdout)
      : new Map<string, Inspected>();
    const verified: PlannedRemoval[] = [];
    for (const item of present) {
      const found = inspected.get(item.imageId);
      if (!found) {
        warnings.push(`image ${shortId(item.imageId)} was not returned by inspect; kept`);
        settle(item.imageId, 'unknown');
      } else if (
        found.labels[LAUNCHWAY_LABELS.app] !== ctx.appId ||
        found.labels[LAUNCHWAY_LABELS.deployment] !== item.deploymentId
      ) {
        warnings.push(`image ${shortId(item.imageId)} does not match its record entry; kept`);
        settle(item.imageId, 'unknown');
      } else {
        verified.push(item);
      }
    }

    // 3. One rm per verified id.
    const refused: PlannedRemoval[] = [];
    for (const item of verified) {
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

    // 4. One second look for the refused ids.
    if (refused.length > 0) {
      const look = await secondLook(docker);
      for (const item of refused) {
        const outcome = decide(item.imageId, look, inspected);
        if (outcome === 'stillTagged' || outcome === 'unknown') {
          warnings.push(
            `image ${shortId(item.imageId)} could not be removed and is not in use; kept`,
          );
        }
        settle(item.imageId, outcome);
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stoppedBy = error.reason;
    if (error.reason === 'abort') warnings.length = 0;
  }
  return finish();
}

interface SecondLook {
  existing: Set<string>;
  used: Set<string>;
}

/** The listing and the containers' images; undefined when any of the three calls cannot answer. */
async function secondLook(
  docker: (args: string[], capture: number) => Promise<RunResult>,
): Promise<SecondLook | undefined> {
  const listing = await tryRun(() =>
    docker(['image', 'ls', '--all', '--quiet', '--no-trunc'], LISTING_BYTES),
  );
  if (listing?.code !== 0) return undefined;
  const containers = await tryRun(() =>
    docker(['container', 'ls', '--all', '--quiet', '--no-trunc'], LISTING_BYTES),
  );
  if (containers?.code !== 0) return undefined;
  const ids = containers.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{64}$/.test(line));
  const used = new Set<string>();
  if (ids.length > 0) {
    const inspect = await tryRun(() =>
      docker(
        ['container', 'inspect', '--format', '{{.Id}} {{.Image}}', '--', ...ids],
        LISTING_BYTES,
      ),
    );
    if (inspect?.code !== 0) return undefined;
    for (const line of inspect.stdout.split('\n')) {
      const image = line.trim().split(' ')[1];
      if (image) used.add(image);
    }
  }
  return { existing: new Set(parseIds(listing.stdout)), used };
}

function decide(
  id: string,
  look: SecondLook | undefined,
  inspected: Map<string, Inspected>,
): Outcome {
  if (!look) return 'unknown';
  if (!look.existing.has(id)) return 'gone';
  if (look.used.has(id)) return 'inUse';
  return (inspected.get(id)?.tags ?? 0) > 1 ? 'stillTagged' : 'unknown';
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
    const { Id: id, Config: config, RepoTags: tags } = item as Record<string, unknown>;
    if (typeof id !== 'string') continue;
    const rawLabels = (config as { Labels?: unknown } | null | undefined)?.Labels;
    const labels: Record<string, string> = {};
    if (typeof rawLabels === 'object' && rawLabels !== null) {
      for (const [key, value] of Object.entries(rawLabels)) {
        if (typeof value === 'string') labels[key] = value;
      }
    }
    found.set(id, { labels, tags: Array.isArray(tags) ? tags.length : 0 });
  }
  return found;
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
  keeping: number;
}): string {
  const { counts } = args.result;
  const detail = `${counts.inUse} in use, ${counts.gone} gone, ${counts.stillTagged} still tagged, ${counts.unknown} unknown`;
  const stop = args.result.stoppedBy === 'time' ? '; stopped at the time limit' : '';
  const recorded =
    args.recorded === undefined
      ? ''
      : `recorded ${plural(args.recorded, 'image')} of this deployment; `;
  return `image cleanup: ${recorded}removed ${counts.removed} of older deployments (${detail}); keeping ${plural(args.keeping, 'deployment')}${stop}`;
}

/** At most one warning line per phase; undefined when there was nothing to warn about. */
export function warningLine(warnings: readonly string[]): string | undefined {
  const [first] = warnings;
  if (first === undefined) return undefined;
  const more = warnings.length > 1 ? ` (and ${warnings.length - 1} more)` : '';
  return `image cleanup warning: ${first}${more}`;
}
