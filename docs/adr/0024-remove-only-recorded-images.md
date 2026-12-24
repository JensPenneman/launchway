# 24. Remove only the images a node recorded itself

Date: 2026-12-24

## Status

Accepted

## Context

Every deployment builds images on its node, and until now nothing removed them,
so the disk of a node fills with old builds. A rollback rebuilds an older
deployment, and the build cache makes that fast; kept images are not what a
rollback needs. Removal is risky for three reasons. A label or a name does not
say who built an image: any build can carry a label, and a pulled or committed
image can share a name with an app. A container may use an image at any moment,
also one Launchway does not run. The daemon refuses to remove the image a
container runs from only when the removal is not forced, so the removal must
never be forced. It does not refuse to remove an image that a container only
mounts, so the node has to read the containers itself.

## Decision

1. **The node records what it builds.** Right after each build, the agent of
   the node lists the images carrying this app's label and this deployment's id
   (the build override stamps both) and records those that carry a name the
   build gives, with those names, in `apps/<app id>/images.json`. The names
   come from the resolved Compose configuration: `image` or the default name,
   and `build.tags`. Recording runs whatever the deploy message holds, also
   after a Stop that follows a finished build.
2. **Removal only of recorded ids.** The planner plans ids from that record,
   never by label, name or pattern. Each id is removed with
   `docker image rm --no-prune`, one per call, never forced, never pruning
   untagged parents. Each phase looks at an id again before it removes it. An
   id counts as gone only when the engine answered and an inspect of that very
   id did not return it, never from a listing alone or from an error message.
   An id is removed only while every name it carries, by tag or by digest, is
   one its own build gave it, which is checked again right before its removal,
   and only when no container runs from it or mounts it, as far as these two
   looks can tell (the limits are under Consequences). A digest reference in
   the repository of a name the build gave counts as the build's own. When the
   containers cannot be read, nothing is removed. A refused removal is looked
   at again: in use when a container of any state runs from it or mounts it,
   otherwise it stays with a warning.
3. **The kept number spares the newest deployments.** Each deploy message of a
   production deployment carries the kept number and the newest successful
   production deployments of the app on that node. Their ids and the current
   deployment's ids are never planned, whichever entry lists them. The kept
   number promises no stock of older images: on the containerd image store the
   engine may remove an older build itself when a newer build takes its name.
   Previews never count; their images are removed when they close.
4. **Removal never changes a result.** It runs before a build and after a
   successful deployment, behind its own error handling, and it sends no
   result. It is bounded in count and time, and Stop, Remove and shutdown end
   it.
5. **Unknown input removes nothing.** A missing retention part removes nothing.
   An unreadable one removes nothing and leaves a line in the deployment's log.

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
- **A name per deployment for every image.** Naming each build per deployment
  would keep older builds on the containerd store as well, but it changes the
  names that users and their tooling see. It is left for later.

## Consequences

- Images that exist before the upgrade are never removed by Launchway. The
  operator clears that pile once, by hand.
- A user who can deploy an app of their own could, in the short window between
  a deployment's creation and its build, build an image carrying another app's
  id and that app's pending deployment id. That image is recorded in the other
  app's record only when it also carries a name that deployment's build gives,
  and is removed later, unless a container uses it.
- A rollback is fast because of the build cache, not because of older images.
- An image refused as still tagged stays, and a warning is written at each
  phase while its deployment is outside the kept number.
- Deleting an app does not remove its images yet; they stay on the node.
- The rules hold on both image stores. On the classic store Launchway removes
  older builds itself; on the containerd store the engine may have removed them
  already, and Launchway records them as gone.
- Three narrow moments are accepted. A container that mounts an image through a
  name its build did not give, and that has since moved to another image or been
  removed, is not recognised: the engine reports only the name. A container that
  starts to mount an image after the containers were read in a removal step is
  not seen. In both cases the image can be removed although it is mounted. A
  name given to an image between the last look at it and its removal is not seen
  either.
- A digest reference in the repository of a name the build gave does not keep an
  image.
- When two services of an app build under the same image name, only one of the
  two builds keeps it. On the classic store the other stays as an unnamed image
  that Launchway never removes; the engine's own cleanup of unnamed images
  (`docker image prune`) is the operator's means. On the containerd store the
  engine drops that build itself.
- An app that sets `COMPOSE_COMPATIBILITY` gets default image names with `_`,
  which are not recognised: the images of its services without an `image` name
  stay, with a warning.
