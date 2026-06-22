# syntax=docker/dockerfile:1

# ---- deps ----------------------------------------------------------------
# Install the full dependency set (including devDependencies). The app runs via
# `tsx`, which is a devDependency, so `--omit=dev` would break `npm start`. We
# keep a full install on purpose and run TypeScript directly with tsx.
FROM node:20-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- runner --------------------------------------------------------------
FROM node:20-slim AS runner
ENV NODE_ENV=production
WORKDIR /app

# Bring in the installed dependencies and the application source.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY tsconfig.json ./
COPY db ./db
COPY src ./src

# Run as an unprivileged user. The node:20-slim image ships a `node` user.
RUN chown -R node:node /app
USER node

EXPOSE 3000

# Liveness probe: hit the app's own /health endpoint.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Apply the (idempotent) schema, then start the server.
CMD ["sh", "-c", "npm run migrate && npm start"]
