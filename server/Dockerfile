# The production image, run by ops/prod/docker-compose.prod.yml. It runs the
# SAME entrypoint the same way development does - `node --import tsx
# src/index.ts` - because a compiled artifact would be a second code shape
# that only exists in production, which is exactly the environment divergence
# this project keeps paying for (framework §9.3 rule 5, eight instances).
# tsx's startup cost is irrelevant to a process that runs for weeks.
FROM node:24-slim

WORKDIR /app

# Fails the entrypoint loudly if the deployed configuration is not
# production-shaped (src/productionEnv.ts).
ENV NODE_ENV=production

COPY package.json package-lock.json ./
# --omit=dev: tsx and drizzle-kit are dependencies, not devDependencies,
# because the deployed image genuinely runs both - tsx runs the
# TypeScript directly, and drizzle-kit must be present so
# `ops/prod/deploy.sh --migrate` can run migrations deliberately in a
# one-off container of this image (never on boot). Everything that is only for
# development - vitest and its chain, the type packages - stays out of the
# image (PR-13, round 4; the image shipped all of it until 2026-08-20).
RUN npm ci --omit=dev

COPY tsconfig.json drizzle.config.ts ./
COPY drizzle ./drizzle
COPY src ./src

EXPOSE 3000

# Defence in depth, and nothing more: the process reaches no filesystem path at
# runtime beyond reading its own source, and the VM it runs on is single-tenant
# (ops/prod/bootstrap-vm.sh sets it up for this container and cloudflared
# alone). It is here because it costs one line and because "the container runs
# as root" is free to fix now and expensive to fix after something else goes
# wrong.
#
# node:24-slim ships this user at uid 1000. Everything above ran as root, so
# /app and node_modules are root-owned - which is FINE and is the point of not
# chowning them: the runtime user can read them and cannot modify them, so the
# image's own code is not writable by the process running it. Nothing here
# writes to disk; exports are streamed from object storage back to object
# storage, holding one upload part in memory rather than the zip.
USER node

CMD ["node", "--import", "tsx", "src/index.ts"]
