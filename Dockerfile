# syntax=docker/dockerfile:1
# One-click image for Voxel Tunnel Studio (pure frontend, static build + vite preview)
FROM node:22-alpine AS build
WORKDIR /app

# Use the China mirror configured for this workspace; override with --build-arg NPM_REGISTRY=...
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --registry=${NPM_REGISTRY}; else npm install --registry=${NPM_REGISTRY}; fi

COPY . .
RUN npm run build

# Runtime stage: serve the built static assets with the built-in vite preview server.
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
# vite preview needs its dependency tree; copy node_modules from build stage.
COPY --from=build /app/node_modules ./node_modules
EXPOSE 8080
CMD ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "0.0.0.0", "--port", "8080"]
