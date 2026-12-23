# syntax=docker/dockerfile:1

FROM golang:1.26-alpine AS claude-transport
WORKDIR /transport
COPY transport/claude/go.mod transport/claude/go.sum ./
RUN go mod download
COPY transport/claude/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /claude-transport .

FROM node:24-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
COPY --from=claude-transport /claude-transport /app/bin/claude-transport
ENV RELAY_CLAUDE_TRANSPORT_BINARY=/app/bin/claude-transport
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/app/data

RUN apk add --no-cache su-exec ca-certificates \
  && addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs \
  && mkdir -p /app/data \
  && chown -R nextjs:nodejs /app/data

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=claude-transport --chmod=755 /claude-transport /app/bin/claude-transport
COPY transport/licenses/ /app/transport/licenses/
COPY transport/claude/LICENSE-CPA transport/claude/NOTICE /app/transport/claude/

# The entrypoint starts as root only to fix the owner of an empty root-owned data mount,
# then drops to nextjs before running the app.
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000
VOLUME ["/app/data"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server.js"]
