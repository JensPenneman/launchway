import {
  type AppId,
  type DeploymentId,
  type DeploymentTrigger,
  type DeployRetention,
  previewAgentAppId,
  QUEUED_DEPLOYMENT_TIMEOUT_MS,
} from '@launchway/contracts';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
} from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AgentRequestError, AgentUnavailableError } from '../../lib/agent-gateway.js';
import { systemActor } from '../../lib/auth-context.js';
import { GitProviderError } from '../../lib/git-provider.js';
import { startJob } from '../../lib/jobs.js';
import { loadDecryptedEnv } from '../apps/env.js';
import { apps } from '../apps/schema.js';
import { recordAudit } from '../audit/service.js';
import { domains } from '../domains/schema.js';
import { getConnection, providerFor } from '../github/providers.js';
import { nodes } from '../nodes/schema.js';
import { previews } from '../previews/schema.js';
import { routes } from '../routes/schema.js';
import { createSettingsService } from '../settings/service.js';
import { ACTIVE_STATUSES, announceStatus, type DeploymentRow } from './model.js';
import { buildDeployPayload, toRetention } from './payload.js';
import { deployments } from './schema.js';

/** Interval of the worker that re-dispatches queued deployments and fails stale ones. */
export const DISPATCH_INTERVAL_MS = 15_000;
const MAX_DISPATCH_ATTEMPTS = 10;

// --- Image retries (ADR 0019) --------------------------------------------------------------------

const MINUTE = 60_000;
/** First wait before retrying a deployment whose image does not exist yet; doubles per retry. */
export const IMAGE_RETRY_INITIAL_DELAY_MS = MINUTE;
/** Longest single wait between two attempts. */
export const IMAGE_RETRY_MAX_DELAY_MS = 15 * MINUTE;
/** Total waiting time after which a missing image fails the deployment. */
export const IMAGE_RETRY_BUDGET_MS = 60 * MINUTE;
export const SUPERSEDED_WHILE_WAITING_MESSAGE =
  'Cancelled: a newer deployment of the app started while this one waited for its image';

/** Wait before retry `retryCount + 1`: 1, 2, 4, 8, 15, 15, 15 ... minutes. */
export function imageRetryDelayMs(retryCount: number): number {
  return Math.min(IMAGE_RETRY_INITIAL_DELAY_MS * 2 ** retryCount, IMAGE_RETRY_MAX_DELAY_MS);
}

/** Retries that fit in the budget (7: 1 + 2 + 4 + 8 + 15 + 15 + 15 = 60 minutes). */
export const IMAGE_RETRY_LIMIT = (() => {
  let total = 0;
  let count = 0;
  while (total + imageRetryDelayMs(count) <= IMAGE_RETRY_BUDGET_MS) {
    total += imageRetryDelayMs(count);
    count += 1;
  }
  return count;
})();

/**
 * The next image retry of a deployment that already had `retryCount` retries, or null once the
 * budget is spent. Only automatic deployments retry; a manual one fails at once.
 */
export function nextImageRetry(
  trigger: DeploymentTrigger,
  retryCount: number,
  now: Date,
): { retryCount: number; nextAttemptAt: Date } | null {
  if (!isAutomaticTrigger(trigger) || retryCount >= IMAGE_RETRY_LIMIT) return null;
  return {
    retryCount: retryCount + 1,
    nextAttemptAt: new Date(now.getTime() + imageRetryDelayMs(retryCount)),
  };
}

/** Deployments nobody explicitly asked for at that moment (release, push, preview, poll). */
export function isAutomaticTrigger(trigger: DeploymentTrigger): boolean {
  return trigger !== 'manual';
}

/** Queued deployments that may be dispatched at `now` (no image retry pending). */
function due(now: Date): SQL {
  return or(isNull(deployments.nextAttemptAt), lte(deployments.nextAttemptAt, now)) as SQL;
}

/**
 * True once a deployment has been deferred for transient trouble for longer than a queued
 * deployment waits for an offline node, counted from its first deferral for trouble (not from its
 * creation: one that waited its turn for honest reasons still gets its retries).
 */
export function deferralExpired(firstDeferredAt: Date | undefined, now: Date): boolean {
  return (
    firstDeferredAt !== undefined &&
    now.getTime() - firstDeferredAt.getTime() > QUEUED_DEPLOYMENT_TIMEOUT_MS
  );
}

type AppRow = typeof apps.$inferSelect;

export interface Dispatcher {
  /**
   * Sends the oldest due queued deployment of the app to its node, unless another deployment of
   * the app is in progress or the node is offline. Image retries wait for `nextAttemptAt`, and
   * are cancelled once a newer deployment of the app is sent. Never throws; failures are logged.
   */
  dispatchApp(appId: AppId, now?: Date): Promise<void>;
  /** One worker pass: fail deployments queued too long, then dispatch for online nodes. */
  tick(now?: Date): Promise<void>;
}

type DispatchOutcome = 'none' | 'sent' | 'failed' | 'deferred';

export function createDispatcher(deps: Deps): Dispatcher {
  const logger = deps.logger.child({ component: 'deployment-dispatcher' });
  const settings = createSettingsService(deps);

  /**
   * Claims the next due queued deployment (sets `startedAt`) under a lock on the app row and
   * cancels older deployments of the same environment still waiting for an image retry: the
   * newer one wins.
   */
  async function claim(
    appId: AppId,
    now: Date,
  ): Promise<{ app: AppRow; deployment: DeploymentRow; abandoned: DeploymentRow[] } | null> {
    return deps.db.transaction(async (tx) => {
      const [app] = await tx.select().from(apps).where(eq(apps.id, appId)).for('update');
      if (!app) return null;
      const [busy] = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.appId, appId),
            or(
              inArray(deployments.status, ACTIVE_STATUSES),
              and(eq(deployments.status, 'queued'), isNotNull(deployments.startedAt)),
            ),
          ),
        )
        .limit(1);
      if (busy) return null;
      const [next] = await tx
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.appId, appId),
            eq(deployments.status, 'queued'),
            isNull(deployments.startedAt),
            due(now),
          ),
        )
        .orderBy(asc(deployments.createdAt), asc(deployments.id))
        .limit(1);
      if (!next || !deps.agents.isOnline(next.nodeId)) return null;
      const [claimed] = await tx
        .update(deployments)
        .set({ startedAt: new Date(), nextAttemptAt: null })
        .where(eq(deployments.id, next.id))
        .returning();
      if (!claimed) return null;
      const abandoned = await tx
        .update(deployments)
        .set({
          status: 'cancelled',
          statusMessage: SUPERSEDED_WHILE_WAITING_MESSAGE,
          nextAttemptAt: null,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(deployments.appId, appId),
            // Only the same environment: a production deployment never cancels a preview's.
            eq(deployments.environmentName, claimed.environmentName),
            eq(deployments.status, 'queued'),
            isNull(deployments.startedAt),
            gt(deployments.retryCount, 0),
            lt(deployments.createdAt, claimed.createdAt),
          ),
        )
        .returning();
      for (const row of abandoned) {
        await recordAudit(tx, systemActor('deployment-dispatcher'), {
          action: 'deployment.cancel',
          target: { type: 'deployment', id: row.id },
          summary: {
            appId,
            status: { from: 'queued', to: 'cancelled' },
            supersededBy: claimed.id,
          },
        });
      }
      return { app, deployment: claimed, abandoned };
    });
  }

  /** First deferral for trouble per deployment; in memory, so a restart starts the bound anew. */
  const deferredSince = new Map<DeploymentId, Date>();

  async function release(id: DeploymentId): Promise<void> {
    await deps.db
      .update(deployments)
      .set({ startedAt: null })
      .where(and(eq(deployments.id, id), eq(deployments.status, 'queued')));
  }

  async function fail(row: DeploymentRow, message: string): Promise<void> {
    const failed = await deps.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(deployments)
        .set({
          status: 'failed',
          statusMessage: message,
          failureReason: null,
          nextAttemptAt: null,
          finishedAt: new Date(),
        })
        .where(and(eq(deployments.id, row.id), eq(deployments.status, 'queued')))
        .returning();
      if (updated) {
        await recordAudit(tx, systemActor('deployment-dispatcher'), {
          action: 'deployment.fail',
          target: { type: 'deployment', id: row.id },
          summary: { appId: row.appId, reason: message },
        });
      }
      return updated;
    });
    if (failed) announceStatus(deps, failed, true);
  }

  async function payloadFor(app: AppRow, deployment: DeploymentRow) {
    const connection = await getConnection(deps.db, app.connectionId);
    const clone = await providerFor(deps, connection).cloneCredentials(app.repoOwner, app.repoName);
    const [node] = await deps.db
      .select({ lanIp: nodes.lanIp, name: nodes.name, allowedBindRoots: nodes.allowedBindRoots })
      .from(nodes)
      .where(eq(nodes.id, deployment.nodeId));
    // Production gets the app's routes except those of previews; a preview only its own route.
    const [preview] = deployment.previewId
      ? await deps.db.select().from(previews).where(eq(previews.id, deployment.previewId))
      : [];
    if (deployment.previewId && !preview) throw new Error('the preview no longer exists');
    const appRoutes = await deps.db
      .select({ service: routes.appService, port: routes.appPort, hostname: domains.hostname })
      .from(routes)
      .innerJoin(domains, eq(domains.id, routes.domainId))
      .leftJoin(previews, eq(previews.routeId, routes.id))
      .where(
        and(
          eq(routes.appId, app.id),
          eq(routes.targetKind, 'app'),
          preview ? eq(previews.id, preview.id) : isNull(previews.id),
        ),
      )
      .orderBy(asc(routes.createdAt), asc(routes.id));
    const { edgeNodeId, forwardAuthTarget, imageKeepPerApp } = await settings.get();
    // Only a production deployment carries the keep list: the newest kept successful production
    // deployments of this app on this node, without the deployment itself.
    let retention: DeployRetention | undefined;
    if (!deployment.previewId) {
      const kept = await deps.db
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.appId, app.id),
            isNull(deployments.previewId),
            eq(deployments.nodeId, deployment.nodeId),
            inArray(deployments.status, ['running', 'superseded', 'stopped']),
            ne(deployments.id, deployment.id),
          ),
        )
        .orderBy(desc(deployments.createdAt), desc(deployments.id))
        .limit(imageKeepPerApp);
      const result = toRetention(
        imageKeepPerApp,
        kept.map((row) => row.id),
      );
      if (result.ok) retention = result.retention;
      else {
        logger.error(
          { appId: app.id, deploymentId: deployment.id, reason: result.reason },
          'retention part left out',
        );
      }
    }
    return buildDeployPayload({
      deployment,
      app,
      ...(preview
        ? {
            preview: {
              number: preview.prNumber,
              agentAppId: previewAgentAppId(preview.id),
              branch: preview.branch,
              hostname: preview.hostname,
              envOverrides: app.previews.envOverrides,
              composeFiles: app.previews.composeFiles,
            },
          }
        : {}),
      publicHostname: appRoutes[0]?.hostname ?? null,
      node: { name: node?.name ?? deployment.nodeId },
      clone,
      env: await loadDecryptedEnv(deps.db, deps.secrets, app.id),
      routes: appRoutes.flatMap((r) =>
        r.service !== null && r.port !== null ? [{ service: r.service, port: r.port }] : [],
      ),
      forwardAuthTarget,
      proxyNetwork: deps.config.proxyNetwork,
      nodeLanIp: node?.lanIp ?? null,
      nodeAllowedBindRoots: node?.allowedBindRoots ?? [],
      edgeNodeId,
      ...(retention ? { retention } : {}),
    });
  }

  async function dispatchOnce(appId: AppId, now: Date): Promise<DispatchOutcome> {
    const claimed = await claim(appId, now);
    if (!claimed) return 'none';
    const { app, deployment, abandoned } = claimed;
    for (const row of abandoned) announceStatus(deps, row, true);
    const context = { appId, deploymentId: deployment.id, nodeId: deployment.nodeId };
    try {
      const payload = await payloadFor(app, deployment);
      await deps.agents.deploy(deployment.nodeId, payload);
    } catch (error) {
      if (error instanceof AgentRequestError && error.code === 'timeout') {
        // The agent may still have it (busy, slow link): keep the claim. Its heartbeats list what
        // it queues; the sink releases the claim for a re-send if the deployment never shows up.
        logger.warn({ ...context, reason: error.message }, 'deployment dispatch unacknowledged');
        return 'sent';
      }
      const transient =
        error instanceof AgentUnavailableError ||
        (error instanceof GitProviderError && error.kind === 'upstream');
      if (!transient) deferredSince.delete(deployment.id);
      if (transient && deferralExpired(deferredSince.get(deployment.id), now)) {
        deferredSince.delete(deployment.id);
        const reason = error instanceof Error ? error.message : 'unknown error';
        logger.warn({ ...context, reason }, 'deployment dispatch gave up after deferrals');
        await fail(deployment, `Dispatch failed after waiting too long: ${reason}`);
        return 'failed';
      }
      if (transient) {
        if (!deferredSince.has(deployment.id)) deferredSince.set(deployment.id, now);
        await release(deployment.id);
        logger.warn({ ...context, reason: error.message }, 'deployment dispatch deferred');
        return 'deferred';
      }
      const reason = error instanceof Error ? error.message : 'unknown error';
      logger.warn({ ...context, reason }, 'deployment dispatch failed');
      await fail(deployment, `Dispatch failed: ${reason}`);
      return 'failed';
    }
    deferredSince.delete(deployment.id);
    logger.info(context, 'deployment dispatched');
    deps.events.publish({
      topic: 'deployments',
      action: 'updated',
      resourceId: deployment.id,
      data: { appId, status: deployment.status, dispatched: true },
    });
    return 'sent';
  }

  async function dispatchApp(appId: AppId, now?: Date): Promise<void> {
    try {
      // A failed dispatch frees the app for the next queued deployment.
      for (let attempt = 0; attempt < MAX_DISPATCH_ATTEMPTS; attempt += 1) {
        if ((await dispatchOnce(appId, now ?? new Date())) !== 'failed') return;
      }
    } catch (error) {
      logger.error({ err: error, appId }, 'deployment dispatch errored');
    }
  }

  return {
    dispatchApp,

    async tick(now = new Date()) {
      // Only deployments whose node has been offline for the whole timeout: one that waits
      // behind a long build on an online node is not stale.
      const cutoff = new Date(now.getTime() - QUEUED_DEPLOYMENT_TIMEOUT_MS);
      // Entries of deployments that ended some other way (cancelled, superseded) are dropped.
      for (const [id, since] of deferredSince) {
        if (now.getTime() - since.getTime() > 2 * QUEUED_DEPLOYMENT_TIMEOUT_MS)
          deferredSince.delete(id);
      }
      const stale = await deps.db
        .select({ deployment: deployments })
        .from(deployments)
        .innerJoin(nodes, eq(nodes.id, deployments.nodeId))
        .where(
          and(
            eq(deployments.status, 'queued'),
            lt(deployments.createdAt, cutoff),
            or(isNull(nodes.lastSeenAt), lt(nodes.lastSeenAt, cutoff)),
          ),
        );
      for (const { deployment } of stale) {
        if (deps.agents.isOnline(deployment.nodeId)) continue;
        await fail(deployment, 'Timed out waiting for the node to accept the deployment');
      }

      const waiting = await deps.db
        .selectDistinct({ appId: deployments.appId, nodeId: deployments.nodeId })
        .from(deployments)
        .where(and(eq(deployments.status, 'queued'), isNull(deployments.startedAt), due(now)));
      for (const { appId, nodeId } of waiting) {
        if (deps.agents.isOnline(nodeId)) await dispatchApp(appId, now);
      }
    },
  };
}

/** Starts the dispatch worker; it stops on shutdown or when the returned function is called. */
export function startDeploymentWorker(deps: Deps, intervalMs = DISPATCH_INTERVAL_MS): () => void {
  const dispatcher = createDispatcher(deps);
  const job = startJob({
    name: 'deployment-dispatcher',
    intervalMs,
    signal: deps.lifecycle.signal,
    logger: deps.logger,
    run: () => dispatcher.tick(),
  });
  return job.stop;
}
