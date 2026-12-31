FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV PACT_RELAY_USAGE_STATE_FILE=/var/lib/pact-relay/usage.json

RUN mkdir -p /var/lib/pact-relay && chown node:node /var/lib/pact-relay && chmod 700 /var/lib/pact-relay

EXPOSE 8787
USER node

# Both 200 (healthy) and 503 (monthly bandwidth breaker tripped) indicate a live process.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.status===200||r.status===503?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli.ts"]
