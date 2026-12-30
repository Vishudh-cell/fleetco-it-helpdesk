const fs = require('fs');
const path = require('path');

const DEFAULT_DB_PATH = process.env.VERCEL
  ? path.join('/tmp', 'fleetco_helpdesk.db')
  : path.join(__dirname, '..', '..', 'fleetco_helpdesk.db');
const DB_PATH = process.env.DB_PATH || DEFAULT_DB_PATH;
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

let dbInstance = null;
let dbDriver = null;

function openDatabase() {
  try {
    const BetterSqlite3 = require('better-sqlite3');
    const db = new BetterSqlite3(DB_PATH);
    db.pragma('journal_mode = WAL');
    dbDriver = 'better-sqlite3';
    return db;
  } catch (err) {
    // Fallback to Node's built-in SQLite (Node 22.5+/24/26) when native addon isn't built
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL;');
    dbDriver = 'node:sqlite';
    return db;
  }
}

function getDatabase() {
  if (!dbInstance) {
    dbInstance = openDatabase();

    // Execute schema
    const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
    dbInstance.exec(schemaSql);
  }
  return dbInstance;
}

function getDatabaseDriver() {
  return dbDriver;
}

function saveInteraction({ question, answer, confidence, source }) {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO interactions (question, answer, confidence, source, timestamp)
    VALUES (?, ?, ?, ?, datetime('now'))
  `);
  const info = stmt.run(question, answer, Number(confidence), source || 'Unknown');
  return {
    id: Number(info.lastInsertRowid),
    question,
    answer,
    confidence: Number(confidence),
    source,
    timestamp: new Date().toISOString()
  };
}

function saveEscalation({ question, reason }) {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO escalations (question, reason, timestamp)
    VALUES (?, ?, datetime('now'))
  `);
  const info = stmt.run(question, reason || 'Low confidence auto-escalation');
  return {
    id: Number(info.lastInsertRowid),
    question,
    reason: reason || 'Low confidence auto-escalation',
    timestamp: new Date().toISOString()
  };
}

function getInteractions(limit = 20) {
  const db = getDatabase();
  return db.prepare(`
    SELECT id, question, answer, confidence, source, timestamp 
    FROM interactions 
    ORDER BY id DESC 
    LIMIT ?
  `).all(limit).map((row) => ({ ...row }));
}

function getEscalations(limit = 20) {
  const db = getDatabase();
  return db.prepare(`
    SELECT id, question, reason, timestamp 
    FROM escalations 
    ORDER BY id DESC 
    LIMIT ?
  `).all(limit).map((row) => ({ ...row }));
}

function getStats() {
  const db = getDatabase();
  const interactionCount = Number(db.prepare('SELECT COUNT(*) as count FROM interactions').get().count);
  const escalationCount = Number(db.prepare('SELECT COUNT(*) as count FROM escalations').get().count);
  const avgConfidence = Number(db.prepare('SELECT AVG(confidence) as avg FROM interactions').get().avg || 0);
  return {
    interactionCount,
    escalationCount,
    avgConfidence: Number(avgConfidence.toFixed(2))
  };
}

module.exports = {
  getDatabase,
  getDatabaseDriver,
  saveInteraction,
  saveEscalation,
  getInteractions,
  getEscalations,
  getStats
};
