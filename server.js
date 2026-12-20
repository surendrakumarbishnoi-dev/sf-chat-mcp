import express from 'express';
import { GoogleGenAI } from '@google/genai';

const app = express();
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

const PORT = process.env.PORT || 10000;
const SF_INSTANCE_URL = (process.env.SF_INSTANCE_URL || '').replace(/\/+$/, '');
const SF_CLIENT_ID = process.env.SF_CLIENT_ID || '';
const SF_CLIENT_SECRET = process.env.SF_CLIENT_SECRET || '';
const SF_APEX_PATH = process.env.SF_APEX_PATH || '/services/apexrest/mcp/query/';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

let sfAccessToken = null;
let tokenRefreshPromise = null;

function assertSfConfig() {
  if (!SF_INSTANCE_URL || !SF_CLIENT_ID || !SF_CLIENT_SECRET) {
    throw new Error('Missing SF_INSTANCE_URL, SF_CLIENT_ID, or SF_CLIENT_SECRET in environment.');
  }
}

async function fetchClientCredentialsToken() {
  assertSfConfig();

  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: SF_CLIENT_ID,
    client_secret: SF_CLIENT_SECRET
  });

  const tokenUrl = `${SF_INSTANCE_URL}/services/oauth2/token`;
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Salesforce token error (${res.status}): ${rawText}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`Salesforce token response was not JSON: ${rawText}`);
  }

  if (!data.access_token) {
    throw new Error(`Salesforce token response missing access_token: ${rawText}`);
  }

  sfAccessToken = data.access_token;
  return sfAccessToken;
}

async function getAccessToken(forceRefresh = false) {
  if (!forceRefresh && sfAccessToken) {
    return sfAccessToken;
  }
  if (!tokenRefreshPromise) {
    tokenRefreshPromise = fetchClientCredentialsToken().finally(() => {
      tokenRefreshPromise = null;
    });
  }
  return tokenRefreshPromise;
}

async function callApexRest(path, options = {}, retried = false) {
  assertSfConfig();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${SF_INSTANCE_URL}${normalizedPath}`;

  const token = await getAccessToken(false);
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });

  const rawText = await res.text();

  if (res.status === 401 && !retried) {
    sfAccessToken = null;
    await getAccessToken(true);
    return callApexRest(normalizedPath, options, true);
  }

  if (!res.ok) {
    const err = new Error(`Salesforce ${res.status}: ${rawText}`);
    err.status = res.status;
    err.rawBody = rawText;
    throw err;
  }

  if (!rawText) {
    return {};
  }

  try {
    return JSON.parse(rawText);
  } catch {
    return { raw: rawText };
  }
}

async function planSalesforceRequest(prompt) {
  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          {
            text:
              'Convert this user request into a JSON object with {"action":"count_accounts"|"query_accounts","limit":number}. ' +
              'Return ONLY valid JSON.\nRequest: ' +
              prompt
          }
        ]
      }
    ]
  });

  const text = (response.text || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    return { action: 'count_accounts', limit: 10 };
  }
}

async function handleChat(req, res) {
  try {
    const message = (req.body?.message || req.body?.prompt || '').trim();
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const plan = await planSalesforceRequest(message);
    const sfResult = await callApexRest(SF_APEX_PATH, {
      method: 'POST',
      body: JSON.stringify(plan)
    });

    const summaryRes = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: `User asked: "${message}". Salesforce returned: ${JSON.stringify(sfResult)}. Answer concisely.`
    });

    return res.json({
      reply: summaryRes.text || JSON.stringify(sfResult),
      data: sfResult
    });
  } catch (err) {
    console.error('Chat error:', err.message);
    return res.status(err.status === 401 ? 401 : 500).json({
      error: err.message,
      details: err.rawBody || null
    });
  }
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, model: GEMINI_MODEL, hasToken: Boolean(sfAccessToken) });
});

app.post('/api/chat', handleChat);
app.post('/chat', handleChat);

app.listen(PORT, () => {
  console.log(`Gemini + MCP Salesforce chat server running on port ${PORT}`);
});
