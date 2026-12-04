# The BuildKit image of check builders. Nothing builds this file: the agent reads the one FROM line
# below as the image of its builders (apps/agent/src/runtime/check-builder.ts, CHECK_BUILDER_IMAGE),
# and Dependabot proposes new BuildKit releases by changing that line.
FROM moby/buildkit:v0.35.0@sha256:aa632b921ef07411d2cb77292cd34213d4f7b384001d6fceef1e1f25bf9752bb
