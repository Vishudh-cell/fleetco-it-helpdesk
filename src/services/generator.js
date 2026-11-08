const path = require('path');
const { logInfo, logWarn, logError } = require('../utils/logger');

/**
 * Grounded Answer Generation Service
 * Supports:
 * 1. Gemini 2.0 Flash (Cloud LLM) - activated when GEMINI_API_KEY is present
 * 2. Optional Local HuggingFace Transformers (Flan-T5) - if installed and configured
 * 3. Structured RAG Synthesis Engine (Zero-dependency offline fallback)
 */

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const LOCAL_MODEL = process.env.LOCAL_LLM_MODEL || 'Xenova/flan-t5-small';
const CACHE_DIR = path.resolve(__dirname, '../../.cache/hf');

let pipelinePromise = null;
let localReady = false;
let activeBackend = 'fallback';

function geminiConfigured() {
  const key = (process.env.GEMINI_API_KEY || GEMINI_API_KEY).trim();
  return key.length > 0 && !key.includes('your') && !key.includes('placeholder');
}

function preferredBackend() {
  const mode = (process.env.GENERATOR_MODE || 'auto').toLowerCase();
  if (mode === 'gemini') return 'gemini';
  if (mode === 'local') return 'local';
  if (mode === 'fallback') return 'fallback';
  return geminiConfigured() ? 'gemini' : 'fallback';
}

function getGeneratorStatus() {
  const backend = preferredBackend();
  return {
    backend: activeBackend || backend,
    model: backend === 'gemini' ? GEMINI_MODEL : (backend === 'local' ? LOCAL_MODEL : 'structured-rag-synthesizer'),
    label: backend === 'gemini' ? 'Google Gemini 2.0 Flash' : (backend === 'local' ? 'Local Flan-T5' : 'Deterministic RAG Synthesizer'),
    ready: backend === 'gemini' ? geminiConfigured() : (backend === 'local' ? localReady : true),
    generative: backend === 'gemini' || localReady
  };
}

function buildContext(retrievedChunks) {
  return retrievedChunks
    .map((result, index) => {
      const chunk = result.chunk;
      const body = chunk.content.replace(/\s+/g, ' ').trim();
      return `[Source ${index + 1}: ${chunk.docName} > ${chunk.section}]\n${body}`;
    })
    .join('\n\n');
}

function buildHistory(conversationHistory) {
  if (!conversationHistory || conversationHistory.length === 0) return '';
  return conversationHistory
    .slice(-4)
    .map((turn) => `${turn.role === 'user' ? 'Employee' : 'IT Specialist'}: ${turn.content}`)
    .join('\n');
}

/**
 * Cloud Generation using Gemini 2.0 Flash
 */
async function generateWithGemini(question, retrievedChunks, conversationHistory) {
  const apiKey = (process.env.GEMINI_API_KEY || GEMINI_API_KEY).trim();
  const history = buildHistory(conversationHistory);
  
  const systemInstruction = 
    "You are FleetCo's Tier-1 IT Support Specialist. Your mission is to provide clear, actionable, " +
    "and empathetic troubleshooting guidance strictly grounded in the provided FleetCo documentation.\n\n" +
    "Core Guidelines:\n" +
    "1. Ground all solutions strictly in the provided sources. Cite document sections when giving instructions.\n" +
    "2. If the user's issue cannot be resolved with the provided context, politely say so and recommend human escalation.\n" +
    "3. Structure troubleshooting into clear numbered steps.\n" +
    "4. For follow-up questions, reference prior context from the conversation history.\n" +
    "5. Keep the tone professional, friendly, and concise.";

  const prompt = `${systemInstruction}\n\n` +
    `=== FLEETCO KNOWLEDGE BASE CONTEXT ===\n${buildContext(retrievedChunks)}\n\n` +
    (history ? `=== CONVERSATION HISTORY ===\n${history}\n\n` : '') +
    `=== EMPLOYEE INQUIRY ===\n${question}\n\n` +
    `=== YOUR RESPONSE (Formatted in clean Markdown) ===`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.25,
        maxOutputTokens: 1024,
        topP: 0.85
      }
    })
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errBody.slice(0, 300)}`);
  }

  const data = await response.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((part) => part.text || '').join('').trim();
  if (!text) throw new Error('Gemini returned an empty response');
  return text;
}

/**
 * Optional local pipeline loader (only used if explicitly requested and package installed)
 */
async function loadLocalPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      try {
        const { pipeline, env } = await import('@huggingface/transformers');
        env.cacheDir = CACHE_DIR;
        env.allowLocalModels = true;
        const generator = await pipeline('text2text-generation', LOCAL_MODEL, { dtype: 'q8' });
        localReady = true;
        logInfo(`[Generator] Local model ready (${LOCAL_MODEL})`);
        return generator;
      } catch (err) {
        pipelinePromise = null;
        localReady = false;
        throw err;
      }
    })();
  }
  return pipelinePromise;
}

/**
 * Deterministic, structured RAG synthesis fallback
 * Used when no LLM API key is present and transformers is not installed.
 * Synthesizes a structured answer from retrieved chunks rather than dumping raw markdown.
 */
function generateStructuredRAGAnswer(question, retrievedChunks, conversationHistory) {
  if (!retrievedChunks || retrievedChunks.length === 0) {
    return "I could not locate relevant FleetCo IT policies or troubleshooting steps for your inquiry. Please escalate to human IT support.";
  }

  const topMatch = retrievedChunks[0];
  const chunk = topMatch.chunk;
  const secondary = retrievedChunks.length > 1 ? retrievedChunks[1].chunk : null;

  // Extract actionable steps / bullet points from chunk content
  const lines = chunk.content.split('\n').map(l => l.trim()).filter(Boolean);
  const actionableLines = lines.filter(l => 
    l.startsWith('1.') || l.startsWith('2.') || l.startsWith('3.') || 
    l.startsWith('4.') || l.startsWith('5.') || l.startsWith('-') || l.startsWith('*')
  );

  let response = `Based on FleetCo's **${chunk.docName}** (*${chunk.section}*):\n\n`;

  if (actionableLines.length > 0) {
    response += `Here are the recommended steps to resolve this:\n\n`;
    response += actionableLines.join('\n') + '\n\n';
  } else {
    response += `${chunk.content}\n\n`;
  }

  if (secondary && secondary.docName !== chunk.docName) {
    response += `💡 *Related documentation:* **${secondary.docName}** (*${secondary.section}*) provides additional context if needed.\n`;
  }

  return response.trim();
}

/**
 * Service warmup on server startup
 */
function warmupGenerator() {
  const backend = preferredBackend();

  if (backend === 'gemini') {
    activeBackend = 'gemini';
    logInfo(`[Generator] Using Google ${GEMINI_MODEL} for answer generation`);
    return Promise.resolve(getGeneratorStatus());
  }

  if (backend === 'local') {
    return loadLocalPipeline()
      .then(() => {
        activeBackend = 'local';
        return getGeneratorStatus();
      })
      .catch((err) => {
        logWarn(`[Generator] Local HuggingFace model unavailable (${err.message}). Using Structured RAG Synthesizer.`);
        activeBackend = 'fallback';
        return getGeneratorStatus();
      });
  }

  activeBackend = 'fallback';
  logInfo(`[Generator] Running in zero-dependency Structured RAG mode (set GEMINI_API_KEY to enable Gemini 2.0 Flash)`);
  return Promise.resolve(getGeneratorStatus());
}

/**
 * Generate a grounded helpdesk answer from retrieved chunks.
 * @returns {Promise<{text: string, provider: string, model: string, label: string}>}
 */
async function generateGroundedAnswer({ question, retrievedChunks, conversationHistory }) {
  const backend = preferredBackend();

  if (backend === 'gemini') {
    try {
      const text = await generateWithGemini(question, retrievedChunks, conversationHistory);
      activeBackend = 'gemini';
      return {
        text,
        provider: 'gemini',
        model: GEMINI_MODEL,
        label: 'Google Gemini 2.0 Flash'
      };
    } catch (err) {
      logWarn(`[Generator] Gemini generation failed: ${err.message}. Falling back to structured RAG.`);
    }
  }

  if (backend === 'local' && localReady) {
    try {
      const generator = await loadLocalPipeline();
      const context = buildContext(retrievedChunks).slice(0, 1200);
      const prompt = `Answer the question based on documentation: ${context} Question: ${question}`;
      const output = await generator(prompt, { max_new_tokens: 150 });
      const text = Array.isArray(output) ? output[0]?.generated_text : output?.generated_text;
      if (text && text.trim()) {
        activeBackend = 'local';
        return {
          text: text.trim(),
          provider: 'local',
          model: LOCAL_MODEL,
          label: 'Local Flan-T5'
        };
      }
    } catch (err) {
      logWarn(`[Generator] Local model inference failed: ${err.message}`);
    }
  }

  // Graceful zero-dependency structured fallback
  activeBackend = 'fallback';
  const text = generateStructuredRAGAnswer(question, retrievedChunks, conversationHistory);
  return {
    text,
    provider: 'fallback',
    model: 'structured-synthesizer',
    label: 'Structured RAG Synthesizer'
  };
}

module.exports = {
  generateGroundedAnswer,
  getGeneratorStatus,
  warmupGenerator,
  geminiConfigured
};
