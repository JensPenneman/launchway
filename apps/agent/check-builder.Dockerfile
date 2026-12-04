# The BuildKit image of check builders. Nothing builds this file: the agent reads the one FROM line
# below as the image of its builders (apps/agent/src/runtime/check-builder.ts, CHECK_BUILDER_IMAGE),
# and Dependabot proposes new BuildKit releases by changing that line.
FROM moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c
