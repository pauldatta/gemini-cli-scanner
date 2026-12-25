/** Zero-dependency Gemini Developer API & Vertex AI REST client (Node 18+ fetch).
 * Auth priority:
 *  - Explicit Vertex AI flag/env (GOOGLE_GENAI_USE_VERTEXAI=true) + project -> Vertex AI
 *  - Project without API key -> Vertex AI (gcloud ADC / print-access-token / GCE metadata)
 *  - API key (opts.apiKey || GEMINI_API_KEY || GOOGLE_API_KEY) -> Gemini Developer API (via x-goog-api-key header)
 */
'use strict';

const { execFileSync } = require('node:child_process');

// Live GA & active Gemini 3.x model chains (retired previews removed)
const FAST_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
];

const SYNTHESIS_MODELS = [
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
];

const MODEL_ID_RE = /^[a-zA-Z0-9._-]+$/;
const PROJECT_ID_RE = /^[a-zA-Z0-9._:-]+$/;
const LOCATION_RE = /^[a-z0-9-]+$/;

class GeminiClientError extends Error {
  constructor(message, { status = null, model = null, isAuthError = false, retryable = false } = {}) {
    super(message);
    this.name = 'GeminiClientError';
    this.status = status;
    this.model = model;
    this.isAuthError = isAuthError;
    this.retryable = retryable;
  }
}

function validateModelId(model) {
  if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) {
    throw new GeminiClientError(`Invalid Gemini model ID: ${String(model)}`, { model });
  }
  return model;
}

function resolveModelChain(defaults, overrideModel) {
  const envOverride = overrideModel || process.env.GEMINI_MODEL || '';
  const chain = [];
  if (envOverride && MODEL_ID_RE.test(envOverride.trim())) {
    chain.push(envOverride.trim());
  }
  for (const m of defaults) {
    if (!chain.includes(m)) chain.push(m);
  }
  return chain;
}

function resolveAuthConfig(opts = {}) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  const project = opts.project || process.env.GOOGLE_CLOUD_PROJECT || '';
  const location = opts.location || process.env.GOOGLE_CLOUD_LOCATION || 'global';
  const useVertexEnv = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  const forceVertex = opts.useVertex === true || useVertexEnv === 'true' || useVertexEnv === '1';

  if (forceVertex && project) {
    return { mode: 'vertex', project, location, apiKey: null };
  }
  if (project && !apiKey) {
    return { mode: 'vertex', project, location, apiKey: null };
  }
  if (apiKey) {
    return { mode: 'developer', apiKey, project: null, location: null };
  }
  return { mode: 'none', apiKey: null, project: null, location: null };
}

function defaultGetVertexToken(fetchImpl) {
  // 1. Try gcloud ADC token first, then user access token (strict execFileSync, no shell)
  const gcloudArgsList = [
    ['auth', 'application-default', 'print-access-token'],
    ['auth', 'print-access-token'],
  ];
  for (const args of gcloudArgsList) {
    try {
      const out = execFileSync('gcloud', args, {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out) return Promise.resolve(out);
    } catch {
      // Fall through to next method
    }
  }

  // 2. Fallback to GCE metadata server when running on GCP
  return (async () => {
    try {
      const res = await fetchImpl(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          method: 'GET',
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(1500),
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (data && data.access_token) return data.access_token;
      }
    } catch {
      // Not on GCE or metadata unavailable
    }
    throw new GeminiClientError(
      'Unable to obtain Vertex AI access token (run `gcloud auth application-default login` or set GEMINI_API_KEY).',
      { status: 401, isAuthError: true }
    );
  })();
}

function buildEndpointUrl(auth, model) {
  validateModelId(model);
  if (auth.mode === 'vertex') {
    const project = auth.project;
    const location = auth.location || 'global';
    if (!PROJECT_ID_RE.test(project)) {
      throw new GeminiClientError('Invalid GOOGLE_CLOUD_PROJECT value', { isAuthError: true });
    }
    if (!LOCATION_RE.test(location)) {
      throw new GeminiClientError(`Invalid Vertex AI location: ${location}`);
    }
    const host = location === 'global'
      ? 'aiplatform.googleapis.com'
      : `${location}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
  }
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

function extractTextFromResponse(data) {
  const candidates = data?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return '';
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  // Exclude internal thinking parts (thought: true) so JSON responses stay clean
  const nonThought = parts
    .filter(p => p && !p.thought && typeof p.text === 'string')
    .map(p => p.text)
    .join('');
  if (nonThought.trim()) return nonThought.trim();
  return parts
    .filter(p => p && typeof p.text === 'string')
    .map(p => p.text)
    .join('')
    .trim();
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeErrorBody(bodyText) {
  if (!bodyText) return '';
  // Strip any accidental key/bearer echo and truncate
  return String(bodyText)
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 200);
}

/**
 * Create a reusable Gemini REST client.
 * @param {object} opts
 * @param {string} [opts.apiKey]
 * @param {string} [opts.project]
 * @param {string} [opts.location]
 * @param {boolean} [opts.useVertex]
 * @param {string} [opts.accessToken]
 * @param {Function} [opts.fetchImpl] - Injectable fetch for testing
 * @param {Function} [opts.tokenProvider] - Injectable async token provider for Vertex AI testing
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxRetries]
 * @param {number} [opts.baseDelayMs]
 */
function createGeminiClient(opts = {}) {
  const auth = resolveAuthConfig(opts);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new GeminiClientError('Node 18+ global fetch is required');
  }
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 45000;
  const maxRetries = typeof opts.maxRetries === 'number' ? opts.maxRetries : 2;
  const baseDelayMs = typeof opts.baseDelayMs === 'number' ? opts.baseDelayMs : 400;
  let cachedToken = opts.accessToken || null;

  async function getHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (auth.mode === 'vertex') {
      if (!cachedToken) {
        const provider = opts.tokenProvider || (() => defaultGetVertexToken(fetchImpl));
        cachedToken = await provider();
      }
      headers.Authorization = `Bearer ${cachedToken}`;
      headers['X-Goog-User-Project'] = auth.project;
    } else if (auth.mode === 'developer') {
      // Never send API key in URL query parameters — use header
      headers['x-goog-api-key'] = auth.apiKey;
    } else {
      throw new GeminiClientError('No Gemini API key or GCP project configured', {
        status: 401,
        isAuthError: true,
      });
    }
    return headers;
  }

  async function generateContent({
    model,
    prompt,
    temperature = 0.3,
    maxOutputTokens = 4096,
    responseMimeType = null,
    responseSchema = null,
    systemInstruction = null,
  }) {
    const url = buildEndpointUrl(auth, model);
    const generationConfig = { temperature, maxOutputTokens };
    if (responseMimeType) generationConfig.responseMimeType = responseMimeType;
    if (responseSchema) generationConfig.responseSchema = responseSchema;

    const payload = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig,
    };
    if (systemInstruction) {
      payload.systemInstruction = { parts: [{ text: systemInstruction }] };
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const headers = await getHeaders();
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
          const body = sanitizeErrorBody(await res.text().catch(() => ''));
          // Fail fast on auth errors — do NOT retry or cascade to fallback models
          throw new GeminiClientError(
            `Authentication/authorization failed (HTTP ${res.status})${body ? `: ${body}` : ''}`,
            { status: res.status, model, isAuthError: true, retryable: false }
          );
        }

        if (res.status === 429 || res.status === 503) {
          const body = sanitizeErrorBody(await res.text().catch(() => ''));
          lastErr = new GeminiClientError(
            `Transient API error (HTTP ${res.status}) on ${model}${body ? `: ${body}` : ''}`,
            { status: res.status, model, isAuthError: false, retryable: true }
          );
          if (attempt < maxRetries) {
            const delay = baseDelayMs * Math.pow(2, attempt);
            await sleep(delay);
            continue;
          }
          throw lastErr;
        }

        if (!res.ok) {
          const body = sanitizeErrorBody(await res.text().catch(() => ''));
          throw new GeminiClientError(
            `Gemini API HTTP ${res.status} on ${model}${body ? `: ${body}` : ''}`,
            { status: res.status, model, isAuthError: false, retryable: false }
          );
        }

        const data = await res.json();
        return {
          model,
          text: extractTextFromResponse(data),
          raw: data,
        };
      } catch (err) {
        if (err instanceof GeminiClientError) {
          if (err.isAuthError || !err.retryable || attempt >= maxRetries) throw err;
          lastErr = err;
          continue;
        }
        // Network / AbortError
        const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        lastErr = new GeminiClientError(
          isTimeout ? `Request timed out after ${timeoutMs}ms on ${model}` : `Network error on ${model}: ${err?.message || String(err)}`,
          { model, isAuthError: false, retryable: !isTimeout }
        );
        if (!isTimeout && attempt < maxRetries) {
          await sleep(baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr || new GeminiClientError(`Request failed on ${model}`, { model });
  }

  return {
    auth,
    generateContent,
  };
}

/**
 * Try a sequence of fallback models until one returns non-empty text (and optional parser succeeds).
 * Immediately aborts on HTTP 401/403 authentication errors instead of burning retries.
 */
async function generateWithFallback(client, models, requestOpts, { parse = null, onAttempt = null } = {}) {
  const errors = [];
  for (const model of models) {
    try {
      if (onAttempt) onAttempt({ phase: 'try', model });
      const res = await client.generateContent({ ...requestOpts, model });
      if (!res.text) {
        const emptyErr = new GeminiClientError(`Empty response from ${model}`, { model });
        errors.push(emptyErr);
        if (onAttempt) onAttempt({ phase: 'empty', model });
        continue;
      }
      const value = parse ? parse(res.text) : res.text;
      if (onAttempt) onAttempt({ phase: 'ok', model, value });
      return { model, value, text: res.text, errors };
    } catch (err) {
      errors.push(err);
      if (onAttempt) onAttempt({ phase: 'error', model, error: err });
      if (err && err.isAuthError) {
        throw err;
      }
    }
  }
  return { model: null, value: null, text: '', errors };
}

module.exports = {
  FAST_MODELS,
  SYNTHESIS_MODELS,
  GeminiClientError,
  resolveAuthConfig,
  resolveModelChain,
  buildEndpointUrl,
  extractTextFromResponse,
  createGeminiClient,
  generateWithFallback,
};
