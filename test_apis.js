/**
 * Automated Verification Script for FleetCo IT Helpdesk Bot
 * Direct invocation runner - works across all OS environments and CI sandboxes.
 */
const app = require('./src/server');
const { EventEmitter } = require('events');

function invokeRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    try {
      const req = new EventEmitter();
      req.method = method;
      req.url = path;
      req.headers = { 'content-type': 'application/json' };
      req.body = body || {};
      req.query = {};

      if (path.includes('?')) {
        const [base, queryString] = path.split('?');
        req.url = base;
        const params = new URLSearchParams(queryString);
        for (const [key, value] of params.entries()) {
          req.query[key] = value;
        }
      }

      const res = new EventEmitter();
      res.statusCode = 200;
      res.setHeader = () => {};
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (data) => {
        resolve({ status: res.statusCode, data });
      };
      res.send = (text) => {
        resolve({ status: res.statusCode, text });
      };

      app.handle(req, res);
    } catch (err) {
      reject(err);
    }
  });
}

async function runTests() {
  console.log('🧪 Starting FleetCo IT Helpdesk Test Suite...\n');

  try {
    // 1. Health check
    console.log('1. Testing GET /health ...');
    const health = await invokeRequest('GET', '/health');
    console.log(`   Status: ${health.status}, Generator: ${health.data.generator?.label || 'Ready'}`);
    if (health.status !== 200 || health.data.status !== 'ok') {
      throw new Error('Health check failed');
    }

    // 2. High confidence /ask test
    console.log('\n2. Testing POST /ask with high-confidence VPN question...');
    const vpnRes = await invokeRequest('POST', '/ask', { 
      question: 'How do I reset my FleetCo VPN connection?' 
    });

    console.log(`   Status: ${vpnRes.status}`);
    console.log(`   Confidence: ${vpnRes.data.confidence} (>= 0.75: ${vpnRes.data.confidence >= 0.75})`);
    console.log(`   Citation: ${vpnRes.data.source}`);
    console.log(`   Needs Escalation: ${vpnRes.data.needsEscalation}`);
    if (vpnRes.data.confidence < 0.75) {
      throw new Error(`Expected high confidence >= 0.75, got ${vpnRes.data.confidence}`);
    }

    // 3. Low confidence /ask test
    console.log('\n3. Testing POST /ask with out-of-domain low-confidence query...');
    const pizzaRes = await invokeRequest('POST', '/ask', { 
      question: 'Can I bring my pet iguana and order catering pizza for the conference room?' 
    });

    console.log(`   Status: ${pizzaRes.status}`);
    console.log(`   Confidence: ${pizzaRes.data.confidence} (< 0.75: ${pizzaRes.data.confidence < 0.75})`);
    console.log(`   Auto Escalated: ${pizzaRes.data.autoEscalated}`);
    console.log(`   Escalation Ticket ID: ${pizzaRes.data.escalationId}`);
    if (pizzaRes.data.confidence >= 0.75 || !pizzaRes.data.autoEscalated) {
      throw new Error(`Expected low confidence < 0.75 and auto-escalation, got ${pizzaRes.data.confidence}`);
    }

    // 4. Manual POST /escalate test
    console.log('\n4. Testing POST /escalate ...');
    const escRes = await invokeRequest('POST', '/escalate', { 
      question: 'MacBook screen flickering continuously', 
      reason: 'Hardware specialist check required' 
    });

    console.log(`   Status: ${escRes.status}, Ticket: #${escRes.data.escalation?.id}`);
    if (escRes.status !== 201) {
      throw new Error('POST /escalate failed');
    }

    // 5. Verify SQLite interactions table
    console.log('\n5. Testing GET /interactions ...');
    const interactionsRes = await invokeRequest('GET', '/interactions?limit=10');
    console.log(`   Interactions logged in SQLite: ${interactionsRes.data.interactions?.length}`);

    // 6. Verify SQLite escalations table
    console.log('\n6. Testing GET /escalations ...');
    const escalationsRes = await invokeRequest('GET', '/escalations?limit=10');
    console.log(`   Escalations logged in SQLite: ${escalationsRes.data.escalations?.length}`);

    console.log('\n✅ All FleetCo IT Helpdesk Bot tests passed successfully!\n');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err);
    process.exit(1);
  }
}

runTests();
