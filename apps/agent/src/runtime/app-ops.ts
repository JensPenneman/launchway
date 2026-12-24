import {
  type AppTargetPayload,
  composeProjectName,
  type RemovePayload,
  type ServiceStatus,
} from '@launchway/contracts';
import type { Logger } from 'pino';
import { composeArgs } from './compose.js';
import { parseComposePs } from './compose-output.js';
import { childEnv, type Runner, runProcess } from './exec.js';
import {
  CLOSE_PHASE,
  planRemovals,
  readRecord,
  removeRecorded,
  warningLine,
} from './image-cleanup.js';
import { Tail } from './lines.js';
import type { Workspace } from './workspace.js';

export interface AppOpsOptions {
  logger: Logger;
  workspace: Workspace;
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  /** Aborted at agent shutdown; ends a running image removal on remove. */
  signal?: AbortSignal;
}

/** A Compose command failed; the message carries its last stderr lines. */
export class ComposeCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComposeCommandError';
  }
}

/** stop / remove / status of an app's Compose project (no compose files needed: `-p` only). */
export class AppOps {
  readonly #options: AppOpsOptions;
  readonly #run: Runner;

  constructor(options: AppOpsOptions) {
    this.#options = options;
    this.#run = options.run ?? runProcess;
  }

  async status(target: AppTargetPayload): Promise<ServiceStatus[]> {
    const stdout = await this.#compose(target, ['ps', '--all', '--format', 'json'], 60_000);
    return parseComposePs(stdout);
  }

  async stop(target: AppTargetPayload): Promise<ServiceStatus[]> {
    await this.#compose(target, ['stop', '--timeout', '60'], 5 * 60_000);
    return this.status(target);
  }

  /**
   * `down --remove-orphans [--volumes]`, then the recorded images when the server asks, then
   * deletes the app's checkouts. A failed `down` throws and removes no image.
   */
  async remove(target: RemovePayload): Promise<void> {
    const args = ['down', '--remove-orphans', '--timeout', '60'];
    if (target.removeVolumes) args.push('--volumes');
    await this.#compose(target, args, 5 * 60_000);
    await this.#removeRecordedImages(target);
    await this.#options.workspace.removeApp(target.appId);
  }

  /** Never throws: a failing removal is logged and the remove goes on. */
  async #removeRecordedImages(target: RemovePayload): Promise<void> {
    const { removeImages } = target;
    if (removeImages === undefined || removeImages === false) return;
    if (removeImages !== true) {
      this.#options.logger.warn(
        { appId: target.appId },
        'removeImages is not a boolean; no image removed',
      );
      return;
    }
    try {
      const { entries, problem } = await readRecord(
        this.#options.workspace.imageRecordPath(target.appId),
      );
      if (problem) this.#options.logger.warn({ problem }, 'image record unreadable on remove');
      // Nothing is kept on remove: every recorded id goes, the app's record goes with its folder.
      const plan = planRemovals(entries, [], '', CLOSE_PHASE.cap);
      const env = this.#options.env ?? childEnv();
      const run: Runner = (command, args, options) => this.#run(command, args, { ...options, env });
      const result = await removeRecorded({ run, appId: target.appId, entries }, plan, {
        budgetMs: CLOSE_PHASE.budgetMs,
        ...(this.#options.signal ? { signal: this.#options.signal } : {}),
      });
      const { counts } = result;
      this.#options.logger.info(
        {
          appId: target.appId,
          removed: counts.removed,
          inUse: counts.inUse,
          gone: counts.gone,
          stillTagged: counts.stillTagged,
          unknown: counts.unknown,
          stoppedBy: result.stoppedBy,
        },
        'image cleanup on remove',
      );
      const warning = warningLine(result.warnings);
      if (warning) this.#options.logger.warn(warning);
    } catch (error) {
      this.#options.logger.warn(
        { err: error, appId: target.appId },
        'image removal on remove failed',
      );
    }
  }

  async #compose(target: AppTargetPayload, command: string[], timeoutMs: number): Promise<string> {
    const stderr = new Tail<string>(5);
    const project = composeProjectName(target.slug);
    const result = await this.#run('docker', composeArgs({ project }, ...command), {
      cwd: await this.#options.workspace.neutralDir(),
      env: this.#options.env ?? childEnv(),
      timeoutMs,
      captureStdoutBytes: 8 * 1024 * 1024,
      onStderrLine: (line) => {
        if (line.trim()) stderr.push(line.slice(0, 300));
      },
    });
    if (result.code !== 0) {
      const detail = stderr.values().join('\n');
      this.#options.logger.warn(
        { project, command: command[0], code: result.code },
        'compose command failed',
      );
      throw new ComposeCommandError(
        `docker compose ${command[0]} failed${result.timedOut ? ' (timed out)' : ''}${detail ? `: ${detail}` : ''}`,
      );
    }
    return result.stdout;
  }
}
