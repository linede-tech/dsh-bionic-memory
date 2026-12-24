/**
 * Node-only tests for the optional neural reranker's fallback, cold start and
 * circuit breaker. A tiny local HTTP stub lets us exercise exact timings and
 * response shapes without requiring PyTorch.
 *
 * Usage: node test/neural-fallback-smoke.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { NeuralClient } from '../lib/neural-client.js';
import { openStore } from '../lib/store.js';
import { sentiment } from '../lib/text.js';

let failures = 0;
function check(condition, message, extra) {
  if (condition) console.log(`ok - ${message}`);
  else {
    failures += 1;
    console.error(`FAIL - ${message}${extra === undefined ? '' : ` :: ${JSON.stringify(extra)}`}`);
  }
}

function resultShape(list) {
  return list.map(({ id, _score, _similarity, _retention }) => ({ id, _score, _similarity, _retention }));
}

function sameLegacyResult(actual, baseline) {
  return JSON.stringify(resultShape(actual)) === JSON.stringify(resultShape(baseline));
}

function makeStub() {
  const state = { mode: 'cold', rerankRequests: 0, trainRequests: 0 };
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      let body = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        body = {};
      }
      if (request.url === '/rerank') state.rerankRequests += 1;
      if (request.url === '/train') state.trainRequests += 1;

      const send = (status, payload) => {
        if (response.destroyed || response.writableEnded) return;
        try {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(payload));
        } catch {
          /* the client timed out and closed the socket */
        }
      };
      const validScores = (list, version) => ({
        ok: true,
        scores: (list || [])
          .map((candidate, index) => ({
            id: candidate.id,
            neural_score: ((index + 1) / Math.max(1, list.length)),
          }))
          .sort((a, b) => b.neural_score - a.neural_score),
        weights_version: version,
        cold_start: version === 0,
      });

      if (state.mode === 'drop') {
        request.socket.destroy();
        return;
      }
      if (state.mode === 'timeout') {
        const timer = setTimeout(() => send(200, validScores(body.candidates, 1)), 280);
        timer.unref?.();
        return;
      }
      if (state.mode === 'error') {
        send(500, { detail: 'stub failure' });
        return;
      }
      if (request.url === '/rerank') {
        if (state.mode === 'malformed') {
          const cold = validScores(body.candidates, 1);
          cold.scores = cold.scores.slice(0, Math.max(0, cold.scores.length - 1));
          send(200, cold);
          return;
        }
        if (state.mode === 'trained') {
          send(200, validScores(body.candidates, 1));
          return;
        }
        send(200, validScores(body.candidates, 0));
        return;
      }
      if (request.url === '/train') {
        send(200, {
          ok: true,
          weights_version: 1,
          cold_start: false,
          samples_received: body.samples?.length || 0,
          replay_samples: 0,
          samples_used: body.samples?.length || 0,
          loss: 0.5,
        });
        return;
      }
      send(404, { detail: 'not found' });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    state,
    server,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function makeEngine(root, name, endpoint, options = {}) {
  const dir = path.join(root, name);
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
    ...options.config,
    neuralCortex: {
      enabled: true,
      endpoint,
      timeoutMs: 80,
      blendWeight: 0.7,
      ...(options.neural || {}),
    },
  });
  const store = await openStore({ dir });
  const engine = new BionicMemoryEngine({ store, config, clock, dataDir: dir, llm: null });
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
  return {
    engine,
    store,
    dir,
    advance: (ms) => {
      now += ms;
    },
    cleanup: () => {
      engine.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const QUERY = '杭州西湖 白猫';
const FINAL_TEXT = '你提到在杭州西湖边看见一只白猫，它一直跟着你走了很久。';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-fallback-'));
  const stub = makeStub();
  const endpoint = await stub.listen();
  const engines = [];
  try {
    console.log('\n# configuration defaults');
    const defaults = normalizeConfig({}).neuralCortex;
    check(defaults.enabled === true, 'neuralCortex.enabled defaults to true');
    check(defaults.endpoint === 'http://127.0.0.1:18765', 'neuralCortex.endpoint defaults to loopback:18765');
    check(defaults.timeoutMs === 80, 'neuralCortex.timeoutMs defaults to 80');
    check(defaults.blendWeight === 0.7, 'neuralCortex.blendWeight defaults to 0.7');
    const sleepDefaults = {
      trainTimeoutMs: 15000,
      dreamTimeoutMs: 5000,
      dreamOnTrain: true,
      minTrainBatch: 1,
      maxReplayLossRegression: 0.15,
      remNoiseScale: 0.15,
      remAlpha: 0.6,
      remMaxPairs: 3,
      remCandidateLimit: 100,
      pruneIdleDays: 30,
      pruneGateThreshold: 0.02,
    };
    for (const [field, expected] of Object.entries(sleepDefaults)) {
      check(defaults[field] === expected, `neuralCortex.${field} defaults to ${expected}`, defaults[field]);
    }
    const intuitionDefaults = {
      intuitionEnabled: true,
      intuitionTimeoutMs: 80,
      intuitionBlendWeight: 0.5,
      instinctTopK: 5,
      intuitionMinTrainBatch: 2,
      maxIntuitionLossRegression: 0.15,
      sleepLatentDecay: 0.35,
      sleepAfterglowWeight: 0.2,
    };
    for (const [field, expected] of Object.entries(intuitionDefaults)) {
      check(defaults[field] === expected, `neuralCortex.${field} defaults to ${expected}`, defaults[field]);
    }
    const clampedIntuition = normalizeConfig({
      neuralCortex: {
        intuitionTimeoutMs: 0,
        intuitionBlendWeight: 9,
        instinctTopK: 99,
        intuitionMinTrainBatch: 500,
        maxIntuitionLossRegression: -3,
        sleepLatentDecay: 4,
        sleepAfterglowWeight: -1,
      },
    }).neuralCortex;
    check(
      clampedIntuition.intuitionTimeoutMs === 1
        && clampedIntuition.intuitionBlendWeight === 1
        && clampedIntuition.instinctTopK === 20
        && clampedIntuition.intuitionMinTrainBatch === 256
        && clampedIntuition.maxIntuitionLossRegression === 0
        && clampedIntuition.sleepLatentDecay === 1
        && clampedIntuition.sleepAfterglowWeight === 0,
      'intuition configuration is clamped into safe bounds',
      clampedIntuition,
    );
    check(
      normalizeConfig({ neuralCortex: { intuitionEnabled: false } }).neuralCortex.intuitionEnabled === false,
      'intuitionEnabled=false is preserved',
    );

    console.log('\n# cold start keeps legacy ordering and records snapshots');
    stub.state.mode = 'cold';
    const cold = await makeEngine(root, 'cold', endpoint);
    engines.push(cold);
    const baseline = cold.engine.recall(QUERY, { limit: 8 });
    const coldRetrieval = await cold.engine._recallWithNeural(QUERY, { limit: 8, now: cold.engine.now() });
    const coldRecall = await cold.engine.recallWithNeural(QUERY, { limit: 8 });
    check(sameLegacyResult(coldRecall, baseline), 'cold-start recall order and legacy fields match v1.3.4', resultShape(coldRecall));
    check(coldRetrieval.neural?.cold_start === true, 'Node recognizes weights_version=0 cold start');
    check(coldRetrieval.neural?.effective_blend_weight === 0, 'effective blend weight drops to 0 on cold start');
    check(coldRecall.every((item) => Number.isFinite(item._neural_score)), 'cold-start scores are still available for telemetry');
    check(
      cold.engine.state().neural_cortex.last_effective_blend_weight === 0,
      'state exposes the effective weight of zero',
    );
    check(
      cold.store.listNeuralTrainingSamples().length === 0,
      'a bare recall does not write training rows before context presentation',
    );

    const xml = await cold.engine.renderContextWithNeural({ session_id: 's1', queryOverride: QUERY });
    check(xml.includes('<recalled_memories>'), 'cold-start neural context still renders recalled memories');
    const pending = cold.engine.pendingReconsolidation.at(-1);
    check(Boolean(pending?.recall_id), 'cold-start presentation records a recall snapshot');
    check(
      Object.values(pending?.neural_features || {}).every((vector) => vector.length === 392),
      'recorded feature snapshots contain 392 dimensions',
    );
    const rec = cold.engine.reconsolidate('s1', sentiment(FINAL_TEXT), cold.engine.now(), { text: FINAL_TEXT });
    check(rec.updated >= 1, 'an explicitly used memory is reconsolidated', rec);
    check(rec.neural_samples > 0, 'reconsolidation writes neural training samples', rec);
    const coldRows = cold.store.listNeuralTrainingSamples({ limit: 256 });
    check(coldRows.some((row) => row.label === 1), 'training buffer contains a positive sample');
    check(coldRows.some((row) => row.label === 0), 'training buffer contains a passive negative sample');
    check(coldRows.every((row) => row.features.length === 392), 'all buffered features are 392-dimensional');
    check(
      coldRows.some((row) => row.label === 1 && row.weight === 1)
        && coldRows.some((row) => row.label === 0 && row.weight === 0.5),
      'positive and negative samples use distinct replay weights',
    );

    console.log('\n# explicit tool lookup records a snapshot-backed positive');
    const explicit = await makeEngine(root, 'explicit', endpoint);
    engines.push(explicit);
    await explicit.engine.renderContextWithNeural({ session_id: 's1', queryOverride: QUERY });
    const explicitPending = explicit.engine.pendingReconsolidation.at(-1);
    const explicitId = explicitPending?.ids?.[0];
    const explicitResult = explicit.engine.noteExplicitRecall([explicitId]);
    check(explicitResult.neural_samples >= 1, 'noteExplicitRecall records a neural sample', explicitResult);
    const explicitRows = explicit.store.listNeuralTrainingSamples({ limit: 256 });
    check(
      explicitRows.some(
        (row) => row.episode_id === explicitId && row.label === 1 && row.source === 'explicit_recall',
      ),
      'explicitly looked-up memory is a positive snapshot-backed sample',
    );
    stub.state.mode = 'error';
    const pendingBeforeFailedFlush = explicit.store.countNeuralTrainingSamples();
    const failedFlush = await explicit.engine.flushNeuralTraining();
    check(failedFlush.ok === false && failedFlush.trained === false, 'failed /train is returned without throwing');
    check(
      explicit.store.countNeuralTrainingSamples() === pendingBeforeFailedFlush,
      'failed /train leaves buffered samples pending for retry',
    );
    stub.state.mode = 'cold';

    console.log('\n# trained weights participate in blending');
    stub.state.mode = 'trained';
    const trained = await makeEngine(root, 'trained', endpoint);
    engines.push(trained);
    const trainedBaseline = trained.engine.recall(QUERY, { limit: 8 });
    const blendedRetrieval = await trained.engine._recallWithNeural(QUERY, { limit: 8, now: trained.engine.now() });
    const blended = blendedRetrieval.episodes;
    check(blendedRetrieval.neural?.effective_blend_weight === 0.7, 'trained weights use configured blendWeight');
    check(blended[0]?.id !== trainedBaseline[0]?.id, 'a high neural score can rerank the legacy top result', {
      legacy: trainedBaseline[0]?.id,
      blended: blended[0]?.id,
    });
    const top = blended[0];
    check(
      Math.abs(top._score - (0.3 * top._traditional_score + 0.7 * top._neural_score)) < 1e-12,
      'fused score equals (1-w)*legacy + w*neural',
      top,
    );
    for (let index = 1; index < blended.length; index += 1) {
      if (blended[index - 1]._score < blended[index]._score) {
        check(false, 'blended results are sorted descending');
        break;
      }
    }

    console.log('\n# timeout, circuit breaker and half-open recovery');
    stub.state.mode = 'timeout';
    const timeoutEngine = await makeEngine(root, 'timeout', endpoint);
    engines.push(timeoutEngine);
    const timeoutBaseline = timeoutEngine.engine.recall(QUERY, { limit: 8 });
    const beforeRequests = stub.state.rerankRequests;
    const started = performance.now();
    const timedOut = await timeoutEngine.engine.recallWithNeural(QUERY, { limit: 8 });
    const elapsed = performance.now() - started;
    check(elapsed < 300, '80 ms timeout returns to legacy promptly', elapsed);
    check(sameLegacyResult(timedOut, timeoutBaseline), 'timeout fallback equals v1.3.4 result');
    check(
      timeoutEngine.engine.state().neural_cortex.consecutive_failures === 1,
      'a timeout increments the failure counter',
    );
    await timeoutEngine.engine.recallWithNeural(QUERY, { limit: 8 });
    await timeoutEngine.engine.recallWithNeural(QUERY, { limit: 8 });
    check(stub.state.rerankRequests - beforeRequests === 3, 'three consecutive failures each made one request');
    check(timeoutEngine.engine.state().neural_cortex.state === 'circuit_open', 'third failure opens the circuit');
    const skipStarted = performance.now();
    const skipped = await timeoutEngine.engine.recallWithNeural(QUERY, { limit: 8 });
    const skipElapsed = performance.now() - skipStarted;
    check(skipElapsed < 30, 'an open circuit returns without network wait', skipElapsed);
    check(sameLegacyResult(skipped, timeoutBaseline), 'circuit-open fallback equals v1.3.4 result');
    check(stub.state.rerankRequests - beforeRequests === 3, 'open circuit does not issue another request');

    stub.state.mode = 'cold';
    timeoutEngine.advance(30_001);
    const recovered = await timeoutEngine.engine.recallWithNeural(QUERY, { limit: 8 });
    check(recovered.every((item) => Number.isFinite(item._neural_score)), 'half-open success uses the neural path again');
    check(timeoutEngine.engine.state().neural_cortex.state === 'online', 'successful half-open probe closes the circuit');
    check(timeoutEngine.engine.state().neural_cortex.consecutive_failures === 0, 'success resets consecutive failures');

    console.log('\n# malformed, unavailable and disabled paths');
    stub.state.mode = 'malformed';
    const malformed = await makeEngine(root, 'malformed', endpoint);
    engines.push(malformed);
    const malformedBaseline = malformed.engine.recall(QUERY, { limit: 8 });
    const malformedResult = await malformed.engine.recallWithNeural(QUERY, { limit: 8 });
    check(sameLegacyResult(malformedResult, malformedBaseline), 'malformed partial response falls back exactly');
    check(malformed.engine.state().neural_cortex.state === 'degraded', 'malformed response marks degraded state');

    stub.state.mode = 'drop';
    const dropped = await makeEngine(root, 'dropped', endpoint);
    engines.push(dropped);
    const droppedBaseline = dropped.engine.recall(QUERY, { limit: 8 });
    const droppedResult = await dropped.engine.recallWithNeural(QUERY, { limit: 8 });
    check(sameLegacyResult(droppedResult, droppedBaseline), 'connection drop falls back exactly');

    const disabled = await makeEngine(root, 'disabled', endpoint, { neural: { enabled: false } });
    engines.push(disabled);
    const disabledBefore = stub.state.rerankRequests;
    const disabledBaseline = disabled.engine.recall(QUERY, { limit: 8 });
    const disabledResult = await disabled.engine.recallWithNeural(QUERY, { limit: 8 });
    check(sameLegacyResult(disabledResult, disabledBaseline), 'disabled neural path equals v1.3.4 result');
    check(stub.state.rerankRequests === disabledBefore, 'disabled neural path sends no requests');
    check(disabled.engine.state().neural_cortex.state === 'disabled', 'disabled state is exposed to the monitor');

    console.log('\n# direct client half-open guard');
    let fakeNow = 1_000_000;
    stub.state.mode = 'timeout';
    const client = new NeuralClient({
      endpoint,
      timeoutMs: 25,
      failureThreshold: 2,
      cooldownMs: 10_000,
      clock: () => fakeNow,
    });
    const payload = {
      query: { vector: new Array(192).fill(0), valence: 0, arousal: 0 },
      candidates: [{ id: 'a', features: new Array(392).fill(0) }],
    };
    const first = await client.rerank(payload);
    check(first.ok === false && first.skipped !== true, 'direct client reports a timeout failure');
    await client.rerank(payload);
    check(client.status().state === 'circuit_open', 'direct client circuit opens after its threshold');
    fakeNow += 10_001;
    const halfOpen = client.rerank(payload);
    const concurrent = await client.rerank(payload);
    check(concurrent.skipped === true && concurrent.reason === 'half_open_in_flight', 'only one half-open probe is allowed');
    const halfOpenResult = await halfOpen;
    check(halfOpenResult.ok === false, 'the single half-open probe still fails under timeout mode');
  } finally {
    for (const item of engines) {
      try {
        item.cleanup();
      } catch {
        /* best effort */
      }
    }
    await stub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('NEURAL FALLBACK SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
