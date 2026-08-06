# Build stage: compiles TypeScript with dev dependencies present.
FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# tsc emits only JavaScript, so the migration SQL has to be carried across
# explicitly -- the runner resolves them relative to its own location.
RUN cp -r src/db/migrations dist/db/migrations

# Runtime stage: production dependencies and compiled output only, no toolchain.
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=build /app/dist ./dist

USER node
CMD ["node", "dist/main.js"]
