/**
 * v2.0 step-two quality and governance smoke:
 * replay-loss regression -> automatic rollback + held samples;
 * expansion/prune proposals -> explicit approval -> manual neural rollback;
 * simulated lost acknowledgement -> automatic rollback of the approved change.
 *
 * Usage: node test/neural-governance-smoke.mjs
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { openStore } from '../lib/store.js';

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

async function readHealth(baseUrl) {
  const response = await fetch(`${baseUrl}/health`);
  return response.json();
}

function consolidationFromHealth(health, extra = {}) {
  return {
    status: 'trained',
    trained_samples: 0,
    weights_version: health.weights_version,
    pre_version: health.weights_version,
    post_version: health.weights_version,
    branch_count: health.branch_count,
    max_branches: health.max_branches,
    branches: health.branches,
    expansion_suggested: false,
    replay_loss_before: null,
    replay_loss_after: null,
    cold_start_ended: false,
    held_samples: 0,
    ...extra,
  };
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-neural-governance-e2e-'));
  const cortexDir = path.join(tempRoot, 'cortex');
  const logFile = path.join(tempRoot, 'neural-cortex.log');
  fs.mkdirSync(cortexDir, { recursive: true });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sidecar = startSidecar(pythonCandidates(), port, cortexDir, logFile, [
    '--expansion-sample-threshold',
    '2',
    '--replay-loss-threshold',
    '0',
    '--loss-rebound-ratio',
    '0',
  ]);
  let engine = null;
  let store = null;
  const BASE = Date.UTC(2026, 10, 20, 6, 0, 0);
  let now = BASE - 12 * DAY;
  let sampleSeq = 0;
  const clock = () => now;

  try {
    await waitForHealth(baseUrl, sidecar);
    const config = normalizeConfig({
      llmEnabled: false,
      fallibilityEnabled: false,
      metaEvolutionEnabled: true,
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
        minTrainBatch: 1,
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
      packageDir: ROOT,
      llm: null,
    });
    engine.init();
    const meta = engine.metaEvolver;
    check(Boolean(meta), 'meta-evolver is initialized for governance smoke');

    const facts = [
      [BASE - 10 * DAY, '初中时我养过一只黑色的兔子，它最爱躲在纸箱后面啃晒干的菜叶。'],
      [BASE - 8 * DAY, '第一次坐夜班火车去成都时，车厢里有人一直在剥橘子。'],
      [BASE - 2 * DAY, '今天把阳台上的旧花盆刷成了白色，里面种下一株薄荷。'],
      [BASE - DAY, '昨晚散步时听见街角有人在练萨克斯，回家的路上一直记得那个旋律。'],
      [BASE - 3600000, '今天在早市买了两颗青梅，摊主说再泡几天就能尝到夏天的味道。'],
    ];
    for (let index = 0; index < facts.length; index += 1) {
      now = facts[index][0];
      await engine.ingestTurn({
        session_id: `governance-${index < 2 ? 'old' : 'recent'}`,
        turn: index + 1,
        user_text: facts[index][1],
        assistant_text: '我记住了这个细节。',
      });
    }
    now = BASE;
    const episodes = store.listEpisodes();
    const addBuffered = (episode, label = 1) => {
      sampleSeq += 1;
      return store.insertNeuralTrainingSample({
        created_at: now,
        session_id: episode.session_id,
        recall_id: `governance-recall-${sampleSeq}`,
        episode_id: episode.id,
        features: engine.neuralFeatures(
          engine.neuralQueryContext(engine._neuralMemoryText(episode)),
          episode,
          now,
        ),
        label,
        weight: label ? 1 : 0.5,
        source: 'governance-smoke-test',
      });
    };

    console.log('\n# replay-loss regression auto-rolls-back and quarantines the batch');
    addBuffered(episodes[0], 1);
    const realTrain = engine.neuralClient.train.bind(engine.neuralClient);
    let armRegression = true;
    engine.neuralClient.train = async (...args) => {
      const result = await realTrain(...args);
      if (result.ok && armRegression) {
        return { ...result, replayLossBefore: 0.1, replayLoss: 0.9 };
      }
      return result;
    };
    const beforeRegressionHealth = await readHealth(baseUrl);
    const regressionDream = await engine.dream({ trigger: 'manual' });
    const regressionRecord = regressionDream.dream?.nrem?.neural_consolidation;
    check(regressionDream.ok === true, 'dream completes even when training is rejected by the quality gate');
    check(
      regressionRecord?.status === 'rolled_back' && regressionRecord?.rolled_back === true,
      'replay-loss regression is marked rolled_back',
      regressionRecord,
    );
    check(regressionRecord?.regression > 0.15, 'regression is measured as after minus before replay loss');
    check(regressionRecord?.held_samples === 1, 'the regressed batch is held for review');
    check(store.countNeuralTrainingSamples() === 0, 'held samples no longer count as pending');
    const held = store.listNeuralTrainingSamples({ includeHeld: true });
    check(
      held.length === 1
        && held[0].consumed_at === 0
        && held[0].held_at > 0
        && String(held[0].held_reason).startsWith('replay_loss_regression'),
      'held sample keeps consumed_at=0 and gets held_at/reason',
      held,
    );
    const afterRegressionHealth = await readHealth(baseUrl);
    check(
      afterRegressionHealth.weights_version === beforeRegressionHealth.weights_version
        && afterRegressionHealth.cold_start === beforeRegressionHealth.cold_start,
      'automatic rollback restores weights version and cold-start state',
      { beforeRegressionHealth, afterRegressionHealth },
    );
    check(
      fs.readFileSync(path.join(cortexDir, 'neural_replay.jsonl'), 'utf8').trim() === '',
      'automatic rollback also restores the pre-training replay snapshot',
    );
    let callsAfterHold = 0;
    engine.neuralClient.train = async (...args) => {
      callsAfterHold += 1;
      return realTrain(...args);
    };
    const heldFlush = await engine.flushNeuralTraining({ qualityGate: true });
    check(
      heldFlush.status === 'skipped' && heldFlush.skipped === 'empty' && callsAfterHold === 0,
      'held samples are not automatically retrained by the next flush',
      heldFlush,
    );
    engine.neuralClient.train = realTrain;

    console.log('\n# expansion suggestion becomes a pending proposal after two NREM nights');
    armRegression = false;
    addBuffered(episodes[1], 1);
    now = BASE + 1000;
    const firstDream = await engine.dream({ trigger: 'manual' });
    const firstConsolidation = firstDream.dream?.nrem?.neural_consolidation;
    check(firstConsolidation?.status === 'trained', 'first normal NREM night is trained', firstConsolidation);
    check(firstConsolidation?.expansion_suggested === false, 'first train with no replay does not suggest expansion');
    check(meta.pendingNeuralProposals().length === 0, 'no neural proposal is generated before a real signal');

    addBuffered(episodes[2], 0);
    now = BASE + 2000;
    const secondDream = await engine.dream({ trigger: 'manual' });
    const secondConsolidation = secondDream.dream?.nrem?.neural_consolidation;
    check(
      secondConsolidation?.status === 'trained' && secondConsolidation?.expansion_suggested === true,
      'second NREM night with replay loss suggests expansion',
      secondConsolidation,
    );
    check(secondConsolidation?.auto_expanded === false, 'dream training never auto-expands');
    let health = await readHealth(baseUrl);
    check(health.branch_count === 0 && health.max_branches === 4, 'no branch exists before explicit approval');
    const pendingExpansion = meta.pendingNeuralProposals().find((item) => item.type === 'neural_branch_expand');
    check(Boolean(pendingExpansion?.id), 'expansion proposal is pending for review');
    check(pendingExpansion?.status === 'pending' && pendingExpansion?.risk === 'low', 'proposal has pending low-risk metadata');
    const manifestPath = path.join(pendingExpansion.dir, 'manifest.json');
    check(fs.existsSync(manifestPath), 'neural proposal manifest is written under evolution_lab/proposals');
    const proposalManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    check(proposalManifest.type === 'neural_branch_expand' && proposalManifest.status === 'pending', 'manifest stores neural type and pending status');

    const duplicateExpansion = meta.proposeNeuralExpansion(meta.telemetry.neural.last);
    check(
      duplicateExpansion.changed === false
        && duplicateExpansion.skipped === 'already-pending'
        && meta.pendingNeuralProposals().filter((item) => item.type === 'neural_branch_expand').length === 1,
      'a pending expansion proposal is deduplicated',
      duplicateExpansion,
    );
    const telemetryOnDisk = JSON.parse(fs.readFileSync(meta.telemetryFile, 'utf8'));
    check(
      telemetryOnDisk.neural?.last?.dream_id === secondDream.dream.id
        && telemetryOnDisk.neural?.last?.consolidation_status === 'trained',
      'telemetry.json stores the latest neural NREM record',
      telemetryOnDisk.neural?.last,
    );
    for (const field of [
      'weights_version',
      'trained_samples',
      'replay_loss_before',
      'replay_loss_after',
      'branch_count',
      'branch_gate_stats',
      'expansion_suggested',
      'prune_candidates',
    ]) {
      check(field in (telemetryOnDisk.neural?.last || {}), `neural telemetry has ${field}`);
    }
    check(Array.isArray(telemetryOnDisk.neural?.history) && telemetryOnDisk.neural.history.length >= 2, 'neural telemetry keeps bounded dream history');
    check(engine.state().neural_cortex.pending_neural_proposals === 1, 'state exposes the pending neural proposal count');
    const neuralStatusText = meta.statusText();
    check(
      neuralStatusText.includes('神经皮层')
        && neuralStatusText.includes('待审批神经提案')
        && neuralStatusText.includes(pendingExpansion.id),
      '/evolve status text includes neural state and the pending proposal',
    );

    console.log('\n# explicit expansion approval records before/after plus snapshot information');
    const beforeExpansion = await readHealth(baseUrl);
    const expansionApproval = await meta.approveProposal(pendingExpansion.id);
    check(expansionApproval.ok === true, 'explicit expansion approval succeeds', expansionApproval);
    health = await readHealth(baseUrl);
    check(
      health.weights_version === beforeExpansion.weights_version + 1
        && health.branch_count === beforeExpansion.branch_count + 1,
      'expansion approval advances version and branch count by one',
      health,
    );
    const branchId = expansionApproval.record?.branch_id || health.branches?.[0]?.id;
    check(Boolean(branchId) && health.branches.some((branch) => branch.id === branchId), 'expanded branch is visible in health');
    const snapshotPath = expansionApproval.snapshot_path || '';
    check(
      snapshotPath === `neural_snapshots/neural_weights_v${beforeExpansion.weights_version}.pt`
        && fs.existsSync(path.join(cortexDir, snapshotPath)),
      'before version snapshot file exists and is recorded',
      snapshotPath,
    );
    const approvedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    check(
      approvedManifest.status === 'applied'
        && approvedManifest.execution?.before?.weights_version === beforeExpansion.weights_version
        && approvedManifest.execution?.after?.weights_version === health.weights_version
        && approvedManifest.execution?.snapshot_path === snapshotPath,
      'applied manifest stores before/after health and snapshot path',
      approvedManifest,
    );
    check(
      meta.evolution.neural_history[0]?.action === 'approve'
        && meta.evolution.neural_history[0]?.status === 'applied'
        && meta.evolution.neural_history[0]?.proposal_id === pendingExpansion.id,
      'approval is recorded in neural_history',
    );
    check(
      !meta.evolution.history.some((record) => record.proposal_id === pendingExpansion.id),
      'neural approval does not leak into the code/trial history',
    );
    check(fs.existsSync(meta.pendingApplyFile) === false, 'neural approval does not touch the code pending-apply file');
    check(engine.state().neural_cortex.pending_neural_proposals === 0, 'applied neural proposal leaves the pending count');

    console.log('\n# low-gate idle branch becomes prune proposal; new branches are not immediately stale');
    check(
      engine.neuralPruneCandidates(health.branches, now).length === 0,
      'new branch at created_at is not a prune candidate while pruneIdleDays=30',
    );
    engine.config.neuralCortex.pruneIdleDays = 0;
    const pruneRecorded = meta.recordNeuralDream({
      dream: { id: 'governance-prune-signal' },
      consolidation: consolidationFromHealth(health),
      rem: null,
    });
    const pruneProposal = pruneRecorded.proposals.find((item) => item.changed)?.proposal;
    check(pruneProposal?.type === 'neural_branch_prune' && pruneProposal.branch_id === branchId, 'prune proposal targets the low-gate idle branch');
    const duplicatePrune = meta.proposeNeuralPrune(pruneRecorded.record, pruneRecorded.record.prune_candidates[0]);
    check(duplicatePrune.skipped === 'already-pending', 'pending prune proposal is deduplicated per branch');
    const beforePrune = await readHealth(baseUrl);
    const pruneApproval = await meta.approveProposal(pruneProposal.id);
    check(pruneApproval.ok === true, 'explicit prune approval succeeds', pruneApproval);
    health = await readHealth(baseUrl);
    check(
      health.weights_version === beforePrune.weights_version + 1
        && health.branch_count === beforePrune.branch_count - 1
        && !health.branches.some((branch) => branch.id === branchId),
      'prune approval removes the branch and advances version',
      health,
    );
    engine.config.neuralCortex.pruneIdleDays = 30;

    console.log('\n# manual rollback-neural restores previous weights and closes the proposal loop');
    const codeHistoryBeforeManual = meta.evolution.history.length;
    const manualRollback = await meta.rollbackNeural();
    check(manualRollback.ok === true, 'manual neural rollback succeeds', manualRollback);
    health = await readHealth(baseUrl);
    check(
      health.weights_version === beforePrune.weights_version
        && health.branch_count === beforePrune.branch_count,
      'manual neural rollback restores the prior branch topology',
      health,
    );
    check(
      meta.evolution.neural_history[0]?.action === 'manual_rollback'
        && meta.evolution.neural_history[0]?.status === 'rolled_back'
        && meta.evolution.neural_history[0]?.proposal_id === pruneProposal.id,
      'manual rollback is recorded in neural_history and linked to the applied proposal',
    );
    check(
      meta.evolution.pending_proposals.find((item) => item.id === pruneProposal.id)?.status === 'rolled_back',
      'manually rolled back proposal is marked rolled_back',
    );
    check(JSON.parse(fs.readFileSync(path.join(pruneProposal.dir, 'manifest.json'), 'utf8')).status === 'rolled_back', 'manual rollback updates the proposal manifest');
    check(meta.evolution.history.length === codeHistoryBeforeManual, 'manual neural rollback leaves original evolution history untouched');

    console.log('\n# simulated lost acknowledgement after expand triggers automatic neural rollback');
    const beforeFailure = await readHealth(baseUrl);
    const synthetic = meta.recordNeuralDream({
      dream: { id: 'governance-failure-signal' },
      consolidation: consolidationFromHealth(beforeFailure, { expansion_suggested: true }),
      rem: null,
    });
    const failureProposal = synthetic.proposals.find((item) => item.changed)?.proposal;
    check(failureProposal?.type === 'neural_branch_expand', 'a fresh expansion proposal is available for failure path');
    const originalExpand = engine.neuralClient.expand.bind(engine.neuralClient);
    engine.neuralClient.expand = async (...args) => {
      const result = await originalExpand(...args);
      return result.ok
        ? { ...result, ok: false, error: 'simulated lost acknowledgement after mutation' }
        : result;
    };
    let failedApproval;
    try {
      failedApproval = await meta.approveProposal(failureProposal.id);
    } finally {
      engine.neuralClient.expand = originalExpand;
    }
    check(failedApproval.ok === false && failedApproval.rolledBack === true, 'failed postcondition triggers automatic rollback', failedApproval);
    health = await readHealth(baseUrl);
    check(
      health.weights_version === beforeFailure.weights_version
        && health.branch_count === beforeFailure.branch_count,
      'automatic neural rollback restores both version and branch count',
      { beforeFailure, health },
    );
    check(
      meta.evolution.pending_proposals.find((item) => item.id === failureProposal.id)?.status === 'failed',
      'proposal whose change was rolled back is terminal failed',
    );
    check(
      JSON.parse(fs.readFileSync(path.join(failureProposal.dir, 'manifest.json'), 'utf8')).status === 'rolled_back',
      'failed approval manifest records rolled_back execution',
    );
    check(meta.evolution.neural_history[0]?.status === 'rolled_back' && meta.evolution.neural_history[0]?.rollback_error === null, 'automatic rollback is recorded in neural_history');
    check(String(meta.evolution.last_nightmare?.text || '').includes('神经分支审批'), 'automatic rollback is also recorded as a nightmare audit note');
    check(engine.state().neural_cortex.pending_neural_proposals === 0, 'no neural proposals remain pending after the failure path');
    check(meta.evolution.history.length === codeHistoryBeforeManual, 'governance failure path does not add code/trial history');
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
  console.error('NEURAL GOVERNANCE SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
