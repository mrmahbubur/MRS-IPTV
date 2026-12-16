import fs from 'node:fs';
import path from 'node:path';

process.env.VERCEL_SERVICES_IMPORT = '1';

// Ensure process.cwd() points to repository root when invoked from services/api or nested serverless bundle paths
try {
  const cwd = process.cwd();
  const candidates = [
    cwd,
    path.resolve(cwd, '..'),
    path.resolve(cwd, '../..'),
  ];
  for (const candidate of candidates) {
    const hasRootMarkers =
      fs.existsSync(path.join(candidate, 'package.json')) &&
      (fs.existsSync(path.join(candidate, 'data')) || fs.existsSync(path.join(candidate, 'server.ts')));
    if (hasRootMarkers) {
      if (candidate !== cwd) {
        process.chdir(candidate);
      }
      break;
    }
  }
} catch {
  // Best-effort working directory normalization
}

// On read-only serverless filesystems (e.g. Vercel /var/task), mirror SQLite to /tmp so WAL writes succeed
if (process.env.VERCEL === '1') {
  try {
    const rootDataDir = path.join(process.cwd(), 'data');
    let dataWritable = false;
    try {
      fs.accessSync(rootDataDir, fs.constants.W_OK);
      dataWritable = true;
    } catch {
      dataWritable = false;
    }
    if (!dataWritable) {
      if (!process.env.DB_PATH && !process.env.DATA_DIR) {
        const tmpDataDir = '/tmp/mrs-iptv-data';
        fs.mkdirSync(tmpDataDir, { recursive: true });
        const srcSqlite = path.join(rootDataDir, 'mrs.sqlite');
        const dstSqlite = path.join(tmpDataDir, 'mrs.sqlite');
        if (fs.existsSync(srcSqlite) && !fs.existsSync(dstSqlite)) {
          fs.copyFileSync(srcSqlite, dstSqlite);
        }
        process.env.DB_PATH = dstSqlite;
      }
      if (!process.env.UPLOAD_DIR) {
        process.env.UPLOAD_DIR = '/tmp/mrs-iptv-uploads';
      }
      if (!process.env.M3U_DOCTOR_DATA_DIR) {
        process.env.M3U_DOCTOR_DATA_DIR = '/tmp/mrs-m3u-doctor';
      }
    }
  } catch {
    // Non-fatal fallback; db.js falls back cleanly if writable
  }
}
