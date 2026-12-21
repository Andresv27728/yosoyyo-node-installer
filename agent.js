const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const PANEL_URL = (process.env.PANEL_URL || 'https://host-yosoyyo.onrender.com').replace(/\/$/, '');
const DATA_DIR = path.resolve(process.env.AGENT_DATA_DIR || './agent-data');
const CONFIG_FILE = path.join(DATA_DIR, 'node.json');
const NODE_NAME = process.env.NODE_NAME || `Nodo-${os.hostname()}`;
const REQUEST_TIMEOUT_MS = 15000;
const apps = new Map();

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function saveConfig(config) {
  const temp = `${CONFIG_FILE}.next`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, CONFIG_FILE);
}
function removeConfig() {
  try { fs.rmSync(CONFIG_FILE, { force: true }); } catch {}
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  if (process.env.NODE_ID && process.env.NODE_TOKEN) {
    return { panelUrl: PANEL_URL, nodeId: process.env.NODE_ID, nodeToken: process.env.NODE_TOKEN, legacyEnv: true };
  }
  return null;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function enroll() {
  const response = await request(`${PANEL_URL}/api/nodes/auto-enroll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: NODE_NAME, platform: process.platform, hostname: os.hostname(), cpus: os.cpus().length, memory: os.totalmem() })
  });
  if (!response.ok) throw new Error(`Enrolamiento rechazado por el panel (${response.status})`);
  const data = await response.json();
  if (!data.id || !data.token) throw new Error('El panel no devolvio credenciales validas');
  const config = { panelUrl: PANEL_URL, nodeId: data.id, nodeToken: data.token, enrolledAt: new Date().toISOString() };
  saveConfig(config);
  console.log(`[Node] Nodo enrolado: ${data.id}`);
  return config;
}
async function enrollWithRetry() {
  let delay = 5000;
  while (true) {
    try { return await enroll(); }
    catch (error) {
      console.error(`[Node] Render no disponible al iniciar: ${error.name === 'AbortError' ? 'tiempo de espera agotado' : error.message}. Reintentando en ${Math.ceil(delay / 1000)}s`);
      await sleep(delay);
      delay = Math.min(delay * 2, 60000);
    }
  }
}

function state(id) { if (!apps.has(id)) apps.set(id, { status: 'offline', logs: [] }); return apps.get(id); }
async function panel(config, method, route, body) {
  const response = await request(`${config.panelUrl}${route}`, { method, headers: { 'content-type': 'application/json', 'x-node-id': config.nodeId, 'x-node-token': config.nodeToken }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) { const error = new Error(`panel ${response.status}`); error.status = response.status; throw error; }
  return response.json();
}
async function event(config, appId, status, data = {}) { try { await panel(config, 'POST', '/api/nodes/events', { appId, status, data }); } catch (error) { console.error('[Node] evento:', error.message); } }
function log(config, id, text, type = 'system') { const s = state(id); const entry = { time: new Date().toISOString(), text: String(text), type }; s.logs.push(entry); if (s.logs.length > 500) s.logs.shift(); console.log(`[${id}] ${text}`); event(config, id, s.status, { log: entry }); }
function dir(id) { return path.join(DATA_DIR, 'apps', String(id).replace(/[^a-zA-Z0-9_-]/g, '')); }
function safePath(id, subPath = '') { const root = path.resolve(state(id).path || dir(id)); const target = path.resolve(root, String(subPath || '')); if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error('Ruta no permitida'); return target; }
async function deploy(config, command) { const appDir = dir(command.appId); fs.rmSync(appDir, { recursive: true, force: true }); fs.mkdirSync(appDir, { recursive: true }); await execFileAsync('git', ['clone', '--depth', '1', command.repoUrl, appDir], { timeout: 300000 }); const s = state(command.appId); s.path = appDir; s.mainFile = command.mainFile || 'index.js'; s.name = command.name || command.appId; log(config, command.appId, `Repositorio clonado: ${command.repoUrl}`); await event(config, command.appId, 'offline', { repoUrl: command.repoUrl, mainFile: s.mainFile }); }
async function files(config, c) { const root = safePath(c.appId, c.path); const items = fs.readdirSync(root, { withFileTypes: true }).map(item => ({ name: item.name, isDirectory: item.isDirectory(), path: path.posix.join(c.path || '', item.name) })); return event(config, c.appId, state(c.appId).status, { requestId: c.requestId, files: items, currentPath: c.path || '' }); }
async function readFile(config, c) { return event(config, c.appId, state(c.appId).status, { requestId: c.requestId, content: fs.readFileSync(safePath(c.appId, c.path), 'utf8'), path: c.path }); }
async function writeFile(config, c) { fs.writeFileSync(safePath(c.appId, c.path), String(c.content ?? ''), 'utf8'); return event(config, c.appId, state(c.appId).status, { requestId: c.requestId, saved: true, path: c.path }); }
async function start(config, c) { const s = state(c.appId); s.path = s.path || dir(c.appId); if (!fs.existsSync(s.path)) throw new Error('Repositorio no instalado'); log(config, c.appId, 'Ejecutando npm install...'); await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], { cwd: s.path, timeout: 300000 }); let cmd = 'node'; let args = [s.mainFile || 'index.js']; try { const pkg = JSON.parse(fs.readFileSync(path.join(s.path, 'package.json'))); if (pkg.scripts?.start) { cmd = 'npm'; args = ['start']; } } catch {} const child = spawn(cmd, args, { cwd: s.path, env: { ...process.env, FORCE_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] }); s.process = child; s.status = 'running'; child.stdout.on('data', data => log(config, c.appId, data, 'stdout')); child.stderr.on('data', data => log(config, c.appId, data, 'stderr')); child.on('close', code => { s.status = 'offline'; s.process = null; log(config, c.appId, `Proceso detenido (${code})`); event(config, c.appId, 'offline', { pid: null }); }); await event(config, c.appId, 'running', { pid: child.pid, uptime: 0 }); }
async function stop(config, c) { const s = state(c.appId); if (s.process) s.process.kill('SIGTERM'); s.process = null; s.status = 'offline'; log(config, c.appId, 'Proceso detenido'); await event(config, c.appId, 'offline', { pid: null }); }
async function handle(config, c) { if (c.type === 'ping') return event(config, null, 'online', { requestId: c.requestId, pid: process.pid, apps: apps.size, checkedAt: new Date().toISOString() }); if (c.type === 'deploy') return deploy(config, c); if (c.type === 'files') return files(config, c); if (c.type === 'readFile') return readFile(config, c); if (c.type === 'writeFile') return writeFile(config, c); if (c.type === 'start') return start(config, c); if (c.type === 'stop') return stop(config, c); if (c.type === 'restart') { await stop(config, c); return start(config, c); } if (c.type === 'status') return event(config, c.appId, state(c.appId).status, { pid: state(c.appId).process?.pid || null }); if (c.type === 'logs') return event(config, c.appId, state(c.appId).status, { logs: state(c.appId).logs }); }
let reconnectDelay = 5000;
async function loop(config) { try { await panel(config, 'POST', '/api/nodes/register', { platform: process.platform, hostname: os.hostname(), cpus: os.cpus().length, memory: os.totalmem(), enrollment: true }); const { commands = [] } = await panel(config, 'GET', '/api/nodes/poll'); reconnectDelay = 5000; for (const command of commands) { try { await handle(config, command); } catch (error) { log(config, command.appId || 'node', error.message, 'error'); await event(config, command.appId, 'error', { requestId: command.requestId, error: error.message }); } } } catch (error) { if (error.status === 401 || error.status === 403) { console.error('[Node] Token rechazado por Render. Borrando credenciales locales y solicitando un token nuevo.'); removeConfig(); const freshConfig = await enrollWithRetry(); console.log(`[Node] Token renovado. Nuevo nodo: ${freshConfig.nodeId}`); return loop(freshConfig); } console.error(`[Node] sin conexión: ${error.name === 'AbortError' ? 'tiempo de espera agotado' : error.message}. Reintentando en ${Math.ceil(reconnectDelay / 1000)}s`); reconnectDelay = Math.min(reconnectDelay * 2, 60000); } setTimeout(() => loop(config), reconnectDelay); }

(async () => { try { const config = loadConfig() || await enrollWithRetry(); console.log(`[Node] Conectando a ${config.panelUrl}`); await loop(config); } catch (error) { console.error('[Node] ERROR:', error.message); process.exitCode = 1; } })();
