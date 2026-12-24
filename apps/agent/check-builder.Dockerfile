# The BuildKit image of check builders. Nothing builds this file: the agent reads the one FROM line
# below as the image of its builders (apps/agent/src/runtime/check-builder.ts, CHECK_BUILDER_IMAGE),
# and Dependabot proposes new BuildKit releases by changing that line.
FROM moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
