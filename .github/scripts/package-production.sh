#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_SHA:?}"
test "$(uname -sm)" = 'Darwin arm64'
export COPYFILE_DISABLE=1
pnpm install --frozen-lockfile
pnpm build
# Prisma CLI is required on the host for forward migrations.
pnpm prune --prod --ignore-scripts
pnpm exec prisma generate
printf '%s\n' "$GITHUB_SHA" > deployment-sha
# pnpm's install bookkeeping is local to the CI worker.
tar -czf "$RUNNER_TEMP/production.tgz" --exclude='node_modules/.cache' --exclude='node_modules/.modules.yaml' -C . dist node_modules prisma package.json deployment-sha
