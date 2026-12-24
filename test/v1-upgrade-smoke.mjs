/**
 * v1.3.4 -> 2.0.0 upgrade acceptance.
 *
 * Builds a real-shaped v1.3.4 runtime directory from the historical SQL schema
 * (no neural buffer tables, no dreams.neural_rem column), boots the v2.0 engine
 * and verifies byte-for-byte startup read-only behavior plus legacy reads and
 * graceful no-sidecar fallback.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { normalizeConfig } from '../lib/config.js';
import { BionicMemoryEngine } from '../lib/engine.js';
import { openStore } from '../lib/store.js';
import { ensureSoul, soulPaths } from '../lib/soul-storage.js';
import { tokenize, vectorize } from '../lib/text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LEGACY_SCHEMA = fs.readFileSync(path.join(HERE, 'fixtures', 'v134-schema.sql'), 'utf8');
const BASE = new Date(2026, 0, 2, 10, 0, 0).getTime();
const OLD_DREAM_ID = 'dream-v134-legacy';
const OLD_EPISODE_ID = 'episode-v134-sunflower';
const OLD_TEXT = '去年冬天我在旧版笔记本里夹了一片向日葵花瓣，背面写着别弄丢。';

let failures = 0;
function check(condition, message, extra) {
  if (condition) console.log(`ok - ${message}`);
  else {
    failures += 1;
    console.error(`FAIL - ${message}${extra === undefined ? '' : ` :: ${JSON.stringify(extra)}`}`);
  }
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function snapshot(files) {
  const result = {};
  for (const file of files) result[file] = digest(file);
  return result;
}

async function freeClosedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function legacyDreamMarkdown() {
  return `# 2026-01-02 梦境日记 #01

---
dream_id: ${OLD_DREAM_ID}
started_at: ${BASE - 8 * 3600000}
ended_at: ${BASE - 7 * 3600000}
trigger: manual
---

## 00:00:00（manual）

旧版梦境：一页夹着向日葵花瓣的纸，在窗台上慢慢变亮。

**余韵**：醒来时还记得墨水和花瓣的味道。
`;
}

function insertLegacyData(db) {
  const oldAt = BASE - 2 * 3600000;
  const states = {
    mood: { label: '旧版怀旧', valence: 0.12, arousal: 0.42, updated_at: oldAt },
    dream_afterglow: '旧版梦的余晖还留在纸页上。',
    dream_at: oldAt,
    curiosity_hooks: [],
    fallibility_anchors: [],
    updated_at: oldAt,
  };
  db.prepare('INSERT INTO scratchpad (id, json, updated_at) VALUES (1, ?, ?)').run(
    JSON.stringify(states),
    oldAt,
  );
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', JSON.stringify(1));
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', JSON.stringify(oldAt));
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('last_decay_at', JSON.stringify(oldAt));
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('last_dream_at', JSON.stringify(oldAt));

  const episodeText = OLD_TEXT;
  db.prepare(
    `INSERT INTO episodes (
      id, session_id, turn, t_created, t_last, s_0, e, n, k,
      level_0_raw, level_1_summary, level_2_impression, emotion_tone, source_type,
      vector, keywords, vault_ids_ref, schema_id, anchor, faded, last_exposed, last_reconsolidated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    OLD_EPISODE_ID,
    'legacy-session',
    1,
    oldAt,
    oldAt,
    18,
    1.5,
    1.1,
    1,
    episodeText,
    '旧版里夹过向日葵花瓣的笔记本',
    '旧版笔记本里的向日葵花瓣',
    '怀旧',
    'user_stated',
    JSON.stringify(vectorize(tokenize(episodeText))),
    JSON.stringify(['向日葵', '旧版', '笔记本']),
    '[]',
    null,
    0,
    0,
    0,
    0,
  );
  db.prepare(
    'INSERT INTO verbatim_vault (session_id, timestamp, speaker, exact_text, topic_tags, episode_id, turn) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'legacy-session',
    oldAt,
    'user',
    episodeText,
    '向日葵 旧版',
    OLD_EPISODE_ID,
    1,
  );
  db.prepare(
    'INSERT INTO skills (id, created_at, rule, confidence, source, hits, last_used, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'skill-v134',
    oldAt,
    '当用户问起旧版往事时，先核对当年原话再回答。',
    0.81,
    'v1.3.4-fixture',
    2,
    0,
    1,
  );
  db.prepare(
    `INSERT INTO dreams (
      id, started_at, ended_at, trigger, nrem, narrative, afterglow,
      mood_before, mood_after, temperature, model, samples, remembered_fraction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    OLD_DREAM_ID,
    BASE - 8 * 3600000,
    BASE - 7 * 3600000,
    'manual',
    JSON.stringify({ episodes: 1, sessions: 1, collapsed: 0, skills_added: 0 }),
    '旧版梦境：一页夹着向日葵花瓣的纸，在窗台上慢慢变亮。',
    '醒来时还记得墨水和花瓣的味道。',
    JSON.stringify({ label: '平静', valence: 0.1, arousal: 0.3 }),
    JSON.stringify({ label: '温和', valence: 0.3, arousal: 0.3 }),
    1.25,
    'legacy-local',
    '[]',
    0.2,
  );
  return states;
}

function writeLegacyFiles(root, scratchpad) {
  const paths = soulPaths(root);
  fs.mkdirSync(paths.cortex, { recursive: true });
  fs.mkdirSync(paths.soul, { recursive: true });
  fs.mkdirSync(paths.dreams, { recursive: true });
  fs.mkdirSync(paths.cache, { recursive: true });
  fs.mkdirSync(paths.journal, { recursive: true });

  const config = {
    initialized: true,
    name: '旧版示例名',
    user_name: '旧版称呼',
    relationship: '像翻旧相册的朋友',
    tone: '温和、直接',
    avatar: 'assets/avatar.png',
    moods: { happy: 'assets/avatar_happy.png' },
  };
  fs.writeFileSync(paths.root + path.sep + 'config.json', `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    paths.skills,
    `# Layer 4 · 核心本能

> 更新时间：2026-01-02T01:00:00.000Z
> 活跃 1 条

## 当用户问起旧版往事时，先核对当年原话再回答。

- 置信度：0.81
- 来源：v1.3.4-fixture
- 命中：2 次

（这是一份旧版手工保留的本能文件，不应在启动时被重写。）
`,
    'utf8',
  );
  const voice = {
    version: 1,
    updated_at: BASE - 86400000,
    turns: 6,
    sessions: ['legacy-session'],
    metrics: {
      turns: 6, chars: 98, sentences: 7, sentence_chars: 92, short_sentences: 3,
      space_count: 2, ellipsis_count: 1, tilde_count: 0, exclamation_count: 0,
      question_count: 2, short_burst_turns: 0, interjections: { 嗯: 2, 呀: 1 },
    },
    lexicon: {
      candidates: {},
      acquired_vocabulary: [{ word: '向日葵', count: 3, last_at: BASE - 86400000, assistant_uses: 1 }],
    },
    familiarity: {
      score: 0.34, level: '熟悉', hint: '旧版熟稔度。', turns: 6,
      shared_events: 8, resonance: 2, updated_at: BASE - 86400000,
    },
    self_discovered_voice_notes: ['旧版留下的第一条语感。'],
    organic_resonance_moments: [],
    cold_moments: [],
    last_reflection_at: BASE - 86400000,
    last_reflection_day: '2026-01-01',
    reflection_source: 'legacy',
    recent_turns: [],
  };
  fs.writeFileSync(paths.voice, `${JSON.stringify(voice, null, 2)}\n`, 'utf8');
  fs.writeFileSync(paths.scratchpad, `${JSON.stringify(scratchpad, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    paths.dreams + path.sep + '2026-01-02_#01.md',
    legacyDreamMarkdown(),
    'utf8',
  );
  fs.writeFileSync(
    paths.tier0,
    '旧版 Tier 0 静态行为规则：只核对旧档，不重写历史。\n',
    'utf8',
  );
  fs.writeFileSync(
    paths.tier1,
    '<daily_frozen_memory>\n  <procedural_skills>\n    - [本能经验] 旧版冻结条目\n  </procedural_skills>\n</daily_frozen_memory>',
    'utf8',
  );
  fs.writeFileSync(paths.dailyMeta, `${JSON.stringify({ version: 1, day: '2026-01-02', reason: 'boot' })}\n`, 'utf8');
  fs.writeFileSync(
    paths.catalog,
    '# Memory Catalog\n\n- 2026-01-01 [正常] 旧版手工目录 (对话:6轮 | 印象:1条 | 日记:有)\n',
    'utf8',
  );
  fs.writeFileSync(
    paths.journalManifest,
    `${JSON.stringify({ version: 1, last_manual_day: '', last_tenth: 0, last_level: '', sequence: 0, chapter_seq: 0, last_entry_at: 0, last_binding_at: 0 }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(paths.journalPreface, '旧版留下的不长序言，来自真实升级前的档案。\n', 'utf8');
  return paths;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v1-upgrade-'));
  const paths = soulPaths(root);
  let store = null;
  let engine = null;
  try {
    fs.mkdirSync(paths.cortex, { recursive: true });
    const db = new DatabaseSync(paths.dbFile);
    let scratchpad;
    try {
      db.exec(LEGACY_SCHEMA);
      scratchpad = insertLegacyData(db);
    } finally {
      db.close();
    }
    writeLegacyFiles(root, scratchpad);

    // Pre-upgrade shape: no neural tables and no dreams.neural_rem.
    const preDb = new DatabaseSync(paths.dbFile);
    const oldTables = preDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('neural_training_buffer','neural_intuition_buffer')")
      .all()
      .map((row) => row.name);
    const oldDreamCols = preDb.prepare('PRAGMA table_info(dreams)').all().map((row) => row.name);
    preDb.close();
    check(oldTables.length === 0, 'fixture starts as a true v1.3.4 DB without neural buffer tables', oldTables);
    check(!oldDreamCols.includes('neural_rem'), 'fixture dreams table has no neural_rem column');

    const protectedFiles = {
      config: path.join(root, 'config.json'),
      skills: paths.skills,
      voice: paths.voice,
      scratchpad: paths.scratchpad,
      dream: path.join(paths.dreams, '2026-01-02_#01.md'),
      tier0: paths.tier0,
      tier1: paths.tier1,
      catalog: paths.catalog,
      journalManifest: paths.journalManifest,
      journalPreface: paths.journalPreface,
    };
    const before = snapshot(Object.values(protectedFiles));

    // This is the real host startup preamble.
    ensureSoul({ root, tier0Source: '新版本默认规则（不应覆盖已有 Tier 0）' });
    check(
      Object.entries(protectedFiles).every(([name, file]) => digest(file) === before[file]),
      'ensureSoul leaves existing config, soul files, Tier 0 and old dream byte-identical',
    );
    const legacyConfig = JSON.parse(fs.readFileSync(protectedFiles.config, 'utf8'));
    check(!('neuralCortex' in legacyConfig) && legacyConfig.name === '旧版示例名', 'legacy config.json really has no neuralCortex and still parses');

    const endpoint = `http://127.0.0.1:${await freeClosedPort()}`;
    const config = normalizeConfig({
      llmEnabled: false,
      fallibilityEnabled: false,
      metaEvolutionEnabled: false,
      contextMetabolismEnabled: false,
      heartbeatEnabled: false,
      voiceEngineEnabled: true,
      neuralCortex: { enabled: true, endpoint, timeoutMs: 60, intuitionTimeoutMs: 60 },
    });
    store = await openStore({
      dir: paths.cortex,
      dbFile: 'memory_cortex.sqlite',
      jsonFile: 'memory_cortex.json',
    });
    engine = new BionicMemoryEngine({
      store,
      config,
      clock: () => BASE,
      dataDir: root,
      packageDir: ROOT,
      basePrompt: fs.readFileSync(paths.tier0, 'utf8'),
      llm: null,
    });
    engine.init();

    check(
      Object.entries(protectedFiles).every(([name, file]) => digest(file) === before[file]),
      'v2.0 engine init does not rewrite any v1.3.4 protected asset',
    );
    check(
      digest(protectedFiles.dream) === before[protectedFiles.dream]
        && !fs.readFileSync(protectedFiles.dream, 'utf8').includes('neural_rem'),
      'old dream markdown is untouched and still has no neural_rem metadata',
    );

    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'neural_%_buffer'")
      .all()
      .map((row) => row.name);
    const dreamCols = store.db.prepare('PRAGMA table_info(dreams)').all().map((row) => row.name);
    check(
      tables.includes('neural_training_buffer') && tables.includes('neural_intuition_buffer'),
      'v2.0 idempotently adds both neural buffer tables',
      tables,
    );
    check(dreamCols.includes('neural_rem'), 'v2.0 idempotently adds dreams.neural_rem');

    const episodes = store.listEpisodes();
    const legacyEpisode = episodes.find((episode) => episode.id === OLD_EPISODE_ID);
    check(
      episodes.length === 1
        && Boolean(legacyEpisode)
        && (legacyEpisode.level_0_raw === OLD_TEXT || store.hasVerbatim(OLD_EPISODE_ID)),
      'legacy episode survived the upgrade and its raw quote remains archived',
      episodes.map((episode) => ({
        id: episode.id,
        raw: episode.level_0_raw,
        source: episode.source_type,
        t_last: episode.t_last,
        s0: episode.s_0,
      })),
    );
    const recalled = engine.recall('向日葵花瓣', { limit: 5 });
    check(recalled.some((episode) => episode.id === OLD_EPISODE_ID), 'legacy episode is still recalled by the v2.0 engine');
    const verbatim = store.searchVerbatim({ query: '向日葵' });
    check(
      verbatim.some((row) => row.episode_id === OLD_EPISODE_ID && row.exact_text === OLD_TEXT),
      'legacy FTS5 verbatim lookup still finds the exact quote',
      verbatim,
    );
    const dreams = store.listDreams(5);
    check(
      dreams.some((dream) => dream.id === OLD_DREAM_ID && dream.narrative.includes('旧版梦境')),
      'old dream row reads normally after adding neural_rem',
    );
    check(engine.state().dreams.some((dream) => dream.id === OLD_DREAM_ID), 'state exposes the old dream without neural REM');

    engine.close();
    engine = null;
    store = null;
    check(
      Object.entries(protectedFiles).every(([name, file]) => digest(file) === before[file]),
      'closing a pristine upgraded engine also leaves the old assets byte-identical',
    );

    // Reopen in the exact upgraded state and exercise the no-sidecar path.
    store = await openStore({
      dir: paths.cortex,
      dbFile: 'memory_cortex.sqlite',
      jsonFile: 'memory_cortex.json',
    });
    engine = new BionicMemoryEngine({
      store,
      config,
      clock: () => BASE + 1000,
      dataDir: root,
      packageDir: ROOT,
      basePrompt: fs.readFileSync(paths.tier0, 'utf8'),
      llm: null,
    });
    engine.init();
    const errors = [];
    engine.logger = {
      warn() {},
      info() {},
      debug() {},
      error(...values) {
        errors.push(values.map((value) => String(value)).join(' '));
      },
    };
    const ephemeral = await engine.renderEphemeralWithNeural({
      session_id: 'legacy-session',
      query: '还记得旧版向日葵吗？',
      turn: 2,
      userAt: BASE + 1000,
    });
    check(typeof ephemeral === 'string' && ephemeral.includes('<ephemeral_subconscious_flashback>'), 'offline async context still renders the legacy ephemeral block');
    check(
      !ephemeral.includes('<neural_intuition_hint') && !ephemeral.includes('<neural_instincts'),
      'offline upgrade boot adds no neural intuition blocks',
    );
    check(engine.lastIntuition?.effective_weight === 0, 'offline intuition stays at effective weight 0');
    await engine.ingestTurn({
      session_id: 'legacy-session',
      turn: 2,
      user_text: '还记得旧版向日葵吗？',
      assistant_text: '记得，旧版笔记本里有一片向日葵花瓣。',
      user_at: BASE + 1000,
      assistant_at: BASE + 1800,
    });
    const postUpgrade = engine.state();
    check(postUpgrade.stats.episodes >= 2, 'normal dialogue still records new episodes after the upgrade');
    check(postUpgrade.neural_cortex?.state !== 'online', 'no-sidecar state is visibly in a notes/fallback mode');
    check(!postUpgrade.scratchpad.mood?.label?.includes('neural'), 'visual mood is not mutated by an offline neural step');
    const dream = await engine.dream({ trigger: 'manual' });
    check(dream.ok === true && Boolean(dream.dream), 'dream still completes gracefully with no neural service');
    check(dream.dream?.neural_rem === null || dream.dream?.neural_rem === undefined, 'offline dream has no neural REM results');
    check(
      dream.dream?.nrem?.neural_consolidation?.status === 'failed'
        || dream.dream?.nrem?.neural_consolidation?.status === 'skipped',
      'offline neural consolidation is recorded as failed/skipped rather than thrown',
      dream.dream?.nrem?.neural_consolidation,
    );
    check(engine.state().neural_cortex?.state !== 'online', 'state remains in notes mode after offline dream');
    check(errors.length === 0, 'offline path emitted no application-level error logs', errors);
  } finally {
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
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch (cleanupError) {
      console.error('V1 UPGRADE SMOKE cleanup warning:', cleanupError?.message || cleanupError);
    }
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failed assertion(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('V1 UPGRADE SMOKE ERROR', error?.stack || error);
  process.exitCode = 1;
});
