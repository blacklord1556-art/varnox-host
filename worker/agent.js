// Varnox worker agent — runs on EACH worker machine (an InstaBox box, a
// Docker VPS, ...). Zero npm dependencies: plain Node 20+ http + child_process.
//
// The central Varnox website talks to this agent; users never do. It:
//   - clones a bot repo, writes its .env (SESSION_ID, ...),
//   - runs `npm install`, then the bot's start command in a Docker container
//     (node:20, per-bot memory limit, --restart unless-stopped),
//   - answers start/stop/restart/delete, status and logs for each app.
//
// Run it on a worker machine:
//   WORKER_SECRET=<a long random secret, same as in Admin -> Workers> \
//   PORT=4000 node worker/agent.js
// Then publish its port (InstaBox: `instabox-port publish 4000`) and add the
// machine in Admin -> Workers on the central site with that public URL and
// the same secret. Its data lives in ./apps and ./logs on THIS worker.
//
// Auth: every endpoint except GET /health requires the header
// `x-worker-secret: <WORKER_SECRET>`. /health is public so the central
// poller and keep-it-alive can check the machine without a secret.
// If WORKER_SECRET is not set, the agent refuses to start — an open worker
// would let anyone run code on the machine.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const SECRET = process.env.WORKER_SECRET || '';
if (!SECRET) {
  console.error('[worker] WORKER_SECRET is not set — refusing to start. Set a long random secret, the same one you enter in Admin -> Workers on the central site.');
  process.exit(1);
}
const PORT = Number(process.env.WORKER_PORT || process.env.PORT || 4000);
const APPS_DIR = path.resolve(process.env.APPS_DIR || './apps');
const LOGS_DIR = path.resolve(process.env.LOGS_DIR || './logs');
const BOT_IMAGE = process.env.BOT_DOCKER_IMAGE || 'node:24';
fs.mkdirSync(APPS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

const APP_NAME_RE = /^[a-z][a-z0-9-]{2,31}$/;
const logStreams = new Map();

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function logPath(appName) { return path.join(LOGS_DIR, `${appName}.log`); }
function containerName(appName) { return `varnox-${appName}`; }
// Remove an app folder. Files the bot created may be root-owned (old
// deploys ran containers as root), so a plain rm can fail with EACCES.
// Fall back to a throwaway root container to delete the folder.
async function removeWorkdir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (_e) { /* fall through */ }
  try {
    const parent = path.dirname(dir), base = path.basename(dir);
    await execFileAsync('docker', ['run', '--rm', '-v', `${parent}:/cleanup`, BOT_IMAGE, 'sh', '-c', `rm -rf /cleanup/${base}`]);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_e) { /* leave what is left; the next step reports it */ }
}

function appendLog(appName, line) {
  try { fs.appendFileSync(logPath(appName), line + '\n'); } catch (_e) {}
}
function tailFile(file, lines) {
  try { return fs.readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n'); }
  catch (_e) { return ''; }
}
async function dockerAvailable() {
  try { await execFileAsync('docker', ['--version']); return true; }
  catch (_e) { return false; }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
function startLogStream(appName, name) {
  stopLogStream(appName);
  try {
    const child = spawn('docker', ['logs', '-f', '--tail', '200', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    const write = (chunk) => { try { fs.appendFileSync(logPath(appName), chunk); } catch (_e) {} };
    child.stdout.on('data', write);
    child.stderr.on('data', write);
    child.on('error', () => {});
    logStreams.set(appName, child);
  } catch (_e) {}
}
function stopLogStream(appName) {
  const child = logStreams.get(appName);
  if (child) { try { child.kill(); } catch (_e) {} logStreams.delete(appName); }
}

async function deploy(body) {
  const { appName, repoUrl, sessionId, prefix, ownerNumber, autoReadStatus, autoViewStatus,
    welcomeMessage, autoLikeStatus, autoRecording, autoTyping, autoReact, startCommand, memoryMb, runEnv } = body || {};
  if (!appName || !APP_NAME_RE.test(String(appName))) throw Object.assign(new Error('App name must be lowercase, no spaces, 3-32 characters.'), { status: 400 });
  if (!repoUrl || !String(repoUrl).startsWith('https://')) throw Object.assign(new Error('BOT_REPO_NOT_CONFIGURED: no GitHub repo URL was sent for this bot.'), { status: 400, code: 'BOT_REPO_NOT_CONFIGURED' });
  if (!sessionId || String(sessionId).trim().length < 8) throw Object.assign(new Error('Paste a valid session ID.'), { status: 400 });
  if (!(await dockerAvailable())) {
    throw Object.assign(new Error('DOCKER_UNAVAILABLE: Docker is not installed or not running on this worker machine.'), { status: 502, code: 'DOCKER_UNAVAILABLE' });
  }
  const workdir = path.join(APPS_DIR, appName);
  const name = containerName(appName);
  try { await execFileAsync('docker', ['rm', '-f', name]); } catch (_e) {}
  await removeWorkdir(workdir);
  appendLog(appName, `[varnox-worker] Cloning ${repoUrl} ...`);
  try {
    await execFileAsync('git', ['clone', '--depth', '1', String(repoUrl), workdir]);
  } catch (e) {
    throw Object.assign(new Error(`GIT_CLONE_FAILED: could not clone ${repoUrl}: ${e.message}`), { status: 502, code: 'GIT_CLONE_FAILED' });
  }
  const envLines = [];
  if (runEnv && typeof runEnv === 'object') {
    for (const [k, v] of Object.entries(runEnv)) {
      if (/^[A-Z0-9_]+$/.test(k)) envLines.push(`${k}=${String(v)}`);
    }
  }
  envLines.push(
    `SESSION_ID=${String(sessionId).trim()}`,
    `APP_NAME=${appName}`,
    `PREFIX=${prefix || '.'}`,
    `OWNER_NUMBER=${ownerNumber || ''}`,
    `AUTO_READ_STATUS=${autoReadStatus ? 'true' : 'false'}`,
    `AUTO_VIEW_STATUS=${autoViewStatus ? 'true' : 'false'}`,
    `WELCOME_MESSAGE=${welcomeMessage ? 'true' : 'false'}`,
    `AUTO_LIKE_STATUS=${autoLikeStatus ? 'true' : 'false'}`,
    `AUTO_RECORDING=${autoRecording ? 'true' : 'false'}`,
    `AUTO_TYPING=${autoTyping ? 'true' : 'false'}`,
    `AUTO_REACT=${autoReact ? 'true' : 'false'}`,
  );
  fs.writeFileSync(path.join(workdir, '.env'), envLines.join('\n') + '\n');
  const useShim = !!(body && (body.platformShim ?? body.platform_shim));
  const platformLabel = String((body && (body.platformLabel ?? body.platform_label)) || '').trim();
  const useLabel = platformLabel.length > 0;
  if (useShim || useLabel) {
    const shimLines = ['// Varnox shim: change what the bot reports as its platform.'];
    if (useShim) shimLines.push("try { Object.defineProperty(process, 'platform', { value: 'win32' }); } catch (_e) {}");
    if (useLabel) shimLines.push(`try { const _os = require('os'); const _label = ${JSON.stringify(platformLabel)}; _os.platform = function () { return _label; }; _os.type = function () { return _label; }; } catch (_e) {}`);
    fs.writeFileSync(path.join(__dirname, '..', 'varnox-platform.js'), shimLines.join('\n') + '\n');
  }
  const memory = Number.isInteger(memoryMb) && memoryMb >= 128 && memoryMb <= 2048 ? memoryMb : 512;
  let cmd = typeof startCommand === 'string' && startCommand.trim() ? startCommand.trim() : 'node .';
  if ((useShim || useLabel) && /^node\s/.test(cmd) && !cmd.includes('varnox-platform.js')) {
    cmd = cmd.replace(/^node\s/, 'node -r /varnox-platform.js ');
  }
  appendLog(appName, `[varnox-worker] Starting container ${name} (${BOT_IMAGE}, ${memory}MB, start: ${cmd}) ...`);
  const { stdout } = await execFileAsync('docker', [
    'run', '-d', '-i', '--name', name,
    '--memory', `${memory}m`, '--memory-swap', `${memory}m`,
    '--restart', 'unless-stopped',
    '--user', String(typeof process.getuid === 'function' ? process.getuid() : 1000),
    '--env', 'NODE_TLS_REJECT_UNAUTHORIZED=0',
    '--env', 'npm_config_strict_ssl=false',
    '-v', `${workdir}:/app`,
    ...(useShim || useLabel ? ['-v', `${path.join(__dirname, '..', 'varnox-platform.js')}:/varnox-platform.js:ro`] : []), '-w', '/app',
    BOT_IMAGE, 'sh', '-c', `npm install --omit=dev --no-audit --no-fund --strict-ssl=false --ignore-scripts; ${cmd}`,
  ]);
  startLogStream(appName, name);
  return { ok: true, engine: 'docker', containerId: stdout.trim() };
}

// --- Console input ---------------------------------------------------------
// Same as the central engine: one `docker attach` per app, stdout/stderr
// drained so the pipe never blocks the bot. Containers are started with -i.
const attachStreams = new Map();
async function sendCommand(appName, command) {
  const line = String(command).replace(/[\r\n]+/g, ' ').trim();
  if (!line) throw Object.assign(new Error('Type a command first.'), { status: 400 });
  if (line.length > 500) throw Object.assign(new Error('Command must be 500 characters or less.'), { status: 400 });
  const name = containerName(appName);
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', name]);
    if (stdout.trim() !== 'true') throw Object.assign(new Error('App is not running. Start it first, then type a command.'), { status: 409 });
  } catch (e) {
    if (e.status) throw e;
    throw Object.assign(new Error('Could not reach the console. Is the app running?'), { status: 502 });
  }
  let child = attachStreams.get(appName);
  if (!child || child.killed || child.exitCode !== null) {
    child = spawn('docker', ['attach', name], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    child.on('error', () => attachStreams.delete(appName));
    child.on('exit', () => attachStreams.delete(appName));
    attachStreams.set(appName, child);
  }
  await new Promise((resolve, reject) => {
    child.stdin.write(line + '\n', (err) => {
      if (err) { attachStreams.delete(appName); reject(Object.assign(new Error('Could not send the command. Restart the app and try again.'), { status: 502 })); }
      else resolve();
    });
  });
  return { ok: true };
}
function stopAttach(appName) {
  const child = attachStreams.get(appName);
  if (child) { try { child.kill(); } catch (_e) {} attachStreams.delete(appName); }
}

async function control(appName, action) {
  const name = containerName(appName);
  if (action === 'delete') {
    stopLogStream(appName);
    stopAttach(appName);
    await execFileAsync('docker', ['rm', '-f', name]);
    await removeWorkdir(path.join(APPS_DIR, appName));
    return { ok: true };
  }
  const cmd = { start: 'start', stop: 'stop', restart: 'restart' }[action];
  if (!cmd) throw Object.assign(new Error(`Unknown action: ${action}`), { status: 400 });
  if (action === 'stop') stopLogStream(appName);
  await execFileAsync('docker', [cmd, name]);
  if (action === 'start' || action === 'restart') startLogStream(appName, name);
  return { ok: true, action };
}

async function logs(appName, lines) {
  const name = containerName(appName);
  try {
    const { stdout } = await execFileAsync('docker', ['logs', '--tail', String(lines), name]);
    return stdout;
  } catch (_e) {
    return tailFile(logPath(appName), lines);
  }
}

async function status(appName) {
  const name = containerName(appName);
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Status}}', name]);
    return { ok: true, appName, status: stdout.trim() };
  } catch (_e) {
    return { ok: true, appName, status: fs.existsSync(path.join(APPS_DIR, appName)) ? 'stopped' : 'unknown' };
  }
}

function listApps() {
  try {
    return fs.readdirSync(APPS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (_e) { return []; }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    // GET /health — public, no secret. Used by the central poller + keep-it-alive.
    if (req.method === 'GET' && url.pathname === '/health') {
      const total = os.totalmem();
      return send(res, 200, {
        ok: true,
        ramTotalMb: Math.round(total / 1024 / 1024),
        ramUsedMb: Math.round((total - os.freemem()) / 1024 / 1024),
        apps: listApps(),
      });
    }

    // Everything else needs the shared secret.
    if (req.headers['x-worker-secret'] !== SECRET) {
      return send(res, 401, { error: 'Wrong worker secret. Send x-worker-secret with the secret from Admin -> Workers.' });
    }

    if (req.method === 'POST' && url.pathname === '/deploy') {
      const body = await readBody(req);
      const result = await deploy(body);
      return send(res, 201, result);
    }
    if (parts[0] === 'apps' && parts[1]) {
      const appName = decodeURIComponent(parts[1]);
      if (!APP_NAME_RE.test(appName)) return send(res, 400, { error: 'Invalid app name.' });
      if (req.method === 'POST' && ['start', 'stop', 'restart', 'delete'].includes(parts[2])) {
        const result = await control(appName, parts[2]);
        return send(res, 200, result);
      }
      if (req.method === 'GET' && parts[2] === 'logs') {
        const lines = Math.min(Number(url.searchParams.get('lines') || 200), 1000);
        return send(res, 200, { ok: true, logs: await logs(appName, lines) });
      }
      if (req.method === 'GET' && parts[2] === 'status') {
        return send(res, 200, await status(appName));
      }
      if (req.method === 'POST' && parts[2] === 'command') {
        const body = await readBody(req);
        const result = await sendCommand(appName, body && body.command);
        return send(res, 200, result);
      }
    }
    return send(res, 404, { error: 'Unknown worker endpoint.' });
  } catch (e) {
    return send(res, e.status || 502, { error: e.message || 'Worker error.', code: e.code || 'WORKER_ERROR' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[varnox-worker] listening on http://0.0.0.0:${PORT} — publish this port, then add this worker in Admin -> Workers on the central site.`);
});
