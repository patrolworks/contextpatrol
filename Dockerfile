FROM oven/bun:1.4.0
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
COPY apps apps
COPY contract contract
COPY packages packages
RUN bun install --frozen-lockfile --ignore-scripts
CMD ["bun", "apps/mcp/main.ts"]
