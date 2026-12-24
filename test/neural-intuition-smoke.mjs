/**
 * v2.0 step-three end-to-end smoke:
 * cold-start collection -> implicit next-turn labels -> dream training + sleep
 * afterglow -> dynamic hints / instinct focus / visual mood -> regression
 * rollback + held isolation -> manual intuition rollback -> offline fallback.
 *
 * Usage: node test/neural-intuition-smoke.mjs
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
import { soulPaths, writeSkills } from '../lib/soul-storage.js';
import { moodFromState } from '../lib/visual.js';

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
  if (process.platform === 'win32') return path.join(NEURAL_DIR, '.venv', 'Scripts', 'python.exe');
  return path.join(NEURAL_DIR, '.venv', 'bin', 'python');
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
      /* ignore */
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
      throw new Error(`neural-cortex exited before health was ready\n${readLog(session)}`);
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

async function checkIntuitionTimeoutDoesNotTripRecallBreaker() {
  console.log('\n# intuition timeout is isolated from the recall breaker');
  let now = 1000;
  const client = new NeuralClient({
    enabled: true,
    intuitionEnabled: true,
    timeoutMs: 30,
    intuitionTimeoutMs: 25,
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
      if (url.endsWith('/intuition/step')) {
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
  check(rerank.ok === true && client.consecutiveFailures === 0, 'healthy rerank establishes the breaker baseline');
  now += 1000;
  const timedOut = await client.intuitionStep({
    turnFeatures: new Array(216).fill(0.1),
    instincts: [],
  });
  check(timedOut.ok === false && /timed out/.test(timedOut.error || ''), 'intuitionStep observes its short timeout');
  check(
    client.consecutiveFailures === 0 && client.status().state === 'online' && client.lastIntuitionState === 'degraded',
    'intuition timeout degrades intuition only, not the recall rerank breaker',
    client.status(),
  );
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-intuition-e2e-'));
  const cortexDir = path.join(tempRoot, 'cortex');
  const logFile = path.join(tempRoot, 'neural-cortex.log');
  fs.mkdirSync(cortexDir, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sidecar = startSidecar(pythonCandidates(), port, cortexDir, logFile);
  let engine = null;
  let store = null;
  // Local 10:00 keeps the day/evening weak-label tests timezone independent.
  const BASE = new Date(2026, 11, 24, 10, 0, 0).getTime();
  let now = BASE - 3600000;
  const clock = () => now;

  try {
    const initialHealth = await waitForHealth(baseUrl, sidecar);
    check(initialHealth.intuition?.model_loaded === true, 'shared /health includes the intuition sub-object');
    check(
      initialHealth.intuition?.weights_version === 0 && initialHealth.intuition?.cold_start === true,
      'intuition starts at version 0 cold start while the recall version stays separate',
    );
    const config = normalizeConfig({
      llmEnabled: false,
      fallibilityEnabled: false,
      metaEvolutionEnabled: true,
      contextMetabolismEnabled: false,
      voiceEngineEnabled: true,
      collapseThreshold: 99,
      contextCharBudget: 12000,
      neuralCortex: {
        enabled: true,
        endpoint: baseUrl,
        timeoutMs: 80,
        blendWeight: 0.7,
        trainTimeoutMs: 10000,
        dreamTimeoutMs: 5000,
        dreamOnTrain: true,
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
      packageDir: ROOT,
      llm: null,
    });
    engine.init();
    const meta = engine.metaEvolver;
    check(Boolean(meta), 'meta-evolver is enabled for intuition telemetry and rollback history');

    const skillRules = [
      ['skill_core', '当用户说遇到报错时，先承认不确定，再给出两步可验证的排查步骤。', 0.92],
      ['skill_1', '当用户问起原因时，先给出可能的解释，再邀请对方一起验证。', 0.8],
      ['skill_2', '当用户听起来很累时，回答要保持简短，并适时收束话题。', 0.75],
      ['skill_3', '当对方开心地分享好消息时，先回应这份喜悦，再追问一个细节。', 0.7],
      ['skill_4', '当对话变得紧张时，减少情绪铺陈，直接说重点。', 0.65],
      ['skill_5', '当用户好奇心很高时，在结论后顺势延伸一个相关线索。', 0.6],
      ['skill_6', '当用户反问时，先确认理解，再补充可验证的依据。', 0.55],
    ];
    for (const [id, rule, confidence] of skillRules) {
      store.insertSkill({
        id,
        created_at: now,
        rule,
        confidence,
        source: 'intuition-smoke',
        hits: 0,
        last_used: 0,
        active: true,
      });
    }
    let skillFile = soulPaths(tempRoot).skills;
    writeSkills(tempRoot, store.listSkills());
    const noteCore = () => {
      const text = fs.readFileSync(skillFile, 'utf8').replace(
        `## ${skillRules[0][1]}`,
        `## [核心] ${skillRules[0][1]}`,
      );
      fs.writeFileSync(skillFile, text, 'utf8');
    };
    noteCore();
    engine.compileDailyFrozenMemory({ reason: 'intuition-smoke' });

    const session = 'intuition-session';
    let assistantCounter = 0;
    async function talk(turn, userText, assistantText, { compareSync = false } = {}) {
      const userAt = now;
      now += 1200;
      const syncText = compareSync ? engine.renderEphemeral({ session_id: session, query: userText }) : null;
      const ephemeral = await engine.renderEphemeralWithNeural({
        session_id: session,
        query: userText,
        turn,
        userAt,
      });
      if (compareSync) {
        return { ephemeral, syncText, userAt };
      }
      await engine.ingestTurn({
        session_id: session,
        turn,
        user_text: userText,
        assistant_text: assistantText,
        user_at: userAt,
        assistant_at: userAt + 800,
      });
      now += 800;
      assistantCounter += 1;
      return { ephemeral, userAt };
    }

    console.log('\n# cold start: no neural modulation but implicit next-turn samples are collected');
    const r1 = await talk(
      1,
      '帮我看下这个报错，应该从哪里开始查？',
      '我不确定原因，先给出两步可验证的排查步骤：先查看错误日志，再复现一次并记录时间。',
    );
    check(
      !r1.ephemeral.includes('neural_intuition_hint')
        && !r1.ephemeral.includes('neural_instincts'),
      'cold-start async context adds no neural hint or instinct focus block',
    );
    check(engine.lastIntuition?.cold_start === true && engine.lastIntuition?.effective_weight === 0, 'cold-start effective intuition weight is zero');
    check(engine.state().neural_cortex.intuition.effective_mood === null, 'cold start emits no effective neural mood');

    const r2 = await talk(
      2,
      '为什么会出现这个错误？能不能再说说怎么进一步排查？',
      '先确认最近改动过的配置，再对照日志里的时间线逐步缩小范围。',
      { compareSync: true },
    );
    check(r2.syncText === r2.ephemeral, 'cold-start async context equals the legacy synchronous ephemeral context');
    await engine.ingestTurn({
      session_id: session,
      turn: 2,
      user_text: '为什么会出现这个错误？能不能再说说怎么进一步排查？',
      assistant_text: '先确认最近改动过的配置，再对照日志里的时间线逐步缩小范围。',
      user_at: r2.userAt,
      assistant_at: r2.userAt + 800,
    });
    now += 800;
    check(store.countNeuralIntuitionSamples() === 1, 'the next real user reaction produces the first implicit intuition sample');

    const r3 = await talk(
      3,
      '哈哈，讲得真清楚，谢谢你！那就先按这个思路继续试试。',
      '好，先试第一步，把看到的现象记下来。',
    );
    check(!r3.ephemeral.includes('neural_intuition_hint'), 'second cold-start step still adds no intuition hint');
    check(store.countNeuralIntuitionSamples() === 2, 'two live turns yield two buffered implicit feedback samples');
    const implicitRows = store.listNeuralIntuitionSamples();
    const firstSample = implicitRows.find((row) => row.observed_turn === 1);
    check(
      firstSample?.session_id === session
        && firstSample.turn_features.length === 216
        && firstSample.targets.affect?.curiosity >= 0.35,
      'implicit sample carries 216-d features and observed curiosity target',
      firstSample?.targets,
    );
    check(
      Number.isFinite(firstSample?.targets.affect?.sleepiness)
        && firstSample.targets.affect.sleepiness <= 0.2,
      'a quick non-night turn provides the low sleepiness anchor instead of a mask',
    );
    check(
      firstSample?.instinct_feedback?.some((item) => item.label === 1)
        && firstSample.instinct_feedback.some((item) => item.label === 0),
      'instinct feedback is observed per injected ID with positive and weak-negative labels',
    );
    const secondSample = implicitRows.find((row) => row.observed_turn === 2);
    check(
      secondSample?.targets.voice?.playfulness >= 0.65 && secondSample.targets.voice?.warmth >= 0.65,
      'playful/thanks reaction provides positive voice targets',
      secondSample?.targets,
    );
    check(
      secondSample?.targets.affect?.curiosity === undefined,
      'an ambiguous non-question reaction stays masked instead of getting a bogus target',
    );
    const previousObservation = engine.intuitionObservations.get(session)?.find((item) => item.turn === 2);
    const lowAnchorSample = engine._buildImplicitIntuitionSample(previousObservation, {
      reaction: '好的，按这个来。',
      reactionTurn: 3,
      userAt: previousObservation.created_at + 1500,
      now: previousObservation.created_at + 2000,
    });
    check(
      lowAnchorSample?.targets.affect?.curiosity === 0.15
        && lowAnchorSample?.targets.affect?.sleepiness === 0.1
        && lowAnchorSample?.target_weights?.affect?.curiosity < 1,
      'short confirmation and quick non-night reply provide weighted low anchors instead of masks',
      lowAnchorSample?.targets,
    );
    const seriousSample = engine._buildImplicitIntuitionSample(previousObservation, {
      reaction: '不对，这个完全错了，请认真重来。',
      reactionTurn: 3,
      userAt: previousObservation.created_at + 1500,
      now: previousObservation.created_at + 2000,
    });
    check(
      seriousSample?.targets.voice?.playfulness === 0.1
        && seriousSample?.target_weights?.voice?.playfulness < 1,
      'a correction/serious help reaction supplies a weighted low playfulness anchor',
    );

    // Strong but valid supervision widens the learned output range for the
    // integration assertion. The two live samples above remain the real loop.
    for (let index = 0; index < 3; index += 1) {
      now += 10;
      const features = engine.buildIntuitionFeatures({
        session_id: 'seed-training',
        turn: 10 + index,
        query: '为什么这个报错会出现？请详细说说原因和解决方法，我很好奇。',
        now,
      });
      store.insertNeuralIntuitionSample({
        observation_key: `seed-training-${index}`,
        created_at: now,
        session_id: 'seed-training',
        observed_turn: 10 + index,
        reaction_turn: 11 + index,
        turn_features: features,
        targets: {
          affect: { valence: 0.8, arousal: 0.7, curiosity: 0.9, sleepiness: 0.1 },
          voice: { directness: 0.8, warmth: 0.8, playfulness: 0.8, mirroring: 0.8 },
        },
        target_weights: {},
        head_weights: { affect: 1, voice: 1, instinct: 1 },
        instinct_feedback: [],
        source: 'intuition-smoke-seed',
      });
    }
    check(store.countNeuralIntuitionSamples() === 5, 'three bounded supervised seeds join two live implicit samples');

    console.log('\n# /dream: intuition NREM training exits cold start and sleep uses REM afterglow');
    now += 1000;
    const firstDream = await engine.dream({ trigger: 'manual' });
    const intuitionConsolidation = firstDream.dream?.nrem?.intuition_consolidation;
    check(firstDream.ok === true, 'dream completes with intuition enabled');
    check(intuitionConsolidation?.status === 'trained', 'dream trains intuition independently', intuitionConsolidation);
    check(intuitionConsolidation?.trained_samples === 5 && intuitionConsolidation?.samples === 5, 'all five intuition samples are consumed');
    check(intuitionConsolidation?.pre_version === 0 && intuitionConsolidation?.post_version === 1, 'intuition version advances from 0 to 1');
    check(intuitionConsolidation?.cold_start_ended === true, 'first intuition training ends cold start');
    check(store.countNeuralIntuitionSamples() === 0, 'successful intuition training consumes pending samples');
    check((await engine.neuralClient.health()).intuition?.coldStart === false, 'real shared health reports the trained intuition model');
    check(
      fs.existsSync(path.join(cortexDir, 'intuition_weights.pt'))
        && fs.existsSync(path.join(cortexDir, 'intuition_snapshots', 'intuition_weights_v0.pt'))
        && fs.existsSync(path.join(cortexDir, 'intuition_state.json'))
        && fs.existsSync(path.join(cortexDir, 'intuition_replay.jsonl')),
      'isolated intuition files exist under the same cortex directory',
    );
    check(
      fs.existsSync(path.join(cortexDir, 'neural_weights.pt'))
        && fs.existsSync(path.join(cortexDir, 'intuition_weights.pt'))
        && fs.readFileSync(path.join(cortexDir, 'neural_weights.pt')).length
          !== fs.readFileSync(path.join(cortexDir, 'intuition_weights.pt')).length,
      'recall and intuition keep separate weight files and parameter shapes',
    );
    const afterDreamState = engine.state();
    const intuitionState = afterDreamState.neural_cortex.intuition;
    check(
      intuitionState?.weights_version === 1
        && intuitionState?.cold_start === false
        && intuitionState?.model_loaded === true,
      'state exposes trained intuition version, model_loaded, and cold-start status',
    );
    check(
      engine.neuralStatusText().includes('神经直觉：')
        && meta.statusText().includes('神经直觉：'),
      'both neural and meta-evolver status text include the intuition line',
    );
    check(intuitionState?.pending_training_samples === 0, 'state exposes pending intuition training count');
    check(intuitionState?.last_dream?.consolidation_status === 'trained', 'state exposes the latest intuition dream record');
    const telemetry = JSON.parse(fs.readFileSync(meta.telemetryFile, 'utf8'));
    check(
      telemetry.neural?.intuition?.last?.dream_id === firstDream.dream.id
        && telemetry.neural?.intuition?.last?.consolidation_status === 'trained',
      'telemetry.json stores neural.intuition.last separately from recall telemetry',
    );
    check(
      telemetry.neural?.intuition?.last?.sleep?.ok === true
        && telemetry.neural?.intuition?.last?.sleep?.rem_afterglow_used === true
        && telemetry.neural?.intuition?.last?.sleep?.latent_norm_after !== null,
      'intuition sleep record contains decayed latent norm and afterglow injection',
      telemetry.neural?.intuition?.last,
    );
    check(engine.lastIntuitionDream?.rem_afterglow_used === true, 'dream sleep injected its afterglow vector');
    check(engine.lastIntuitionDream?.latent_norm_after > 0, 'latent state is non-zero after dream sleep');

    console.log('\n# next async turn: concise hints, Top-K instinct focus, derived visual mood');
    check(
      fs.readFileSync(skillFile, 'utf8').includes('- 核心：是'),
      'human-authored core markers survive the soul artifact refresh during a dream',
    );
    const activeTurn = 4;
    const activeQuery = '为什么这个报错还会出现？能再详细说说排查思路吗？';
    const activeUserAt = now + 500;
    now += 1500;
    const activeRaw = await engine.renderEphemeralWithNeural({
      session_id: session,
      query: activeQuery,
      turn: activeTurn,
      userAt: activeUserAt,
    });
    const active = engine.lastIntuition;
    check(active?.cold_start === false && active?.effective_weight === 0.5, 'non-cold step applies configured effective weight', active);
    check(active?.hints?.length > 0 && active.hints.length <= 3, 'intuition enriches context with at most three natural-language hints', active?.hints);
    check(
      activeRaw.includes('<neural_intuition_hint') && activeRaw.includes('<neural_instincts'),
      'async context contains the intuition hint and compact instinct focus blocks',
    );
    const hintBlock = activeRaw.match(/<neural_intuition_hint[^>]*>([\s\S]*?)<\/neural_intuition_hint>/)?.[1] || '';
    const instinctBlock = activeRaw.match(/<neural_instincts[^>]*>([\s\S]*?)<\/neural_instincts>/)?.[1] || '';
    check(!/\d+\.\d+/.test(hintBlock), 'prompt hints contain no raw neural floats');
    check(active.instinct_top_k.length === 5 && active.instinct_top_k.includes('skill_core'), 'top-K includes the core rule as a protected fallback', active.instinct_top_k);
    check((instinctBlock.match(/\n    - /g) || []).length === 5, 'neural instinct focus remains compact (5 lines)');
    check(!instinctBlock.includes('置信度') && !instinctBlock.includes('来源'), 'focus block avoids reprinting verbose procedure metadata');
    check(
      instinctBlock.includes(String(skillRules[0][1]).slice(0, 10)),
      'compact instinct focus mentions the core rule title',
    );
    const combinedWithEffective = engine.state();
    check(
      combinedWithEffective.neural_cortex.intuition.effective_mood
        && combinedWithEffective.neural_cortex.intuition.last_step?.effective_weight === 0.5,
      'state exposes blended effective mood for visual consumption',
    );
    const baselineOnlyState = {
      ...combinedWithEffective,
      neural_cortex: {
        ...combinedWithEffective.neural_cortex,
        intuition: { ...combinedWithEffective.neural_cortex.intuition, effective_mood: null },
      },
    };
    check(
      ['happy', 'curious', 'sleepy', 'calm'].includes(moodFromState(combinedWithEffective).mood)
        && (JSON.stringify(combinedWithEffective.scratchpad.mood) !== JSON.stringify(combinedWithEffective.neural_cortex.intuition.effective_mood)
          || moodFromState(combinedWithEffective).mood !== moodFromState(baselineOnlyState).mood),
      'visual mood reads the derived neural mood without rewriting scratchpad.mood',
    );
    check(
      JSON.parse(fs.readFileSync(soulPaths(tempRoot).scratchpad, 'utf8')).mood?.label === combinedWithEffective.scratchpad.mood?.label,
      'scratchpad.json was not overwritten by neural effective mood',
    );
    const cachedAt = engine.lastIntuition.at;
    await engine.renderEphemeralWithNeural({
      session_id: session,
      query: activeQuery,
      turn: activeTurn,
      userAt: activeUserAt,
    });
    check(engine.lastIntuition.at === cachedAt, 'same session/turn/query does not step the GRU twice');
    now += 800;

    console.log('\n# regression gate: replay loss worsening rolls back and holds the batch');
    const addRegressionSample = (key, index) =>
      store.insertNeuralIntuitionSample({
        observation_key: key,
        created_at: now,
        session_id: 'regression',
        observed_turn: 50 + index,
        reaction_turn: 51 + index,
        turn_features: engine.buildIntuitionFeatures({
          session_id: 'regression',
          turn: 50 + index,
          query: '为什么这个报错又出现了？',
          now,
        }),
        targets: { affect: { valence: 0.2 }, voice: { directness: 0.6 } },
        target_weights: {},
        head_weights: { affect: 1, voice: 1, instinct: 1 },
        instinct_feedback: [],
        source: 'intuition-regression-test',
      });
    check(addRegressionSample('regression-1', 0) && addRegressionSample('regression-2', 1), 'two regression samples are queued');
    const replayBeforeRegression = fs.readFileSync(path.join(cortexDir, 'intuition_replay.jsonl'), 'utf8');
    const realIntuitionTrain = engine.neuralClient.intuitionTrain.bind(engine.neuralClient);
    engine.neuralClient.intuitionTrain = async (samples) => {
      const result = await realIntuitionTrain(samples);
      return result.ok ? { ...result, replayLossBefore: 0.1, replayLossAfter: 0.9 } : result;
    };
    now += 1000;
    let regressionDream;
    try {
      regressionDream = await engine.dream({ trigger: 'manual' });
    } finally {
      engine.neuralClient.intuitionTrain = realIntuitionTrain;
    }
    const regressed = regressionDream.dream?.nrem?.intuition_consolidation;
    check(regressed?.status === 'rolled_back' && regressed?.rolled_back === true, 'intuition replay-loss regression is marked rolled_back', regressed);
    check(regressed?.held_samples === 2, 'both regressed samples are held for review');
    check(store.countNeuralIntuitionSamples() === 0, 'held intuition samples leave the pending query');
    const heldRows = store.listNeuralIntuitionSamples({ includeHeld: true });
    check(
      heldRows.length === 2
        && heldRows.every((row) => row.consumed_at === 0 && row.held_at > 0 && row.held_reason === 'intuition_replay_regression'),
      'held rows keep consumed_at=0 with exact held_reason',
      heldRows,
    );
    check(
      fs.readFileSync(path.join(cortexDir, 'intuition_replay.jsonl'), 'utf8') === replayBeforeRegression,
      'intuition rollback restores its pre-training replay snapshot',
    );
    check((await engine.neuralClient.health()).intuition?.weightsVersion === 1, 'intuition rollback restores the previous weights version');
    await engine.flushIntuitionTraining({ qualityGate: true });
    check(store.countNeuralIntuitionSamples() === 0, 'held intuition samples are not retrained automatically');

    console.log('\n# /evolve rollback-intuition records neural_history and keeps the latent state');
    const codeHistoryLength = meta.evolution.history.length;
    const recallWeightsPath = path.join(cortexDir, 'neural_weights.pt');
    const recallReplayPath = path.join(cortexDir, 'neural_replay.jsonl');
    const recallWeightsBeforeManual = fs.readFileSync(recallWeightsPath);
    const recallReplayBeforeManual = fs.existsSync(recallReplayPath)
      ? fs.readFileSync(recallReplayPath)
      : null;
    const recallVersionBeforeManual = (await engine.neuralClient.health()).weightsVersion;
    const manualRollback = await meta.rollbackIntuition();
    check(manualRollback.ok === true && manualRollback.weights_version === 0, 'manual intuition rollback restores v0', manualRollback);
    check(manualRollback.record?.module === 'intuition' && manualRollback.record?.latent_retained === true, 'manual rollback is recorded as intuition with latent retained');
    check(
      meta.evolution.neural_history[0]?.module === 'intuition'
        && meta.evolution.neural_history[0]?.status === 'rolled_back',
      'manual intuition rollback is prepended to neural_history',
    );
    check(meta.evolution.history.length === codeHistoryLength, 'rollback-intuition does not touch code/trial evolution history');
    check(engine.state().neural_cortex.intuition.weights_version === 0, 'state reflects the rolled-back intuition version');
    check(
      fs.readFileSync(recallWeightsPath).equals(recallWeightsBeforeManual)
        && (recallReplayBeforeManual === null
          || fs.readFileSync(recallReplayPath).equals(recallReplayBeforeManual))
        && (await engine.neuralClient.health()).weightsVersion === recallVersionBeforeManual,
      'manual intuition rollback leaves recall weights, replay, and version untouched',
    );

    console.log('\n# stopped sidecar: intuition falls back and keeps pending samples');
    await stopSidecar(sidecar);
    addRegressionSample('offline-1', 10);
    addRegressionSample('offline-2', 11);
    now += 1000;
    const offlineContext = await engine.renderEphemeralWithNeural({
      session_id: session,
      query: '为什么这个报错又出现了？',
      turn: 6,
      userAt: now,
    });
    check(!offlineContext.includes('<neural_intuition_hint') && !offlineContext.includes('<neural_instincts'), 'stopped sidecar adds no neural intuition blocks');
    check(engine.lastIntuition?.effective_weight === 0, 'stopped sidecar collapses effective intuition weight to zero');
    now += 1000;
    const offlineDream = await engine.dream({ trigger: 'manual' });
    check(
      offlineDream.ok === true
        && offlineDream.dream?.nrem?.intuition_consolidation?.status === 'failed',
      'dream still completes and records failed intuition consolidation when the sidecar is stopped',
    );
    check(store.countNeuralIntuitionSamples() === 2, 'offline dream preserves both pending intuition samples unconsumed');
    check(
      store.listNeuralIntuitionSamples({ includeHeld: true }).filter((row) => row.held_at === 0).length === 2,
      'offline failures do not hold or consume samples',
    );
    check(engine.state().neural_cortex.intuition.last_step?.effective_weight === 0, 'offline state remains in safe legacy mode');

    await checkIntuitionTimeoutDoesNotTripRecallBreaker();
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
  console.error('NEURAL INTUITION SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
