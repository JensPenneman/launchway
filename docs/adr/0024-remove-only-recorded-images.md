# 24. Remove only the images a node recorded itself

Date: 2026-12-24

## Status

Accepted

## Context

Every deployment builds images on its node, and until now nothing removed
them, so the disk of a node fills with old builds. A rollback rebuilds an
older deployment, and the build cache makes that fast; kept images are not what
a rollback needs. Removal is risky for three reasons.
A label or a name does not say who built an image: any build can carry a
label, and a pulled or committed image can share a name with an app. A
container may use an image at any moment, also one Launchway does not run. The
daemon refuses to remove such an image only when the removal is not forced, so
the removal must never be forced.

## Decision

1. **The node records what it builds.** Right after each build, the agent of
   the node lists the images carrying this app's label and this deployment's
   id (the build override stamps both) and keeps their ids in
   `apps/<app id>/images.json`. Recording runs whatever the deploy message
   holds, also after a Stop that follows a finished build.
2. **Removal only of recorded ids.** The planner plans ids from that record,
   never by label, name or pattern. Each id is removed with
   `docker image rm --no-prune`, one per call, never forced, never pruning
   untagged parents. Each phase looks at an id again before it removes it. A
   refused removal is checked against the containers before it counts as in
   use or gone.
3. **A kept number of deployments keeps its images.** Each deploy message of a production
   deployment carries the kept number and the newest successful production
   deployments of the app on that node. Their ids and the current deployment's
   ids are never planned, whichever entry lists them. Previews never count;
   their images are removed when they close.
4. **Removal never changes a result.** It runs before a build and after a
   successful deployment, behind its own error handling, and it sends no
   result. It is bounded in count and time, and Stop, Remove and shutdown end
   it.
5. **Unknown input removes nothing.** A missing or unreadable retention part
   removes nothing and leaves a line in the deployment's log.

## Alternatives rejected

- **Labels as proof.** Removing every image with the app's label would also
  remove images carrying that label that were not built for the deployment,
  committed images and images still in use. A label is not proof of ownership.
- **Registry digests.** A digest names what a registry holds, not which local
  build a deployment made. Pulled images would come into scope, and they are
  not Launchway's to remove.
- **A server-side record.** The server would need the built ids on both result
  outcomes, a new column, and a new agent message for removals made after the
  result, or it could keep naming ids that are already gone. The node observes
  its own images directly.
- **A cache bound.** The build cache belongs to the engine. Its own build
  garbage collection (the daemon's `builder.gc` configuration) bounds it;
  Launchway does not prune the cache.

## Consequences

- Images that exist before the upgrade are never removed by Launchway. The
  operator clears that pile once, by hand.
- A user who can deploy an app of their own could, in the short window between
  a deployment's creation and its build, build an image carrying another app's
  id and that app's pending deployment id. That image is recorded in the other
  app's record and removed later, unless a container uses it.
- A rollback is fast because of the build cache, not because of kept images.
- An image refused as still tagged stays, and a warning is written at each
  phase while its deployment is outside the kept number.
- Deleting an app does not remove its images yet; they stay on the node.
