/**
 * Shared, dependency-free neural-cortex operations and Host supervision.
 *
 * The CLI and the Host plugin both use the definitions below. Nothing in this
 * module touches a service until an explicit start/ensureRunning call; merely
 * importing the supervisor is read-only.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(HERE, '..');
export const NEURAL_DIR = path.join(PACKAGE_ROOT, 'neural-cortex');
export const SERVER_FILE = path.join(NEURAL_DIR, 'server.py');
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 18765;
export const DEFAULT_START_TIMEOUT_MS = 45_000;
export const STOP_TIMEOUT_MS = 12_000;
export const WEIGHTS_STATE_EXPECTED = 392;
export const INTUITION_FEATURE_DIM = 216;
export const INTUITION_HIDDEN_DIM = 64;
export const NEURAL_PYTHON_PROBE_TIMEOUT_MS = 60_000;

const SUPERVISOR_MODES = new Set(['managed', 'external', 'disabled', 'env_unavailable', 'stopped']);

export function expandHome(value) {
  const text = String(value || '');
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

export function parsePortValue(value, label = 'port') {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new Error(`${label} must be an integer within 1..65535`);
  }
  return number;
}

export function parseEndpointParts(endpoint, fallback = {}) {
  let host = fallback.host || DEFAULT_HOST;
  const fallbackPort = Number(fallback.port);
  let port = Number.isInteger(fallbackPort) && fallbackPort >= 1 && fallbackPort <= 65535
    ? fallbackPort
    : null;
  try {
    const url = new URL(String(endpoint || ''));
    host = String(url.hostname || host).replace(/^\[|\]$/g, '');
    const parsedPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) port = parsedPort;
  } catch {
    /* leave fallback */
  }
  return { host, port };
}

export function readConfigPort(cortexDir) {
  for (const candidate of [
    path.join(path.dirname(cortexDir), 'config.json'),
    path.join(cortexDir, 'config.json'),
  ]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const endpoint =
        parsed?.neuralCortex?.endpoint
        ?? parsed?.neural_cortex?.endpoint
        ?? parsed?.neural?.endpoint;
      if (typeof endpoint === 'string' && endpoint.trim()) {
        const url = new URL(endpoint.trim());
        if (url.port) {
          const port = Number(url.port);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
        }
      }
      const rawPort = parsed?.neuralCortex?.port ?? parsed?.neural_port ?? parsed?.cortexPort;
      if (rawPort !== undefined) {
        const port = Number(rawPort);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
      }
    } catch {
      /* an optional/private config can be unreadable; use the default port */
    }
  }
  return null;
}

export function endpointFor(host, port) {
  let probeHost = host;
  if (host === '0.0.0.0') probeHost = '127.0.0.1';
  else if (host === '::' || host === '[::]') probeHost = '::1';
  const bracketed =
    probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
  return `http://${bracketed}:${port}`;
}

export function resolveContext(options = {}) {
  const env = options.env || process.env;
  const rawDir =
    options.cortexDir
    || env.BIONIC_CORTEX_DIR
    || path.join(os.homedir(), '.dsh', 'bionic-soul', 'cortex');
  const cortexDir = path.resolve(expandHome(rawDir));
  let port = options.port ?? null;
  if (port === null && env.BIONIC_CORTEX_PORT) {
    const parsed = Number(env.BIONIC_CORTEX_PORT);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) port = parsed;
  }
  let portSource = port === null ? '' : (options.port !== undefined && options.port !== null ? 'option' : 'env');
  if (port === null) {
    const fromConfig = readConfigPort(cortexDir);
    if (fromConfig !== null) {
      port = fromConfig;
      portSource = 'config';
    }
  }
  if (port === null) {
    port = DEFAULT_PORT;
    portSource = 'default';
  }
  const host = String(options.host || DEFAULT_HOST).replace(/^\[|\]$/g, '');
  const timeoutMs = Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_START_TIMEOUT_MS;
  return {
    cortexDir,
    dataDir: path.dirname(cortexDir),
    host,
    port: Number(port),
    portSource,
    python: options.python || '',
    timeoutMs,
    json: options.json === true,
    command: options.command || '',
    pidFile: path.join(cortexDir, 'neural-cortex.pid'),
    logFile: path.join(cortexDir, 'neural-cortex.log'),
    endpoint: endpointFor(host, Number(port)),
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function errorMessage(error) {
  return String(error?.message || error || 'unknown error');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function parsePidRecord(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && Number.isInteger(Number(parsed.pid))) return parsed;
  } catch {
    /* legacy raw decimal PID */
  }
  if (/^\d+$/.test(trimmed)) return { pid: Number(trimmed) };
  return null;
}

export function readPidState(pidFile) {
  try {
    if (!fs.existsSync(pidFile)) return { exists: false, pid: null, alive: false, record: null };
    const record = parsePidRecord(fs.readFileSync(pidFile, 'utf8'));
    const pid = Number(record?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { exists: true, pid: null, alive: false, record: null, invalid: true };
    }
    return { exists: true, pid, alive: isProcessAlive(pid), record, invalid: false };
  } catch (error) {
    return { exists: true, pid: null, alive: false, record: null, invalid: true, error: errorMessage(error) };
  }
}

export function removeFileIfExists(file) {
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* best effort */
  }
}

export function writePidFile(pidFile, record) {
  const temporary = `${pidFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, pidFile);
}

export function tailFile(file, lines = 15) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-lines)
      .join('\n');
  } catch {
    return '';
  }
}

export function localVenvPython() {
  return process.platform === 'win32'
    ? path.join(NEURAL_DIR, '.venv', 'Scripts', 'python.exe')
    : path.join(NEURAL_DIR, '.venv', 'bin', 'python');
}

export function pythonEnv(extra = {}) {
  return {
    ...process.env,
    ...extra,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
  };
}

/**
 * Async process capture used for interpreter probing. The Host calls this
 * without awaiting from its turn path, so no spawnSync may run there.
 */
export function captureCommand(command, args = [], options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(100, Number(options.timeoutMs) || 15_000);
    let child;
    let timer = null;
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(command, args, {
        windowsHide: true,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: pythonEnv(options.env || {}),
      });
    } catch (error) {
      finish({ ok: false, status: null, signal: null, stdout: '', stderr: '', error: errorMessage(error) });
      return;
    }
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => finish({
      ok: false, status: null, signal: null, stdout, stderr, error: errorMessage(error),
    }));
    child.once('close', (code, signal) => finish({
      ok: code === 0,
      status: code,
      signal: signal || null,
      stdout,
      stderr,
      error: code === 0 ? '' : (stderr.trim() || `process exited with code ${code}`),
    }));
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({ ok: false, status: null, signal: 'SIGKILL', stdout, stderr, error: `probe timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * Resolve candidates through Python itself and cache the actual interpreter
 * path (not a Windows `py.exe` launcher) as the command used for service
 * startup. Callers such as NeuralSupervisor can retain the returned object.
 */
export async function resolvePython(options = {}) {
  const env = options.env || process.env;
  const explicit = options.python || env.BIONIC_PYTHON || '';
  const candidates = [];
  if (explicit) {
    candidates.push({
      command: expandHome(explicit),
      args: [],
      source: options.python ? '--python' : 'BIONIC_PYTHON',
    });
  } else {
    const venv = localVenvPython();
    if (fs.existsSync(venv)) candidates.push({ command: venv, args: [], source: 'local .venv' });
    candidates.push({ command: 'python3', args: [], source: 'system python3' });
    candidates.push({ command: 'python', args: [], source: 'system python' });
    if (process.platform === 'win32') {
      candidates.push({ command: 'py', args: ['-3'], source: 'py -3' });
    }
  }
  let lastError = '';
  for (const candidate of candidates) {
    const version = await captureCommand(candidate.command, [...candidate.args, '--version'], {
      timeoutMs: 15_000,
      env,
    });
    if (!version.ok) {
      lastError = `${candidate.command}: ${version.error}`;
      continue;
    }
    const real = await captureCommand(
      candidate.command,
      [...candidate.args, '-B', '-c', 'import sys; print(sys.executable)'],
      { timeoutMs: 15_000, env },
    );
    if (!real.ok) {
      lastError = `${candidate.command}: ${real.error}`;
      continue;
    }
    const lines = String(real.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const resolved = lines[lines.length - 1] || '';
    if (!resolved || !fs.existsSync(resolved)) {
      lastError = `${candidate.command}: could not resolve sys.executable (${resolved || 'empty'})`;
      continue;
    }
    const realPath = path.resolve(resolved);
    return {
      available: true,
      command: realPath,
      args: [],
      source: candidate.source,
      launcher: candidate.command,
      launcher_args: candidate.args,
      version: String(version.stdout || version.stderr || '').trim(),
      error: '',
    };
  }
  return {
    available: false,
    command: '',
    args: [],
    source: explicit ? (options.python ? '--python' : 'BIONIC_PYTHON') : '',
    version: '',
    error: lastError || 'no Python interpreter found',
  };
}

const PYTHON_PROBE = [
  'import sys,json',
  'out={"version": sys.version.split()[0], "executable": sys.executable}',
  'for name in ("torch","fastapi","uvicorn"):',
  '    try:',
  '        m=__import__(name)',
  '        out[name]={"ok": True, "version": str(getattr(m,"__version__","?"))}',
  '    except Exception as exc:',
  '        out[name]={"ok": False, "error": str(exc)[:180]}',
  'print(json.dumps(out))',
].join('\n');

export async function inspectPython(python, options = {}) {
  if (!python?.available) {
    return {
      available: false,
      version: python?.version || '',
      ok: false,
      error: python?.error || 'no Python interpreter found',
      dependencies: {
        torch: { ok: false, version: null },
        fastapi: { ok: false, version: null },
        uvicorn: { ok: false, version: null },
      },
    };
  }
  const result = await captureCommand(
    python.command,
    [...(python.args || []), '-B', '-c', PYTHON_PROBE],
    { timeoutMs: Number(options.timeoutMs) || NEURAL_PYTHON_PROBE_TIMEOUT_MS, env: options.env || {} },
  );
  let parsed = null;
  try {
    const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch {
    parsed = null;
  }
  const dependencies = {};
  for (const name of ['torch', 'fastapi', 'uvicorn']) {
    dependencies[name] = parsed?.[name] || {
      ok: false,
      version: null,
      error: String(result.stderr || result.error || 'dependency probe failed').slice(0, 220),
    };
  }
  const version = parsed?.version || python.version.replace(/^Python\s*/i, '').trim();
  const major = Number(String(version).split('.')[0]);
  const minor = Number(String(version).split('.')[1]);
  const versionOk = major > 3 || (major === 3 && minor >= 10);
  return {
    available: true,
    version,
    executable: parsed?.executable || python.command,
    ok: Boolean(versionOk && Object.values(dependencies).every((item) => item.ok)),
    version_ok: versionOk,
    dependencies,
    error: result.status === 0 ? (versionOk ? '' : 'Python 3.10+ is required') : String(result.stderr || result.error || '').slice(0, 300),
  };
}

export function hasNeuralCortexShape(data) {
  return Boolean(
    data
      && typeof data === 'object'
      && !Array.isArray(data)
      && typeof data.ok === 'boolean'
      && data.feature_dim === WEIGHTS_STATE_EXPECTED
      && data.intuition
      && typeof data.intuition === 'object'
      && data.intuition.feature_dim === INTUITION_FEATURE_DIM
      && data.intuition.hidden_dim === INTUITION_HIDDEN_DIM
      && Number.isInteger(data.weights_version)
      && Number.isInteger(data.branch_count),
  );
}

export function summarizeHealth(data) {
  const shape = hasNeuralCortexShape(data);
  return {
    fingerprint: shape,
    healthy: Boolean(shape && data.model_loaded === true && data.ok === true),
    status: data?.status || '',
    recall_version: Number.isInteger(data?.weights_version) ? data.weights_version : null,
    recall_cold_start: typeof data?.cold_start === 'boolean' ? data.cold_start : null,
    branch_count: Number.isInteger(data?.branch_count) ? data.branch_count : null,
    max_branches: Number.isInteger(data?.max_branches) ? data.max_branches : null,
    intuition_version:
      Number.isInteger(data?.intuition?.weights_version) ? data.intuition.weights_version : null,
    intuition_cold_start:
      typeof data?.intuition?.cold_start === 'boolean' ? data.intuition.cold_start : null,
    intuition_model_loaded: data?.intuition?.model_loaded === true,
    cortex_dir: data?.cortex_dir ? String(data.cortex_dir) : '',
  };
}

async function fetchWithTimeout(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { reachable: true, status: response.status, http_ok: response.ok, data };
  } catch (error) {
    return { reachable: false, status: 0, http_ok: false, data: null, error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHealth(context, timeoutMs = 1500) {
  const response = await fetchWithTimeout(`${context.endpoint}/health`, timeoutMs);
  if (!response.reachable) {
    return {
      reachable: false,
      fingerprint: false,
      healthy: false,
      error: response.error || 'endpoint unreachable',
    };
  }
  const summary = summarizeHealth(response.data);
  return {
    reachable: true,
    http_status: response.status,
    http_ok: response.http_ok,
    ...summary,
    ...(summary.fingerprint
      ? {}
      : { error: 'port answered but does not look like neural-cortex /health' }),
  };
}

export function probePort(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try {
        server.close();
      } catch {
        /* already closed */
      }
      resolve(result);
    };
    server.once('error', (error) => {
      finish({ free: false, in_use: error?.code === 'EADDRINUSE', error: error?.code || errorMessage(error) });
    });
    server.once('listening', () => finish({ free: true, in_use: false, error: '' }));
    try {
      server.listen({ host, port, exclusive: true });
    } catch (error) {
      finish({ free: false, in_use: false, error: errorMessage(error) });
    }
  });
}

export async function waitForHealthy(context, timeoutMs, child = null) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return { ok: false, health: last, error: `sidecar exited with code ${child.exitCode}`, log_tail: tailFile(context.logFile) };
    }
    last = await probeHealth(context, 1200);
    if (last.healthy) return { ok: true, health: last };
    await sleep(250);
  }
  return {
    ok: false,
    health: last,
    error: `service did not become healthy within ${timeoutMs} ms`,
    log_tail: tailFile(context.logFile),
  };
}

export function pathsResult(context) {
  return {
    cortex_dir: context.cortexDir,
    pid_path: context.pidFile,
    log_path: context.logFile,
    endpoint: context.endpoint,
    host: context.host,
    port: context.port,
  };
}

export async function startCortex(context, python, options = {}) {
  if (!python.available) {
    return { ok: false, command: 'start', error: python.error || 'no Python interpreter found', python };
  }
  const ownerToken = String(options.ownerToken || '');
  const existing = readPidState(context.pidFile);
  if (existing.exists && existing.invalid) removeFileIfExists(context.pidFile);
  if (existing.exists && existing.alive) {
    const waited = await waitForHealthy(context, Math.min(context.timeoutMs, 15_000));
    if (waited.ok) {
      return {
        ok: true,
        command: 'start',
        already_running: true,
        started: false,
        pid: existing.pid,
        ...waited.health,
        ...pathsResult(context),
      };
    }
    return {
      ok: false,
      command: 'start',
      already_running: false,
      started: false,
      pid: existing.pid,
      error: `PID ${existing.pid} is alive but the neural-cortex health fingerprint is not ready`,
      health: waited.health || null,
      log_tail: waited.log_tail || tailFile(context.logFile),
      ...pathsResult(context),
    };
  }
  if (existing.exists) removeFileIfExists(context.pidFile);

  const firstHealth = await probeHealth(context, 1200);
  if (firstHealth.fingerprint && firstHealth.healthy) {
    return {
      ok: true,
      command: 'start',
      already_running: true,
      started: false,
      pid: null,
      ...firstHealth,
      ...pathsResult(context),
    };
  }
  if (firstHealth.reachable) {
    return {
      ok: false,
      command: 'start',
      error: firstHealth.fingerprint
        ? 'neural-cortex is reachable but unhealthy; refusing to start a duplicate'
        : 'port is occupied by an unrelated service (health fingerprint mismatch)',
      health: firstHealth,
      ...pathsResult(context),
    };
  }
  const free = await probePort(context.host, context.port);
  if (!free.free) {
    return {
      ok: false,
      command: 'start',
      error: `port ${context.port} is not available (${free.error || 'occupied'})`,
      port_check: { free: false, in_use: free.in_use !== false, error: free.error || '' },
      ...pathsResult(context),
    };
  }

  try {
    fs.mkdirSync(context.cortexDir, { recursive: true });
  } catch (error) {
    return { ok: false, command: 'start', error: `cannot create cortex directory: ${errorMessage(error)}` };
  }
  let logFd = null;
  try {
    logFd = fs.openSync(context.logFile, 'a');
    const child = spawn(
      python.command,
      [
        ...(python.args || []),
        '-B',
        SERVER_FILE,
        '--cortex-dir',
        context.cortexDir,
        '--host',
        context.host,
        '--port',
        String(context.port),
      ],
      {
        cwd: PACKAGE_ROOT,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env: pythonEnv(),
      },
    );
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    if (!child.pid) throw new Error('child process did not expose a PID');
    const record = {
      pid: child.pid,
      host: context.host,
      port: context.port,
      cortex_dir: context.cortexDir,
      started_at: Date.now(),
      log_file: context.logFile,
      interpreter: python.command,
    };
    if (ownerToken) record.owner_token = ownerToken;
    writePidFile(context.pidFile, record);
    const waited = await waitForHealthy(context, context.timeoutMs, child);
    if (!waited.ok) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      await sleep(300);
      if (isProcessAlive(child.pid)) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      const current = readPidState(context.pidFile);
      if (current.pid === child.pid) removeFileIfExists(context.pidFile);
      return {
        ok: false,
        command: 'start',
        started: false,
        pid: child.pid,
        error: waited.error || 'neural-cortex did not become healthy',
        health: waited.health || null,
        log_tail: waited.log_tail || tailFile(context.logFile),
        ...pathsResult(context),
      };
    }
    return {
      ok: true,
      command: 'start',
      started: true,
      already_running: false,
      pid: child.pid,
      ...waited.health,
      ...pathsResult(context),
    };
  } catch (error) {
    return {
      ok: false,
      command: 'start',
      started: false,
      error: errorMessage(error),
      log_tail: tailFile(context.logFile),
      ...pathsResult(context),
    };
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        /* ignore */
      }
    }
  }
}

export async function stopCortex(context, options = {}) {
  const expectedPid = Number.isInteger(options.expectedPid) ? options.expectedPid : null;
  const expectedOwner = String(options.expectedOwner || '');
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : STOP_TIMEOUT_MS;
  const pidState = readPidState(context.pidFile);
  if (!pidState.exists) {
    return { ok: true, command: 'stop', stopped: false, already_stopped: true, pid: null, ...pathsResult(context) };
  }
  if (expectedOwner && pidState.record?.owner_token !== expectedOwner) {
    return {
      ok: false,
      command: 'stop',
      stopped: false,
      not_owned: true,
      error: 'PID record is not owned by this supervisor instance',
      pid: pidState.pid || null,
      ...pathsResult(context),
    };
  }
  if (expectedPid !== null && pidState.pid !== expectedPid) {
    return {
      ok: false,
      command: 'stop',
      stopped: false,
      not_owned: true,
      error: 'PID record no longer matches this supervisor',
      pid: pidState.pid || null,
      ...pathsResult(context),
    };
  }
  if (pidState.invalid || !pidState.alive) {
    removeFileIfExists(context.pidFile);
    return {
      ok: true,
      command: 'stop',
      stopped: false,
      already_stopped: true,
      stale_pid_cleaned: true,
      pid: pidState.pid || null,
      ...pathsResult(context),
    };
  }
  const pid = pidState.pid;
  let signaled = false;
  try {
    process.kill(pid, 'SIGTERM');
    signaled = true;
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      return { ok: false, command: 'stop', error: `could not signal PID ${pid}: ${errorMessage(error)}`, pid };
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isProcessAlive(pid)) await sleep(200);
  let forced = false;
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
      forced = true;
    } catch {
      /* handled below */
    }
    const forceDeadline = Date.now() + 2500;
    while (Date.now() < forceDeadline && isProcessAlive(pid)) await sleep(150);
  }
  if (isProcessAlive(pid)) {
    return { ok: false, command: 'stop', error: `PID ${pid} did not exit`, pid, signaled, ...pathsResult(context) };
  }
  const current = readPidState(context.pidFile);
  if (!current.exists || current.pid === pid) removeFileIfExists(context.pidFile);
  return {
    ok: true,
    command: 'stop',
    stopped: true,
    pid,
    signaled,
    forced,
    ...pathsResult(context),
  };
}

export async function statusCortex(context) {
  const pidState = readPidState(context.pidFile);
  const health = await probeHealth(context, 1500);
  const port = await probePort(context.host, context.port);
  let state = 'offline';
  if (health.healthy) {
    state =
      health.recall_cold_start === true || health.intuition_cold_start === true
        ? 'cold_start'
        : 'online';
  } else if (health.fingerprint) state = 'degraded';
  else if (health.reachable) state = 'port_occupied_other';
  const running = Boolean(health.healthy || pidState.alive);
  return {
    ok: true,
    command: 'status',
    running,
    online: health.healthy === true,
    state,
    pid: pidState.pid,
    pid_alive: pidState.alive,
    stale_pid: Boolean(pidState.exists && !pidState.alive),
    ...health,
    port_check: { ...port, in_use: !port.free || health.reachable },
    ...pathsResult(context),
  };
}

/**
 * Host-owned lifetime manager. It never spawns on import or construction.
 * `ensureRunning` is single-flight; `dispose` only terminates its own token.
 */
export class NeuralSupervisor {
  constructor({
    config = {},
    dataDir = '',
    cortexDir = '',
    host = '',
    port = null,
    python = '',
    logger = null,
    env = process.env,
    clock = () => Date.now(),
    onHealthy = null,
    backoffBaseMs = 0,
  } = {}) {
    this.config = config && typeof config === 'object' ? config : {};
    this.logger = logger;
    this.env = env || process.env;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.onHealthy = typeof onHealthy === 'function' ? onHealthy : null;
    const defaultSoul = path.join(os.homedir(), '.dsh', 'bionic-soul');
    const resolvedCortexDir = cortexDir
      || path.join(dataDir || defaultSoul, 'cortex');
    const fromEndpoint = parseEndpointParts(this.config.endpoint || '', {
      host: host || DEFAULT_HOST,
      port: null,
    });
    const resolvedHost = host || fromEndpoint.host || DEFAULT_HOST;
    const resolvedPort = port ?? (this.config.endpoint ? fromEndpoint.port : null);
    this.context = resolveContext({
      cortexDir: resolvedCortexDir,
      host: resolvedHost,
      port: resolvedPort,
      python,
      env: this.env,
      timeoutMs: Number(this.config.startTimeoutMs) || DEFAULT_START_TIMEOUT_MS,
      command: 'host',
    });
    this.ownerToken = `bionic-host-${process.pid}-${randomUUID()}`;
    this.mode = this.config.enabled === false ? 'disabled' : 'stopped';
    this.restarts = 0;
    this.restartAttempts = 0;
    this.ownedPid = null;
    this.lastError = '';
    this.lastHealthAt = 0;
    this.lastCheckAt = 0;
    this.nextRestartAt = 0;
    this.reason = this.mode === 'disabled' ? 'disabled' : '';
    this.startedAt = 0;
    this.maxRestartAttempts = Math.max(0, Math.round(Number(this.config.maxRestartAttempts ?? 3)));
    this.autoKeepAlive = this.config.autoKeepAlive !== false;
    this.autoStart = this.config.autoStart !== false;
    this.autoMicroNap = this.config.autoMicroNap !== false;
    this.backoffBaseMs = Number(backoffBaseMs) > 0
      ? Number(backoffBaseMs)
      : Math.max(30_000, Number(this.config.heartbeatTickMs) || 5 * 60_000);
    this._startPromise = null;
    this._disposed = false;
    this._pythonInfo = null;
    this._pythonPromise = null;
    this._envUnavailableLogged = false;
    this._exitHook = null;
  }

  _envDisabled() {
    const raw = String(this.env?.BIONIC_NO_AUTO_START ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
  }

  _autoStartAllowed() {
    return this.config.enabled !== false && this.autoStart && !this._envDisabled();
  }

  /** Public read-only view of the single-flight promise (for diagnostics/tests). */
  get startPromise() {
    return this._startPromise;
  }

  state() {
    const mode = SUPERVISOR_MODES.has(this.mode) ? this.mode : 'stopped';
    return {
      mode,
      restarts: this.restarts,
      restart_attempts: this.restartAttempts,
      max_restart_attempts: this.maxRestartAttempts,
      owned_pid: this.ownedPid || null,
      ownedPid: this.ownedPid || null,
      restartAttempts: this.restartAttempts,
      maxRestartAttempts: this.maxRestartAttempts,
      auto_start: this._autoStartAllowed(),
      auto_keep_alive: this.autoKeepAlive,
      auto_micro_nap: this.autoMicroNap,
      started_at: this.startedAt || 0,
      last_health_at: this.lastHealthAt || 0,
      last_check_at: this.lastCheckAt || 0,
      next_restart_at: this.nextRestartAt || 0,
      nextRestartAt: this.nextRestartAt || 0,
      reason: this.reason || '',
      last_error: this.lastError || '',
      lastError: this.lastError || '',
      env_unavailable: this.mode === 'env_unavailable',
      notes_mode: mode !== 'managed' && mode !== 'external',
    };
  }

  setHealthyListener(listener) {
    this.onHealthy = typeof listener === 'function' ? listener : null;
    return this;
  }

  async _notifyHealthy() {
    if (!this.onHealthy) return;
    try {
      await this.onHealthy(this.state());
    } catch (error) {
      this.logger?.warn?.(`[bionic-memory] neural health sync failed: ${errorMessage(error)}`);
    }
  }

  _installExitHook() {
    if (this._exitHook) return;
    this._exitHook = () => {
      if (this.mode !== 'managed' || !this.ownedPid) return;
      const pid = this.ownedPid;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* best effort during process exit */
      }
      try {
        const current = readPidState(this.context.pidFile);
        if (current.pid === pid && current.record?.owner_token === this.ownerToken) {
          removeFileIfExists(this.context.pidFile);
        }
      } catch {
        /* best effort during process exit */
      }
    };
    try {
      process.once('exit', this._exitHook);
    } catch {
      this._exitHook = null;
    }
  }

  _removeExitHook() {
    if (!this._exitHook) return;
    try {
      process.removeListener('exit', this._exitHook);
    } catch {
      /* ignore */
    }
    this._exitHook = null;
  }

  async _inspectEnvironment() {
    if (this._pythonInfo) return this._pythonInfo;
    if (!this._pythonPromise) {
      this._pythonPromise = (async () => {
        const python = await resolvePython({
          python: this.context.python,
          env: this.env,
        });
        let inspected = null;
        if (!python.available) {
          inspected = {
            ok: false,
            reason: 'python_missing',
            error: python.error || 'no Python interpreter found',
            python,
          };
        } else {
          const info = await inspectPython(python, { env: this.env });
          inspected = {
            ok: info.ok === true,
            reason: info.ok ? '' : (info.version_ok === false ? 'python_version' : 'dependency_missing'),
            error: info.error || (!info.ok ? 'required Python dependencies are missing' : ''),
            python,
            info,
          };
        }
        this._pythonInfo = inspected;
        if (!inspected.ok) {
          const key = `${inspected.reason}:${inspected.error}`;
          if (this._envUnavailableLogged !== key) {
            this._envUnavailableLogged = key;
            this.logger?.info?.(
              `[bionic-memory] neural cortex unavailable (${inspected.reason}); continuing in notes mode without retrying`,
            );
          }
        }
        return inspected;
      })().finally(() => {
        this._pythonPromise = null;
      });
    }
    return this._pythonPromise;
  }

  _markEnvUnavailable(environment) {
    this.mode = 'env_unavailable';
    this.reason = environment?.reason || 'environment_unavailable';
    this.lastError = environment?.error || '';
    this.nextRestartAt = 0;
    this.restartAttempts = 0;
  }

  async _isOwnedHealthy(pidState, health) {
    if (!health?.healthy) return false;
    if (this.mode !== 'managed' || !this.ownedPid) return false;
    if (pidState.pid !== this.ownedPid || pidState.record?.owner_token !== this.ownerToken) return false;
    return true;
  }

  async _ensureRunning() {
    this.lastCheckAt = this.clock();
    if (this._disposed) return this.state();
    if (this.config.enabled === false) {
      this.mode = 'disabled';
      this.reason = 'disabled';
      return this.state();
    }
    if (this._envDisabled()) {
      this.mode = 'stopped';
      this.reason = 'no_auto_start';
      return this.state();
    }
    if (!this.autoStart) {
      if (this.mode !== 'managed' && this.mode !== 'external') {
        this.mode = 'stopped';
        this.reason = 'auto_start_disabled';
      }
      return this.state();
    }
    if (this.mode === 'env_unavailable') return this.state();

    const existingHealth = await probeHealth(this.context, 1200);
    if (existingHealth.healthy) {
      this.lastHealthAt = this.clock();
      this.lastError = '';
      const pidState = readPidState(this.context.pidFile);
      if (!(await this._isOwnedHealthy(pidState, existingHealth))) {
        this.mode = 'external';
        this.ownedPid = null;
        this.reason = 'reusing_existing_service';
      } else {
        this.mode = 'managed';
        this.reason = '';
      }
      this.restartAttempts = 0;
      this.nextRestartAt = 0;
      await this._notifyHealthy();
      return this.state();
    }

    if (existingHealth.fingerprint) {
      this.mode = 'stopped';
      this.reason = 'service_unhealthy';
      this.lastError = existingHealth.error || 'neural-cortex is reachable but not healthy';
      return this.state();
    }
    if (existingHealth.reachable) {
      this.mode = 'stopped';
      this.reason = 'port_occupied_other';
      this.lastError = existingHealth.error || 'port is occupied by an unrelated service';
      return this.state();
    }

    const environment = await this._inspectEnvironment();
    if (!environment.ok) {
      this._markEnvUnavailable(environment);
      return this.state();
    }
    const result = await startCortex(this.context, environment.python, {
      ownerToken: this.ownerToken,
      timeoutMs: this.context.timeoutMs,
    });
    this.lastCheckAt = this.clock();
    if (result.ok && result.started) {
      this.mode = 'managed';
      this.ownedPid = Number(result.pid) || null;
      this.startedAt = this.clock();
      this.restarts = 0;
      this.restartAttempts = 0;
      this.nextRestartAt = 0;
      this.lastHealthAt = this.clock();
      this.lastError = '';
      this.reason = '';
      this._installExitHook();
      await this._notifyHealthy();
      return this.state();
    }
    if (result.ok && result.already_running) {
      this.mode = 'external';
      this.ownedPid = null;
      this.reason = 'reusing_existing_service';
      this.lastHealthAt = this.clock();
      this.lastError = '';
      await this._notifyHealthy();
      return this.state();
    }
    this.mode = 'stopped';
    this.reason = 'start_failed';
    this.lastError = result.error || 'neural-cortex start failed';
    return this.state();
  }

  ensureRunning() {
    if (this._startPromise) return this._startPromise;
    if (this._disposed) return Promise.resolve(this.state());
    const promise = this._ensureRunning().catch((error) => {
      this.mode = 'stopped';
      this.reason = 'start_failed';
      this.lastError = errorMessage(error);
      this.logger?.warn?.(`[bionic-memory] neural supervisor start failed: ${this.lastError}`);
      return this.state();
    }).finally(() => {
      if (this._startPromise === promise) this._startPromise = null;
    });
    this._startPromise = promise;
    return promise;
  }

  async heartbeat(nowInput = this.clock()) {
    const now = Number(nowInput) || this.clock();
    this.lastCheckAt = now;
    if (this._disposed) return this.state();
    if (this.mode === 'disabled' || this.mode === 'env_unavailable') return this.state();
    if (!this.autoStart && !this.autoKeepAlive) return this.state();
    if (this._startPromise) {
      await this._startPromise;
      if (this._disposed) return this.state();
    }
    if (this.mode !== 'managed') {
      if (this.mode === 'external' && this.autoKeepAlive) {
        const current = await probeHealth(this.context, 1200);
        if (current.healthy) {
          this.lastHealthAt = now;
          this.lastError = '';
        } else {
          this.lastError = current.error || 'external neural service is unavailable';
        }
      }
      return this.state();
    }
    if (!this.autoKeepAlive) return this.state();

    const health = await probeHealth(this.context, 1200);
    if (health.healthy) {
      this.lastHealthAt = now;
      this.lastError = '';
      this.restartAttempts = 0;
      this.nextRestartAt = 0;
      await this._notifyHealthy();
      return this.state();
    }
    if (this.restartAttempts >= this.maxRestartAttempts) {
      this.mode = 'stopped';
      this.reason = 'restart_attempts_exhausted';
      this.lastError = this.lastError || health.error || 'neural service exited';
      this.ownedPid = null;
      this._removeExitHook();
      return this.state();
    }
    if (this.nextRestartAt && now < this.nextRestartAt) return this.state();
    const environment = await this._inspectEnvironment();
    if (!environment.ok) {
      this._markEnvUnavailable(environment);
      return this.state();
    }
    this.restartAttempts += 1;
    const result = await startCortex(this.context, environment.python, {
      ownerToken: this.ownerToken,
      timeoutMs: this.context.timeoutMs,
    });
    if (result.ok && result.started) {
      this.mode = 'managed';
      this.restarts += 1;
      this.restartAttempts = 0;
      this.nextRestartAt = 0;
      this.ownedPid = Number(result.pid) || null;
      this.lastHealthAt = now;
      this.lastError = '';
      this.reason = '';
      this._installExitHook();
      await this._notifyHealthy();
      return this.state();
    }
    this.lastError = result.error || 'restart failed';
    if (this.restartAttempts >= this.maxRestartAttempts) {
      this.mode = 'stopped';
      this.reason = 'restart_attempts_exhausted';
      this.ownedPid = null;
      this._removeExitHook();
      this.logger?.warn?.(
        `[bionic-memory] neural cortex restart attempts exhausted; continuing in notes mode: ${this.lastError}`,
      );
    } else {
      const exponent = Math.max(0, this.restartAttempts - 1);
      this.nextRestartAt = now + this.backoffBaseMs * (2 ** exponent);
    }
    return this.state();
  }

  disposeSync() {
    if (this.mode !== 'managed' || !this.ownedPid) return;
    try {
      process.kill(this.ownedPid, 'SIGTERM');
    } catch {
      /* process already gone or inaccessible */
    }
  }

  async dispose() {
    this._disposed = true;
    this._removeExitHook();
    try {
      if (this._startPromise) await this._startPromise;
    } catch {
      /* start failure already recorded */
    }
    this._removeExitHook();
    if (this.mode === 'managed' && this.ownedPid) {
      try {
        await stopCortex(this.context, {
          expectedPid: this.ownedPid,
          expectedOwner: this.ownerToken,
          timeoutMs: STOP_TIMEOUT_MS,
        });
      } catch (error) {
        this.logger?.warn?.(`[bionic-memory] neural supervisor dispose failed: ${errorMessage(error)}`);
      }
    }
    this.ownedPid = null;
    if (this.mode === 'managed' || this.mode === 'external') {
      this.mode = 'stopped';
      this.reason = 'disposed';
    }
    return this.state();
  }
}

export default NeuralSupervisor;
