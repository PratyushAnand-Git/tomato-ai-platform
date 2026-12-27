FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.26.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/guardrails/package.json packages/guardrails/
COPY packages/providers/package.json packages/providers/
COPY services/gateway/package.json services/gateway/
COPY services/control-plane/package.json services/control-plane/
COPY services/trace-worker/package.json services/trace-worker/
COPY services/eval-runner/package.json services/eval-runner/
COPY services/mock-providers/package.json services/mock-providers/
COPY services/mcp-server/package.json services/mcp-server/
COPY apps/refund-agent/package.json apps/refund-agent/
COPY apps/admin-ui/package.json apps/admin-ui/

RUN pnpm install --no-frozen-lockfile

COPY . .
RUN pnpm build

FROM node:22-alpine AS runtime
WORKDIR /app
COPY --from=base /app /app
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
CMD ["node", "scripts/start-prod.mjs"]
