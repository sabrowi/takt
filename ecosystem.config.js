// pm2 process file for Takt (single host). Start: pm2 start ecosystem.config.js
const fs = require('fs');
const path = require('path');
const envFile = path.join(__dirname, 'apps/api/.env');
const env = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const logs = path.join(__dirname, 'data/logs');
const apiPort = env.TAKT_API_PORT || env.HW_API_PORT || 4310;
const webPort = env.TAKT_WEB_PORT || env.HW_WEB_PORT || 4300;
module.exports = {
  apps: [
    { name: 'takt-api', cwd: path.join(__dirname, 'apps/api'), script: 'dist/main.js', env: { ...env, NODE_ENV: 'production' }, max_memory_restart: '1G', out_file: `${logs}/api.out.log`, error_file: `${logs}/api.err.log`, time: true },
    { name: 'takt-worker', cwd: path.join(__dirname, 'apps/api'), script: 'dist/worker.js', env: { ...env, NODE_ENV: 'production' }, kill_timeout: 15000, max_memory_restart: '1500M', out_file: `${logs}/worker.out.log`, error_file: `${logs}/worker.err.log`, time: true },
    { name: 'takt-web', cwd: path.join(__dirname, 'apps/web'), script: 'node_modules/next/dist/bin/next', args: `start -p ${webPort} -H 0.0.0.0`, env: { NODE_ENV: 'production', TAKT_API_INTERNAL: `http://127.0.0.1:${apiPort}`, HW_API_INTERNAL: `http://127.0.0.1:${apiPort}` }, max_memory_restart: '800M', out_file: `${logs}/web.out.log`, error_file: `${logs}/web.err.log`, time: true },
  ],
};
