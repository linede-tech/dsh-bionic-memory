#!/usr/bin/env node
/**
 * Cross-platform operations helper for the optional neural-cortex sidecar.
 *
 * This is deliberately dependency-free: Node built-ins only. PID/log files and
 * every learned artifact live in the selected cortex directory, never here.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NEURAL_DIR = path.join(ROOT, 'neural-cortex');
const SERVER_FILE = path.join(NEURAL_DIR, 'server.py');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 18765;
const DEFAULT_START_TIMEOUT_MS = 45_000;
const STOP_TIMEOUT_MS = 12_000;
const WEIGHTS_STATE_EXPECTED = 392;
const INTUITION_FEATURE_DIM = 216;
const INTUITION_HIDDEN_DIM = 64;
const COMMANDS = new Set(['start', 'stop', 'status', 'doctor']);
const USAGE = `Usage: node scripts/neural-cortex.mjs <start|stop|status|doctor> [options]

Options:
  --cortex-dir <dir>   Runtime cortex directory (default: BIONIC_CORTEX_DIR or ~/.dsh/bionic-soul/cortex)
  --host <ip>          Bind host (default: 127.0.0.1)
  --port <port>        Port (default: BIONIC_CORTEX_PORT, dataDir/config.json endpoint, or 18765)
  --python <path>      Python executable (default: BIONIC_PYTHON, local .venv, then system Python)
  --timeout <ms>       Start readiness timeout
  --json               Print one machine-readable JSON result
`;

class UsageError extends Error {}

function expandHome(value) {
  const text = String(value || '');
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

function parsePortValue(value, label = 'port') {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new UsageError(`${label} must be an integer within 1..65535`);
  }
  return number;
}

function parseArgs(argv) {
  const options = {
    command: '',
    cortexDir: '',
    host: DEFAULT_HOST,
    port: null,
    python: '',
    timeoutMs: DEFAULT_START_TIMEOUT_MS,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index] || '');
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (token === '--json') {
      options.json = true;
      continue;
    }
    if (token.startsWith('--')) {
      const [name, inline] = token.split(/=(.*)/s, 2);
      const value = () => {
        if (inline !== undefined) return inline;
        if (index + 1 >= argv.length || String(argv[index + 1]).startsWith('--')) {
          throw new UsageError(`${name} needs a value`);
        }
        index += 1;
        return String(argv[index]);
      };
      if (name === '--cortex-dir') options.cortexDir = value();
      else if (name === '--host') options.host = value();
      else if (name === '--port') options.port = parsePortValue(value());
      else if (name === '--python') options.python = value();
      else if (name === '--timeout') {
        const timeout = Number(value());
        if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 300_000) {
          throw new UsageError('--timeout must be within 1000..300000 ms');
        }
        options.timeoutMs = Math.round(timeout);
      } else {
        throw new UsageError(`unknown option: ${name}`);
      }
      continue;
    }
    if (options.command) throw new UsageError(`unexpected argument: ${token}`);
    options.command = token.toLowerCase();
  }
  if (options.help) return options;
  if (!COMMANDS.has(options.command)) throw new UsageError(`unknown command: ${options.command || '(none)'}`);
  if (!options.host || /[\\/\s]/.test(options.host)) throw new UsageError('invalid --host');
  return options;
}

function resolveContext(options) {
  const rawDir =
    options.cortexDir
    || process.env.BIONIC_CORTEX_DIR
    || path.join(os.homedir(), '.dsh', 'bionic-soul', 'cortex');
  const cortexDir = path.resolve(expandHome(rawDir));
  let port = options.port;
  if (port === null && process.env.BIONIC_CORTEX_PORT) {
    const parsed = Number(process.env.BIONIC_CORTEX_PORT);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) port = parsed;
  }
  let portSource = port === null ? '' : (options.port !== null ? 'cli' : 'env');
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
  const host = String(options.host || DEFAULT_HOST);
  return {
    cortexDir,
    dataDir: path.dirname(cortexDir),
    host,
    port,
    portSource,
    python: options.python,
    timeoutMs: options.timeoutMs,
    json: options.json,
    command: options.command,
    pidFile: path.join(cortexDir, 'neural-cortex.pid'),
    logFile: path.join(cortexDir, 'neural-cortex.log'),
    endpoint: endpointFor(host, port),
  };
}

function readConfigPort(cortexDir) {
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

function endpointFor(host, port) {
  let probeHost = host;
  if (host === '0.0.0.0') probeHost = '127.0.0.1';
  else if (host === '::' || host === '[::]') probeHost = '::1';
  const bracketed =
    probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
  return `http://${bracketed}:${port}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  return String(error?.message || error || 'unknown error');
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function parsePidRecord(text) {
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

function readPidState(pidFile) {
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

function removeFileIfExists(file) {
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* best effort */
  }
}

function writePidFile(pidFile, record) {
  const temporary = `${pidFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, pidFile);
}

function tailFile(file, lines = 15) {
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

// ---------------------------------------------------------------- Python discovery

function localVenvPython() {
  return process.platform === 'win32'
    ? path.join(NEURAL_DIR, '.venv', 'Scripts', 'python.exe')
    : path.join(NEURAL_DIR, '.venv', 'bin', 'python');
}

function commandSucceeds(command, args) {
  try {
    const result = spawnSync(command, [...args, '--version'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (result.error || result.status !== 0) return { ok: false, error: errorMessage(result.error || result.stderr) };
    return { ok: true, output: String(result.stdout || result.stderr || '').trim() };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function resolvePython(options) {
  const explicit = options.python || process.env.BIONIC_PYTHON || '';
  if (explicit) {
    const command = expandHome(explicit);
    const probe = commandSucceeds(command, []);
    return {
      available: probe.ok,
      command,
      args: [],
      source: options.python ? '--python' : 'BIONIC_PYTHON',
      version: probe.output || '',
      error: probe.ok ? '' : probe.error,
    };
  }
  const candidates = [];
  const venv = localVenvPython();
  if (fs.existsSync(venv)) candidates.push({ command: venv, args: [], source: 'local .venv' });
  if (process.platform === 'win32') {
    candidates.push({ command: 'python3', args: [], source: 'system python3' });
    candidates.push({ command: 'python', args: [], source: 'system python' });
    candidates.push({ command: 'py', args: ['-3'], source: 'py -3' });
  } else {
    candidates.push({ command: 'python3', args: [], source: 'system python3' });
    candidates.push({ command: 'python', args: [], source: 'system python' });
  }
  let lastError = '';
  for (const candidate of candidates) {
    const probe = commandSucceeds(candidate.command, candidate.args);
    if (probe.ok) return { available: true, ...candidate, version: probe.output, error: '' };
    lastError = `${candidate.command}: ${probe.error}`;
  }
  return {
    available: false,
    command: '',
    args: [],
    source: '',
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

function inspectPython(python) {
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
  const result = spawnSync(python.command, [...python.args, '-B', '-c', PYTHON_PROBE], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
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

// ---------------------------------------------------------------------- health

function hasNeuralCortexShape(data) {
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

function summarizeHealth(data) {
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

async function probeHealth(context, timeoutMs = 1500) {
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

function probePort(host, port) {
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

function pythonEnv() {
  return { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' };
}

async function waitForHealthy(context, timeoutMs, child = null) {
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

// ------------------------------------------------------------------- read-only

function readJsonForDoctor(file) {
  try {
    if (!fs.existsSync(file)) return { exists: false, value: null, error: '' };
    return { exists: true, value: JSON.parse(fs.readFileSync(file, 'utf8')), error: '' };
  } catch (error) {
    return { exists: true, value: null, error: errorMessage(error) };
  }
}

function jsonLinesForDoctor(file) {
  if (!fs.existsSync(file)) return { exists: false, lines: 0, error: '' };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    let invalid = 0;
    for (const line of lines) {
      try {
        JSON.parse(line);
      } catch {
        invalid += 1;
      }
    }
    return { exists: true, lines: lines.length, invalid, error: invalid ? `${invalid} invalid replay line(s)` : '' };
  } catch (error) {
    return { exists: true, lines: 0, invalid: 0, error: errorMessage(error) };
  }
}

const PYTORCH_PROBE = [
  'import sys,json,torch',
  'out={}',
  'for p in sys.argv[1:]:',
  '    try:',
  '        x=torch.load(p,map_location="cpu",weights_only=True)',
  '        out[p]={"ok": isinstance(x,dict), "version": x.get("intuition_version", x.get("weights_version", x.get("version"))) if isinstance(x,dict) else None, "has_state_dict": isinstance(x.get("state_dict"),dict) if isinstance(x,dict) else False, "error": ""}',
  '    except Exception as exc:',
  '        out[p]={"ok": False, "version": None, "has_state_dict": False, "error": str(exc)[:200]}',
  'print(json.dumps(out))',
].join('\n');

function inspectPtFiles(python, files) {
  if (!files.length) return {};
  if (!python?.available) return {};
  const result = spawnSync(python.command, [...python.args, '-B', '-c', PYTORCH_PROBE, ...files], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: pythonEnv(),
  });
  try {
    const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  } catch {
    return {};
  }
}

function inspectOneCortex(kind, cortexDir, python) {
  const isIntuition = kind === 'intuition';
  const weights = path.join(cortexDir, isIntuition ? 'intuition_weights.pt' : 'neural_weights.pt');
  const stateFile = path.join(cortexDir, isIntuition ? 'intuition_state.json' : 'neural_state.json');
  const replay = path.join(cortexDir, isIntuition ? 'intuition_replay.jsonl' : 'neural_replay.jsonl');
  const snapshotsDir = path.join(cortexDir, isIntuition ? 'intuition_snapshots' : 'neural_snapshots');
  const weightsExists = fs.existsSync(weights);
  const stateInfo = readJsonForDoctor(stateFile);
  const replayInfo = jsonLinesForDoctor(replay);
  const issues = [];
  let snapshots = [];
  try {
    if (fs.existsSync(snapshotsDir)) {
      snapshots = fs.readdirSync(snapshotsDir).filter((name) => name.endsWith('.pt'));
    }
  } catch {
    issues.push('snapshot directory is unreadable');
  }
  const state = stateInfo.value && typeof stateInfo.value === 'object' ? stateInfo.value : null;
  if (stateInfo.exists && (!state || !Number.isInteger(state.weights_version) || state.weights_version < 0)) {
    issues.push('state file is not valid JSON metadata');
  }
  if (!weightsExists && state?.weights_version > 0) issues.push(`state says v${state.weights_version} but weight file is missing`);
  if (weightsExists && !stateInfo.exists) issues.push('weight file exists but state file is missing');
  if (isIntuition && stateInfo.exists && state) {
    if (!Array.isArray(state.latent) || state.latent.length !== INTUITION_HIDDEN_DIM || state.latent.some((value) => !Number.isFinite(Number(value)))) {
      issues.push('intuition latent must be 64 finite numbers');
    }
  }
  if (replayInfo.error) issues.push(`replay: ${replayInfo.error}`);
  const checkpointFiles = [weightsExists ? weights : null, ...snapshots.map((name) => path.join(snapshotsDir, name))].filter(Boolean);
  const checkpointInfo = inspectPtFiles(python, checkpointFiles);
  let weightsVersion = null;
  if (weightsExists) {
    const info = checkpointInfo[weights];
    if (info) {
      if (!info.ok || !info.has_state_dict) issues.push('weight checkpoint is unreadable or incomplete');
      if (Number.isInteger(info.version)) weightsVersion = info.version;
      if (Number.isInteger(state?.weights_version) && Number.isInteger(info.version) && info.version !== state.weights_version) {
        issues.push('weight checkpoint version does not match state file');
      }
    } else if (python?.available) {
      issues.push('weight checkpoint could not be validated');
    }
  }
  let status = 'empty';
  if (weightsExists || stateInfo.exists || replayInfo.exists || snapshots.length) {
    status = issues.length ? 'corrupt' : 'ok';
    if (!issues.length && !weightsExists && (state?.weights_version ?? 0) === 0) status = 'untrained';
  }
  return {
    status,
    ok: !issues.length,
    weights_exists: weightsExists,
    state_exists: stateInfo.exists,
    weights_version: weightsVersion ?? (Number.isInteger(state?.weights_version) ? state.weights_version : null),
    state_version: Number.isInteger(state?.weights_version) ? state.weights_version : null,
    replay_exists: replayInfo.exists,
    replay_lines: replayInfo.lines || 0,
    snapshots,
    issues,
  };
}

function inspectStorageReadOnly(cortexDir, python) {
  const recall = inspectOneCortex('recall', cortexDir, python);
  const intuition = inspectOneCortex('intuition', cortexDir, python);
  const issues = [
    ...recall.issues.map((item) => `recall: ${item}`),
    ...intuition.issues.map((item) => `intuition: ${item}`),
  ];
  let status = 'ok';
  if (issues.length) status = 'corrupt';
  else if (recall.status === 'empty' && intuition.status === 'empty') status = 'empty';
  return {
    status,
    ok: issues.length === 0,
    read_only: true,
    issues,
    recall,
    intuition,
  };
}

function countsFromBuffers(buffers) {
  const recall = Array.isArray(buffers.neural_training_buffer) ? buffers.neural_training_buffer : [];
  const intuition = Array.isArray(buffers.neural_intuition_buffer) ? buffers.neural_intuition_buffer : [];
  const summarize = (rows) => ({
    pending: rows.filter((row) => !row.consumed_at && !row.held_at).length,
    held: rows.filter((row) => Number(row.held_at) > 0).length,
    total: rows.length,
  });
  return { recall: summarize(recall), intuition: summarize(intuition) };
}

async function inspectSamplesReadOnly(cortexDir, dbFile = 'memory_cortex.sqlite', jsonFile = 'memory_cortex.json') {
  const sqlitePath = path.join(cortexDir, dbFile);
  const jsonPath = path.join(cortexDir, jsonFile);
  const empty = { pending: 0, held: 0, total: 0 };
  if (fs.existsSync(sqlitePath)) {
    let db = null;
    try {
      const sqlite = await import('node:sqlite');
      db = new sqlite.DatabaseSync(sqlitePath, { readOnly: true });
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('neural_training_buffer','neural_intuition_buffer')")
          .all()
          .map((row) => row.name),
      );
      const counts = {
        recall: { ...empty },
        intuition: { ...empty },
      };
      for (const [key, table] of [
        ['recall', 'neural_training_buffer'],
        ['intuition', 'neural_intuition_buffer'],
      ]) {
        if (!tables.has(table)) {
          counts[key] = { ...empty, table_ready: false };
          continue;
        }
        const pending = db
          .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE consumed_at = 0 AND held_at = 0`)
          .get();
        const held = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE held_at > 0`).get();
        const total = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
        counts[key] = {
          pending: Number(pending?.c) || 0,
          held: Number(held?.c) || 0,
          total: Number(total?.c) || 0,
          table_ready: true,
        };
      }
      return { backend: 'sqlite', read_only: true, initialized: true, sqlite_path: sqlitePath, ...counts };
    } catch (error) {
      return {
        backend: 'sqlite',
        read_only: true,
        initialized: true,
        sqlite_path: sqlitePath,
        recall: empty,
        intuition: empty,
        error: errorMessage(error),
      };
    } finally {
      try {
        db?.close?.();
      } catch {
        /* ignore */
      }
    }
  }
  if (fs.existsSync(jsonPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      return {
        backend: 'json',
        read_only: true,
        initialized: true,
        json_path: jsonPath,
        ...countsFromBuffers(data || {}),
      };
    } catch (error) {
      return {
        backend: 'json',
        read_only: true,
        initialized: true,
        json_path: jsonPath,
        recall: empty,
        intuition: empty,
        error: errorMessage(error),
      };
    }
  }
  return {
    backend: 'none',
    read_only: true,
    initialized: false,
    note: '数据库尚未初始化；报告 0 条，未创建任何文件或表',
    recall: { ...empty, table_ready: false },
    intuition: { ...empty, table_ready: false },
  };
}

// ------------------------------------------------------------------- commands

async function start(context, python) {
  if (!python.available) {
    return { ok: false, command: 'start', error: python.error || 'no Python interpreter found', python };
  }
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
        ...python.args,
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
        cwd: ROOT,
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
    writePidFile(context.pidFile, {
      pid: child.pid,
      host: context.host,
      port: context.port,
      cortex_dir: context.cortexDir,
      started_at: Date.now(),
      log_file: context.logFile,
    });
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

async function stop(context) {
  const pidState = readPidState(context.pidFile);
  if (!pidState.exists) {
    return { ok: true, command: 'stop', stopped: false, already_stopped: true, pid: null, ...pathsResult(context) };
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
  const deadline = Date.now() + STOP_TIMEOUT_MS;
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
  removeFileIfExists(context.pidFile);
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

function pathsResult(context) {
  return {
    cortex_dir: context.cortexDir,
    pid_path: context.pidFile,
    log_path: context.logFile,
    endpoint: context.endpoint,
    host: context.host,
    port: context.port,
  };
}

async function status(context) {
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

async function doctor(context, python) {
  const pythonInfo = inspectPython(python);
  const deps = pythonInfo.dependencies || {};
  const health = await probeHealth(context, 1500);
  const port = await probePort(context.host, context.port);
  const storage = inspectStorageReadOnly(context.cortexDir, python);
  const samples = await inspectSamplesReadOnly(context.cortexDir);
  const issues = [];
  if (!pythonInfo.available) issues.push('python: no usable interpreter found');
  else if (!pythonInfo.version_ok) issues.push(`python: version ${pythonInfo.version} is older than 3.10`);
  for (const [name, info] of Object.entries(deps)) {
    if (!info?.ok) issues.push(`dependency ${name} unavailable${info?.error ? `: ${info.error}` : ''}`);
  }
  if (storage.status === 'corrupt') issues.push(...storage.issues);
  if (health.reachable && !health.fingerprint) issues.push('port answered but is not neural-cortex (fingerprint mismatch)');
  else if (health.fingerprint && !health.healthy) issues.push('neural-cortex is running but health is not ok');
  if (!health.reachable && port.in_use) issues.push(`port ${context.port} is occupied by another service`);
  if (samples.error) issues.push(`sample buffer: ${samples.error}`);
  let serviceState = 'offline';
  if (health.healthy) {
    serviceState =
      health.recall_cold_start === true || health.intuition_cold_start === true
        ? 'cold_start'
        : 'online';
  } else if (health.fingerprint) serviceState = 'degraded';
  else if (health.reachable) serviceState = 'port_occupied_other';
  return {
    ok: issues.length === 0,
    command: 'doctor',
    read_only: true,
    service_state: serviceState,
    health,
    port_check: { ...port, reachable: health.reachable },
    python: {
      available: pythonInfo.available,
      version: pythonInfo.version,
      executable: pythonInfo.executable || python.command || '',
      source: python.source || '',
      version_ok: pythonInfo.version_ok === true,
    },
    dependencies: deps,
    storage,
    samples,
    issues,
    ...pathsResult(context),
  };
}

function humanText(result) {
  if (result.command === 'status') {
    const labels = {
      offline: 'offline',
      online: 'online',
      cold_start: 'cold start',
      degraded: 'degraded',
      port_occupied_other: 'port occupied by another service',
    };
    return [
      `neural-cortex: ${labels[result.state] || result.state}`,
      `pid=${result.pid ?? '-'} alive=${Boolean(result.pid_alive)}`,
      `recall v${result.recall_version ?? '-'} / intuition v${result.intuition_version ?? '-'}  branches=${result.branch_count ?? '-'}`,
      `log: ${result.log_path}`,
    ].join('\n');
  }
  if (result.command === 'doctor') {
    const lines = [
      `doctor: ${result.ok ? 'OK' : 'issues found'}`,
      `python: ${result.python.available ? result.python.version : 'unavailable'} (${result.python.executable || 'n/a'})`,
      `dependencies: ${Object.entries(result.dependencies).map(([name, info]) => `${name}=${info.ok ? info.version || 'ok' : 'missing'}`).join(' ')}`,
      `service: ${result.service_state}; port ${result.port_check.in_use ? 'in use' : 'free'}`,
      `storage: ${result.storage.status}${result.storage.issues.length ? ` (${result.storage.issues.join('; ')})` : ''}`,
      `samples(${result.samples.backend}${result.samples.initialized ? '' : ', uninitialized'}): recall pending=${result.samples.recall.pending} held=${result.samples.recall.held}; intuition pending=${result.samples.intuition.pending} held=${result.samples.intuition.held}`,
      `logs: ${result.log_path}`,
    ];
    for (const issue of result.issues || []) lines.push(`issue: ${issue}`);
    return lines.join('\n');
  }
  if (!result.ok) return `neural-cortex ${result.command || ''} failed: ${result.error}`;
  if (result.command === 'start') {
    return `neural-cortex ${result.started ? 'started' : 'already running'} (pid=${result.pid ?? '-'}) at ${result.endpoint}; recall v${result.recall_version ?? '-'} / intuition v${result.intuition_version ?? '-'}; log: ${result.log_path}`;
  }
  return `neural-cortex stop: ${result.stopped ? `stopped pid ${result.pid}` : 'already stopped'}`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const context = resolveContext(options);
  let result;
  if (options.command === 'doctor') {
    const python = resolvePython(options);
    result = await doctor(context, python);
  } else {
    const python = resolvePython(options);
    if (options.command === 'start') result = await start(context, python);
    else if (options.command === 'stop') result = await stop(context);
    else result = await status(context);
  }
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(humanText(result));
  if (options.command === 'start' && !result.ok) process.exitCode = 1;
  else if (options.command === 'stop' && !result.ok) process.exitCode = 1;
  else if (options.command === 'doctor' && !result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`neural-cortex command failed: ${error?.stack || error}`);
  process.exitCode = 1;
});
