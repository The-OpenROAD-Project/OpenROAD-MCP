# Uses openroad/orfs so OpenROAD binaries are present at runtime.
# Builder installs C++ tools for node-pty and sharp; runtime carries only prebuilt artifacts.

ARG ORFS_VERSION=26Q1-534-g510137693
ARG NODE_MAJOR=22

# Keep dev dependencies in builder so the test stage can reuse this image.
FROM openroad/orfs:${ORFS_VERSION} AS builder
ARG NODE_MAJOR

RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates gnupg python3 make g++ \
    && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy manifests and postinstall script first to cache the dependency layer.
COPY typescript/package.json typescript/package-lock.json ./
COPY typescript/scripts ./scripts
RUN npm ci

COPY typescript/tsconfig.json typescript/tsconfig.test.json ./
COPY typescript/src ./src
RUN npm run build

# Drop dev dependencies while keeping compiled native modules (node-pty, sharp) so runtime needs no toolchain.
FROM builder AS prod-deps
RUN npm prune --omit=dev

ARG ORFS_VERSION
FROM openroad/orfs:${ORFS_VERSION} AS runtime
ARG NODE_MAJOR

RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates gnupg \
    && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

RUN if ! node --version | grep -qE "^v${NODE_MAJOR}\."; then \
        echo "ERROR: expected Node ${NODE_MAJOR}, got $(node --version)"; exit 1; \
    fi

RUN useradd --create-home --shell /bin/bash --uid 1000 --no-log-init appuser

WORKDIR /app

COPY --from=prod-deps --chown=appuser:appuser /app/node_modules /app/node_modules
COPY --from=builder --chown=appuser:appuser /app/dist /app/dist
COPY --chown=appuser:appuser typescript/package.json ./

LABEL io.modelcontextprotocol.server.name="io.github.The-OpenROAD-Project/openroad-mcp"

USER appuser

ENV PATH="/OpenROAD-flow-scripts/tools/install/OpenROAD/bin:/OpenROAD-flow-scripts/tools/install/yosys/bin:$PATH" \
    NODE_ENV=production \
    ORFS_FLOW_PATH=/OpenROAD-flow-scripts/flow

# Separate RUN layers attribute entrypoint, openroad, and ORFS path check failures cleanly.
RUN node /app/dist/main.js --help \
    && echo "OK: entrypoint --help exited 0"
RUN command -v openroad \
    && openroad -version \
    && echo "OK: openroad on PATH"
RUN test -d "${ORFS_FLOW_PATH}" \
    && echo "OK: ORFS_FLOW_PATH=${ORFS_FLOW_PATH}"

ENTRYPOINT ["node", "/app/dist/main.js"]

FROM builder AS test
COPY typescript/vitest.config.ts typescript/vitest.config.integration.ts typescript/vitest.config.performance.ts typescript/.oxlintrc.json ./
COPY typescript/__tests__ ./__tests__
ENV PATH="/OpenROAD-flow-scripts/tools/install/OpenROAD/bin:/OpenROAD-flow-scripts/tools/install/yosys/bin:$PATH" \
    ORFS_FLOW_PATH=/OpenROAD-flow-scripts/flow

# Fail the build if openroad is missing so openroad_repl.test.ts cannot silently skip.
RUN command -v openroad \
    && openroad -version \
    && echo "OK: openroad on PATH"

CMD ["npm", "run", "test:all"]
