#!/usr/bin/env node
/**
 * Cross-platform operations helper for the optional neural-cortex sidecar.
 *
 * The shared implementation lives in lib/neural-supervisor.js so the CLI and
 * the Host use exactly the same probing, fingerprint, PID, start and stop
 * primitives. This file only owns CLI parsing and the strictly read-only
 * doctor inspection.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_START_TIMEOUT_MS,
  INTUITION_HIDDEN_DIM,
  WEIGHTS_STATE_EXPECTED,
  errorMessage,
  inspectPython,
  parsePortValue,
  pathsResult,
  probeHealth,
  probePort,
  pythonEnv,
  resolveContext,
  resolvePython,
  startCortex,
  statusCortex,
  stopCortex,
} from '../lib/neural-supervisor.js';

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

function portValue(value) {
  try {
    return parsePortValue(value);
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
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
      else if (name === '--port') options.port = portValue(value());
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


// ------------------------------------------------------------------- read-only doctor helpers
async function doctor(context, python) {
  const pythonInfo = await inspectPython(python);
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
    const python = await resolvePython({ python: options.python, env: process.env });
    result = await doctor(context, python);
  } else if (options.command === 'start') {
    const python = await resolvePython({ python: options.python, env: process.env });
    result = await startCortex(context, python);
  } else if (options.command === 'stop') {
    result = await stopCortex(context);
  } else {
    result = await statusCortex(context);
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
