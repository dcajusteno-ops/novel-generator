# syntax=docker/dockerfile:1

FROM ghcr.io/autumnsentiment/trae2api-cn:latest AS trae-src
FROM caddy:2-alpine AS caddy-bin

FROM node:22-bookworm-slim AS novel-builder
WORKDIR /app/novel
COPY package.json package-lock.json ./
RUN npm ci
COPY next.config.ts tsconfig.json postcss.config.mjs tailwind.config.ts ./
COPY src ./src
COPY scripts ./scripts
RUN NEXT_TELEMETRY_DISABLED=1 npm run build

FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    DATA_DIR=/data \
    HOME=/home/node

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      python3-venv \
      python3-pip \
      ca-certificates \
      tzdata \
      tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=caddy-bin /usr/bin/caddy /usr/bin/caddy

# Trae2api-cn runtime + HF Dataset sync dependency
WORKDIR /app/trae
COPY --from=trae-src /app/requirements.txt ./requirements.txt
RUN python3 -m venv /opt/trae-venv \
    && /opt/trae-venv/bin/pip install --no-cache-dir -r requirements.txt "huggingface_hub>=0.26,<1"
COPY --from=trae-src /app/src ./src
COPY --from=trae-src /app/web_login.py ./web_login.py
COPY --from=trae-src /app/start_auth.bat ./start_auth.bat
COPY --from=trae-src /app/start_auth.sh ./start_auth.sh

# Novel Generator runtime
WORKDIR /app/novel
COPY --from=novel-builder /app/novel/package.json ./package.json
COPY --from=novel-builder /app/novel/next.config.ts ./next.config.ts
COPY --from=novel-builder /app/novel/node_modules ./node_modules
COPY --from=novel-builder /app/novel/.next ./.next
COPY --from=novel-builder /app/novel/src ./src
COPY --from=novel-builder /app/novel/scripts ./scripts

COPY docker/hf_sync.py /app/hf_sync.py
COPY docker/entrypoint.sh /app/entrypoint.sh
RUN sed -i 's/\r$//' /app/entrypoint.sh /app/hf_sync.py \
    && chmod +x /app/entrypoint.sh /app/hf_sync.py \
    && mkdir -p /data /home/node/.config /home/node/.local \
    && chown -R 1000:1000 /app /data /opt/trae-venv /home/node

USER 1000
VOLUME ["/data"]
EXPOSE 7860 8080 8081

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/entrypoint.sh"]
