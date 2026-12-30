const { retrieveChunks } = require('./retrieval');
const { generateGroundedAnswer } = require('./generator');
const { useGemini } = require('./embeddings');
const { logInfo, logWarn, logError } = require('../utils/logger');

/**
 * TinyFish Core Agent Layer
 * Now powered by Gemini 2.0 Flash for grounded conversational response generation.
 * Combines RAG retrieval from FleetCo's knowledge base with LLM synthesis.
 */
class TinyFishAgent {
  constructor(options = {}) {
    this.name = 'TinyFish AI Agent';
    this.confidenceThreshold = options.confidenceThreshold || 0.75;
    this.apiKey = process.env.TINYFISH_API_KEY || null;
    this.searchBaseUrl = process.env.TINYFISH_SEARCH_URL || 'https://api.search.tinyfish.ai';
    this.agentBaseUrl = process.env.TINYFISH_AGENT_URL || 'https://agent.tinyfish.ai/v1';

    // Per-session conversation memory: stores the last N turns per sessionId
    this.maxHistoryTurns = options.maxHistoryTurns || 8;
    this.maxSessions = options.maxSessions || 200;
    this.sessionHistories = new Map();
  }

  /**
   * Retrieve (or initialize) conversation history for a session
   */
  getSessionHistory(sessionId = 'default') {
    const key = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim().slice(0, 128) : 'default';
    if (!this.sessionHistories.has(key)) {
      if (this.sessionHistories.size >= this.maxSessions) {
        const oldestKey = this.sessionHistories.keys().next().value;
        this.sessionHistories.delete(oldestKey);
      }
      this.sessionHistories.set(key, []);
    }
    return { key, history: this.sessionHistories.get(key) };
  }

  /**
   * Check whether Gemini API key is available for LLM generation
   */
  hasGeminiLLM() {
    const key = process.env.GEMINI_API_KEY || '';
    return Boolean(key.trim() && !key.includes('your') && !key.includes('placeholder'));
  }

  /**
   * Check whether live TinyFish API key is available (rejecting .env.example placeholders)
   */
  hasLiveTinyFish() {
    const key = (this.apiKey || '').trim().toLowerCase();
    return Boolean(key.length > 0 && !key.includes('your') && !key.includes('placeholder'));
  }

  /**
   * Perform live search query using TinyFish Search API
   */
  async queryLiveTinyFish(query) {
    if (!this.hasLiveTinyFish()) return null;

    try {
      logInfo(`[TinyFish Live API] Searching: "${query}"`);
      const targetUrl = `${this.searchBaseUrl}/?query=${encodeURIComponent(query)}&purpose=${encodeURIComponent('FleetCo IT Helpdesk troubleshooting')}`;
      
      const response = await fetch(targetUrl, {
        method: 'GET',
        headers: {
          'X-API-Key': this.apiKey,
          'User-Agent': 'tinyfish-typescript/0.11.0',
          'X-TF-Request-Origin': 'tinyfish-js',
          'Accept': 'application/json'
        }
      });

      if (!response.ok) {
        logWarn(`[TinyFish Live API] Query returned status ${response.status}`);
        return null;
      }

      const data = await response.json();
      return data.results || [];
    } catch (err) {
      logWarn(`[TinyFish Live API] Request failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Process a user question through retrieval, LLM generation, and confidence scoring
   * @param {string} question
   * @param {string} [sessionId]
   */
  async processQuery(question, sessionId = 'default') {
    const { key: sessionKey, history: conversationHistory } = this.getSessionHistory(sessionId);

    if (!question || !question.trim()) {
      return {
        answer: 'Please enter a valid IT support inquiry.',
        confidence: 0.10,
        source: 'FleetCo IT Knowledge Base',
        retrievedChunks: [],
        needsEscalation: true,
        reason: 'Empty question provided'
      };
    }

    logInfo(`TinyFish Agent analyzing: "${question}" (Gemini LLM: ${this.hasGeminiLLM()}, Live TinyFish: ${this.hasLiveTinyFish()})`);

    // 1. Vector retrieval from local FleetCo knowledge base
    const retrievalResults = await retrieveChunks(question, 3);

    // 2. Query live TinyFish API in parallel for real-time external intelligence
    let liveTinyFishResults = [];
    if (this.hasLiveTinyFish()) {
      liveTinyFishResults = await this.queryLiveTinyFish(question) || [];
    }

    if (!retrievalResults || retrievalResults.length === 0) {
      return {
        answer: `I could not locate any relevant IT documentation for "${question}". I recommend escalating this to our human IT support team.`,
        confidence: 0.20,
        source: 'FleetCo Knowledge Base',
        retrievedChunks: [],
        needsEscalation: true,
        reason: 'No matching documentation found in knowledge base.'
      };
    }

    const topMatch = retrievalResults[0];
    const topChunk = topMatch.chunk;

    // 3. Calibrate confidence score based on semantic similarity
    const confidence = this.computeGroundingConfidence(question, topMatch);
    const needsEscalation = confidence < this.confidenceThreshold;

    // 4. Generate a grounded answer. Gemini when configured, otherwise the local model.
    let answer = '';
    let generation = null;
    const citation = `${topChunk.docName} > ${topChunk.section}`;

    try {
      generation = await generateGroundedAnswer({
        question,
        retrievedChunks: retrievalResults,
        conversationHistory
      });
      answer = generation.text;
    } catch (err) {
      logError(`[Generator] Answer generation failed: ${err.message}`);
      answer = `I retrieved related FleetCo documentation but could not generate a reply.\n\n${this.formatGroundedAnswer(topChunk)}`;
      generation = {
        provider: 'unavailable',
        model: null,
        label: 'Generation unavailable'
      };
    }

    if (confidence < 0.45) {
      answer = `I could not find FleetCo documentation that directly answers "${question}" ` +
        `(confidence **${(confidence * 100).toFixed(0)}%**, below the **75%** threshold). ` +
        `This is flagged for human IT support.\n\n` +
        `Closest generated reading of the retrieved docs:\n\n${answer}`;
    } else if (needsEscalation) {
      answer += `\n\n> **Note (${(confidence * 100).toFixed(0)}% confidence):** this may not fully cover your case. Escalate to human IT support if you still need help.`;
    }

    // If live TinyFish returned relevant reference links, append a note
    if (liveTinyFishResults.length > 0 && confidence >= this.confidenceThreshold) {
      const topExternal = liveTinyFishResults[0];
      answer += `\n\n*Additional reference:* [${topExternal.title}](${topExternal.url}) (${topExternal.site_name})`;
    }

    // 5. Update per-session conversation history for multi-turn context
    conversationHistory.push({ role: 'user', content: question });
    conversationHistory.push({ role: 'assistant', content: answer });
    // Keep only the last N turns
    if (conversationHistory.length > this.maxHistoryTurns * 2) {
      this.sessionHistories.set(sessionKey, conversationHistory.slice(-this.maxHistoryTurns * 2));
    }

    // Merge local chunks and live TinyFish chunks for inspection
    const combinedChunks = retrievalResults.map(r => ({
      id: r.chunk.id,
      docName: r.chunk.docName,
      section: r.chunk.section,
      score: r.score,
      similarity: r.similarity,
      preview: r.chunk.content.substring(0, 220) + '...'
    }));

    if (liveTinyFishResults.length > 0) {
      liveTinyFishResults.slice(0, 2).forEach((tfItem, idx) => {
        combinedChunks.push({
          id: `tinyfish-live-${idx + 1}`,
          docName: `TinyFish Live Search: ${tfItem.site_name || 'Web'}`,
          section: tfItem.title,
          score: 0.95,
          similarity: 0.95,
          preview: `${tfItem.snippet}\nSource URL: ${tfItem.url}`
        });
      });
    }

    return {
      answer,
      confidence,
      source: citation,
      retrievedChunks: combinedChunks,
      needsEscalation,
      isLiveTinyFish: this.hasLiveTinyFish(),
      isGeminiLLM: generation?.provider === 'gemini',
      generation,
      reason: needsEscalation 
        ? `Confidence score (${(confidence * 100).toFixed(0)}%) is below the required 75% threshold.` 
        : null
    };
  }

  /**
   * Calculate confidence based on vector cosine similarity, keyword coverage, and query intent.
   * Dynamically adapts whether running real neural embeddings (Gemini) or local vector embeddings.
   */
  computeGroundingConfidence(question, topMatch) {
    const qLower = question.toLowerCase();
    const cLower = topMatch.chunk.content.toLowerCase();
    const sLower = topMatch.chunk.section.toLowerCase();
    const dLower = topMatch.chunk.docName.toLowerCase();

    // Filter out common conversational stop words so common words like 'and', 'the', 'can' don't trigger false header matches
    const STOP_WORDS = new Set([
      'can', 'i', 'a', 'an', 'and', 'the', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from',
      'of', 'about', 'how', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'my', 'your', 'our', 'their', 'it', 'its', 'this', 'that', 'what', 'when',
      'where', 'which', 'who', 'whom', 'why', 'will', 'would', 'should', 'could', 'or', 'if', 'so'
    ]);

    // Significant meaningful content tokens
    const tokens = qLower
      .replace(/[^a-z0-9]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !STOP_WORDS.has(w));
    let matchedInContent = 0;
    let matchedInHeader = 0;

    tokens.forEach(t => {
      if (cLower.includes(t)) matchedInContent++;
      if (sLower.includes(t) || dLower.includes(t)) matchedInHeader++;
    });

    const tokenRatio = tokens.length > 0 ? (matchedInContent / tokens.length) : 0;
    const headerRatio = tokens.length > 0 ? (matchedInHeader / tokens.length) : 0;

    // Normalize similarity based on whether embeddings are neural or local hash
    const isNeural = useGemini();
    const rawSim = topMatch.similarity || 0;
    const normalizedSim = isNeural
      ? Math.max(0, Math.min(1, (rawSim - 0.25) / 0.55))
      : Math.max(0, Math.min(1, rawSim / 0.42));

    // Zero match / Out-of-domain check (e.g. pet iguana / pizza catering)
    if (tokenRatio === 0 && headerRatio === 0 && normalizedSim < 0.35) {
      return Number(Math.max(0.08, Math.min(0.22, rawSim * 0.4)).toFixed(2));
    }

    // Blended grounded confidence
    let score = (normalizedSim * 0.40) + (topMatch.score * 0.30) + (tokenRatio * 0.20) + (headerRatio * 0.10);

    // Boost if strong alignment with section/header and content
    if (headerRatio > 0 && tokenRatio >= 0.25) {
      score = Math.max(score, 0.82);
    } else if (headerRatio > 0 || tokenRatio >= 0.4) {
      score = Math.max(score, 0.76);
    }

    return Number(Math.min(0.96, Math.max(0.10, score)).toFixed(2));
  }

  formatGroundedAnswer(chunk) {
    return `### ${chunk.docName}\n**Section:** ${chunk.section}\n\n${chunk.content}`;
  }

  /**
   * Reset conversation history for a session (or all sessions if omitted)
   */
  resetHistory(sessionId) {
    if (typeof sessionId === 'string' && sessionId.trim()) {
      this.sessionHistories.delete(sessionId.trim().slice(0, 128));
    } else {
      this.sessionHistories.clear();
    }
  }
}

const defaultAgent = new TinyFishAgent();

module.exports = {
  TinyFishAgent,
  defaultAgent
};
