/**
 * v2.0 step-two sleep loop with the real Python sidecar:
 * buffered samples -> dream NREM training -> cold-start exit -> REM collision
 * material in prompt metadata -> graceful degradation when the sidecar stops.
 *
 * Usage: node test/neural-dream-smoke.mjs
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { NeuralClient } from '../lib/neural-client.js';
import { openStore } from '../lib/store.js';
import { soulPaths } from '../lib/soul-storage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const NEURAL_DIR = path.join(ROOT, 'neural-cortex');
const DAY = 86400000;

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

function pythonCandidates() {
  if (process.env.NEURAL_CORTEX_PYTHON) return process.env.NEURAL_CORTEX_PYTHON;
  if (process.platform === 'win32') {
    return path.join(NEURAL_DIR, '.venv', 'Scripts', 'python.exe');
  }
  return path.join(NEURAL_DIR, '.venv', 'bin', 'python');
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function startSidecar(python, port, cortexDir, logFile, extraArgs = []) {
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(
    python,
    [
      path.join(NEURAL_DIR, 'server.py'),
      '--port',
      String(port),
      '--cortex-dir',
      cortexDir,
      ...extraArgs,
    ],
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
    return fs.readFileSync(session.logFile, 'utf8').slice(-5000);
  } catch {
    return '';
  }
}

async function stopSidecar(session) {
  if (!session || session.exited) return;
  const exited = new Promise((resolve) => session.child.once('exit', resolve));
  session.child.kill();
  await Promise.race([exited, sleep(4500)]);
}

async function waitForHealth(baseUrl, session, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (session.exited) {
      throw new Error(
        `neural-cortex exited before health was ready (${session.exitCode ?? session.spawnError?.message})\n${readLog(session)}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.ok === true && payload?.model_loaded === true) return payload;
        lastError = JSON.stringify(payload);
      }
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await sleep(200);
  }
  throw new Error(`neural-cortex health did not become ready: ${lastError}\n${readLog(session)}`);
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function checkOfflineTimeoutCircuitIsolation() {
  console.log('\n# offline timeouts stay out of the online rerank breaker');
  let trainMode = 'timeout';
  let now = 1000;
  const client = new NeuralClient({
    enabled: true,
    timeoutMs: 30,
    trainTimeoutMs: 25,
    dreamTimeoutMs: 25,
    failureThreshold: 2,
    clock: () => now,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/rerank')) {
        return jsonResponse({
          ok: true,
          weights_version: 1,
          cold_start: false,
          scores: [{ id: 'a', neural_score: 0.8 }],
        });
      }
      if (url.endsWith('/train') || url.endsWith('/rem-dream')) {
        if (trainMode === 'refused') {
          const error = new Error('fetch failed');
          error.cause = { code: 'ECONNREFUSED' };
          throw error;
        }
        return await new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const rerank = await client.rerank({
    query: new Array(192).fill(0.1),
    candidates: [{ id: 'a', features: new Array(392).fill(0.1) }],
  });
  check(rerank.ok === true && client.consecutiveFailures === 0, 'online rerank establishes a healthy breaker');
  now += 2000;
  const timedOutTrain = await client.train([{ features: new Array(392).fill(0.1), label: 1, weight: 1 }]);
  check(timedOutTrain.ok === false && /timed out/.test(timedOutTrain.error || ''), 'train observes its own timeout');
  check(
    client.consecutiveFailures === 0 && client.status().state === 'online',
    'train timeout does not increment or open the rerank breaker',
    client.status(),
  );
  now += 2000;
  const timedOutDream = await client.remDream({ seeds: [], candidates: [] });
  check(timedOutDream.ok === false && /timed out/.test(timedOutDream.error || ''), 'rem-dream observes its own timeout');
  check(
    client.consecutiveFailures === 0 && client.status().state === 'online',
    'rem-dream timeout also stays isolated from the rerank breaker',
  );
  trainMode = 'refused';
  now += 2000;
  const refusedTrain = await client.train([{ features: new Array(392).fill(0.1), label: 1, weight: 1 }]);
  check(refusedTrain.ok === false, 'train connection refusal is still reported');
  check(
    client.consecutiveFailures === 1 && client.status().state === 'degraded',
    'connection refusal can contribute shared liveness signal to the breaker',
    client.status(),
  );
}

async function checkJsonFallbackStore() {
  console.log('\n# JSON fallback store mirrors held samples and neural_rem');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-json-store-'));
  try {
    // A directory at the SQLite path forces openStore's deterministic JSON fallback.
    fs.mkdirSync(path.join(dir, 'blocked.db'));
    const jsonStore = await openStore({ dir, dbFile: 'blocked.db', jsonFile: 'memory.json' });
    check(jsonStore.kind === 'json', 'openStore falls back to JSON when SQLite cannot open');
    jsonStore.insertNeuralTrainingSample({
      recall_id: 'json-r1',
      episode_id: 'json-e1',
      features: [0.1, 0.2],
      label: 1,
      weight: 1,
      created_at: 1,
    });
    jsonStore.insertNeuralTrainingSample({
      recall_id: 'json-r2',
      episode_id: 'json-e2',
      features: [0.3, 0.4],
      label: 0,
      weight: 0.5,
      created_at: 1,
    });
    jsonStore.markNeuralTrainingSamplesHeld([1], 'json-held-reason', 1);
    check(jsonStore.countNeuralTrainingSamples() === 1, 'JSON pending count excludes held rows');
    const heldRows = jsonStore.listNeuralTrainingSamples({ includeHeld: true });
    check(
      heldRows.length === 2 && heldRows[0].held_reason === 'json-held-reason' && heldRows[0].consumed_at === 0,
      'JSON held row keeps consumed_at and exposes held_reason',
    );
    jsonStore.insertDream({
      id: 'json-dream',
      started_at: 1,
      ended_at: 2,
      trigger: 'manual',
      nrem: {},
      narrative: 'json dream',
      afterglow: 'json afterglow',
      mood_before: {},
      mood_after: {},
      temperature: 0.1,
      model: 'json',
      samples: [],
      remembered_fraction: 0.2,
      neural_rem: { pairs: [{ seed_id: 'json-e1' }] },
    });
    check(jsonStore.listDreams(1)[0]?.neural_rem?.pairs?.[0]?.seed_id === 'json-e1', 'JSON dream keeps neural_rem');
    const addedIntuition = (key, turn, value) => jsonStore.insertNeuralIntuitionSample({
      observation_key: key,
      created_at: 1,
      session_id: 'json-session',
      observed_turn: turn,
      reaction_turn: turn + 1,
      turn_features: new Array(216).fill(0.1),
      targets: { affect: { valence: value }, voice: {} },
      target_weights: { affect: { valence: 0.5 }, voice: {} },
      head_weights: { affect: 1, voice: 1, instinct: 1 },
      instinct_feedback: [],
      source: 'json-test',
    });
    check(addedIntuition('json-i1', 1, 0.25) && addedIntuition('json-i2', 2, 0.75), 'JSON fallback inserts intuition samples');
    check(addedIntuition('json-i1', 1, 0.25) === false, 'JSON intuition buffer enforces observation_key uniqueness');
    jsonStore.markNeuralIntuitionSamplesHeld([1], 'json-intuition-held', 2);
    check(jsonStore.countNeuralIntuitionSamples() === 1, 'JSON intuition pending count excludes held rows');
    const intuitionHeld = jsonStore.listNeuralIntuitionSamples({ includeHeld: true });
    check(
      intuitionHeld.length === 2
        && intuitionHeld[0].held_reason === 'json-intuition-held'
        && intuitionHeld[0].consumed_at === 0
        && intuitionHeld[0].target_weights?.affect?.valence === 0.5,
      'JSON intuition rows preserve held metadata and per-dimension target weights',
    );
    jsonStore.markNeuralIntuitionSamplesConsumed([2], 3);
    check(jsonStore.countNeuralIntuitionSamples() === 0, 'JSON held intuition row is not consumed by a pending-only update');
    jsonStore.reset();
    check(jsonStore.countNeuralIntuitionSamples() === 0 && Array.isArray(jsonStore.data.neural_intuition_buffer), 'JSON reset initializes the intuition buffer array');
    jsonStore.close?.();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-dream-e2e-'));
  const cortexDir = path.join(tempRoot, 'cortex');
  const logFile = path.join(tempRoot, 'neural-cortex.log');
  fs.mkdirSync(cortexDir, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sidecar = startSidecar(pythonCandidates(), port, cortexDir, logFile);
  let engine = null;
  let store = null;
  const BASE = Date.UTC(2026, 10, 12, 6, 0, 0);
  let now = BASE - 12 * DAY;
  const clock = () => now;
  let sampleSeq = 0;

  try {
    await waitForHealth(baseUrl, sidecar);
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
        trainTimeoutMs: 5000,
        dreamTimeoutMs: 3000,
        dreamOnTrain: true,
        minTrainBatch: 2,
        maxReplayLossRegression: 0.15,
        remMaxPairs: 3,
        remCandidateLimit: 100,
        pruneIdleDays: 30,
        pruneGateThreshold: 0.02,
      },
    });
    store = await openStore({
      dir: cortexDir,
      dbFile: 'memory_cortex.sqlite',
      jsonFile: 'memory_cortex.json',
    });
    engine = new BionicMemoryEngine({
      store,
      config,
      clock,
      dataDir: tempRoot,
      llm: null,
    });
    engine.init();

    const facts = [
      [BASE - 10 * DAY, '小学四年级时我在外婆家院子里种过一颗向日葵，每天放学都去量它有没有长高。'],
      [BASE - 8 * DAY, '大学宿舍楼下有一只橘色的猫，每到下雨天就会蹲在自行车棚旁边等大家下课。'],
      [BASE - 2 * DAY, '昨晚我用旧吉他弹了一首很慢的民谣，窗外的风把谱纸吹到了地毯上。'],
      [BASE - DAY, '今天整理书架时翻到一张去青岛的火车票，背面写着海边的风有咸味。'],
      [BASE - 4 * 3600000, '今天在早市买了两颗青梅，摊主说再泡几天就能尝到夏天的味道。'],
    ];
    for (let index = 0; index < facts.length; index += 1) {
      now = facts[index][0];
      await engine.ingestTurn({
        session_id: `dream-${index < 2 ? 'old' : 'recent'}`,
        turn: index + 1,
        user_text: facts[index][1],
        assistant_text: '我记住了这个细节。',
      });
    }
    now = BASE;
    const episodes = store.listEpisodes();
    check(episodes.length === 5, 'five dated fact episodes exist');
    check(episodes.every((episode) => episode.source_type === 'user_stated'), 'dream seeds/candidates are user-stated facts');

    const addBuffered = (episode, label = 1) => {
      sampleSeq += 1;
      return store.insertNeuralTrainingSample({
        created_at: now,
        session_id: episode.session_id,
        recall_id: `dream-smoke-recall-${sampleSeq}`,
        episode_id: episode.id,
        features: engine.neuralFeatures(
          engine.neuralQueryContext(engine._neuralMemoryText(episode)),
          episode,
          now,
        ),
        label,
        weight: label ? 1 : 0.5,
        source: 'dream-smoke-test',
      });
    };

    console.log('\n# below minTrainBatch: dream skips neural training and keeps samples');
    check(addBuffered(episodes[0], 1) === true, 'one neural training sample is buffered');
    const skipped = await engine.dream({ trigger: 'manual' });
    check(skipped.ok === true && skipped.dream, 'a dream still completes below minTrainBatch', skipped);
    check(
      skipped.dream.nrem.neural_consolidation.status === 'skipped'
        && skipped.dream.nrem.neural_consolidation.reason === 'below_min_batch',
      'below-min-batch is recorded as skipped in the dream',
      skipped.dream.nrem.neural_consolidation,
    );
    let health = await (await fetch(`${baseUrl}/health`)).json();
    check(health.weights_version === 0 && health.cold_start === true, 'weights stay cold below minTrainBatch');
    check(store.countNeuralTrainingSamples() === 1, 'sample remains pending below minTrainBatch');

    console.log('\n# first real NREM dream trains, consumes, exits cold start and produces REM material');
    check(addBuffered(episodes[1], 0) === true, 'a negative sample brings the batch to minTrainBatch');
    now = BASE + 1000;
    const trainedDream = await engine.dream({ trigger: 'manual' });
    check(trainedDream.ok === true, 'trained dream completes');
    const consolidation = trainedDream.dream?.nrem?.neural_consolidation;
    check(
      consolidation?.status === 'trained',
      'dream NREM consolidation reports trained',
      consolidation,
    );
    check(consolidation?.trained_samples === 2 && consolidation?.samples === 2, 'two buffered samples were trained and consumed');
    check(consolidation?.weights_version === 1 && consolidation?.cold_start_ended === true, 'NREM training exits cold start at v1');
    check(consolidation?.held_samples === 0 && consolidation?.rolled_back === false, 'normal training holds no samples back');
    check(store.countNeuralTrainingSamples() === 0, 'pending neural training buffer is empty after NREM');
    check(
      store.listNeuralTrainingSamples({ includeConsumed: true }).filter((row) => row.consumed_at > 0).length === 2,
      'exactly the two trained rows are marked consumed',
    );
    health = await (await fetch(`${baseUrl}/health`)).json();
    check(health.weights_version === 1 && health.cold_start === false, 'real service is trained after dream');
    check(Number.isInteger(health.branch_count) && Array.isArray(health.branches), 'health exposes branch summaries for governance');

    const neuralRem = trainedDream.dream.neural_rem;
    check(neuralRem && Array.isArray(neuralRem.pairs) && neuralRem.pairs.length >= 1, 'same dream produced neural REM collision pairs', neuralRem);
    check(neuralRem?.weights_version === 1 && Number.isInteger(neuralRem?.seed_used), 'neural REM records weights version and seed_used');
    const firstPair = neuralRem?.pairs?.[0];
    check(Boolean(firstPair?.seed_summary && firstPair?.collided_summary), 'REM pairs carry lightweight summaries without raw text');
    check(
      typeof firstPair?.latent_similarity === 'number'
        && typeof firstPair?.raw_cosine_similarity === 'number'
        && firstPair.seed_id !== firstPair.collided_id,
      'REM pair exposes both similarity fields and excludes self-match',
    );
    const state = engine.state();
    check(state.neural_cortex.last_dream_consolidation?.status === 'trained', 'state exposes latest neural consolidation result');
    check(state.neural_cortex.last_neural_rem?.pair_count >= 1, 'state exposes latest neural REM summary');
    check(state.neural_cortex.branches?.length === 0, 'state exposes branch list summary');
    check(state.dreams[0]?.neural_rem?.pairs?.length >= 1, 'state dreams carry neural_rem metadata');

    const storedDream = store.listDreams(1)[0];
    check(storedDream?.neural_rem?.pairs?.length === neuralRem?.pairs?.length, 'SQLite row round-trips neural_rem');
    const dreamDir = soulPaths(tempRoot).dreams;
    const dreamFiles = fs.readdirSync(dreamDir).filter((name) => name.endsWith('.md'));
    const pathForDream = dreamFiles
      .map((name) => path.join(dreamDir, name))
      .find((file) => fs.readFileSync(file, 'utf8').includes(`dream_id: ${trainedDream.dream.id}`));
    const dreamText = pathForDream ? fs.readFileSync(pathForDream, 'utf8') : '';
    check(dreamText.includes('neural_rem: {') && dreamText.includes('"seed_used"'), 'dream markdown front matter appends single-line neural_rem metadata');

    console.log('\n# neural collision material reaches both dream-generation prompts');
    const sampleList = engine.collectDreamSamples(now);
    const batchPrompt = engine.buildOfflineBatchPrompt({
      now,
      todayEpisodes: store.listEpisodes().filter((episode) => episode.t_created >= BASE - 2 * DAY),
      turns: [],
      clusters: [],
      faded: [],
      snippets: [],
      samples: sampleList,
      neuralRem,
    });
    check(batchPrompt.includes('神经隐空间碰撞素材'), 'offline batch prompt includes neural collision section');
    check(
      Boolean(firstPair?.collided_summary) && batchPrompt.includes(String(firstPair.collided_summary).slice(0, 12)),
      'offline batch prompt contains actual collided memory material',
    );
    const savedLlm = engine.llm;
    const savedLlmEnabled = engine.config.llmEnabled;
    let weavePrompt = '';
    try {
      engine.llm = {
        lastModel: 'smoke-stub',
        async generate({ prompt }) {
          weavePrompt = prompt;
          return '我在一条没有尽头的走廊里听见潮水声，墙上的旧照片慢慢变成一只猫的眼睛。我伸手去摸，却只碰到温热的风和一枚生锈的车票，醒来以后胸口还留着一点酸涩的甜。';
        },
      };
      engine.config.llmEnabled = true;
      const woven = await engine.weaveDream(
        sampleList,
        { label: '平静', valence: 0, arousal: 0.25 },
        undefined,
        [],
        neuralRem,
      );
      check(woven.model === 'llm' && woven.narrative.length >= 40, 'weaveDream accepts a neural-material prompt');
      check(weavePrompt.includes('神经隐空间碰撞素材'), 'weaveDream prompt includes neural collision section');
      check(weavePrompt.includes(String(firstPair.collided_summary).slice(0, 12)), 'weaveDream prompt carries actual collision summary');
    } finally {
      engine.llm = savedLlm;
      engine.config.llmEnabled = savedLlmEnabled;
    }

    console.log('\n# second dream after cold start still uses trained REM while NREM is skipped-empty');
    now = BASE + 2000;
    const secondDream = await engine.dream({ trigger: 'manual' });
    const secondConsolidation = secondDream.dream?.nrem?.neural_consolidation;
    check(secondDream.ok === true && secondConsolidation?.status === 'skipped' && secondConsolidation?.reason === 'empty', 'second dream skips empty NREM buffer safely');
    check(secondDream.dream?.neural_rem?.pairs?.length >= 1, 'second dream still generates REM collisions with trained weights');
    check(secondDream.dream.id !== trainedDream.dream.id, 'second dream is persisted as a distinct dream');
    health = await (await fetch(`${baseUrl}/health`)).json();
    check(health.weights_version === 1, 'empty NREM does not change weights version');
    engine.config.neuralCortex.dreamOnTrain = false;
    const neuralDisabled = await engine.consolidateNeuralNrem(now);
    const remDisabled = await engine.runNeuralRem(now);
    check(
      neuralDisabled.status === 'skipped' && neuralDisabled.reason === 'dream_on_train_disabled',
      'dreamOnTrain=false disables neural NREM explicitly',
    );
    check(remDisabled.status === 'skipped' && remDisabled.reason === 'dream_on_train_disabled', 'dreamOnTrain=false also disables neural REM');
    engine.config.neuralCortex.dreamOnTrain = true;

    await checkOfflineTimeoutCircuitIsolation();

    console.log('\n# stopped sidecar: dream still succeeds, pending samples are preserved');
    await stopSidecar(sidecar);
    check(addBuffered(episodes[2], 1) === true, 'a sample is buffered before the offline dream');
    check(addBuffered(episodes[3], 0) === true, 'a second sample is buffered before the offline dream');
    now = BASE + 3000;
    const offlineDream = await engine.dream({ trigger: 'manual' });
    check(offlineDream.ok === true, 'dream completes even when the neural sidecar is stopped');
    check(offlineDream.dream?.nrem?.neural_consolidation?.status === 'failed', 'offline NREM is recorded as failed instead of throwing');
    check(offlineDream.dream?.neural_rem === null, 'offline REM collision material is omitted cleanly');
    check(store.countNeuralTrainingSamples() === 2, 'offline dream leaves both pending samples unconsumed');
    check(
      store.listNeuralTrainingSamples({ includeHeld: true }).filter((row) => !row.consumed_at).length === 2,
      'offline failures do not quarantine samples',
    );
    check(engine.state().neural_cortex.state === 'degraded', 'stopped sidecar is visible as degraded after the dream');
    await checkJsonFallbackStore();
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
    try {
      store?.close?.();
    } catch {
      /* ignore */
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('NEURAL DREAM SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
