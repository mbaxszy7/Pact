FROM node:24-alpine AS build

WORKDIR /workspace
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/i18n/package.json ./packages/i18n/
COPY packages/shared/package.json ./packages/shared/
COPY packages/remote-client/package.json ./packages/remote-client/
COPY packages/renderer/package.json ./packages/renderer/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile --filter @pact/web...

COPY packages/contracts ./packages/contracts
COPY packages/i18n ./packages/i18n
COPY packages/shared ./packages/shared
COPY packages/remote-client ./packages/remote-client
COPY packages/renderer ./packages/renderer
COPY apps/web ./apps/web

RUN pnpm --filter @pact/web build

FROM node:24-alpine AS runtime

WORKDIR /app
COPY --from=build /workspace/apps/web/package.json ./package.json
COPY --from=build /workspace/apps/web/dist ./dist

ENV NODE_ENV=production
ENV PACT_WEB_HOST=0.0.0.0
ENV PACT_WEB_PORT=8790
ENV PACT_WEB_SESSION_FILE=/var/lib/pact-web/sessions.json

RUN mkdir -p /var/lib/pact-web && chown node:node /var/lib/pact-web && chmod 0700 /var/lib/pact-web

EXPOSE 8790
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PACT_WEB_PORT||8790)+'/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/cli.js", "start"]
