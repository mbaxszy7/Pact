FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787

EXPOSE 8787
USER node

# Treat both 200 (healthy) and 503 (monthly bandwidth breaker tripped) as process alive
# so container restart loops cannot reset the in-memory monthly egress counter.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.status===200||r.status===503?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli.ts"]
