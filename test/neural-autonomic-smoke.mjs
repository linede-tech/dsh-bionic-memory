/**
 * v2.0.1 autonomic neural cortex acceptance.
 *
 * Covers single-flight Host supervision, owner-token disposal, external reuse,
 * one-shot environment fallback, heartbeat restarts/backoff, quiet micro naps
 * with the existing quality gate, old Tier 0 boundary injection, and the
 * de-engineering of bionic_memory(action="status").
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { AUTONOMIC_BOUNDARY_TEXT, BionicMemoryEngine } from '../lib/engine.js';
import { openStore } from '../lib/store.js';
import { ensureSoul, readTier0, soulPaths } from '../lib/soul-storage.js';
import {
  NeuralSupervisor,
  isProcessAlive,
  probeHealth,
  readPidState,
  resolveContext,
  resolvePython,
  startCortex,
  stopCortex,
} from '../lib/neural-supervisor.js';
import * as hostPlugin from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PYTHON = `${path.join(ROOT, 'neural-cortex', '.venv', 'Scripts', 'python.exe')}`;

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

async function waitFor(predicate, timeoutMs = 20_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true;
    } catch {
      /* keep polling */
    }
    await sleep(intervalMs);
  }
  return false;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function makeLogger() {
  const lines = { info: [], warn: [], error: [], debug: [] };
  const push = (level) => (...args) => lines[level].push(args.map(String).join(' '));
  return {
    lines,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
  };
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function supervisorConfig(extra = {}) {
  const full = normalizeConfig({
    heartbeatTickMs: 30_000,
    neuralCortex: {
      enabled: true,
      autoStart: true,
      autoKeepAlive: true,
      maxRestartAttempts: 3,
      autoMicroNap: true,
      ...extra,
    },
  });
  return full;
}

async function startStandIn(port) {
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, hello: 'not neural cortex' }));
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      return server;
    } catch (error) {
      lastError = error;
      await sleep(100);
    }
  }
  throw lastError || new Error('could not start stand-in service');
}

async function closeStandIn(server) {
  if (!server) return;
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

async function waitForDeath(pid, endpoint) {
  return waitFor(async () => {
    const health = await probeHealth({ endpoint }, 300);
    return !health.healthy && !isProcessAlive(pid);
  }, 20_000, 120);
}

async function testConfigAndPrompt() {
  console.log('\n# config defaults, version and static boundary');
  const defaults = normalizeConfig({}).neuralCortex;
  check(
    defaults.autoStart === true
      && defaults.autoKeepAlive === true
      && defaults.maxRestartAttempts === 3
      && defaults.autoMicroNap === true
      && defaults.microNapIdleMinutes === 5
      && defaults.idleConsolidateMinutes === 45
      && defaults.idleConsolidateMinBatch === 6,
    'new neuralCortex defaults are normalized for old configs',
    defaults,
  );
  const clamped = normalizeConfig({
    neuralCortex: {
      autoStart: false,
      autoKeepAlive: '0',
      autoMicroNap: 0,
      maxRestartAttempts: -8,
      microNapIdleMinutes: -1,
      idleConsolidateMinutes: 999999,
      idleConsolidateMinBatch: 0,
    },
  }).neuralCortex;
  check(
    clamped.autoStart === false
      && clamped.autoKeepAlive === false
      && clamped.autoMicroNap === false
      && clamped.maxRestartAttempts === 0
      && clamped.microNapIdleMinutes === 0
      && clamped.idleConsolidateMinutes === 10080
      && clamped.idleConsolidateMinBatch === 1,
    'autonomic config flags and bounds normalize safely',
    clamped,
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const indexText = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  check(pkg.version === '2.0.1' && indexText.includes("const BUILD = 'bionic-2.0.1'"), 'package and host build are 2.0.1');
  const template = fs.readFileSync(path.join(ROOT, 'prompt-template.md'), 'utf8');
  check(
    template.includes('自主神经边界')
      && template.includes('不要读取插件目录或源码')
      && template.includes('bionic_memory { action: "status" }'),
    'new Tier 0 template contains the static autonomic boundary',
  );
  const block = ['<autonomic_boundary>', ...AUTONOMIC_BOUNDARY_TEXT.split('\n'), '</autonomic_boundary>'].join('\n');
  check(
    AUTONOMIC_BOUNDARY_TEXT.split('\n').length === 2 && block.length <= 120,
    'legacy runtime boundary is two lines and fits the 120-character total (including wrapper tags)',
    { length: block.length },
  );
  const resolved = await resolvePython({});
  check(
    resolved.available === true
      && path.isAbsolute(resolved.command)
      && path.basename(resolved.command).toLowerCase() !== 'py.exe',
    'Python resolver returns a direct absolute interpreter path, never py.exe',
    resolved,
  );
  const pyLauncher = 'C:\\Windows\\py.exe';
  if (process.platform === 'win32' && fs.existsSync(pyLauncher)) {
    const wrapped = await resolvePython({ python: pyLauncher });
    check(
      wrapped.available === true
        && path.basename(wrapped.command).toLowerCase() !== 'py.exe'
        && path.resolve(wrapped.command).toLowerCase() !== path.resolve(pyLauncher).toLowerCase(),
      'py -3-style launcher resolves through sys.executable to the real Python path',
      wrapped,
    );
  }
}

async function testEnvironmentAndSingleFlight(tempRoot) {
  console.log('\n# single-flight startup and one-shot env_unavailable fallback');
  const cfg = supervisorConfig();
  const log = makeLogger();
  const port = await freePort();
  const dataDir = path.join(tempRoot, 'env-missing-root');
  const cortexDir = path.join(dataDir, 'cortex');
  const missingPython = path.join(tempRoot, 'definitely-not-python.exe');
  let supervisor = new NeuralSupervisor({
    config: { ...cfg.neuralCortex, heartbeatTickMs: cfg.heartbeatTickMs },
    dataDir,
    cortexDir,
    port,
    python: missingPython,
    logger: log,
    env: { ...process.env },
    backoffBaseMs: 50,
  });
  try {
    const first = supervisor.ensureRunning();
    const second = supervisor.ensureRunning();
    const third = supervisor.ensureRunning();
    check(first === second && second === third, 'concurrent ensureRunning calls share one in-flight promise');
    const [a, b] = await Promise.all([first, second]);
    check(a.mode === 'env_unavailable' && b.mode === 'env_unavailable' && a === b, 'missing interpreter enters env_unavailable once without throwing', a);
    check(!fs.existsSync(dataDir), 'missing-interpreter probe creates no cortex directory, log or PID file');
    const logsAfterProbe = log.lines.info.filter((line) => line.includes('neural cortex unavailable')).length;
    check(logsAfterProbe === 1, 'environment failure is logged once', log.lines);
    await supervisor.heartbeat(Date.now() + 10_000_000);
    await supervisor.heartbeat(Date.now() + 20_000_000);
    await supervisor.ensureRunning();
    check(
      supervisor.state().mode === 'env_unavailable'
        && log.lines.info.filter((line) => line.includes('neural cortex unavailable')).length === 1,
      'heartbeat and later ensure calls do not retry or spam an unavailable environment',
    );
    await supervisor.dispose();
  } finally {
    await supervisor.dispose();
  }

  const disabledLog = makeLogger();
  const disabledDir = path.join(tempRoot, 'env-switch-root');
  const disabled = new NeuralSupervisor({
    config: { ...cfg.neuralCortex, heartbeatTickMs: cfg.heartbeatTickMs },
    dataDir: disabledDir,
    cortexDir: path.join(disabledDir, 'cortex'),
    port: await freePort(),
    logger: disabledLog,
    env: { ...process.env, BIONIC_NO_AUTO_START: '1' },
  });
  try {
    const state = await disabled.ensureRunning();
    check(
      state.mode === 'stopped' && state.reason === 'no_auto_start' && !fs.existsSync(disabledDir),
      'BIONIC_NO_AUTO_START=1 suppresses lifecycle auto start completely',
      state,
    );
  } finally {
    await disabled.dispose();
  }
}

async function testManagedLifecycle(tempRoot) {
  console.log('\n# managed supervisor lifecycle, single-flight, restart/backoff and ownership');
  const cfg = supervisorConfig();
  const root = path.join(tempRoot, 'managed-root');
  const cortexDir = path.join(root, 'cortex');
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const log = makeLogger();
  const sup = new NeuralSupervisor({
    config: { ...cfg.neuralCortex, heartbeatTickMs: cfg.heartbeatTickMs },
    dataDir: root,
    cortexDir,
    port,
    logger: log,
    env: { ...process.env },
    backoffBaseMs: 300,
  });
  let standIn = null;
  try {
    const p1 = sup.ensureRunning();
    const p2 = sup.ensureRunning();
    check(p1 === p2, 'Host startup and mode-entry calls share the same startPromise');
    const [s1, s2] = await Promise.all([p1, p2]);
    const pid1 = s1.owned_pid;
    check(
      s1 === s2 && s1.mode === 'managed' && Number.isInteger(pid1) && pid1 > 0 && isProcessAlive(pid1),
      'first ensureRunning starts exactly one live managed child and returns the same state',
      s1,
    );
    const pidRecord1 = JSON.parse(fs.readFileSync(path.join(cortexDir, 'neural-cortex.pid'), 'utf8'));
    check(
      pidRecord1.pid === pid1
        && pidRecord1.owner_token === sup.ownerToken
        && fs.existsSync(path.join(cortexDir, 'neural-cortex.log')),
      'PID record carries the current Host owner token and lives only in the cortex directory',
    );
    const healthy1 = await probeHealth({ endpoint }, 1200);
    check(healthy1.healthy === true && healthy1.fingerprint === true, 'managed child passes the shared health fingerprint');
    check(
      sup.state().restarts === 0
        && sup.state().owned_pid === pid1
        && sup.state().max_restart_attempts === 3,
      'supervisor state exposes mode/restarts/owned pid before any crash',
      sup.state(),
    );

    // First crash: the next heartbeat restarts once.
    try { process.kill(pid1, 'SIGTERM'); } catch { /* already gone */ }
    const dead1 = await waitForDeath(pid1, endpoint);
    check(dead1, 'owned service is observed dead after simulated unexpected exit');
    if (!dead1) return;
    const afterCrash1 = await sup.heartbeat(Date.now());
    const pid2 = afterCrash1.owned_pid;
    check(
      afterCrash1.mode === 'managed'
        && afterCrash1.restarts === 1
        && Number.isInteger(pid2)
        && pid2 !== pid1
        && isProcessAlive(pid2)
        && (await probeHealth({ endpoint }, 1200)).healthy,
      'heartbeat automatically restarts an unexpectedly exited managed service',
      afterCrash1,
    );

    // Second crash: hold the port with an unrelated service to force failure,
    // verify backoff, then release it and verify the same supervisor heals.
    try { process.kill(pid2, 'SIGTERM'); } catch { /* already gone */ }
    const dead2 = await waitForDeath(pid2, endpoint);
    check(dead2, 'second simulated crash is observed');
    if (!dead2) return;
    standIn = await startStandIn(port);
    const tFail = Date.now();
    const fail1 = await sup.heartbeat(tFail);
    check(
      fail1.mode === 'managed'
        && fail1.restart_attempts === 1
        && fail1.owned_pid === pid2
        && fail1.next_restart_at > tFail,
      'failed restart stays managed, records the attempt and schedules exponential backoff',
      fail1,
    );
    const early = await sup.heartbeat(tFail + 1);
    check(
      early.restart_attempts === 1 && early.next_restart_at === fail1.next_restart_at,
      'a second heartbeat before the backoff deadline does not start another child',
      early,
    );
    await closeStandIn(standIn);
    standIn = null;
    const healed = await sup.heartbeat(fail1.next_restart_at + 1);
    const pid3 = healed.owned_pid;
    check(
      healed.mode === 'managed'
        && healed.restarts === 2
        && healed.restart_attempts === 0
        && Number.isInteger(pid3)
        && isProcessAlive(pid3)
        && (await probeHealth({ endpoint }, 1200)).healthy,
      'releasing the obstruction lets the backed-off heartbeat recover the managed child',
      healed,
    );

    // Third outage: keep the port blocked for all three retries, then stop.
    try { process.kill(pid3, 'SIGTERM'); } catch { /* already gone */ }
    const dead3 = await waitForDeath(pid3, endpoint);
    check(dead3, 'third simulated crash is observed');
    if (!dead3) return;
    standIn = await startStandIn(port);
    const t0 = Date.now() + 1000;
    const f1 = await sup.heartbeat(t0);
    const f2 = await sup.heartbeat(f1.next_restart_at);
    const f3 = await sup.heartbeat(f2.next_restart_at);
    check(
      f1.restart_attempts === 1
        && f2.restart_attempts === 2
        && f3.restart_attempts === 3
        && f3.mode === 'stopped'
        && f3.reason === 'restart_attempts_exhausted',
      'maxRestartAttempts=3 stops retries and degrades to notes mode',
      f3,
    );
    const afterExhaustion = await sup.heartbeat(f3.next_restart_at + 1_000_000);
    check(
      afterExhaustion.mode === 'stopped' && afterExhaustion.restart_attempts === 3,
      'exhausted supervisor never retries again',
      afterExhaustion,
    );
    check((await probeHealth({ endpoint }, 1000)).fingerprint === false, 'exhausted supervisor did not kill the unrelated port owner');
    await closeStandIn(standIn);
    standIn = null;
    const disposed = await sup.dispose();
    check(disposed.mode === 'stopped' && disposed.owned_pid === null, 'dispose is safe after exhaustion and clears ownership');
  } finally {
    await closeStandIn(standIn).catch(() => {});
    await sup.dispose().catch(() => {});
  }
}

async function testExternalReuse(tempRoot) {
  console.log('\n# external reuse is never treated as owned');
  const port = await freePort();
  const context = resolveContext({
    cortexDir: path.join(tempRoot, 'external-root', 'cortex'),
    port,
    host: '127.0.0.1',
  });
  const python = await resolvePython({});
  const started = await startCortex(context, python);
  check(started.ok === true && started.started === true, 'pre-start an external service without an owner token');
  const cfg = supervisorConfig();
  const sup = new NeuralSupervisor({
    config: { ...cfg.neuralCortex, heartbeatTickMs: cfg.heartbeatTickMs },
    dataDir: path.dirname(context.cortexDir),
    cortexDir: context.cortexDir,
    port,
    logger: makeLogger(),
    env: { ...process.env },
  });
  try {
    const state = await sup.ensureRunning();
    check(
      state.mode === 'external'
        && state.owned_pid === null
        && state.restarts === 0
        && (await probeHealth(context, 1200)).healthy,
      'a healthy pre-existing service is detected as external and its PID is not claimed',
      state,
    );
    const recordBefore = JSON.parse(fs.readFileSync(context.pidFile, 'utf8'));
    const disposed = await sup.dispose();
    check(disposed.mode === 'stopped' && disposed.owned_pid === null, 'dispose clears only supervisor state for external mode');
    check(
      fs.existsSync(context.pidFile)
        && JSON.parse(fs.readFileSync(context.pidFile, 'utf8')).pid === started.pid
        && Boolean(recordBefore.owner_token) === false
        && isProcessAlive(started.pid)
        && (await probeHealth(context, 1200)).healthy,
      'dispose leaves the external service, its PID file and listener alive',
    );
  } finally {
    await sup.dispose().catch(() => {});
    await stopCortex(context).catch(() => {});
  }
  await waitFor(async () => !(await probeHealth(context, 300)).healthy, 10_000, 100);
}

function addRecallSample(store, index, now) {
  return store.insertNeuralTrainingSample({
    created_at: now,
    session_id: 'autonomic-micro',
    recall_id: `autonomic-recall-${index}`,
    episode_id: `autonomic-episode-${index}`,
    features: Array.from({ length: 392 }, (_, i) => (((i + 1) * (index + 3) * 11) % 97) / 97 - 0.5),
    label: index % 2 === 0 ? 1 : 0,
    weight: index % 2 === 0 ? 1 : 0.5,
    source: 'autonomic-smoke',
  });
}

function addIntuitionSample(store, engine, index, now) {
  return store.insertNeuralIntuitionSample({
    observation_key: `autonomic-intuition-${index}`,
    created_at: now,
    session_id: 'autonomic-micro',
    observed_turn: 1 + index,
    reaction_turn: 2 + index,
    turn_features: engine.buildIntuitionFeatures({
      session_id: 'autonomic-micro',
      turn: 1 + index,
      query: index % 2 ? '刚才那件事是不是还有别的可能？' : '谢谢，我听懂了。',
      now,
    }),
    targets: { affect: { valence: 0.2 }, voice: { directness: 0.6 } },
    target_weights: {},
    head_weights: { affect: 1, voice: 1, instinct: 1 },
    instinct_feedback: [],
    source: 'autonomic-smoke',
  });
}

function microEngineConfig(endpoint) {
  return normalizeConfig({
    llmEnabled: true,
    metaEvolutionEnabled: true,
    contextMetabolismEnabled: false,
    heartbeatEnabled: false,
    fallibilityEnabled: false,
    voiceEngineEnabled: false,
    collapseThreshold: 99,
    neuralCortex: {
      enabled: true,
      endpoint,
      autoStart: false,
      autoKeepAlive: false,
      autoMicroNap: true,
      microNapIdleMinutes: 5,
      idleConsolidateMinutes: 45,
      idleConsolidateMinBatch: 6,
      timeoutMs: 80,
      trainTimeoutMs: 15_000,
      dreamTimeoutMs: 5_000,
      dreamOnTrain: true,
      minTrainBatch: 1,
      maxReplayLossRegression: 0.15,
      intuitionEnabled: true,
      intuitionTimeoutMs: 80,
      intuitionBlendWeight: 0.5,
      instinctTopK: 5,
      intuitionMinTrainBatch: 2,
      maxIntuitionLossRegression: 0.15,
      sleepLatentDecay: 0.35,
      sleepAfterglowWeight: 0.2,
    },
  });
}

async function testMicroNapAndStatus(tempRoot) {
  console.log('\n# heartbeat micro nap cold-start, mutex, telemetry and rollback');
  const root = path.join(tempRoot, 'micro-root');
  const paths = soulPaths(root);
  ensureSoul({ root, tier0Source: fs.readFileSync(path.join(ROOT, 'prompt-template.md'), 'utf8') });
  const port = await freePort();
  const context = resolveContext({ cortexDir: paths.cortex, port, host: '127.0.0.1' });
  const python = await resolvePython({});
  const started = await startCortex(context, python);
  check(started.ok === true, 'real temporary v0 sidecar is ready for microNap tests');

  let now = 1_790_000_000_000;
  let store = null;
  let engine = null;
  try {
    const config = microEngineConfig(context.endpoint);
    store = await openStore({ dir: paths.cortex, dbFile: 'memory_cortex.sqlite', jsonFile: 'memory_cortex.json' });
    let llmCalls = 0;
    const llm = {
      lastModel: '',
      async generate() { llmCalls += 1; throw new Error('micro nap must not call the LLM'); },
    };
    engine = new BionicMemoryEngine({
      store,
      config,
      clock: () => now,
      dataDir: root,
      packageDir: ROOT,
      llm,
      basePrompt: readTier0(root) || '',
    });
    engine.init();
    await engine.syncNeuralHealth(); // Host does this as soon as the supervisor sees health.
    const preHealth = await probeHealth(context, 1200);
    check(preHealth.fingerprint && preHealth.healthy && preHealth.recall_version === 0 && preHealth.intuition_version === 0, 'micro test starts at a healthy v0 cold-start service');
    const preFeeling = engine.neuralSomaticStatus('micro-session');
    check(preFeeling.state === '苏醒热身中' && preFeeling.summary.includes('苏醒热身中'), 'pre-training somatic status calls itself warming up');

    engine.noteUserActivity();
    addRecallSample(store, 1, now + 1);
    addIntuitionSample(store, engine, 1, now + 1);
    addIntuitionSample(store, engine, 2, now + 2);
    check(store.countNeuralTrainingSamples() === 1 && store.countNeuralIntuitionSamples() === 2, 'minimal recall + intuition batches are pending');

    const activeTurn = await engine.runMicroNap({ now: now + 600_000, userTurnActive: true });
    check(activeTurn.skipped === 'turn_in_progress', 'micro nap is skipped while a user turn is active', activeTurn);
    engine.noteTurnStart('micro-session');
    const notedTurn = await engine.runMicroNap({ now: now + 600_000 });
    engine.noteTurnEnd('micro-session');
    check(notedTurn.skipped === 'turn_in_progress', 'engine noteTurnStart state also blocks micro nap', notedTurn);
    const notIdle = await engine.runMicroNap({ now: now + 60_000 });
    check(notIdle.skipped === 'not_idle', 'micro nap waits for the cold-start idle threshold', notIdle);
    const dreamFilesBefore = fs.readdirSync(paths.dreams).filter((name) => name.endsWith('.md')).length;
    const journalBefore = store.listJournal(0, 2000).length;
    now += 5 * 60_000;
    const napPromise = engine.runMicroNap({ now });
    const secondNap = await engine.runMicroNap({ now });
    const busyDream = await engine.dream({ trigger: 'manual' });
    const nap = await napPromise;
    check(secondNap.skipped === 'micro_nap_running', 'a concurrent micro nap is rejected by the in-flight lock', secondNap);
    check(busyDream.ok === false && String(busyDream.error).includes('micro nap'), 'manual /dream is rejected while a micro nap holds the shared lock', busyDream);
    check(
      nap.ok === true && nap.ran === true && nap.reason === 'cold_start' && nap.trained === true
        && nap.recall?.status === 'trained' && nap.intuition?.status === 'trained'
        && nap.cold_start_ended === true,
      'idle heartbeat micro nap trains both NREM modules and ends cold start',
      nap,
    );
    const postHealth = await probeHealth(context, 1200);
    check(
      postHealth.recall_version === 1 && postHealth.recall_cold_start === false
        && postHealth.intuition_version === 1 && postHealth.intuition_cold_start === false,
      'both real neural weights advance to v1 and cold_start is cleared',
      postHealth,
    );
    const afterState = engine.state();
    check(
      afterState.neural_cortex.cold_start === false
        && afterState.neural_cortex.last_weights_version === 1
        && afterState.neural_cortex.intuition.cold_start === false
        && afterState.neural_cortex.intuition.weights_version === 1
        && afterState.neural_cortex.last_effective_blend_weight === config.neuralCortex.blendWeight
        && afterState.dreaming === false,
      'engine state and next-turn effective blend weight become active after micro nap',
      afterState.neural_cortex,
    );
    check(engine.lastMicroNap?.source === 'micro_nap' && afterState.neural_cortex.last_micro_nap?.at === now, 'engine state records the latest micro nap');
    check(
      fs.readdirSync(paths.dreams).filter((name) => name.endsWith('.md')).length === dreamFilesBefore
        && store.listDreams(10).length === 0
        && store.listJournal(0, 2000).length === journalBefore,
      'micro nap creates no dream file, dream row or journal entry',
    );
    check(llmCalls === 0, 'micro nap never invokes the main LLM');
    const telemetry = JSON.parse(fs.readFileSync(engine.metaEvolver.telemetryFile, 'utf8'));
    check(
      telemetry.neural?.micro_naps?.[0]?.source === 'micro_nap'
        && telemetry.neural.micro_naps[0].recall?.trained === true
        && telemetry.neural.micro_naps[0].intuition?.trained === true
        && telemetry.neural.history?.some((entry) => entry.source === 'micro_nap')
        && telemetry.neural.intuition?.history?.some((entry) => entry.source === 'micro_nap'),
      'telemetry.json records the consolidation with source=micro_nap',
      telemetry.neural?.micro_naps?.[0],
    );
    const activeFeeling = engine.neuralSomaticStatus('micro-session');
    check(
      activeFeeling.state === '活跃'
        && activeFeeling.summary.includes('活跃')
        && activeFeeling.intuition.branches >= 0
        && typeof activeFeeling.last_tending === 'string',
      'post-training somatic status reads as active with natural-language detail',
      activeFeeling,
    );

    // Lazy idle consolidation with a forced replay regression: it must use the
    // same auto-rollback + held-sample path without writing a dream.
    now += 45 * 60_000;
    for (let index = 3; index <= 8; index += 1) addRecallSample(store, index, now);
    check(store.countNeuralTrainingSamples() === 6, 'six pending recall fragments meet the idle consolidation threshold');
    const versionBeforeRegression = (await probeHealth(context, 1200)).recall_version;
    const realTrain = engine.neuralClient.train.bind(engine.neuralClient);
    let regressionArmed = true;
    engine.neuralClient.train = async (samples, options) => {
      const result = await realTrain(samples, options);
      if (regressionArmed && result.ok) return { ...result, replayLossBefore: 0.1, replayLoss: 0.9 };
      return result;
    };
    let regressed;
    try {
      regressed = await engine.runMicroNap({ now });
    } finally {
      regressionArmed = false;
      engine.neuralClient.train = realTrain;
    }
    check(
      regressed?.reason === 'idle_consolidate' && regressed.recall?.status === 'rolled_back'
        && regressed.recall?.rolled_back === true && regressed.recall?.held_samples === 6
        && regressed.trained === false,
      'a replay regression during idle micro nap triggers automatic rollback and isolated held samples',
      regressed,
    );
    check(
      store.countHeldNeuralSamples() === 6 && store.countNeuralTrainingSamples() === 0
        && (await probeHealth(context, 1200)).recall_version === versionBeforeRegression,
      'rollback restores the previous weights and removes regressed batch from pending retraining',
    );
    const heldRows = store.listNeuralTrainingSamples({ includeHeld: true });
    check(
      heldRows.length === 6
        && heldRows.every((row) => row.held_at > 0 && row.consumed_at === 0 && String(row.held_reason).includes('replay_loss_regression')),
      'held rows retain held_reason and never become consumed',
      heldRows.map((row) => ({ at: row.held_at, reason: row.held_reason })),
    );
    check(
      fs.readdirSync(paths.dreams).filter((name) => name.endsWith('.md')).length === dreamFilesBefore
        && store.listDreams(10).length === 0
        && llmCalls === 0,
      'rollback micro nap remains LLM-free and dream-file-free',
    );
    const telemetry2 = JSON.parse(fs.readFileSync(engine.metaEvolver.telemetryFile, 'utf8'));
    check(
      telemetry2.neural?.micro_naps?.length >= 2
        && telemetry2.neural.micro_naps[0].source === 'micro_nap'
        && telemetry2.neural.micro_naps[0].reason === 'idle_consolidate',
      'idle micro nap and rollback outcome are recorded in telemetry',
    );
    check(engine.microNapRunning === false, 'micro nap lock always releases after success or rollback');

    // The activity-guard and shared locks remain reusable after rollback.
    const afterRollback = await engine.runMicroNap({ now: now + 1 });
    check(afterRollback.skipped === 'below_min_batch', 'after held samples are quarantined there is nothing eligible to retry');

    console.log('\n# bionic_memory status is semantic, read-only and path/port free');
    await testHostStatus(root, config, context, python, tempRoot, port);
  } finally {
    try { engine?.close(); } catch { /* ignore */ }
    try { store?.close?.(); } catch { /* ignore */ }
    await stopCortex(context).catch(() => {});
    await waitFor(async () => !(await probeHealth(context, 300)).healthy, 10_000, 100);
  }
}

async function testHostStatus(microRoot, microConfig, context, python, tempRoot, contextPort) {
  const hostRoot = path.join(tempRoot, 'host-status-root');
  const effects = [];
  const tools = {};
  let provided = null;
  const hostLog = makeLogger();
  const ctx = {
    logger: hostLog,
    get() { return undefined; },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') effects.push(disposer);
      return disposer;
    },
    on() { return () => {}; },
    interval() { return () => {}; },
    timeout() { return () => {}; },
    tools: {
      register(definition) {
        tools[definition.name] = definition;
        return () => {};
      },
      schemas() { return []; },
    },
    commands: { register() { return () => {}; } },
    webServer: { register() { return () => {}; } },
    provide(name, value) { if (name === 'bionicMemory') provided = value; },
    agents: { list() { return []; } },
    sessions: { get() { return null; }, list() { return []; } },
  };
  const hostConfig = normalizeConfig({
    dataDir: hostRoot,
    llmEnabled: false,
    metaEvolutionEnabled: false,
    contextMetabolismEnabled: false,
    heartbeatEnabled: false,
    voiceEngineEnabled: false,
    fallibilityEnabled: false,
    neuralCortex: {
      enabled: true,
      endpoint: context.endpoint,
      autoStart: false,
      autoKeepAlive: false,
      autoMicroNap: false,
      timeoutMs: 200,
      intuitionEnabled: true,
      intuitionTimeoutMs: 200,
    },
  });
  try {
    hostPlugin.apply(ctx, hostConfig);
    check(typeof tools.bionic_memory?.execute === 'function', 'Host apply registers the bionic_memory tool');
    const agent = { id: 'autonomic-status-session', header: { agentPreset: hostConfig.presetId } };
    const first = await tools.bionic_memory.execute({ action: 'status' }, { agent });
    check(
      first.success === true && first.state === '纯笔记模式'
        && typeof first.summary === 'string' && /[\u4e00-\u9fff]/.test(first.summary),
      'status before health is synced falls back to plain notes with readable Chinese',
      first,
    );
    const hostEngine = provided?.engine?.();
    check(Boolean(hostEngine), 'fake Host provide exposes the lazily booted engine');
    if (hostEngine) {
      await hostEngine.syncNeuralHealth();
      check(hostEngine.neuralClient.status().state === 'online', 'Host health sync makes the client immediately online');
      const dbFile = path.join(hostEngine.dataDir, 'cortex', 'memory_cortex.sqlite');
      const beforeFiles = fs.readdirSync(path.dirname(dbFile)).sort();
      const beforeHash = fs.existsSync(dbFile) ? sha256(dbFile) : null;
      const second = await tools.bionic_memory.execute({ action: 'status' }, { agent });
      const serialized = JSON.stringify(second);
      const forbidden = [
        /[A-Za-z]:\\/,
        /\b(?:server\.py|neural-cortex\.mjs|neural-supervisor\.js)\b/i,
        /\bnpm\s+run\b/i,
        /\bPID\b\s*\d*/i,
        /(?:localhost|127\.0\.0\.1)(?::\d+)?/i,
        new RegExp(`(^|\\D)${contextPort}(\\D|$)`),
        /18765/,
      ];
      check(
        second.success === true && second.state === '活跃'
          && second.recall?.state === '已自然生效'
          && /[\u4e00-\u9fff]/.test(second.summary || '')
          && second.summary.includes('活跃'),
        'status reports the awake semantic state after supervisor health sync',
        second,
      );
      check(
        forbidden.every((pattern) => !pattern.test(serialized))
          && !('data_dir' in second) && !('build' in second) && !('backend' in second)
          && !('stats' in second) && !('sources' in second),
        'status output is free of paths, ports, PIDs, script names, npm commands and old engineering fields',
        serialized,
      );
      check(
        typeof second.summary === 'string'
          && second.intuition && Array.isArray(second.intuition.tendencies)
          && typeof second.settling_memories === 'number'
          && typeof second.mood === 'string',
        'status is structured semantic data with mood, tendencies, settling count and dream afterglow fields',
        Object.keys(second),
      );
      check(
        JSON.stringify(fs.readdirSync(path.dirname(dbFile)).sort()) === JSON.stringify(beforeFiles)
          && (!beforeHash || sha256(dbFile) === beforeHash),
        'status action changes no files and does not alter the SQLite bytes',
      );
      check(
        hostEngine.state().neural_cortex.supervisor?.mode === 'stopped',
        'engine.state exposes the supervisor snapshot (autoStart=false remains stopped in this isolated harness)',
      );
    }
  } finally {
    for (const dispose of effects.reverse()) {
      try { await dispose?.(); } catch { /* ignore */ }
    }
  }
}

async function testLegacyTier0(tempRoot) {
  console.log('\n# old Tier 0 stays untouched while runtime boundary is injected');
  const root = path.join(tempRoot, 'legacy-root');
  const paths = soulPaths(root);
  fs.mkdirSync(path.dirname(paths.tier0), { recursive: true });
  fs.mkdirSync(paths.cortex, { recursive: true });
  const oldTier0 = '<system_identity_and_cognitive_rules>\n旧版静态规则：这是用户自己的 Tier 0，不能改写。\n</system_identity_and_cognitive_rules>\n';
  fs.writeFileSync(paths.tier0, oldTier0, 'utf8');
  const before = sha256(paths.tier0);
  ensureSoul({ root, tier0Source: 'NEW-TEMPLATE-MUST-NOT-OVERWRITE' });
  check(fs.readFileSync(paths.tier0, 'utf8') === oldTier0 && sha256(paths.tier0) === before, 'startup does not overwrite an existing old Tier 0 file');
  let store = null;
  let engine = null;
  try {
    store = await openStore({ dir: paths.cortex, dbFile: 'memory_cortex.sqlite', jsonFile: 'memory_cortex.json' });
    engine = new BionicMemoryEngine({
      store,
      config: normalizeConfig({
        llmEnabled: false,
        metaEvolutionEnabled: false,
        contextMetabolismEnabled: false,
        heartbeatEnabled: false,
        neuralCortex: { enabled: false },
      }),
      clock: () => 1_790_000_000_000,
      dataDir: root,
      packageDir: ROOT,
      basePrompt: readTier0(root),
      llm: null,
    });
    engine.init();
    check(sha256(paths.tier0) === before && fs.readFileSync(paths.tier0, 'utf8') === oldTier0, 'engine init keeps the old Tier 0 SHA-256 identical');
    const ephemeral = await engine.renderEphemeralWithNeural({ session_id: 'legacy-session', query: '神经皮层怎么激活？', turn: 1 });
    const boundary = engine.autonomicBoundaryBlock();
    check(
      ephemeral.includes('<autonomic_boundary>') && ephemeral.includes(AUTONOMIC_BOUNDARY_TEXT)
        && ephemeral.includes('bionic_memory status') && boundary.length <= 120,
      'the async context injects the compact autonomic boundary for an existing old Tier 0 user',
      { hasBoundary: ephemeral.includes('<autonomic_boundary>'), length: boundary.length },
    );
    const sync = engine.renderEphemeral({ session_id: 'legacy-session', query: '神经皮层怎么激活？' });
    check(sync.includes('<autonomic_boundary>'), 'the synchronous ephemeral path matches the legacy-safe boundary injection');
    check(fs.readFileSync(path.join(ROOT, 'prompt-template.md'), 'utf8').includes('自主神经边界'), 'only new initialization sees the expanded static template');
  } finally {
    try { engine?.close(); } catch { /* ignore */ }
    try { store?.close?.(); } catch { /* ignore */ }
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-autonomic-'));
  try {
    await testConfigAndPrompt();
    await testEnvironmentAndSingleFlight(tempRoot);
    await testManagedLifecycle(tempRoot);
    await testExternalReuse(tempRoot);
    await testMicroNapAndStatus(tempRoot);
    await testLegacyTier0(tempRoot);
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch (error) {
      console.error('NEURAL AUTONOMIC SMOKE cleanup warning:', error?.message || error);
    }
  }
  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('NEURAL AUTONOMIC SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
