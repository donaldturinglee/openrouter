# Multi-stage production build for OpenRouter (`@openrouter/backend` + embedded `@openrouter/web` SPA)
FROM node:26-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* turbo.json ./
COPY packages ./packages
COPY apps ./apps

RUN npm ci
RUN npm run build

FROM node:26-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV FRONTEND_BUILD_DIR=/app/apps/web/build

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder /app/apps/backend/package.json ./apps/backend/package.json
COPY --from=builder /app/apps/backend/services/user_service/migrations ./apps/backend/services/user_service/migrations
COPY --from=builder /app/apps/web/build ./apps/web/build

EXPOSE 3000
CMD ["node", "apps/backend/dist/entry.js"]
