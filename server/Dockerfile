# The app and its sync server in one image.
#
# Build from the REPOSITORY ROOT, not from server/, because the image needs both `server/` and the
# browser app in `app/`:
#     docker build -f server/Dockerfile -t hrv-app:latest .

FROM node:24-alpine

# Non-root. If this process is ever compromised it should not own the database file, and on this
# box the database is the family's medical record.
RUN addgroup -S hrv && adduser -S -G hrv hrv

WORKDIR /srv/hrv

# Dependencies first, so a code change does not re-resolve them. `jose` is the only one, and it
# has none of its own.
COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm ci --omit=dev --no-audit --no-fund 2>/dev/null || \
    (cd /srv/hrv/server && npm install --omit=dev --no-audit --no-fund)

COPY server/src   ./server/src
COPY server/config ./server/config
COPY app          ./app

USER hrv

# Data lives on a mounted volume. Never inside the image, and preferably not on the boot device of
# a small appliance -- a database will out-write cheap eMMC. A real block device with a real
# filesystem; never NFS or SMB, where SQLite's locking is unsafe.
VOLUME ["/data"]

ENV NODE_ENV=production \
    HRV_APP_DIR=/srv/hrv/app \
    HRV_DB_PATH=/data/hrv.db \
    HRV_PORT=8110
# HRV_BIND is deliberately not set: the default is 127.0.0.1 and the server refuses anything else
# without an explicit override. Inside the container it binds the container's loopback, and the
# published port must itself be limited to the host's loopback -- see docs/runbook-deploy.md.

EXPOSE 8110

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HRV_PORT||8110)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/src/index.js"]
