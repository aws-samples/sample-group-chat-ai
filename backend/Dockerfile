# Copyright 2025 Amazon.com, Inc. or its affiliates.
# SPDX-License-Identifier: MIT-0

# Build stage: install all dependencies from the lockfile (dev dependencies
# included) and compile shared and backend. Only the compiled output reaches
# the runtime image.
# The frontend and infrastructure workspaces are not copied (the CDK asset
# excludes frontend), so install only the two workspaces the backend needs.
FROM node:26-slim AS build

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY backend/package.json backend/tsconfig.json ./backend/
RUN npm ci --workspace=shared --workspace=backend

COPY shared/src ./shared/src
COPY backend/src ./backend/src
RUN npm run build --workspace=shared && npm run build --workspace=backend

# Runtime stage: production dependencies only (no eslint, jest or other dev tooling).
FROM node:26-slim

# Install curl for health check
RUN apt-get update && apt-get install -y --no-install-recommends curl && apt-get clean && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN groupadd -r appuser && useradd -r -g appuser -d /app -s /bin/false appuser

WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/
RUN npm ci --omit=dev --workspace=shared --workspace=backend \
  && npm cache clean --force \
  && chown -R appuser:appuser /app

COPY --from=build --chown=appuser:appuser /app/shared/dist ./shared/dist
COPY --from=build --chown=appuser:appuser /app/backend/dist ./backend/dist
# swagger-jsdoc reads the OpenAPI annotations from these TypeScript sources at
# startup (see backend/src/config/swagger.ts), relative to /app/backend.
COPY --from=build --chown=appuser:appuser /app/backend/src/controllers ./backend/src/controllers
COPY --from=build --chown=appuser:appuser /app/backend/src/index.ts ./backend/src/index.ts

WORKDIR /app/backend

# Switch to non-root user
USER appuser

# Listen on all interfaces inside the container so the load balancer can reach
# the task. Exposure is decided by the ECS security group (ALB-only ingress)
# or, locally, by the host side of the port mapping (see docker:run).
ENV HOST=0.0.0.0

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1

# Start the application
CMD ["node", "dist/index.js"]
