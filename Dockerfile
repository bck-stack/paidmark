# Single container: apps/api serves the API and apps/web/dist.
FROM node:22-slim AS build
WORKDIR /app
ENV CI=true
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/cli/package.json packages/cli/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages packages
COPY apps apps
COPY deployments deployments
COPY scripts scripts
COPY recovery recovery
COPY examples examples
COPY LICENSE ./
RUN pnpm build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8788 HOST=0.0.0.0
COPY --from=build /app /app
EXPOSE 8788
RUN mkdir -p .data && chown node .data
USER node
CMD ["node", "apps/api/dist/index.js"]
