/**
 * v2.0 release-gate acceptance for operations, held-sample commands, and the
 * localized/gated monitor client.
 *
 * Covers the real scripts/neural-cortex.mjs lifecycle, strict read-only doctor,
 * health fingerprint conflict handling, /evolve held commands and locale keys.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { openStore } from '../lib/store.js';
import { executeEvolveCommand } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'neural-cortex.mjs');
const CLIENT_FILE = path.join(ROOT, 'client.js');
const BASE = new Date(2026, 0, 3, 9, 0, 0).getTime();

let failures = 0;
function check(condition, message, extra) {
  if (condition) console.log(`ok - ${message}`);
  else {
    failures += 1;
    console.error(`FAIL - ${message}${extra === undefined ? '' : ` :: ${JSON.stringify(extra)}`}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runCortex(args, { timeout = 120_000 } = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  let json = null;
  try {
    json = JSON.parse(String(result.stdout || '').trim());
  } catch {
    try {
      const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      json = JSON.parse(lines[lines.length - 1]);
    } catch {
      json = null;
    }
  }
  return {
    status: result.status,
    signal: result.signal,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    json,
    error: result.error ? String(result.error.message || result.error) : '',
  };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function collectKeys(value, prefix = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  const keys = [];
  for (const [key, child] of Object.entries(value)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) keys.push(...collectKeys(child, next));
    else keys.push(next);
  }
  return keys.sort();
}

async function clientDictionaries() {
  let captured = null;
  globalThis.window = { __ModuleLoader__: { load(entry) { captured = entry; } } };
  await import(`${pathToFileURL(CLIENT_FILE).href}?ops-locale=${Date.now()}`);
  const fakeReact = {
    createElement: () => null,
    useState: (value) => [value, () => {}],
    useEffect() {},
    useCallback: (fn) => fn,
  };
  const dicts = {};
  const ctx = {
    effect(fn) {
      const result = fn();
      return typeof result === 'function' ? result : () => {};
    },
    locale: {
      register(_namespace, language, dictionary) {
        dicts[language] = dictionary;
        return () => {};
      },
      bind() {
        return (key) => key;
      },
      subscribe() {
        return () => {};
      },
    },
    slots: {
      inject(_name, callback) {
        return callback();
      },
      register() {
        return () => {};
      },
    },
  };
  captured.factory((id) => {
    if (id === 'react') return fakeReact;
    throw new Error(`unexpected client require: ${id}`);
  }).apply(ctx);
  return dicts;
}

function writePidFile(file, pid) {
  fs.writeFileSync(file, `${JSON.stringify({ pid })}\n`, 'utf8');
}

function insertHeldBuffers(store) {
  const training = store.insertNeuralTrainingSample({
    created_at: BASE,
    session_id: 'ops-session',
    recall_id: 'ops-recall-1',
    episode_id: 'ops-episode-1',
    features: Array.from({ length: 392 }, (_, index) => (index % 7) / 7),
    label: 1,
    weight: 1,
    source: 'ops-smoke',
  });
  const heldTraining = store.insertNeuralTrainingSample({
    created_at: BASE + 1,
    session_id: 'ops-session',
    recall_id: 'ops-recall-2',
    episode_id: 'ops-episode-2',
    features: Array.from({ length: 392 }, (_, index) => (index % 5) / 5),
    label: 0,
    weight: 0.5,
    source: 'ops-smoke',
  });
  const intuition = store.insertNeuralIntuitionSample({
    observation_key: 'ops-intuition-1',
    created_at: BASE,
    session_id: 'ops-session',
    observed_turn: 1,
    reaction_turn: 2,
    turn_features: Array.from({ length: 216 }, (_, index) => (index % 9) / 9),
    targets: { affect: { valence: 0.2 }, voice: {} },
    target_weights: { affect: { valence: 0.5 }, voice: {} },
    head_weights: { affect: 1, voice: 1, instinct: 1 },
    instinct_feedback: [],
    source: 'ops-smoke',
  });
  const heldIntuition = store.insertNeuralIntuitionSample({
    observation_key: 'ops-intuition-2',
    created_at: BASE + 1,
    session_id: 'ops-session',
    observed_turn: 2,
    reaction_turn: 3,
    turn_features: Array.from({ length: 216 }, (_, index) => (index % 11) / 11),
    targets: { affect: {}, voice: { directness: 0.4 } },
    target_weights: { voice: { directness: 0.5 } },
    head_weights: { affect: 1, voice: 1, instinct: 1 },
    instinct_feedback: [],
    source: 'ops-smoke',
  });
  const trainingRows = store.listNeuralTrainingSamples({ includeHeld: true, includeConsumed: true });
  const intuitionRows = store.listNeuralIntuitionSamples({ includeHeld: true, includeConsumed: true });
  store.markNeuralTrainingSamplesHeld(
    [trainingRows.find((row) => row.recall_id === 'ops-recall-2').id],
    'ops-smoke-held',
    BASE + 2,
  );
  store.markNeuralIntuitionSamplesHeld(
    [intuitionRows.find((row) => row.observation_key === 'ops-intuition-2').id],
    'ops-smoke-held',
    BASE + 2,
  );
  return { training, heldTraining, intuition, heldIntuition };
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-ops-'));
  const cortexDir = path.join(tempRoot, 'cortex');
  let engine = null;
  let store = null;
  let fakeChild = null;

  try {
    console.log('\n# strict read-only doctor on a nonexistent directory');
    const absentDir = path.join(tempRoot, 'must-not-be-created', 'cortex');
    const doctorAbsent = runCortex([
      'doctor', '--cortex-dir', absentDir, '--port', String(await freePort()),
    ]);
    check(doctorAbsent.status === 0 && doctorAbsent.json?.ok === true, 'doctor succeeds on a nonexistent cortex directory', doctorAbsent.stderr);
    check(doctorAbsent.json?.read_only === true, 'doctor marks its report read-only');
    check(
      !fs.existsSync(path.dirname(absentDir)) && !fs.existsSync(absentDir),
      'doctor does not create the cortex directory or its parent',
    );
    check(
      doctorAbsent.json?.storage?.status === 'empty',
      'doctor distinguishes a normal untrained/empty state from corruption',
      doctorAbsent.json?.storage,
    );
    check(
      doctorAbsent.json?.samples?.initialized === false
        && doctorAbsent.json?.samples?.recall?.pending === 0
        && doctorAbsent.json?.samples?.recall?.held === 0,
      'doctor reports uninitialized samples as 0 without creating SQLite',
    );
    check(
      doctorAbsent.json?.python?.available === true
        && doctorAbsent.json?.dependencies?.torch?.ok === true
        && doctorAbsent.json?.dependencies?.fastapi?.ok === true
        && doctorAbsent.json?.dependencies?.uvicorn?.ok === true,
      'doctor probes Python dependencies',
      doctorAbsent.json?.dependencies,
    );
    check(doctorAbsent.json?.port_check?.in_use === false, 'doctor reports a free selected port');

    console.log('\n# health fingerprint rejects an unrelated service and start is idempotent');
    const fakePort = await freePort();
    // A separate process is required because runCortex uses blocking spawnSync:
    // an in-process HTTP server could not answer while its event loop is blocked.
    const fakeCode = [
      "const http=require('node:http');",
      "const server=http.createServer((_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,hello:'not neural cortex'}));});",
      `server.listen(${fakePort},'127.0.0.1',()=>console.log('ready'));`,
      "process.on('SIGTERM',()=>server.close(()=>process.exit(0)));",
    ].join('\n');
    fakeChild = spawn(process.execPath, ['-e', fakeCode], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      let stdout = '';
      fakeChild.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('ready')) resolve();
      });
      fakeChild.once('error', reject);
      const timer = setTimeout(() => reject(new Error('fake unrelated HTTP server did not start')), 5000);
      timer.unref?.();
    });
    const statusFake = runCortex(['status', '--cortex-dir', cortexDir, '--port', String(fakePort)]);
    check(
      statusFake.json?.state === 'port_occupied_other' && statusFake.json?.online === false,
      'status does not mistake an unrelated HTTP service for neural-cortex',
      statusFake.json,
    );
    const startFake = runCortex(['start', '--cortex-dir', cortexDir, '--port', String(fakePort)]);
    check(startFake.status !== 0 && startFake.json?.ok === false, 'start refuses to treat an unrelated HTTP service as already running');
    check(!fs.existsSync(cortexDir), 'failed start against an unrelated port creates no PID, log, or directory');
    if (fakeChild) {
      await new Promise((resolve) => {
        fakeChild.once('exit', resolve);
        fakeChild.kill();
      });
      fakeChild = null;
    }

    const port = await freePort();
    const baseArgs = ['--cortex-dir', cortexDir, '--port', String(port)];
    const started = runCortex(['start', ...baseArgs, '--timeout', '60000']);
    check(started.status === 0 && started.json?.ok === true && started.json?.started === true, 'start launches the real sidecar and waits for healthy', started.stderr);
    const pid = started.json?.pid;
    check(Number.isInteger(pid) && processAlive(pid), 'start returns the live child PID');
    check(
      fs.existsSync(path.join(cortexDir, 'neural-cortex.pid'))
        && fs.existsSync(path.join(cortexDir, 'neural-cortex.log'))
        && started.json?.pid_path === path.join(cortexDir, 'neural-cortex.pid')
        && started.json?.log_path === path.join(cortexDir, 'neural-cortex.log'),
      'PID and log live only in the selected cortex directory',
    );
    check(
      !fs.existsSync(path.join(ROOT, 'neural-cortex.pid'))
        && !fs.existsSync(path.join(ROOT, 'neural-cortex.log'))
        && !fs.existsSync(path.join(ROOT, 'neural-cortex', 'neural-cortex.pid'))
        && !fs.existsSync(path.join(ROOT, 'neural-cortex', 'neural-cortex.log')),
      'the repository has no script-generated PID/log files',
    );
    check(started.json?.healthy === true && started.json?.recall_version === 0 && started.json?.intuition_version === 0, 'start health reports both model versions');

    const again = runCortex(['start', ...baseArgs, '--timeout', '30000']);
    check(again.status === 0 && again.json?.ok === true && again.json?.already_running === true && again.json?.pid === pid, 'second start is idempotent and returns the same PID');

    const running = runCortex(['status', ...baseArgs]);
    check(
      running.status === 0
        && running.json?.state === 'cold_start'
        && running.json?.healthy === true
        && running.json?.online === true
        && running.json?.pid === pid
        && running.json?.pid_alive === true,
      'status combines live PID and cold-start health',
      running.json,
    );
    check(
      running.json?.recall_version === 0
        && running.json?.intuition_version === 0
        && running.json?.branch_count === 0
        && running.json?.log_path === path.join(cortexDir, 'neural-cortex.log'),
      'status exposes recall/intuition versions, branch count, and log path',
    );
    const doctorRunning = runCortex(['doctor', ...baseArgs]);
    check(
      doctorRunning.json?.ok === true
        && doctorRunning.json?.service_state === 'cold_start'
        && doctorRunning.json?.storage?.status === 'empty',
      'doctor sees a healthy empty-state service without writing it',
      doctorRunning.json?.issues,
    );

    const stopped = runCortex(['stop', ...baseArgs]);
    check(stopped.status === 0 && stopped.json?.ok === true && stopped.json?.stopped === true, 'stop terminates the PID from the cortex directory');
    await sleep(250);
    check(!processAlive(pid), 'child process is gone after stop');
    check(!fs.existsSync(path.join(cortexDir, 'neural-cortex.pid')), 'stop removes the PID file');
    const offline = runCortex(['status', ...baseArgs]);
    check(
      offline.json?.running === false && offline.json?.online === false && offline.json?.state === 'offline',
      'status is offline after stop',
      offline.json,
    );
    const stoppedAgain = runCortex(['stop', ...baseArgs]);
    check(stoppedAgain.status === 0 && stoppedAgain.json?.ok === true && stoppedAgain.json?.already_stopped === true, 'second stop is idempotent');
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
    if (Number.isInteger(dead.pid)) {
      writePidFile(path.join(cortexDir, 'neural-cortex.pid'), dead.pid);
      const stale = runCortex(['stop', ...baseArgs]);
      check(
        stale.status === 0 && stale.json?.ok === true && stale.json?.already_stopped === true && stale.json?.stale_pid_cleaned === true,
        'stop cleans a stale PID file without error',
      );
      check(!fs.existsSync(path.join(cortexDir, 'neural-cortex.pid')), 'stale PID file is removed');
    }

    console.log('\n# doctor sample buffers are read-only and counted');
    store = await openStore({
      dir: cortexDir,
      dbFile: 'memory_cortex.sqlite',
      jsonFile: 'memory_cortex.json',
    });
    insertHeldBuffers(store);
    const dbFile = path.join(cortexDir, 'memory_cortex.sqlite');
    const beforeDoctorFiles = fs.readdirSync(cortexDir).sort();
    const beforeDoctorMain = fs.readFileSync(dbFile);
    const doctorCounts = runCortex(['doctor', ...baseArgs]);
    const afterDoctorFiles = fs.readdirSync(cortexDir).sort();
    check(
      doctorCounts.json?.samples?.backend === 'sqlite'
        && doctorCounts.json?.samples?.read_only === true
        && doctorCounts.json?.samples?.recall?.pending === 1
        && doctorCounts.json?.samples?.recall?.held === 1
        && doctorCounts.json?.samples?.intuition?.pending === 1
        && doctorCounts.json?.samples?.intuition?.held === 1,
      'doctor reports SQLite pending/held counts read-only',
      doctorCounts.json?.samples,
    );
    check(
      JSON.stringify(afterDoctorFiles) === JSON.stringify(beforeDoctorFiles)
        && Buffer.compare(fs.readFileSync(dbFile), beforeDoctorMain) === 0,
      'doctor does not create files or alter the existing SQLite database',
    );

    console.log('\n# /evolve status and clear-held release/delete');
    engine = new BionicMemoryEngine({
      store,
      config: normalizeConfig({
        llmEnabled: false,
        metaEvolutionEnabled: true,
        contextMetabolismEnabled: false,
        heartbeatEnabled: false,
        neuralCortex: { enabled: false },
      }),
      clock: () => BASE,
      dataDir: tempRoot,
      packageDir: ROOT,
      llm: null,
    });
    engine.init();
    const meta = engine.metaEvolver;
    const status = await executeEvolveCommand(meta, 'status');
    check(
      status.kind === 'success'
        && status.text.includes('隔离神经样本：召回 1 条 · 直觉 1 条')
        && status.text.includes('/evolve clear-held'),
      '/evolve status shows held recall/intuition counts and the clear-held hint',
      status.text,
    );
    const state = engine.state();
    check(
      state.neural_cortex?.held_recall_samples === 1
        && state.neural_cortex?.held_intuition_samples === 1,
      'state exposes held counts for the monitor hints',
      state.neural_cortex,
    );
    const release = await executeEvolveCommand(meta, 'clear-held --release');
    check(release.kind === 'success' && release.text.includes('已释放隔离神经样本：召回 1 条 · 直觉 1 条'), 'clear-held --release reports released counts', release.text);
    check(
      store.countHeldNeuralSamples() === 0
        && store.countHeldIntuitionSamples() === 0
        && store.countNeuralTrainingSamples() === 2
        && store.countNeuralIntuitionSamples() === 2,
      'released samples return to both pending training queues',
    );
    const releasedRows = [
      ...store.listNeuralTrainingSamples({ includeHeld: true }),
      ...store.listNeuralIntuitionSamples({ includeHeld: true }),
    ];
    check(releasedRows.every((row) => row.held_at === 0 && row.held_reason === '' && row.consumed_at === 0), 'released rows clear held metadata without consuming samples');

    const heldAgain = store.listNeuralTrainingSamples({ includeHeld: true }).slice(0, 1);
    const heldIntuitionAgain = store.listNeuralIntuitionSamples({ includeHeld: true }).slice(0, 1);
    store.markNeuralTrainingSamplesHeld(heldAgain.map((row) => row.id), 'ops-smoke-again', BASE + 3);
    store.markNeuralIntuitionSamplesHeld(heldIntuitionAgain.map((row) => row.id), 'ops-smoke-again', BASE + 3);
    const scopedDelete = await executeEvolveCommand(meta, 'clear-held intuition');
    check(
      scopedDelete.kind === 'success'
        && scopedDelete.text.includes('已删除隔离神经样本：召回 0 条 · 直觉 1 条')
        && store.countHeldIntuitionSamples() === 0
        && store.countHeldNeuralSamples() === 1,
      'scoped clear-held deletes only the requested module',
      scopedDelete.text,
    );
    const deleteAll = await executeEvolveCommand(meta, 'clear-held');
    check(deleteAll.kind === 'success' && deleteAll.text.includes('召回 1 条 · 直觉 0 条'), 'default clear-held deletes without --release', deleteAll.text);
    check(
      store.countHeldNeuralSamples() === 0
        && store.countHeldIntuitionSamples() === 0
        && store.countNeuralTrainingSamples() === 1
        && store.countNeuralIntuitionSamples() === 1,
      'deleting held rows reduces totals without touching pending rows',
    );
    const badScope = await executeEvolveCommand(meta, 'clear-held bogus');
    check(badScope.kind === 'error' && badScope.text.includes('/evolve clear-held'), 'clear-held rejects an unknown scope with usage');
    const afterStatus = await executeEvolveCommand(meta, 'status');
    check(afterStatus.text.includes('隔离神经样本：召回 0 条 · 直觉 0 条'), '/evolve status returns to zero held counts');

    console.log('\n# client syntax, locale parity and static composition checks');
    const syntax = spawnSync(process.execPath, ['--check', CLIENT_FILE], { encoding: 'utf8', windowsHide: true });
    check(syntax.status === 0, 'client.js passes node --check', syntax.stderr);
    const dicts = await clientDictionaries();
    const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'zh.json'), 'utf8'));
    const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'en.json'), 'utf8'));
    check(JSON.stringify(collectKeys(zh)) === JSON.stringify(collectKeys(en)), 'locale zh/en top-level key sets are identical');
    check(
      JSON.stringify(Object.keys(zh).filter((key) => key !== 'meta').sort()) === JSON.stringify(Object.keys(dicts.zh).sort())
        && JSON.stringify(Object.keys(en).filter((key) => key !== 'meta').sort()) === JSON.stringify(Object.keys(dicts.en).sort()),
      'locale JSON files and the client zh/en dictionaries share the same key set',
    );
    const requiredKeys = [
      'neuralCortex', 'neuralOnline', 'neuralColdStart', 'neuralNotesMode', 'neuralColdHint', 'neuralNotesHint',
      'neuralMoodBase', 'neuralMoodEffective', 'neuralLatentActivity', 'neuralPendingSamples', 'neuralTendencies',
      'neuralRemTitle', 'neuralRemRaw', 'neuralRemLatent', 'neuralRemBranch', 'neuralNremStatus',
      'neuralStatusTrained', 'neuralStatusRolledBack', 'neuralStatusSkipped',
      'neuralMoeOverview', 'neuralTrunkOnly', 'neuralGateMean', 'neuralSilentDays', 'neuralHeldHint', 'neuralProposalHint',
      'cmdEvolveClearHeldDeleted', 'cmdEvolveClearHeldReleased', 'cmdEvolveClearHeldUsage',
      'cmdInitNeuralOnline', 'cmdInitNeuralCold', 'cmdInitNeuralNotes',
      'cmdMemoryRecallNeural', 'cmdMemoryRecallCold', 'cmdMemoryRecallDegraded',
    ];
    check(
      requiredKeys.every((key) => key in zh && key in en && key in dicts.zh && key in dicts.en),
      'new monitor and command locale keys exist in both languages',
    );
    const clientText = fs.readFileSync(CLIENT_FILE, 'utf8');
    check(!clientText.includes('dangerouslySetInnerHTML'), 'dynamic monitor content continues to use React text nodes (no HTML injection sink)');
    check(
      clientText.includes('useBionicSessionGate') && clientText.includes('if (!active) return null;'),
      'monitor is gated to the active Bionic Memory Mode session before rendering',
    );
    const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
    check(
      patch.includes("name: '@local/dsh-bionic-memory'")
        && patch.includes('id: preset-bionic-memory')
        && patch.includes("name: '@deepseek-ai/dsh-agent-preset'")
        && patch.includes('id: bionic-memory'),
      'cordis.patch.yml still contains the host plugin row and bionic preset row',
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    check(
      pkg.version === '2.0.1'
        && pkg.scripts?.['cortex:start'] === 'node scripts/neural-cortex.mjs start'
        && pkg.scripts?.['cortex:stop'] === 'node scripts/neural-cortex.mjs stop'
        && pkg.scripts?.['cortex:status'] === 'node scripts/neural-cortex.mjs status'
        && pkg.scripts?.['cortex:doctor'] === 'node scripts/neural-cortex.mjs doctor',
      'package version and cortex npm scripts are wired',
    );
    check(
      Array.isArray(pkg.files)
        && pkg.files.includes('scripts')
        && pkg.files.includes('CHANGELOG.md')
        && pkg.files.includes('neural-cortex/*.py')
        && pkg.files.includes('neural-cortex/requirements.txt')
        && pkg.files.includes('neural-cortex/tests/*.py')
        && !pkg.files.some((entry) => entry.includes('.venv') || entry.includes('__pycache__') || entry === 'neural-cortex'),
      'package files include neural-cortex sources without .venv/__pycache__ and include scripts/changelog',
      pkg.files,
    );
    check(
      fs.existsSync(path.join(ROOT, 'samples', 'bionic-soul', 'soul', 'dreams', '2026-01-01_#02.sample.md'))
        && fs.readFileSync(path.join(ROOT, 'samples', 'bionic-soul', 'soul', 'dreams', '2026-01-01_#02.sample.md'), 'utf8').includes('neural_rem:'),
      'fictional v2 Neural REM sample exists with front matter metadata',
    );
  } finally {
    if (fakeChild) {
      await new Promise((resolve) => {
        fakeChild.once('exit', resolve);
        fakeChild.kill();
      });
      fakeChild = null;
    }
    try {
      engine?.close();
    } catch {
      /* ignore */
    }
    try {
      store?.close?.();
    } catch {
      /* ignore */
    }
    const port = (() => {
      try {
        const raw = fs.readFileSync(path.join(cortexDir, 'neural-cortex.pid'), 'utf8');
        const record = JSON.parse(raw);
        return record.port;
      } catch {
        return null;
      }
    })();
    runCortex(['stop', '--cortex-dir', cortexDir, ...(port ? ['--port', String(port)] : [])], { timeout: 30000 });
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch (cleanupError) {
      console.error('NEURAL OPS SMOKE cleanup warning:', cleanupError?.message || cleanupError);
    }
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('NEURAL OPS SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
