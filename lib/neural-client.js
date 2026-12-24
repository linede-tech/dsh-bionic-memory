/**
 * Dependency-free client for the optional local neural-cortex sidecar.
 *
 * Every public operation resolves to a plain result object: failures never
 * escape as thrown HTTP/timeout errors. `rerank` additionally protects the
 * conversation loop with an 80 ms total deadline by default and a simple
 * closed/open/half-open circuit breaker.
 */

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_TRAIN_TIMEOUT_MS = 15_000;
const DEFAULT_DREAM_TIMEOUT_MS = 5_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 2_000;
const CONNECTIVITY_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

function finiteNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  if (min !== undefined && number < min) return min;
  if (max !== undefined && number > max) return max;
  return number;
}

function normalizeEndpoint(value) {
  if (typeof value !== 'string' || !value.trim()) return 'http://127.0.0.1:18765';
  return value.trim().replace(/\/+$/, '');
}

function errorMessage(error) {
  return String(error?.message || error || 'unknown neural-cortex error').slice(0, 300);
}

function hasConnectivityCause(error) {
  const stack = [error];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (CONNECTIVITY_ERROR_CODES.has(current.code)) return true;
    if (current.cause) stack.push(current.cause);
    if (Array.isArray(current.errors)) stack.push(...current.errors);
  }
  return false;
}

export class NeuralClient {
  constructor({
    enabled = true,
    endpoint = 'http://127.0.0.1:18765',
    timeoutMs = 80,
    blendWeight = 0.7,
    failureThreshold = DEFAULT_FAILURE_THRESHOLD,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    trainTimeoutMs = DEFAULT_TRAIN_TIMEOUT_MS,
    dreamTimeoutMs = DEFAULT_DREAM_TIMEOUT_MS,
    controlTimeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
    intuitionEnabled = true,
    intuitionTimeoutMs = 80,
    fetchImpl = null,
    clock = () => Date.now(),
    logger = null,
  } = {}) {
    this.enabled = !(enabled === false || enabled === 0 || enabled === '0' || enabled === 'false');
    this.endpoint = normalizeEndpoint(endpoint);
    this.timeoutMs = Math.max(1, Math.round(finiteNumber(timeoutMs, 80, 1, 5000)));
    this.blendWeight = finiteNumber(blendWeight, 0.7, 0, 1);
    this.failureThreshold = Math.max(1, Math.round(finiteNumber(failureThreshold, DEFAULT_FAILURE_THRESHOLD, 1, 100)));
    this.cooldownMs = Math.max(1, finiteNumber(cooldownMs, DEFAULT_COOLDOWN_MS, 1, 24 * 3600 * 1000));
    this.trainTimeoutMs = Math.max(1, finiteNumber(trainTimeoutMs, DEFAULT_TRAIN_TIMEOUT_MS, 1, 10 * 60 * 1000));
    this.dreamTimeoutMs = Math.max(1, finiteNumber(dreamTimeoutMs, DEFAULT_DREAM_TIMEOUT_MS, 1, 10 * 60 * 1000));
    this.controlTimeoutMs = Math.max(1, finiteNumber(controlTimeoutMs, DEFAULT_CONTROL_TIMEOUT_MS, 1, 60_000));
    this.intuitionEnabled = !(intuitionEnabled === false || intuitionEnabled === 0 || intuitionEnabled === '0' || intuitionEnabled === 'false');
    this.intuitionTimeoutMs = Math.max(1, finiteNumber(intuitionTimeoutMs, 80, 1, 5000));
    this.fetchImpl = fetchImpl;
    this.clock = typeof clock === 'function' ? clock : () => Date.now();
    this.logger = logger;

    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.halfOpenInFlight = false;
    this.lastSuccessAt = 0;
    this.lastFailureAt = 0;
    this.lastError = '';
    this.lastOutcome = '';
    this.lastWeightsVersion = null;
    this.lastColdStart = null;
    this.lastEffectiveBlendWeight = null;
    this.lastLatencyMs = null;
    this.lastBranchCount = null;
    this.lastMaxBranches = null;
    this.lastExpansionSuggested = null;
    this.lastAutoExpanded = null;
    this.lastBranches = [];
    this.lastOfflineError = '';
    this.lastOfflineAt = 0;
    this.lastIntuitionState = 'unknown';
    this.lastIntuitionError = '';
    this.lastIntuitionAt = 0;
    this.lastIntuitionModelLoaded = null;
    this.lastIntuitionVersion = null;
    this.lastIntuitionColdStart = null;
    this.lastIntuitionLatencyMs = null;
    this.lastIntuitionAffect = null;
    this.lastIntuitionVoice = null;
    this.lastIntuitionLatentNorm = null;
  }

  now() {
    try {
      return Number(this.clock()) || 0;
    } catch {
      return 0;
    }
  }

  status() {
    const now = this.now();
    const circuitOpen = this.circuitOpenUntil > now;
    let state = 'unknown';
    if (!this.enabled) state = 'disabled';
    else if (circuitOpen) state = 'circuit_open';
    else if (this.lastOutcome === 'failure') state = 'degraded';
    else if (this.lastOutcome === 'success') state = 'online';
    return {
      enabled: this.enabled,
      state,
      online: state === 'online',
      degraded: state === 'degraded' || state === 'circuit_open',
      endpoint: this.endpoint,
      timeout_ms: this.timeoutMs,
      train_timeout_ms: this.trainTimeoutMs,
      dream_timeout_ms: this.dreamTimeoutMs,
      blend_weight: this.blendWeight,
      consecutive_failures: this.consecutiveFailures,
      failure_threshold: this.failureThreshold,
      cooldown_ms: this.cooldownMs,
      circuit_open_until: circuitOpen ? this.circuitOpenUntil : 0,
      last_success_at: this.lastSuccessAt,
      last_failure_at: this.lastFailureAt,
      last_error: this.lastError,
      last_weights_version: this.lastWeightsVersion,
      cold_start: this.lastColdStart,
      last_effective_blend_weight: this.lastEffectiveBlendWeight,
      last_latency_ms: this.lastLatencyMs,
      last_branch_count: this.lastBranchCount,
      last_max_branches: this.lastMaxBranches,
      last_expansion_suggested: this.lastExpansionSuggested,
      last_auto_expanded: this.lastAutoExpanded,
      last_branches: this.lastBranches,
      last_offline_error: this.lastOfflineError,
      last_offline_at: this.lastOfflineAt,
      intuition_enabled: this.enabled && this.intuitionEnabled,
      intuition_timeout_ms: this.intuitionTimeoutMs,
      intuition_state: this.enabled && this.intuitionEnabled ? this.lastIntuitionState : 'disabled',
      last_intuition_error: this.lastIntuitionError,
      last_intuition_at: this.lastIntuitionAt,
      last_intuition_model_loaded: this.lastIntuitionModelLoaded,
      last_intuition_version: this.lastIntuitionVersion,
      last_intuition_cold_start: this.lastIntuitionColdStart,
      last_intuition_latency_ms: this.lastIntuitionLatencyMs,
      last_intuition_affect: this.lastIntuitionAffect,
      last_intuition_voice: this.lastIntuitionVoice,
      last_intuition_latent_norm: this.lastIntuitionLatentNorm,
    };
  }

  _recordSuccess({
    latencyMs = null,
    weightsVersion = undefined,
    coldStart = undefined,
    effectiveBlendWeight = undefined,
    branchCount = undefined,
    maxBranches = undefined,
    expansionSuggested = undefined,
    autoExpanded = undefined,
    branches = undefined,
  } = {}) {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.halfOpenInFlight = false;
    this.lastSuccessAt = this.now();
    this.lastError = '';
    this.lastOutcome = 'success';
    this.lastOfflineError = '';
    if (weightsVersion !== undefined) this.lastWeightsVersion = weightsVersion;
    if (coldStart !== undefined) this.lastColdStart = coldStart;
    if (effectiveBlendWeight !== undefined) this.lastEffectiveBlendWeight = effectiveBlendWeight;
    if (latencyMs !== null) this.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    if (branchCount !== undefined) this.lastBranchCount = branchCount;
    if (maxBranches !== undefined) this.lastMaxBranches = maxBranches;
    if (expansionSuggested !== undefined) this.lastExpansionSuggested = expansionSuggested;
    if (autoExpanded !== undefined) this.lastAutoExpanded = autoExpanded;
    if (branches !== undefined) this.lastBranches = branches;
  }

  _noteOfflineFailure(error) {
    this.lastOfflineError = errorMessage(error);
    this.lastOfflineAt = this.now();
    if (hasConnectivityCause(error)) {
      // Connection refusal is shared signal that the local service is gone.
      // Slow timeouts/validation errors stay isolated from the rerank breaker.
      this._recordFailure(error);
    }
  }

  _recordIntuitionSuccess({
    latencyMs = null,
    version = undefined,
    coldStart = undefined,
    affect = undefined,
    voice = undefined,
    latentNorm = undefined,
  } = {}) {
    this.lastIntuitionState = coldStart === true ? 'cold_start' : 'online';
    this.lastIntuitionModelLoaded = true;
    this.lastIntuitionError = '';
    this.lastIntuitionAt = this.now();
    if (latencyMs !== null) this.lastIntuitionLatencyMs = Math.max(0, Math.round(latencyMs));
    if (version !== undefined) this.lastIntuitionVersion = version;
    if (coldStart !== undefined) this.lastIntuitionColdStart = coldStart;
    if (affect !== undefined) this.lastIntuitionAffect = affect;
    if (voice !== undefined) this.lastIntuitionVoice = voice;
    if (latentNorm !== undefined) this.lastIntuitionLatentNorm = latentNorm;
  }

  _noteIntuitionFailure(error) {
    // Deliberately independent from the recall circuit breaker. A slow
    // intuition step must never open the online rerank breaker.
    this.lastIntuitionState = 'degraded';
    this.lastIntuitionError = errorMessage(error);
    this.lastIntuitionAt = this.now();
  }

  _recordFailure(message, { latencyMs = null } = {}) {
    this.halfOpenInFlight = false;
    this.consecutiveFailures += 1;
    this.lastFailureAt = this.now();
    this.lastError = errorMessage(message);
    this.lastOutcome = 'failure';
    if (latencyMs !== null) this.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitOpenUntil = this.lastFailureAt + this.cooldownMs;
    }
  }

  _beginRerankAttempt() {
    if (!this.enabled) return { allowed: false, reason: 'disabled' };
    const now = this.now();
    if (this.circuitOpenUntil > now) return { allowed: false, reason: 'circuit_open' };
    if (this.circuitOpenUntil > 0) {
      if (this.halfOpenInFlight) return { allowed: false, reason: 'half_open_in_flight' };
      this.halfOpenInFlight = true;
      return { allowed: true, halfOpen: true };
    }
    return { allowed: true, halfOpen: false };
  }

  async _requestJson(path, { method = 'POST', body, timeoutMs }) {
    const fetchFn =
      typeof this.fetchImpl === 'function'
        ? this.fetchImpl
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
    if (!fetchFn) throw new Error('fetch is unavailable in this Node runtime');

    const startedAt = Date.now();
    const controller = new AbortController();
    const deadline = Math.max(1, Math.round(finiteNumber(timeoutMs, this.timeoutMs, 1, 10 * 60 * 1000)));
    let timer = null;
    let timedOut = false;

    const work = (async () => {
      const response = await fetchFn(`${this.endpoint}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        let detail = '';
        try {
          const parsed = JSON.parse(text);
          detail = parsed?.detail ?? parsed?.error ?? '';
        } catch {
          /* use the status alone */
        }
        const suffix = detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
        const error = new Error(`neural-cortex HTTP ${response.status}${suffix}`);
        error.statusCode = response.status;
        throw error;
      }
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('neural-cortex returned invalid JSON');
      }
    })();
    // A timed-out fetch may reject after Promise.race has already settled.
    work.catch(() => {});

    const deadlinePromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {
          /* ignore abort errors */
        }
        reject(new Error(`neural-cortex request timed out after ${deadline}ms`));
      }, deadline);
    });

    try {
      const data = await Promise.race([work, deadlinePromise]);
      return { data, latencyMs: Date.now() - startedAt };
    } catch (error) {
      if (timedOut) {
        const timeoutError = new Error(`neural-cortex request timed out after ${deadline}ms`);
        timeoutError.timedOut = true;
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _validateRerankResponse(data, candidates) {
    if (!data || typeof data !== 'object' || data.ok !== true) {
      return { ok: false, error: 'neural-cortex returned an unsuccessful rerank response' };
    }
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { ok: false, error: 'rerank requires at least one candidate' };
    }
    const expected = new Set();
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.id !== 'string' || !candidate.id) {
        return { ok: false, error: 'candidate ids must be non-empty strings' };
      }
      if (expected.has(candidate.id)) return { ok: false, error: 'duplicate candidate id in request' };
      expected.add(candidate.id);
    }
    if (!Array.isArray(data.scores) || data.scores.length !== candidates.length) {
      return { ok: false, error: 'neural-cortex returned an incomplete score list' };
    }
    const seen = new Set();
    const scores = [];
    for (const item of data.scores) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !expected.has(item.id)) {
        return { ok: false, error: 'neural-cortex returned an unknown candidate id' };
      }
      if (seen.has(item.id)) return { ok: false, error: 'neural-cortex returned a duplicate candidate id' };
      seen.add(item.id);
      const score = item.neural_score;
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
        return { ok: false, error: 'neural-cortex returned a score outside [0, 1]' };
      }
      scores.push({ id: item.id, neural_score: score });
    }
    if (seen.size !== expected.size) {
      return { ok: false, error: 'neural-cortex returned an incomplete score list' };
    }
    const weightsVersion = data.weights_version;
    if (!Number.isInteger(weightsVersion) || weightsVersion < 0) {
      return { ok: false, error: 'neural-cortex returned an invalid weights_version' };
    }
    if ('cold_start' in data && typeof data.cold_start !== 'boolean') {
      return { ok: false, error: 'neural-cortex returned a non-boolean cold_start' };
    }
    const coldStart = data.cold_start === true || weightsVersion === 0;
    return { ok: true, scores, weightsVersion, coldStart };
  }

  async rerank({ query, candidates } = {}) {
    const attempt = this._beginRerankAttempt();
    if (!attempt.allowed) {
      return { ok: false, skipped: true, reason: attempt.reason };
    }

    try {
      const { data, latencyMs } = await this._requestJson('/rerank', {
        body: { query, candidates },
        timeoutMs: this.timeoutMs,
      });
      const validated = this._validateRerankResponse(data, candidates);
      if (!validated.ok) throw new Error(validated.error);
      const effectiveBlendWeight = validated.coldStart ? 0 : this.blendWeight;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : undefined;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : undefined;
      this._recordSuccess({
        latencyMs,
        weightsVersion: validated.weightsVersion,
        coldStart: validated.coldStart,
        effectiveBlendWeight,
        branchCount,
        maxBranches,
      });
      return {
        ok: true,
        scores: validated.scores,
        weightsVersion: validated.weightsVersion,
        coldStart: validated.coldStart,
        effectiveBlendWeight,
        latencyMs,
        branchCount,
      };
    } catch (error) {
      this._recordFailure(error, { latencyMs: null });
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  _validateControlResponse(data) {
    if (!data || typeof data !== 'object' || data.ok !== true) {
      return { ok: false, error: 'neural-cortex returned an unsuccessful response' };
    }
    if (!Number.isInteger(data.weights_version) || data.weights_version < 0) {
      return { ok: false, error: 'neural-cortex returned an invalid weights_version' };
    }
    return { ok: true };
  }

  async train(samples, { allowAutoExpand = false } = {}) {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const { data, latencyMs } = await this._requestJson('/train', {
        body: { samples, allow_auto_expand: Boolean(allowAutoExpand) },
        timeoutMs: this.trainTimeoutMs,
      });
      const validated = this._validateControlResponse(data);
      if (!validated.ok) throw new Error(validated.error);
      const weightsVersion = data.weights_version;
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : undefined;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : undefined;
      this._recordSuccess({
        latencyMs,
        weightsVersion,
        coldStart,
        effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
        branchCount,
        maxBranches,
        expansionSuggested:
          typeof data.expansion_suggested === 'boolean' ? data.expansion_suggested : undefined,
        autoExpanded: typeof data.auto_expanded === 'boolean' ? data.auto_expanded : undefined,
      });
      return {
        ok: true,
        weightsVersion,
        trainedWeightsVersion: Number.isInteger(data.trained_weights_version)
          ? data.trained_weights_version
          : weightsVersion,
        coldStart,
        samplesReceived: data.samples_received,
        replaySamples: data.replay_samples,
        samplesUsed: data.samples_used,
        loss: data.loss,
        replayLoss: data.replay_loss ?? null,
        replayLossBefore: data.replay_loss_before ?? null,
        totalTrainingSamples: Number.isInteger(data.total_training_samples)
          ? data.total_training_samples
          : undefined,
        expansionSuggested:
          typeof data.expansion_suggested === 'boolean' ? data.expansion_suggested : undefined,
        autoExpanded: typeof data.auto_expanded === 'boolean' ? data.auto_expanded : undefined,
        autoExpandedBranchId: data.auto_expanded_branch_id ?? null,
        branchCount,
        maxBranches,
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async rollback() {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const { data, latencyMs } = await this._requestJson('/rollback', {
        body: {},
        timeoutMs: this.controlTimeoutMs,
      });
      const validated = this._validateControlResponse(data);
      if (!validated.ok) throw new Error(validated.error);
      const weightsVersion = data.weights_version;
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : undefined;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : undefined;
      this._recordSuccess({
        latencyMs,
        weightsVersion,
        coldStart,
        effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
        branchCount,
        maxBranches,
      });
      return {
        ok: true,
        weightsVersion,
        coldStart,
        rolledBackFrom: data.rolled_back_from,
        branchCount,
        maxBranches,
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async health() {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const { data, latencyMs } = await this._requestJson('/health', {
        method: 'GET',
        timeoutMs: this.controlTimeoutMs,
      });
      if (!data || data.ok !== true || typeof data.model_loaded !== 'boolean') {
        throw new Error('neural-cortex returned an invalid health response');
      }
      const weightsVersion = Number.isInteger(data.weights_version) ? data.weights_version : null;
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : null;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : null;
      const branches = Array.isArray(data.branches) ? data.branches : [];
      const rawIntuition =
        data.intuition && typeof data.intuition === 'object' ? data.intuition : null;
      const intuition = rawIntuition
        ? {
            ok: rawIntuition.ok === true && rawIntuition.model_loaded === true,
            modelLoaded: rawIntuition.model_loaded === true,
            weightsVersion: Number.isInteger(rawIntuition.weights_version)
              ? rawIntuition.weights_version
              : null,
            coldStart:
              rawIntuition.cold_start === true
              || rawIntuition.weights_version === 0,
            trained: rawIntuition.trained === true,
            latentUpdatedAt: Number(rawIntuition.latent_updated_at) || 0,
            featureDim: Number.isInteger(rawIntuition.feature_dim)
              ? rawIntuition.feature_dim
              : null,
            hiddenDim: Number.isInteger(rawIntuition.hidden_dim)
              ? rawIntuition.hidden_dim
              : null,
            error: rawIntuition.error ? String(rawIntuition.error) : '',
          }
        : null;
      if (intuition) {
        this.lastIntuitionVersion = intuition.weightsVersion;
        this.lastIntuitionColdStart = intuition.coldStart;
        this.lastIntuitionModelLoaded = intuition.modelLoaded === true;
        if (intuition.ok) this.lastIntuitionState = intuition.coldStart ? 'cold_start' : 'online';
        else if (intuition.error) this.lastIntuitionError = intuition.error;
      }
      if (data.model_loaded === true && data.ok === true) {
        this._recordSuccess({
          latencyMs,
          weightsVersion: weightsVersion ?? undefined,
          coldStart,
          effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
          branchCount: branchCount ?? undefined,
          maxBranches: maxBranches ?? undefined,
          branches,
        });
      }
      return {
        ok: data.ok === true && data.model_loaded === true,
        modelLoaded: data.model_loaded,
        weightsVersion,
        coldStart,
        branchCount,
        maxBranches,
        branches,
        intuition,
        status: data.status || '',
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async remDream(payload, { timeoutMs = this.dreamTimeoutMs } = {}) {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const { data, latencyMs } = await this._requestJson('/rem-dream', {
        body: payload,
        timeoutMs,
      });
      if (!data || typeof data !== 'object' || data.ok !== true) {
        throw new Error('neural-cortex returned an unsuccessful rem-dream response');
      }
      const weightsVersion = data.weights_version;
      if (!Number.isInteger(weightsVersion) || weightsVersion < 0) {
        throw new Error('neural-cortex returned an invalid weights_version');
      }
      if (!Array.isArray(data.pairs)) {
        throw new Error('neural-cortex returned an invalid pairs list');
      }
      for (const pair of data.pairs) {
        if (
          !pair
          || typeof pair !== 'object'
          || typeof pair.seed_id !== 'string'
          || typeof pair.anchor_id !== 'string'
          || typeof pair.collided_id !== 'string'
          || typeof pair.latent_similarity !== 'number'
          || !Number.isFinite(pair.latent_similarity)
          || typeof pair.raw_cosine_similarity !== 'number'
          || !Number.isFinite(pair.raw_cosine_similarity)
        ) {
          throw new Error('neural-cortex returned an invalid rem-dream pair');
        }
      }
      if (!Number.isInteger(data.seed_used) || data.seed_used < 0) {
        throw new Error('neural-cortex returned an invalid seed_used');
      }
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : null;
      const activeBranches = Array.isArray(data.active_branches)
        ? data.active_branches.filter((item) => typeof item === 'string')
        : [];
      this._recordSuccess({
        latencyMs,
        weightsVersion,
        coldStart,
        effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
        branchCount: branchCount ?? undefined,
      });
      return {
        ok: true,
        weightsVersion,
        coldStart,
        seedUsed: data.seed_used,
        pairs: data.pairs,
        activeBranches,
        branchCount,
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async intuitionStep(payload = {}) {
    if (!this.enabled || !this.intuitionEnabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    try {
      const turnFeatures = payload.turnFeatures ?? payload.turn_features;
      const instincts = payload.instincts ?? [];
      const dryRun = payload.dryRun ?? payload.dry_run ?? false;
      const { data, latencyMs } = await this._requestJson('/intuition/step', {
        body: { turn_features: turnFeatures, instincts, dry_run: dryRun },
        timeoutMs: this.intuitionTimeoutMs,
      });
      if (!data || data.ok !== true) throw new Error('neural-cortex returned an unsuccessful intuition step');
      if (!Number.isInteger(data.intuition_version) || data.intuition_version < 0) {
        throw new Error('neural-cortex returned an invalid intuition_version');
      }
      if (typeof data.cold_start !== 'boolean') throw new Error('neural-cortex returned an invalid intuition cold_start');
      if (!data.affect || typeof data.affect !== 'object' || !data.voice || typeof data.voice !== 'object') {
        throw new Error('neural-cortex returned invalid affect/voice');
      }
      const affect = {};
      for (const [key, min, max] of [
        ['valence', -1, 1],
        ['arousal', 0, 1],
        ['curiosity', 0, 1],
        ['sleepiness', 0, 1],
      ]) {
        const value = data.affect[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
          throw new Error(`neural-cortex returned invalid affect.${key}`);
        }
        affect[key] = value;
      }
      const voice = {};
      for (const key of ['directness', 'warmth', 'playfulness', 'mirroring']) {
        const value = data.voice[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
          throw new Error(`neural-cortex returned invalid voice.${key}`);
        }
        voice[key] = value;
      }
      if (!Array.isArray(data.instinct_scores) || data.instinct_scores.length !== instincts.length) {
        throw new Error('neural-cortex returned an invalid instinct_scores list');
      }
      if (!data.instinct_scores.every((item, index) => item?.id === instincts[index]?.id)) {
        throw new Error('neural-cortex returned instinct scores in a mismatched order');
      }
      const scores = new Map();
      for (const item of data.instinct_scores) {
        if (!item || typeof item.id !== 'string' || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.score < 0 || item.score > 1) {
          throw new Error('neural-cortex returned an invalid instinct score');
        }
        scores.set(item.id, item.score);
      }
      if (scores.size !== data.instinct_scores.length || !instincts.every((item) => scores.has(item.id))) {
        throw new Error('neural-cortex returned mismatched instinct ids');
      }
      if (typeof data.latent_norm !== 'number' || !Number.isFinite(data.latent_norm)) {
        throw new Error('neural-cortex returned an invalid latent_norm');
      }
      this._recordIntuitionSuccess({
        latencyMs,
        version: data.intuition_version,
        coldStart: data.cold_start,
        affect,
        voice,
        latentNorm: data.latent_norm,
      });
      return {
        ok: true,
        intuitionVersion: data.intuition_version,
        weightsVersion: data.intuition_version,
        coldStart: data.cold_start,
        affect,
        voice,
        instinctScores: data.instinct_scores.map((item) => ({ id: item.id, score: item.score })),
        latentNorm: data.latent_norm,
        latentUpdatedAt: Number.isInteger(data.latent_updated_at) ? data.latent_updated_at : null,
        latencyMs,
      };
    } catch (error) {
      this._noteIntuitionFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async intuitionTrain(samples) {
    if (!this.enabled || !this.intuitionEnabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    try {
      const { data, latencyMs } = await this._requestJson('/intuition/train', {
        body: { samples },
        timeoutMs: this.trainTimeoutMs,
      });
      if (!data || data.ok !== true) throw new Error('neural-cortex returned an unsuccessful intuition train');
      if (
        !Number.isInteger(data.pre_version)
        || !Number.isInteger(data.post_version)
        || data.post_version !== data.pre_version + 1
      ) {
        throw new Error('neural-cortex returned invalid intuition versions');
      }
      const optionalNumber = (value) =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
      const coldStart = data.cold_start === true || data.post_version === 0;
      this._recordIntuitionSuccess({
        latencyMs,
        version: data.post_version,
        coldStart,
      });
      return {
        ok: true,
        preVersion: data.pre_version,
        postVersion: data.post_version,
        weightsVersion: data.post_version,
        intuitionVersion: data.post_version,
        trainedSamples: Number(data.trained_samples) || 0,
        replaySamples: Number(data.replay_samples) || 0,
        loss: optionalNumber(data.loss),
        replayLossBefore: optionalNumber(data.replay_loss_before),
        replayLossAfter: optionalNumber(data.replay_loss_after),
        coldStart,
        snapshotSaved: data.snapshot_saved === true,
        latencyMs,
      };
    } catch (error) {
      this._noteIntuitionFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async intuitionSleep(payload = {}) {
    if (!this.enabled || !this.intuitionEnabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    try {
      const body = {};
      if (payload.decay !== undefined) body.decay = payload.decay;
      if (payload.afterglowWeight !== undefined) body.afterglow_weight = payload.afterglowWeight;
      if (payload.afterglow_weight !== undefined) body.afterglow_weight = payload.afterglow_weight;
      const vector = payload.remAfterglowVector ?? payload.rem_afterglow_vector;
      if (vector !== undefined && vector !== null) body.rem_afterglow_vector = vector;
      const { data, latencyMs } = await this._requestJson('/intuition/sleep', {
        body,
        timeoutMs: this.dreamTimeoutMs,
      });
      if (!data || data.ok !== true) throw new Error('neural-cortex returned an unsuccessful intuition sleep');
      if (
        typeof data.latent_norm_after !== 'number'
        || !Number.isFinite(data.latent_norm_after)
        || typeof data.latent_norm_before !== 'number'
        || !Number.isFinite(data.latent_norm_before)
        || typeof data.rem_afterglow_used !== 'boolean'
        || typeof data.cold_start !== 'boolean'
      ) {
        throw new Error('neural-cortex returned an invalid latent_norm_after');
      }
      const coldStart = data.cold_start === true;
      this._recordIntuitionSuccess({
        latencyMs,
        version: Number.isInteger(data.intuition_version) ? data.intuition_version : undefined,
        coldStart,
        latentNorm: data.latent_norm_after,
      });
      return {
        ok: true,
        intuitionVersion: Number.isInteger(data.intuition_version) ? data.intuition_version : null,
        coldStart,
        latentNormBefore: Number(data.latent_norm_before) || 0,
        latentNormAfter: data.latent_norm_after,
        latentUpdatedAt: Number.isInteger(data.latent_updated_at) ? data.latent_updated_at : null,
        remAfterglowUsed: data.rem_afterglow_used === true,
        decay: Number(data.decay) || 0,
        afterglowWeight: Number(data.afterglow_weight) || 0,
        latencyMs,
      };
    } catch (error) {
      this._noteIntuitionFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async intuitionRollback() {
    if (!this.enabled || !this.intuitionEnabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    try {
      const { data, latencyMs } = await this._requestJson('/intuition/rollback', {
        body: {},
        timeoutMs: this.controlTimeoutMs,
      });
      if (!data || data.ok !== true || !Number.isInteger(data.weights_version)) {
        throw new Error('neural-cortex returned an invalid intuition rollback response');
      }
      const coldStart = data.cold_start === true || data.weights_version === 0;
      this._recordIntuitionSuccess({ latencyMs, version: data.weights_version, coldStart });
      return {
        ok: true,
        weightsVersion: data.weights_version,
        intuitionVersion: data.weights_version,
        rolledBackFrom: data.rolled_back_from ?? null,
        coldStart,
        latentRetained: data.latent_retained === true,
        latencyMs,
      };
    } catch (error) {
      this._noteIntuitionFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error) };
    }
  }

  async expand({ name = undefined, freezeTrunk = false } = {}) {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const body = {};
      if (name !== undefined) body.name = name;
      if (freezeTrunk) body.freeze_trunk = true;
      const { data, latencyMs } = await this._requestJson('/expand', {
        body,
        timeoutMs: this.controlTimeoutMs,
      });
      const validated = this._validateControlResponse(data);
      if (!validated.ok) throw new Error(validated.error);
      if (typeof data.branch_id !== 'string' || !data.branch_id) {
        throw new Error('neural-cortex returned an invalid branch_id');
      }
      const weightsVersion = data.weights_version;
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : undefined;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : undefined;
      this._recordSuccess({
        latencyMs,
        weightsVersion,
        coldStart,
        effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
        branchCount,
        maxBranches,
      });
      return {
        ok: true,
        weightsVersion,
        branchId: data.branch_id,
        branchCount,
        maxBranches,
        coldStart,
        previousVersion: data.previous_version,
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error), statusCode: error?.statusCode };
    }
  }

  async prune(branchId, { minInactiveSeconds = undefined } = {}) {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    try {
      const body = { branch_id: branchId };
      if (minInactiveSeconds !== undefined) body.min_inactive_seconds = minInactiveSeconds;
      const { data, latencyMs } = await this._requestJson('/prune', {
        body,
        timeoutMs: this.controlTimeoutMs,
      });
      const validated = this._validateControlResponse(data);
      if (!validated.ok) throw new Error(validated.error);
      const weightsVersion = data.weights_version;
      const coldStart = data.cold_start === true || weightsVersion === 0;
      const branchCount = Number.isInteger(data.branch_count) ? data.branch_count : undefined;
      const maxBranches = Number.isInteger(data.max_branches) ? data.max_branches : undefined;
      this._recordSuccess({
        latencyMs,
        weightsVersion,
        coldStart,
        effectiveBlendWeight: coldStart ? 0 : this.blendWeight,
        branchCount,
        maxBranches,
      });
      return {
        ok: true,
        weightsVersion,
        branchId: data.branch_id,
        branchCount,
        maxBranches,
        coldStart,
        previousVersion: data.previous_version,
        latencyMs,
      };
    } catch (error) {
      this._noteOfflineFailure(error);
      return { ok: false, reason: 'request_failed', error: errorMessage(error), statusCode: error?.statusCode };
    }
  }

  close() {
    /* fetch keeps no persistent sockets of our own */
  }
}

export default NeuralClient;
