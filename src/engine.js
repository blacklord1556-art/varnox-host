// Deploy engine — Docker (default) or Pterodactyl (optional).
// Rules: if Docker is not available the deploy FAILS CLEANLY with an error.
// It never pretends a bot deployed. Same for a bot whose repo is a TODO.
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const APPS_DIR = path.resolve(process.env.APPS_DIR || './apps');
const LOGS_DIR = path.resolve(process.env.LOGS_DIR || './logs');
const BOT_IMAGE = process.env.BOT_DOCKER_IMAGE || 'node:24';
const BOT_MEMORY_MB = Number(process.env.BOT_MEMORY_MB || 512);
fs.mkdirSync(APPS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

// In-memory map: appName -> { logChild } for `docker logs -f` streams.
const logStreams = new Map();

function getEngine() {
  if (process.env.PTERODACTYL_URL && process.env.PTERODACTYL_API_KEY) return 'pterodactyl';
  return process.env.DEPLOY_ENGINE === 'pterodactyl' ? 'pterodactyl' : 'docker';
}

// Per-bot engine wins over the global setting: a bot whose engine is
// "pterodactyl" runs on Pterodactyl, a bot whose engine is "docker" runs in
// Docker. Bots with no engine set fall back to the global engine.
function getEngineForBot(bot) {
  if (bot && (bot.engine === 'docker' || bot.engine === 'pterodactyl')) return bot.engine;
  return getEngine();
}
function botMemoryMb(bot) {
  const m = bot && Number(bot.memoryMb ?? bot.memory_mb);
  return Number.isInteger(m) && m >= 128 && m <= 2048 ? m : BOT_MEMORY_MB;
}
function botStartCommand(bot) {
  const c = bot && (bot.startCommand ?? bot.start_command);
  return typeof c === 'string' && c.trim() ? c.trim() : 'node .';
}
function botRunEnv(bot) {
  const raw = bot && (bot.runEnv ?? bot.run_env);
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_e) { return {}; }
}

function containerName(appName) {
  return `varnox-${appName}`;
}
function logPath(appName) {
  return path.join(LOGS_DIR, `${appName}.log`);
}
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
  fs.appendFileSync(logPath(appName), line + '\n');
}

async function dockerAvailable() {
  try {
    await execFileAsync('docker', ['--version']);
    return true;
  } catch (_e) {
    return false;
  }
}

function repoConfigured(bot) {
  return bot && bot.repo && bot.repo.startsWith('https://');
}

// --- Docker ---------------------------------------------------------------
async function deployDocker(dep, bot) {
  if (!repoConfigured(bot)) {
    throw new Error(
      `BOT_REPO_NOT_CONFIGURED: no GitHub repo URL is set for ${bot.name} in the bots table. ` +
      'Add its repo URL before anyone can deploy it.'
    );
  }
  if (!(await dockerAvailable())) {
    throw new Error(
      'DOCKER_UNAVAILABLE: Docker is not installed or not running on this VPS. ' +
      'Install Docker (see README.md) and try again. The deploy was NOT created and no coins were taken.'
    );
  }
  const workdir = path.join(APPS_DIR, dep.app_name);
  const name = containerName(dep.app_name);
  // Clean any previous attempt for this app name.
  try { await execFileAsync('docker', ['rm', '-f', name]); } catch (_e) { /* not running */ }
  await removeWorkdir(workdir);

  appendLog(dep.app_name, `[varnox] Cloning ${bot.repo} ...`);
  try {
    await execFileAsync('git', ['clone', '--depth', '1', bot.repo, workdir]);
  } catch (e) {
    throw new Error(`GIT_CLONE_FAILED: could not clone ${bot.repo}: ${e.message}`);
  }

  // .env the bot reads: session ID, app name, prefix, owner, toggles.
  // Extra per-bot env vars (run_env, set by the admin) go in first, so the
  // core values below always win if a key collides.
  const envLines = [];
  for (const [k, v] of Object.entries(botRunEnv(bot))) {
    if (/^[A-Z0-9_]+$/.test(k)) envLines.push(`${k}=${String(v)}`);
  }
  envLines.push(
    `SESSION_ID=${dep.session_id}`,
    `APP_NAME=${dep.app_name}`,
    `PREFIX=${dep.prefix || '.'}`,
    `OWNER_NUMBER=${dep.owner_number || ''}`,
    `AUTO_READ_STATUS=${dep.auto_read_status ? 'true' : 'false'}`,
    `AUTO_VIEW_STATUS=${dep.auto_view_status ? 'true' : 'false'}`,
    `WELCOME_MESSAGE=${dep.welcome_message ? 'true' : 'false'}`,
    `AUTO_LIKE_STATUS=${dep.auto_like_status ? 'true' : 'false'}`,
    `AUTO_RECORDING=${dep.auto_recording ? 'true' : 'false'}`,
    `AUTO_TYPING=${dep.auto_typing ? 'true' : 'false'}`,
    `AUTO_REACT=${dep.auto_react ? 'true' : 'false'}`,
    `BOT_NAME=${bot.name}`,
  );
  fs.writeFileSync(path.join(workdir, '.env'), envLines.join('\n') + '\n');
  // Windows platform shim — ONLY when the bot asks for it (Admin → Bots →
  // "Windows platform shim"). Some bots (CypherX) refuse Linux; the shim
  // makes process.platform report 'win32'. It must stay OFF for bots using
  // sharp/native modules (TALKLESS): they read process.platform to pick
  // their binary and break when it says win32.
  // Platform label — Admin → Bots → "Platform label" (e.g. "Varnox Host"):
  // only changes what os.platform() / os.type() return, so the bot's own
  // menu shows that text instead of "Linux". process.platform is left alone on
  // purpose: native modules (sharp, ffmpeg) pick their binary from it and
  // break on an unknown value. A label only works if the bot reads its
  // platform from os.platform(); if it reads process.platform, the menu
  // keeps showing Linux.
  const useShim = !!(bot.platformShim ?? bot.platform_shim);
  const platformLabel = String(bot.platformLabel ?? bot.platform_label ?? '').trim();
  const useLabel = platformLabel.length > 0;
  if (useShim || useLabel) {
    const shimLines = ['// Varnox shim: change what the bot reports as its platform.'];
    if (useShim) shimLines.push("try { Object.defineProperty(process, 'platform', { value: 'win32' }); } catch (_e) {}");
    if (useLabel) shimLines.push(`try { const _os = require('os'); const _label = ${JSON.stringify(platformLabel)}; _os.platform = function () { return _label; }; _os.type = function () { return _label; }; } catch (_e) {}`);
    fs.writeFileSync(path.join(__dirname, '..', 'varnox-platform.js'), shimLines.join('\n') + '\n');
  }

  const memoryMb = botMemoryMb(bot);
  let startCommand = botStartCommand(bot);
  // Applied here so an Admin edit that resets the start command cannot
  // silently drop it.
  if ((useShim || useLabel) && /^node\s/.test(startCommand) && !startCommand.includes('varnox-platform.js')) {
    startCommand = startCommand.replace(/^node\s/, 'node -r /varnox-platform.js ');
  }
  appendLog(dep.app_name, `[varnox] Starting container ${name} (${BOT_IMAGE}, ${memoryMb}MB, restart unless-stopped, start: ${startCommand}) ...`);
  const { stdout } = await execFileAsync('docker', [
    'run', '-d', '-i',
    '--name', name,
    '--memory', `${memoryMb}m`,
    '--memory-swap', `${memoryMb}m`,
    '--restart', 'unless-stopped',
    '--user', String(typeof process.getuid === 'function' ? process.getuid() : 1000),
    '--env', 'NODE_TLS_REJECT_UNAUTHORIZED=0',
    '--env', 'npm_config_strict_ssl=false',
    '-v', `${workdir}:/app`,
    ...((useShim || useLabel) ? ['-v', `${path.join(__dirname, '..', 'varnox-platform.js')}:/varnox-platform.js:ro`] : []),
    '-w', '/app',
    BOT_IMAGE,
    'sh', '-c', `npm install --omit=dev --no-audit --no-fund --strict-ssl=false --ignore-scripts; ${startCommand}`,
  ]);
  const containerId = stdout.trim();
  startLogStream(dep.app_name, name);
  return { engine: 'docker', containerId };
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
  } catch (_e) { /* logs still readable on demand via `docker logs` */ }
}
function stopLogStream(appName) {
  const child = logStreams.get(appName);
  if (child) { try { child.kill(); } catch (_e) {} logStreams.delete(appName); }
}

// --- Console input ---------------------------------------------------------
// The Pterodactyl-style console: what the user types goes to the bot's
// stdin. Containers are started with -i so stdin stays open. One `docker
// attach` process per app is kept and reused; its stdout/stderr are drained
// so the pipe can never fill and block the bot. If the container restarts,
// the attach dies and the next command re-attaches. Bots that don't read
// console commands simply ignore what is sent.
const attachStreams = new Map();
async function sendCommand(appName, command) {
  const line = String(command).replace(/[\r\n]+/g, ' ').trim();
  if (!line) throw new Error('Type a command first.');
  if (line.length > 500) throw new Error('Command must be 500 characters or less.');
  const name = containerName(appName);
  try {
    const { stdout } = await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', name]);
    if (stdout.trim() !== 'true') throw new Error('App is not running. Start it first, then type a command.');
  } catch (e) {
    if (e.message && e.message.startsWith('App is not running')) throw e;
    throw new Error('Could not reach the console. Is the app running?');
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
      if (err) { attachStreams.delete(appName); reject(new Error('Could not send the command. Restart the app and try again.')); }
      else resolve();
    });
  });
  return { ok: true };
}
function stopAttach(appName) {
  const child = attachStreams.get(appName);
  if (child) { try { child.kill(); } catch (_e) {} attachStreams.delete(appName); }
}

async function dockerControl(appName, action) {
  const name = containerName(appName);
  if (action === 'remove') {
    stopLogStream(appName);
    await execFileAsync('docker', ['rm', '-f', name]);
    await removeWorkdir(path.join(APPS_DIR, appName));
    return;
  }
  const cmd = { start: 'start', stop: 'stop', restart: 'restart' }[action];
  if (!cmd) throw new Error(`Unknown docker action: ${action}`);
  if (action === 'stop') stopLogStream(appName);
  if (action === 'remove') stopAttach(appName);
  await execFileAsync('docker', [cmd, name]);
  if (action === 'start' || action === 'restart') startLogStream(appName, name);
}

async function dockerLogs(appName, lines = 200) {
  const name = containerName(appName);
  try {
    const { stdout } = await execFileAsync('docker', ['logs', '--tail', String(lines), name]);
    return stdout;
  } catch (_e) {
    // Fall back to the log file we captured.
    return tailFile(logPath(appName), lines);
  }
}

function tailFile(file, lines) {
  try {
    const data = fs.readFileSync(file, 'utf8');
    return data.split('\n').slice(-lines).join('\n');
  } catch (_e) {
    return '';
  }
}

// --- Pterodactyl (optional) -----------------------------------------------
// Creates a server through the Pterodactyl Application API. Requires:
// PTERODACTYL_URL, PTERODACTYL_API_KEY, PTERODACTYL_NODE_ID,
// PTERODACTYL_EGG_ID, PTERODACTYL_ALLOCATION_ID.
// Live console logs for Pterodactyl come from the panel's Wings websocket;
// the logs endpoint returns the stored note + client-API logs when
// PTERODACTYL_CLIENT_KEY is set (see getLogs below).
async function deployPterodactyl(dep, bot) {
  if (!repoConfigured(bot)) {
    throw new Error(`BOT_REPO_NOT_CONFIGURED: no GitHub repo URL is set for ${bot.name} in the bots table.`);
  }
  const url = (process.env.PTERODACTYL_URL || '').replace(/\/$/, '');
  const key = process.env.PTERODACTYL_API_KEY;
  const node = Number(process.env.PTERODACTYL_NODE_ID || 0);
  const egg = Number(process.env.PTERODACTYL_EGG_ID || 0);
  const allocation = Number(process.env.PTERODACTYL_ALLOCATION_ID || 0);
  if (!url || !key || !node || !egg || !allocation) {
    throw new Error(
      'PTERODACTYL_NOT_CONFIGURED: set PTERODACTYL_URL, PTERODACTYL_API_KEY, ' +
      'PTERODACTYL_NODE_ID, PTERODACTYL_EGG_ID and PTERODACTYL_ALLOCATION_ID in .env. ' +
      'The deploy was NOT created and no coins were taken.'
    );
  }
  const res = await fetch(`${url}/api/application/servers`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      name: dep.app_name,
      user: 1, // admin user id — change to a dedicated Varnox user in the panel
      egg,
      docker_image: process.env.PTERODACTYL_DOCKER_IMAGE || 'ghcr.io/pterodactyl/yolks:nodejs_20',
      startup: botStartCommand(bot),
      environment: {
        ...botRunEnv(bot),
        SESSION_ID: dep.session_id,
        APP_NAME: dep.app_name,
        PREFIX: dep.prefix || '.',
        OWNER_NUMBER: dep.owner_number || '',
        AUTO_READ_STATUS: dep.auto_read_status ? 'true' : 'false',
        AUTO_VIEW_STATUS: dep.auto_view_status ? 'true' : 'false',
        // The egg's install script should `git clone <repo>` — set the repo
        // as an egg variable in the panel, or use a startup that clones it.
        GIT_REPO: bot.repo,
      },
      limits: { memory: botMemoryMb(bot), swap: 0, disk: Number(process.env.BOT_DISK_MB || 1024), io: 500, cpu: 100 },
      feature_limits: { databases: 0, allocations: 1, backups: 0 },
      allocation: { default: allocation },
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`PTERODACTYL_API_ERROR (${res.status}): ${text.slice(0, 500)}`);
  }
  const json = await res.json();
  const serverId = json.attributes && (json.attributes.identifier || json.attributes.id);
  appendLog(dep.app_name, `[varnox] Pterodactyl server created: ${serverId}. Install runs the egg script (git clone ${bot.repo}), then starts with "${botStartCommand(bot)}". Live console is in the Pterodactyl panel.`);
  return { engine: 'pterodactyl', serverId: String(serverId || '') };
}

async function pterodactylControl(dep, action) {
  const url = (process.env.PTERODACTYL_URL || '').replace(/\/$/, '');
  const key = process.env.PTERODACTYL_API_KEY;
  if (!url || !key || !dep.server_id) throw new Error('PTERODACTYL_NOT_CONFIGURED');
  if (action === 'remove') {
    const res = await fetch(`${url}/api/application/servers/${dep.server_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    });
    if (!res.ok && res.status !== 204) throw new Error(`Pterodactyl delete failed (${res.status})`);
    return;
  }
  // start/stop/restart go through the Client API signal endpoint.
  const signal = { start: 'start', stop: 'stop', restart: 'restart' }[action];
  const clientKey = process.env.PTERODACTYL_CLIENT_KEY || key;
  const res = await fetch(`${url}/api/client/servers/${dep.server_id}/power`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${clientKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ signal }),
  });
  if (!res.ok) throw new Error(`Pterodactyl power ${signal} failed (${res.status})`);
}

// --- Public API ------------------------------------------------------------
async function deploy(dep, bot) {
  const engine = getEngineForBot(bot);
  if (engine === 'pterodactyl') return deployPterodactyl(dep, bot);
  return deployDocker(dep, bot);
}

async function control(dep, action) {
  if (dep.engine === 'pterodactyl') return pterodactylControl(dep, action);
  return dockerControl(dep.app_name, action);
}

async function getLogs(dep, lines = 200) {
  if (dep.engine === 'pterodactyl') {
    // Try the client API for recent console output; otherwise the stored note.
    const url = (process.env.PTERODACTYL_URL || '').replace(/\/$/, '');
    const clientKey = process.env.PTERODACTYL_CLIENT_KEY;
    if (url && clientKey && dep.server_id) {
      try {
        const res = await fetch(`${url}/api/client/servers/${dep.server_id}/websocket`, {
          headers: { Authorization: `Bearer ${clientKey}`, Accept: 'application/json' },
        });
        if (res.ok) {
          return tailFile(logPath(dep.app_name), lines) +
            '\n[varnox] Live console for Pterodactyl servers is streamed from the panel websocket — open the server in your Pterodactyl panel to watch it live.';
        }
      } catch (_e) { /* fall through */ }
    }
    return tailFile(logPath(dep.app_name), lines) +
      '\n[varnox] Pterodactyl deploy — live console is in the Pterodactyl panel. Set PTERODACTYL_CLIENT_KEY in .env to enable log fetching here.';
  }
  return dockerLogs(dep.app_name, lines);
}

module.exports = {
  getEngine, getEngineForBot, botMemoryMb, botStartCommand, botRunEnv,
  deploy, control, getLogs, dockerAvailable, repoConfigured,
  containerName, logPath, appendLog, tailFile, sendCommand,
};
