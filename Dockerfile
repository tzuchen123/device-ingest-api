FROM oven/bun:1.3-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.3-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
USER bun
EXPOSE 3000
# exec form: bun is PID 1 and receives SIGTERM directly, so graceful shutdown runs
CMD ["bun", "src/server.ts"]
