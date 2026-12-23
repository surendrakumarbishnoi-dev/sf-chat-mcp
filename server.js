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
let cachedObjects = null;
let cachedObjectsAt = 0;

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

  const res = await fetch(`${SF_INSTANCE_URL}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Salesforce token error (${res.status}): ${rawText}`);
  }

  const data = JSON.parse(rawText);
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

  if (!rawText) return {};
  try {
    return JSON.parse(rawText);
  } catch {
    return { raw: rawText };
  }
}

async function getOrgObjects() {
  const now = Date.now();
  if (cachedObjects && now - cachedObjectsAt < 15 * 60 * 1000) {
    return cachedObjects;
  }
  const resp = await callApexRest(SF_APEX_PATH, {
    method: 'POST',
    body: JSON.stringify({ action: 'list_objects' })
  });
  cachedObjects = Array.isArray(resp.objects) ? resp.objects : [];
  cachedObjectsAt = now;
  return cachedObjects;
}

async function planSalesforceQuery(prompt, objects) {
  const compactCatalog = objects
    .slice(0, 250)
    .map((o) => `${o.apiName} (${o.label})`)
    .join(', ');

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          {
            text:
              'Map the user request to a Salesforce query JSON plan using ONLY objects from this catalog:\n' +
              compactCatalog +
              '\nReturn ONLY valid JSON with shape:\n' +
              '{"action":"list_objects"|"count"|"query","sobjectApiName":"Contact","fields":["Id","Name","CreatedDate"],' +
              '"filters":[{"field":"CreatedDate","op":"=","value":"YESTERDAY"}],"orderByField":"CreatedDate","orderByDir":"DESC","limitRows":20}\n' +
              'Allowed ops: =, !=, <, <=, >, >=, LIKE, IN.\n' +
              'CRITICAL SOQL rules for DateTime fields (CreatedDate, LastModifiedDate):\n' +
              '- NEVER use quoted date strings or ISO timestamps with quotes.\n' +
              '- For "yesterday", use literal "YESTERDAY" (unquoted in SOQL).\n' +
              '- For ranges, use SOQL literals like TODAY, THIS_MONTH, LAST_N_DAYS:30.\n' +
              'User request: ' +
              prompt
          }
        ]
      }
    ]
  });

  const cleaned = (response.text || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  let plan;
  try {
    plan = JSON.parse(cleaned);
  } catch {
    return { action: 'count', sobjectApiName: 'Contact' };
  }

  const dateLiterals = new Set([
    'YESTERDAY',
    'TODAY',
    'TOMORROW',
    'LAST_WEEK',
    'THIS_WEEK',
    'NEXT_WEEK',
    'LAST_MONTH',
    'THIS_MONTH',
    'NEXT_MONTH',
    'LAST_90_DAYS',
    'NEXT_90_DAYS'
  ]);

  if (Array.isArray(plan.filters)) {
    plan.filters = plan.filters.map((f) => {
      if (!f || typeof f.value !== 'string') return f;
      const unquoted = f.value.trim().replace(/^'+|'+$/g, '');
      const upper = unquoted.toUpperCase();
      const isLiteral =
        dateLiterals.has(upper) || /^(LAST|NEXT)_N_(DAYS|WEEKS|MONTHS):\d+$/.test(upper);

      if (isLiteral) {
        return { ...f, value: upper, isDateLiteral: true };
      }
      return { ...f, value: unquoted };
    });
  }

  return plan;
}

function normalizeRecords(records) {
  if (!Array.isArray(records)) return [];
  return records.map((row) => {
    if (Array.isArray(row?.values)) {
      const obj = {};
      for (const item of row.values) {
        if (item && item.field) {
          obj[item.field] = item.value;
        }
      }
      return obj;
    }
    return row;
  });
}

async function handleChat(req, res) {
  try {
    const message = (
      req.body?.message ||
      req.body?.prompt ||
      req.body?.question ||
      ''
    ).trim();
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const objects = await getOrgObjects();
    const plan = await planSalesforceQuery(message, objects);

    const sfResult = await callApexRest(SF_APEX_PATH, {
      method: 'POST',
      body: JSON.stringify(plan)
    });

    const normalizedData = {
      ...sfResult,
      records: normalizeRecords(sfResult?.records)
    };

    const summaryRes = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents:
        `User asked: "${message}". Plan used: ${JSON.stringify(plan)}. ` +
        `Salesforce returned: ${JSON.stringify(normalizedData).slice(0, 12000)}. Answer clearly and concisely.`
    });

    return res.json({
      reply: summaryRes.text || JSON.stringify(normalizedData),
      plan,
      data: normalizedData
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
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    hasToken: Boolean(sfAccessToken),
    cachedObjectCount: cachedObjects ? cachedObjects.length : 0
  });
});

app.post('/api/chat', handleChat);
app.post('/chat', handleChat);

app.listen(PORT, () => {
  console.log(`Gemini + MCP Salesforce chat server running on port ${PORT}`);
});
