// pm2 process file for Hermes Workspace (single host). Start: pm2 start ecosystem.config.js
const fs = require('fs');
const path = require('path');
const envFile = path.join(__dirname, 'apps/api/.env');
const env = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const logs = path.join(__dirname, 'data/logs');
module.exports = {
  apps: [
    { name: 'hw-api', cwd: path.join(__dirname, 'apps/api'), script: 'dist/main.js', env: { ...env, NODE_ENV: 'production' }, max_memory_restart: '1G', out_file: `${logs}/api.out.log`, error_file: `${logs}/api.err.log`, time: true },
    { name: 'hw-worker', cwd: path.join(__dirname, 'apps/api'), script: 'dist/worker.js', env: { ...env, NODE_ENV: 'production' }, kill_timeout: 15000, max_memory_restart: '1500M', out_file: `${logs}/worker.out.log`, error_file: `${logs}/worker.err.log`, time: true },
    { name: 'hw-mock-gitlab', cwd: path.join(__dirname, 'tools/mock-gitlab'), script: 'server.js', env: { HW_MOCK_GITLAB_PORT: env.HW_MOCK_GITLAB_PORT || '4330', HW_GITLAB_WEBHOOK_SECRET: env.HW_GITLAB_WEBHOOK_SECRET, HW_WEBHOOK_URL: `http://127.0.0.1:${env.HW_API_PORT || 4310}/api/webhooks/gitlab` }, out_file: `${logs}/mock-gitlab.out.log`, error_file: `${logs}/mock-gitlab.err.log`, time: true },
    { name: 'hw-web', cwd: path.join(__dirname, 'apps/web'), script: 'node_modules/next/dist/bin/next', args: `start -p ${env.HW_WEB_PORT || 4300} -H 0.0.0.0`, env: { NODE_ENV: 'production', HW_API_INTERNAL: `http://127.0.0.1:${env.HW_API_PORT || 4310}` }, max_memory_restart: '800M', out_file: `${logs}/web.out.log`, error_file: `${logs}/web.err.log`, time: true },
  ],
};
