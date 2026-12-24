/**
 * End-to-end smoke test for the optional neural-cortex sidecar and the Node
 * integration: real Python HTTP server, cold start, recall snapshots,
 * reconsolidation buffer, /train, /rerank, /rollback and stop-service fallback.
 *
 * Usage: node test/neural-cortex-smoke.mjs
 * Override the interpreter with NEURAL_CORTEX_PYTHON when needed.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { openStore } from '../lib/store.js';
import { sentiment } from '../lib/text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NEURAL_DIR = path.join(ROOT, 'neural-cortex');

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

function shape(list) {
  return list.map(({ id, _score, _similarity, _retention }) => ({ id, _score, _similarity, _retention }));
}

function sameLegacy(actual, baseline) {
  return JSON.stringify(shape(actual)) === JSON.stringify(shape(baseline));
}

function pythonCandidates() {
  const candidates = [];
  if (process.env.NEURAL_CORTEX_PYTHON) candidates.push(process.env.NEURAL_CORTEX_PYTHON);
  if (process.platform === 'win32') {
    candidates.push(path.join(NEURAL_DIR, '.venv', 'Scripts', 'python.exe'));
  } else {
    candidates.push(
      path.join(NEURAL_DIR, '.venv', 'bin', 'python'),
      path.join(NEURAL_DIR, '.venv', 'bin', 'python3'),
    );
  }
  candidates.push('python', 'python3');
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
    return candidate;
  }
  return 'python';
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function startSidecar(python, port, cortexDir, logFile) {
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(
    python,
    [path.join(NEURAL_DIR, 'server.py'), '--port', String(port), '--cortex-dir', cortexDir],
    {
      cwd: ROOT,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    },
  );
  const session = { child, exited: false, exitCode: null, logFile };
  child.once('error', (error) => {
    session.exited = true;
    session.spawnError = error;
  });
  child.once('exit', (code) => {
    session.exited = true;
    session.exitCode = code;
    try {
      fs.closeSync(logFd);
    } catch {
      /* already closed */
    }
  });
  return session;
}

function readLog(session) {
  try {
    return fs.readFileSync(session.logFile, 'utf8').slice(-3000);
  } catch {
    return '';
  }
}

async function stopSidecar(session) {
  if (!session || session.exited) return;
  const exited = new Promise((resolve) => session.child.once('exit', resolve));
  session.child.kill();
  await Promise.race([exited, sleep(4000)]);
}

async function waitForHealth(baseUrl, session, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (session.exited) {
      throw new Error(
        `neural-cortex exited before health was ready (${session.exitCode ?? session.spawnError?.message})`
          + `\n${readLog(session)}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.ok === true && payload.model_loaded === true) return payload;
        lastError = JSON.stringify(payload);
      }
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await sleep(200);
  }
  throw new Error(`neural-cortex health did not become ready: ${lastError}\n${readLog(session)}`);
}

const QUERY = '杭州西湖 白猫';
const FINAL_TEXT = '你提到在杭州西湖边看见一只白猫，它一直跟着你走了很久。';

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-cortex-e2e-'));
  const cortexDir = path.join(tempRoot, 'cortex');
  const logFile = path.join(tempRoot, 'neural-cortex.log');
  fs.mkdirSync(cortexDir, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const python = pythonCandidates();
  const sidecar = startSidecar(python, port, cortexDir, logFile);
  let engine = null;

  try {
    console.log(`# starting sidecar with ${python}`);
    const health = await waitForHealth(baseUrl, sidecar);
    check(health.ok === true && health.model_loaded === true, 'GET /health reports a loaded model');
    check(health.weights_version === 0 && health.cold_start === true, 'fresh sidecar is at weights_version 0 cold start');
    check(health.feature_dim === 392, 'health reports the 392-dimensional feature contract');
    check(
      health.branch_count === 0 && health.max_branches === 4,
      'health reports zero branches and max_branches=4',
    );
    check(
      path.resolve(health.cortex_dir).toLowerCase() === path.resolve(cortexDir).toLowerCase(),
      'sidecar uses the temporary runtime cortex directory',
      { reported: health.cortex_dir, expected: cortexDir },
    );

    let now = Date.UTC(2026, 10, 12, 6, 0, 0);
    const clock = () => now;
    const config = normalizeConfig({
      llmEnabled: false,
      fallibilityEnabled: false,
      metaEvolutionEnabled: false,
      contextMetabolismEnabled: false,
      voiceEngineEnabled: false,
      collapseThreshold: 99,
      contextCharBudget: 12000,
      neuralCortex: {
        enabled: true,
        endpoint: baseUrl,
        timeoutMs: 80,
        blendWeight: 0.7,
      },
    });
    const store = await openStore({
      dir: cortexDir,
      dbFile: 'memory_cortex.sqlite',
      jsonFile: 'memory_cortex.json',
    });
    check(store.kind === 'sqlite', 'end-to-end test runs on SQLite');
    engine = new BionicMemoryEngine({ store, config, clock, dataDir: cortexDir, llm: null });
    engine.init();
    await engine.ingestTurn({
      session_id: 's1',
      turn: 1,
      user_text: '去年秋天我在杭州西湖边看见一只白猫，它一直跟着我走了很久。',
      assistant_text: '那只西湖边的白猫听起来很亲人。',
    });
    await engine.ingestTurn({
      session_id: 's1',
      turn: 2,
      user_text: '我正在学习弹吉他，最喜欢的是一把木色的民谣吉他。',
      assistant_text: '木色民谣吉他听起来很温暖。',
    });
    await engine.ingestTurn({
      session_id: 's1',
      turn: 3,
      user_text: '上周末我整理了阳台上的多肉植物，还换了一个陶土花盆。',
      assistant_text: '多肉和陶土花盆很搭。',
    });

    console.log('\n# cold start with the real service');
    const baseline = engine.recall(QUERY, { limit: 8 });
    const cold = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(cold.neural?.weights_version === 0, 'real /rerank returns weights_version 0 before training');
    check(cold.neural?.cold_start === true, 'real /rerank flags cold_start before training');
    check(cold.neural?.effective_blend_weight === 0, 'Node applies zero effective blendWeight at cold start');
    check(sameLegacy(cold.episodes, baseline), 'cold-start top-K order equals v1.3.4 order');
    check(
      cold.episodes.every((episode) => Number.isFinite(episode._neural_score)),
      'cold-start neural scores are still returned for inspection',
    );
    check(!fs.existsSync(path.join(cortexDir, 'neural_weights.pt')), 'cold-start rerank writes no weight file');

    console.log('\n# cold-start snapshots and reconsolidation buffer');
    const xml = await engine.renderContextWithNeural({ session_id: 's1', queryOverride: QUERY });
    check(xml.includes('<bionic_memory_context>'), 'neural context renderer produces the regular XML');
    check(xml.includes('<recalled_memories>'), 'neural context renderer includes recalled memories');
    const pending = engine.pendingReconsolidation.at(-1);
    check(Boolean(pending?.recall_id), 'presentation stores a recall snapshot id');
    check(
      Object.values(pending?.neural_features || {}).length >= 2
        && Object.values(pending.neural_features).every((vector) => vector.length === 392),
      'shown candidates have 392-dimensional feature snapshots',
    );
    const reconsolidated = engine.reconsolidate('s1', sentiment(FINAL_TEXT), engine.now(), { text: FINAL_TEXT });
    check(reconsolidated.updated >= 1, 'the explicitly used memory is reconsolidated', reconsolidated);
    check(reconsolidated.neural_samples > 0, 'reconsolidation persists neural samples', reconsolidated);
    const buffered = store.listNeuralTrainingSamples({ limit: 256 });
    check(buffered.length === reconsolidated.neural_samples, 'buffer row count matches reconsolidation result');
    check(buffered.some((row) => row.label === 1), 'buffer contains positive label 1');
    check(buffered.some((row) => row.label === 0), 'buffer contains passive negative label 0');
    check(buffered.every((row) => row.features.length === 392), 'buffer rows contain full feature vectors');
    check(buffered.every((row) => row.consumed_at === 0), 'new buffered rows are unconsumed');
    check(
      fs.existsSync(path.join(cortexDir, 'memory_cortex.sqlite')),
      'training buffer table lives in the cortex SQLite database',
    );

    console.log('\n# /train closes the loop and writes only to the runtime cortex directory');
    const flushed = await engine.flushNeuralTraining();
    check(flushed.ok === true && flushed.trained === true, 'flushNeuralTraining completes first training', flushed);
    check(flushed.weights_version === 1, 'first /train advances weights_version to 1', flushed);
    check(flushed.trained_weights_version === 1, 'first /train records trained_weights_version 1', flushed);
    check(flushed.branch_count === 0 && flushed.max_branches === 4, 'first training starts with zero branches');
    check(flushed.expansion_suggested === false, 'first small training does not request expansion', flushed);
    check(flushed.samples === buffered.length, 'flush consumes the buffered sample rows', flushed);
    check(store.countNeuralTrainingSamples() === 0, 'no pending training samples remain after successful /train');
    const consumedRows = store.listNeuralTrainingSamples({ limit: 256, includeConsumed: true });
    check(
      consumedRows.length === buffered.length && consumedRows.every((row) => row.consumed_at > 0),
      'all trained rows are marked consumed',
    );
    const weightsFile = path.join(cortexDir, 'neural_weights.pt');
    const snapshot = path.join(cortexDir, 'neural_snapshots', 'neural_weights_v0.pt');
    const replayFile = path.join(cortexDir, 'neural_replay.jsonl');
    const stateFile = path.join(cortexDir, 'neural_state.json');
    check(fs.existsSync(weightsFile), 'neural_weights.pt is written under the temporary runtime cortex directory');
    check(fs.existsSync(snapshot), 'previous v0 weights snapshot is retained');
    check(fs.existsSync(replayFile), 'experience replay samples are stored under the runtime cortex directory');
    check(fs.existsSync(stateFile), 'neural_state.json is stored under the runtime cortex directory');
    check(fs.statSync(weightsFile).size < 2 * 1024 * 1024, 'saved weights are lightweight (< 2 MB)');
    check(
      !fs.existsSync(path.join(ROOT, 'neural_weights.pt'))
        && !fs.existsSync(path.join(ROOT, 'neural_snapshots')),
      'no weights or snapshots were written into the project repository',
    );
    const healthAfterTrain = await (await fetch(`${baseUrl}/health`)).json();
    check(healthAfterTrain.weights_version === 1 && healthAfterTrain.cold_start === false, 'GET /health reflects v1');
    check(healthAfterTrain.branch_count === 0 && healthAfterTrain.max_branches === 4, 'GET /health exposes branch counts');

    console.log('\n# trained rerank blends by the configured 0.7 weight');
    const warmed = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(warmed.neural?.weights_version === 1, 'post-train /rerank reports weights_version 1');
    check(warmed.neural?.cold_start === false, 'post-train /rerank is no longer cold-start');
    check(warmed.neural?.effective_blend_weight === 0.7, 'effective blendWeight returns to configured 0.7');
    check(warmed.episodes.length > 0, 'post-train neural recall returns episodes');
    for (const episode of warmed.episodes) {
      const expected = 0.3 * episode._traditional_score + 0.7 * episode._neural_score;
      if (Math.abs(episode._score - expected) > 1e-12) {
        check(false, 'post-train fused score matches blend formula', episode);
        break;
      }
    }
    let sorted = true;
    for (let index = 1; index < warmed.episodes.length; index += 1) {
      if (warmed.episodes[index - 1]._score < warmed.episodes[index]._score) sorted = false;
    }
    check(sorted, 'post-train episodes are sorted by fused score');
    check(engine.state().neural_cortex.state === 'online', 'monitor state reports online after successful rerank');
    check(engine.state().neural_cortex.last_weights_version === 1, 'monitor state exposes trained weight version');
    const rerankLatencies = [];
    for (let index = 0; index < 5; index += 1) {
      const latencyStarted = performance.now();
      await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
      rerankLatencies.push(performance.now() - latencyStarted);
    }
    rerankLatencies.sort((a, b) => a - b);
    check(
      rerankLatencies[2] < 30,
      'median local HTTP rerank latency is under 30 ms',
      rerankLatencies,
    );

    console.log('\n# /expand is zero-init and /prune removes the selected branch');
    const beforeExpansion = new Map(warmed.episodes.map((episode) => [episode.id, episode._neural_score]));
    const expanded = await engine.neuralClient.expand({ name: 'b1' });
    check(expanded.ok === true, 'POST /expand adds a micro-expert branch', expanded);
    check(expanded.weightsVersion === 2 && expanded.branchCount === 1, 'expansion saves weights_version 2 with one branch');
    check(expanded.coldStart === false, 'expansion of a trained model remains non-cold');
    const healthAfterExpand = await (await fetch(`${baseUrl}/health`)).json();
    check(
      healthAfterExpand.weights_version === 2
        && healthAfterExpand.branch_count === 1
        && healthAfterExpand.max_branches === 4,
      'GET /health reflects the expanded topology',
    );
    check(
      fs.existsSync(path.join(cortexDir, 'neural_snapshots', 'neural_weights_v1.pt')),
      'expansion stores the pre-expansion v1 snapshot',
    );
    const expandedRecall = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(expandedRecall.neural?.weights_version === 2, 'rerank after expansion reports weights_version 2');
    check(expandedRecall.neural?.effective_blend_weight === 0.7, 'expanded trained model uses configured blending');
    let maxExpansionDelta = 0;
    for (const episode of expandedRecall.episodes) {
      if (beforeExpansion.has(episode.id)) {
        maxExpansionDelta = Math.max(
          maxExpansionDelta,
          Math.abs(beforeExpansion.get(episode.id) - episode._neural_score),
        );
      }
    }
    check(maxExpansionDelta < 1e-3, 'HTTP /expand is zero-destructive within 1e-3', maxExpansionDelta);

    const pruned = await engine.neuralClient.prune('b1');
    check(pruned.ok === true, 'POST /prune removes the named branch', pruned);
    check(pruned.weightsVersion === 3 && pruned.branchCount === 0, 'prune saves weights_version 3 with zero branches');
    check(pruned.coldStart === false, 'pruning a trained model remains non-cold');
    const missingPrune = await engine.neuralClient.prune('no-such-branch');
    check(missingPrune.ok === false && missingPrune.statusCode === 404, 'POST /prune rejects an unknown branch id');
    const afterPrune = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(
      afterPrune.neural?.weights_version === 3
        && afterPrune.episodes.every((episode) => Number.isFinite(episode._neural_score)),
      'pruned topology loads and reranks normally',
    );

    console.log('\n# /rollback restores different branch topologies and finally cold start');
    const rolledToOneBranch = await engine.neuralClient.rollback();
    check(rolledToOneBranch.ok === true, 'first rollback succeeds', rolledToOneBranch);
    check(
      rolledToOneBranch.weightsVersion === 2 && rolledToOneBranch.branchCount === 1,
      'rollback restores the one-branch v2 topology',
    );
    check(rolledToOneBranch.coldStart === false, 'one-branch v2 is still trained');
    const restoredOneBranch = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(
      restoredOneBranch.neural?.weights_version === 2 && restoredOneBranch.episodes.length > 0,
      'restored one-branch topology reranks without size mismatch',
    );

    const rolledToTrunk = await engine.neuralClient.rollback();
    check(rolledToTrunk.ok === true, 'second rollback succeeds', rolledToTrunk);
    check(
      rolledToTrunk.weightsVersion === 1 && rolledToTrunk.branchCount === 0,
      'rollback across topology restores zero-branch v1',
    );
    check(rolledToTrunk.coldStart === false, 'restored trained v1 is not cold-start');
    const restoredTrunk = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(
      restoredTrunk.neural?.weights_version === 1
        && restoredTrunk.neural?.cold_start === false
        && restoredTrunk.neural?.effective_blend_weight === 0.7,
      'restored zero-branch trained topology uses configured blending',
    );

    const rolled = await engine.neuralClient.rollback();
    check(rolled.ok === true, 'third rollback succeeds', rolled);
    check(rolled.weightsVersion === 0 && rolled.branchCount === 0, 'rollback restores the original v0 snapshot');
    check(rolled.coldStart === true, 'rollback restores cold-start status');
    check(!fs.existsSync(snapshot), 'used v0 rollback snapshot is consumed');
    const coldAgain = await engine._recallWithNeural(QUERY, { limit: 8, now: engine.now() });
    check(coldAgain.neural?.cold_start === true, 'rerank after rollback again reports cold_start');
    check(coldAgain.neural?.effective_blend_weight === 0, 'rerank after rollback again uses effective weight 0');
    check(sameLegacy(coldAgain.episodes, baseline), 'rerank after rollback restores legacy ordering');

    console.log('\n# stopped sidecar falls back without blocking dialogue');
    const finalBaseline = engine.recall(QUERY, { limit: 8 });
    await stopSidecar(sidecar);
    const started = performance.now();
    const offline = await engine.recallWithNeural(QUERY, { limit: 8 });
    const elapsed = performance.now() - started;
    check(elapsed < 300, 'stopped sidecar falls back in bounded time', elapsed);
    check(sameLegacy(offline, finalBaseline), 'stopped-sidecar result equals v1.3.4 recall exactly');
    check(engine.state().neural_cortex.state === 'degraded', 'stopped-sidecar state is visible as degraded');
  } finally {
    if (engine) {
      try {
        engine.close();
      } catch {
        /* ignore */
      }
    }
    await stopSidecar(sidecar);
    try {
      if (failures) console.error(`\n--- neural-cortex.log ---\n${readLog(sidecar)}`);
    } catch {
      /* ignore */
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('NEURAL CORTEX SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
