FROM node:26-slim AS deps
WORKDIR /app
RUN npm install --global pnpm@12.30.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:26-slim
ARG APP_VERSION=
ENV NODE_ENV=production APP_VERSION=$APP_VERSION
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY prompts ./prompts
# Compile every module once, so that a stopped service starts faster. Node.js keeps a separate cache
# per user, so this must run as the user of the container. It only loads the modules: the app starts
# only when index.ts is the entry point.
RUN install --directory --owner=node /app/.compile-cache
USER node
RUN NODE_COMPILE_CACHE=/app/.compile-cache node --eval "await import('/app/src/index.ts'); process.exit()" \
  && [ -n "$(find /app/.compile-cache -type f -print -quit)" ]
ENV NODE_COMPILE_CACHE=/app/.compile-cache NODE_COMPILE_CACHE_READONLY=1
CMD ["node", "src/index.ts"]
