const { normalize } = require('../utils/vectorMath');
const { logInfo, logWarn } = require('../utils/logger');

/**
 * Gemini text-embedding-004 Integration
 * Uses the Gemini API to produce 768-dimensional dense semantic embeddings.
 * Falls back to local hash-based embeddings when GEMINI_API_KEY is not set.
 */
const GEMINI_EMBEDDING_DIM = 768;
const LOCAL_EMBEDDING_DIM = 384;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || null;
const GEMINI_EMBED_URL = 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent';

/**
 * Generate a semantic embedding via Gemini text-embedding-004
 * @param {string} text
 * @returns {Promise<number[]>} Normalized 768-dimensional vector
 */
async function generateGeminiEmbedding(text) {
  const response = await fetch(`${GEMINI_EMBED_URL}?key=${GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'models/text-embedding-004',
      content: { parts: [{ text }] },
      taskType: 'RETRIEVAL_DOCUMENT'
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Gemini Embedding API error (${response.status}): ${errBody}`);
  }

  const data = await response.json();
  return data.embedding.values;
}

/**
 * Generate a query embedding (uses RETRIEVAL_QUERY task type for better search)
 * @param {string} text
 * @returns {Promise<number[]>}
 */
async function generateGeminiQueryEmbedding(text) {
  const response = await fetch(`${GEMINI_EMBED_URL}?key=${GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'models/text-embedding-004',
      content: { parts: [{ text }] },
      taskType: 'RETRIEVAL_QUERY'
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Gemini Embedding API error (${response.status}): ${errBody}`);
  }

  const data = await response.json();
  return data.embedding.values;
}

// ──────────────────────────────────────────────────────────────────────────
// Local hash-based fallback (used when GEMINI_API_KEY is not configured)
// ──────────────────────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are', 'aren\'t',
  'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by',
  'can', 'can\'t', 'cannot', 'could', 'couldn\'t', 'did', 'didn\'t', 'do', 'does', 'doesn\'t', 'doing',
  'don\'t', 'down', 'during', 'each', 'few', 'for', 'from', 'further', 'had', 'hadn\'t', 'has', 'hasn\'t',
  'have', 'haven\'t', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'isn\'t', 'it', 'its', 'itself', 'me', 'more', 'most', 'my', 'myself',
  'no', 'nor', 'not', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves',
  'out', 'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their',
  'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to',
  'too', 'under', 'until', 'up', 'very', 'was', 'wasn\'t', 'we', 'were', 'weren\'t', 'what', 'when',
  'where', 'which', 'while', 'who', 'whom', 'why', 'with', 'won\'t', 'would', 'wouldn\'t', 'you',
  'your', 'yours', 'yourself', 'yourselves'
]);

function hashString(str, seed = 0) {
  let h = seed ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 0x5bd1e995);
    h ^= h >>> 15;
  }
  return (h >>> 0);
}

function generateLocalEmbedding(text) {
  if (!text || typeof text !== 'string') {
    return new Array(LOCAL_EMBEDDING_DIM).fill(0);
  }

  const cleanText = text.toLowerCase().replace(/[^a-z0-9\s-_.]/g, ' ');
  const tokens = cleanText.split(/\s+/).filter(Boolean);
  const vector = new Array(LOCAL_EMBEDDING_DIM).fill(0);

  tokens.forEach((token, idx) => {
    const isStop = STOP_WORDS.has(token);
    const weight = isStop ? 0.2 : 1.0;

    const h1 = hashString(token, 101) % LOCAL_EMBEDDING_DIM;
    const sign1 = (hashString(token, 103) % 2 === 0) ? 1 : -1;
    vector[h1] += weight * sign1;

    if (token.length >= 3) {
      for (let i = 0; i <= token.length - 3; i++) {
        const trigram = token.substring(i, i + 3);
        const hTri = hashString(trigram, 211) % LOCAL_EMBEDDING_DIM;
        const signTri = (hashString(trigram, 223) % 2 === 0) ? 1 : -1;
        vector[hTri] += (weight * 0.4) * signTri;
      }
    }

    if (idx < 5) {
      const hPos = hashString(`pos_${token}`, 307) % LOCAL_EMBEDDING_DIM;
      vector[hPos] += weight * 0.3;
    }
  });

  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `${tokens[i]}_${tokens[i + 1]}`;
    const hBi = hashString(bigram, 401) % LOCAL_EMBEDDING_DIM;
    const signBi = (hashString(bigram, 409) % 2 === 0) ? 1 : -1;
    vector[hBi] += 0.7 * signBi;
  }

  return normalize(vector);
}

// ──────────────────────────────────────────────────────────────────────────
// Public API — auto-selects Gemini or local fallback
// ──────────────────────────────────────────────────────────────────────────

let warnedFallback = false;

function useGemini() {
  const key = (process.env.GEMINI_API_KEY || GEMINI_API_KEY || '').trim();
  return Boolean(key.length > 0 && !key.includes('your') && !key.includes('placeholder'));
}

/**
 * Generate embedding for a document chunk (async — calls Gemini when available)
 * @param {string} text
 * @returns {Promise<number[]>}
 */
async function generateEmbedding(text) {
  if (useGemini()) {
    return generateGeminiEmbedding(text);
  }
  if (!warnedFallback) {
    logWarn('[Embeddings] GEMINI_API_KEY not configured — using zero-dependency local embedding fallback');
    warnedFallback = true;
  }
  return generateLocalEmbedding(text);
}

/**
 * Generate embedding for a user query (uses RETRIEVAL_QUERY task type with Gemini)
 * @param {string} text
 * @returns {Promise<number[]>}
 */
async function generateQueryEmbedding(text) {
  if (useGemini()) {
    return generateGeminiQueryEmbedding(text);
  }
  return generateLocalEmbedding(text);
}

function getEmbeddingDim() {
  return useGemini() ? GEMINI_EMBEDDING_DIM : LOCAL_EMBEDDING_DIM;
}

module.exports = {
  GEMINI_EMBEDDING_DIM,
  LOCAL_EMBEDDING_DIM,
  generateEmbedding,
  generateQueryEmbedding,
  generateLocalEmbedding,
  getEmbeddingDim,
  useGemini
};
