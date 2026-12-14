# Build @openrouter/backend and its workspace libraries (@openrouter/tokenkit,
# @openrouter/relaykit) from the monorepo root context:
#   podman build -f apps/backend/Dockerfile -t openrouter-backend .
FROM docker.io/library/node:26-slim AS builder

# Install native build tooling in the builder stage only so native addons
# (such as bcrypt) compile cleanly on every architecture if no prebuild exists.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install --yes --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy workspace manifests first so dependency installation stays cached until
# package.json or package-lock.json changes.
COPY package.json package-lock.json turbo.json ./
COPY packages/tokenkit/package.json ./packages/tokenkit/package.json
COPY packages/relaykit/package.json ./packages/relaykit/package.json
COPY apps/backend/package.json ./apps/backend/package.json

RUN --mount=type=cache,target=/root/.npm \
    npm ci \
      --workspace=@openrouter/tokenkit \
      --workspace=@openrouter/relaykit \
      --workspace=@openrouter/backend \
      --include-workspace-root

# Copy workspace sources, compile TypeScript to build/, and strip devDependencies.
COPY packages/tokenkit ./packages/tokenkit
COPY packages/relaykit ./packages/relaykit
COPY apps/backend ./apps/backend

RUN npm run build --workspace=@openrouter/tokenkit \
    && npm run build --workspace=@openrouter/relaykit \
    && npm run build --workspace=@openrouter/backend \
    && npm prune --omit=dev

# Run the compiled backend from a clean Debian slim Node 26 runtime image.
FROM docker.io/library/node:26-slim AS runtime

# Install curl for the Compose healthcheck and create a dedicated non-root user.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install --yes --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 999 appuser \
    && useradd --system --gid 999 --uid 999 --create-home appuser

WORKDIR /app

COPY --from=builder --chown=appuser:appuser /app/package.json ./package.json
COPY --from=builder --chown=appuser:appuser /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/tokenkit/package.json ./packages/tokenkit/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/tokenkit/build ./packages/tokenkit/build
COPY --from=builder --chown=appuser:appuser /app/packages/relaykit/package.json ./packages/relaykit/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/relaykit/build ./packages/relaykit/build
COPY --from=builder --chown=appuser:appuser /app/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder --chown=appuser:appuser /app/apps/backend/build ./apps/backend/build
COPY --from=builder --chown=appuser:appuser /app/apps/backend/services/user_service/migrations ./apps/backend/services/user_service/migrations

RUN mkdir -p /app/apps/backend/logs \
    && chown -R appuser:appuser /app/apps/backend/logs

ENV NODE_ENV=production \
    PORT=3000

# Use appuser's numeric IDs so orchestrators can verify it isn't root.
USER 999:999
WORKDIR /app/apps/backend

EXPOSE 3000

CMD ["node", "build/main.js"]
