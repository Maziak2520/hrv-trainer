// Entry point. Everything that can be wrong is checked before the socket is opened, so a
// misconfigured deployment fails at start rather than at the first request from a family member.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, existsSync } from 'node:fs';

import { loadConfig } from './config.js';
import { createAccessVerifier, createAllowlist } from './auth.js';
import { openDatabase } from './db.js';
import { createApp } from './server.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function main() {
  const config = loadConfig();

  const dbDir = dirname(config.dbPath);
  if (!existsSync(dbDir)) mkdirSync(dbDir, { recursive: true });

  const verifier = createAccessVerifier({ teamDomain: config.teamDomain, aud: config.aud });
  const allowlist = createAllowlist(config.family, { allowGuests: config.allowGuests });
  const db = openDatabase(config.dbPath);

  const appDir = resolve(process.env.HRV_APP_DIR ?? join(HERE, '..', '..', 'app'));
  const { createServer } = createApp({
    verifier, allowlist, db, config,
    appDir: existsSync(join(appDir, 'index.html')) ? appDir : null
  });

  const server = createServer();
  server.listen(config.port, config.bind, () => {
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      message: 'listening',
      bind: `${config.bind}:${config.port}`,
      environment: config.environment,
      issuer: verifier.issuer,
      // The AUD is not a secret, and having it in the log is how a staging-token-in-production
      // mix-up gets spotted rather than puzzled over.
      aud: `${config.aud.slice(0, 8)}…`,
      allowlisted: config.family.length,
      guestMode: config.allowGuests ? 'ON — anyone Cloudflare admits may use the trainer, with no record here' : 'off',
      db: config.dbPath,
      appDir: appDir
    }));
  });

  const shutdown = (signal) => () => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), message: 'shutting down', signal }));
    server.close(() => {
      db.close();     // checkpoints WAL; a half-written database is not something to leave behind
      process.exit(0);
    });
    // The box is on a UPS with NUT clean shutdown, so a few seconds is available — but not many.
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', shutdown('SIGTERM'));
  process.on('SIGINT', shutdown('SIGINT'));
}

try {
  main();
} catch (err) {
  console.error(`\nFailed to start:\n\n${err.message}\n`);
  process.exit(78);   // EX_CONFIG, matching the estate's other scripts
}
