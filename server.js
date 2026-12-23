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
const FALLBACK_TIMEZONE = process.env.ORG_TIMEZONE || 'Asia/Kolkata';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

let sfAccessToken = null;
let tokenRefreshPromise = null;
let cachedObjects = null;
let cachedObjectsAt = 0;
let cachedTimeZone = null;
let cachedTimeZoneAt = 0;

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

async function callSalesforceRest(path, options = {}, retried = false) {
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
    return callSalesforceRest(normalizedPath, options, true);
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

async function callApexRest(path, options = {}) {
  return callSalesforceRest(path, options);
}

async function getOrgTimeZone() {
  const now = Date.now();
  if (cachedTimeZone && now - cachedTimeZoneAt < 15 * 60 * 1000) {
    return cachedTimeZone;
  }

  try {
    const soql = encodeURIComponent('SELECT TimeZoneSidKey FROM Organization LIMIT 1');
    const resp = await callSalesforceRest(`/services/data/v62.0/query/?q=${soql}`, {
      method: 'GET'
    });
    const tz = resp?.records?.[0]?.TimeZoneSidKey;
    if (tz && typeof tz === 'string') {
      cachedTimeZone = tz;
      cachedTimeZoneAt = now;
      return tz;
    }
  } catch (err) {
    console.warn('Org timezone lookup failed, using fallback:', err.message);
  }

  return FALLBACK_TIMEZONE;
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

function isGeneralQuestion(message) {
  const q = message.toLowerCase();
  const sfKeywords = [
    'contact', 'account', 'lead', 'opportunity', 'case', 'task', 'event',
    'record', 'records', 'object', 'objects', 'org', 'salesforce', 'soql',
    'created', 'modified', 'owner', 'count', 'list'
  ];
  const hasSfContext = sfKeywords.some((k) => q.includes(k));
  if (hasSfContext) return false;

  return (
    q.startsWith('what is the date') ||
    q.startsWith('what date') ||
    q.startsWith('what time') ||
    q.includes('date of yesterday') ||
    q.includes('date of today') ||
    q.includes('who are you') ||
    q.includes('help')
  );
}

function getTimezoneOffsetMinutes(timeZone, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset'
  }).formatToParts(date);
  const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT';
  const match = tzPart.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/i);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2] || 0);
  const mins = Number(match[3] || 0);
  return sign * (hours * 60 + mins);
}

function getLocalCalendarParts(timeZone, date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short'
  });
  const map = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    weekday: weekdayMap[map.weekday] ?? 0
  };
}

function localMidnightToUtcIso(year, month, day, timeZone) {
  const utcGuess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  const offsetMinutes = getTimezoneOffsetMinutes(timeZone, utcGuess);
  const adjusted = new Date(utcGuess.getTime() - offsetMinutes * 60 * 1000);
  const offsetAfter = getTimezoneOffsetMinutes(timeZone, adjusted);
  return new Date(utcGuess.getTime() - offsetAfter * 60 * 1000).toISOString();
}

function addDaysToParts(year, month, day, deltaDays) {
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate()
  };
}

function buildDateRangeFilters(field, kind, timeZone) {
  const today = getLocalCalendarParts(timeZone, new Date());

  if (kind === 'today') {
    const start = addDaysToParts(today.year, today.month, today.day, 0);
    const end = addDaysToParts(today.year, today.month, today.day, 1);
    const startIso = localMidnightToUtcIso(start.year, start.month, start.day, timeZone);
    const endIso = localMidnightToUtcIso(end.year, end.month, end.day, timeZone);
    console.log('today bounds:', { timeZone, startIso, endIso });
    return [
      { field, op: '>=', value: startIso, isDateTime: true },
      { field, op: '<', value: endIso, isDateTime: true }
    ];
  }

  if (kind === 'yesterday') {
    const start = addDaysToParts(today.year, today.month, today.day, -1);
    const end = addDaysToParts(today.year, today.month, today.day, 0);
    const startIso = localMidnightToUtcIso(start.year, start.month, start.day, timeZone);
    const endIso = localMidnightToUtcIso(end.year, end.month, end.day, timeZone);
    console.log('yesterday bounds:', { timeZone, startIso, endIso });
    return [
      { field, op: '>=', value: startIso, isDateTime: true },
      { field, op: '<', value: endIso, isDateTime: true }
    ];
  }

  if (kind === 'day_before_yesterday') {
    const start = addDaysToParts(today.year, today.month, today.day, -2);
    const end = addDaysToParts(today.year, today.month, today.day, -1);
    const startIso = localMidnightToUtcIso(start.year, start.month, start.day, timeZone);
    const endIso = localMidnightToUtcIso(end.year, end.month, end.day, timeZone);
    console.log('day_before_yesterday bounds:', { timeZone, startIso, endIso });
    return [
      { field, op: '>=', value: startIso, isDateTime: true },
      { field, op: '<', value: endIso, isDateTime: true }
    ];
  }

  if (kind === 'before_yesterday') {
    const end = addDaysToParts(today.year, today.month, today.day, -1);
    const endIso = localMidnightToUtcIso(end.year, end.month, end.day, timeZone);
    console.log('before_yesterday bounds:', { timeZone, endIso });
    return [
      { field, op: '<', value: endIso, isDateTime: true }
    ];
  }

  if (kind === 'this_week') {
    const start = addDaysToParts(today.year, today.month, today.day, -today.weekday);
    const end = addDaysToParts(today.year, today.month, today.day, 7 - today.weekday);
    const startIso = localMidnightToUtcIso(start.year, start.month, start.day, timeZone);
    const endIso = localMidnightToUtcIso(end.year, end.month, end.day, timeZone);
    console.log('this_week bounds:', { timeZone, startIso, endIso });
    return [
      { field, op: '>=', value: startIso, isDateTime: true },
      { field, op: '<', value: endIso, isDateTime: true }
    ];
  }

  return null;
}

function detectDateKind(prompt, rawValue = '') {
  const text = `${prompt} ${rawValue}`.toLowerCase();
  if (text.includes('day before yesterday')) return 'day_before_yesterday';
  if (text.includes('before yesterday')) return 'before_yesterday';
  if (text.includes('yesterday')) return 'yesterday';
  if (text.includes('this week') || text.includes('thisweek')) return 'this_week';
  if (text.includes('today')) return 'today';
  return null;
}

function normalizeDateFilters(prompt, plan, timeZone) {
  const dateLiterals = new Set([
    'YESTERDAY', 'TODAY', 'TOMORROW', 'LAST_WEEK', 'THIS_WEEK', 'NEXT_WEEK',
    'LAST_MONTH', 'THIS_MONTH', 'NEXT_MONTH', 'LAST_90_DAYS', 'NEXT_90_DAYS'
  ]);

  const promptDateKind = detectDateKind(prompt);
  const existingFilters = Array.isArray(plan.filters) ? plan.filters : [];
  const cleanedFilters = [];
  let replacedDateFilter = false;

  for (const f of existingFilters) {
    if (!f || f.field === 'LoginTime') continue;

    const field = f.field || 'CreatedDate';
    const isDateField = field === 'CreatedDate' || field === 'LastModifiedDate';
    const filterKind = isDateField ? (detectDateKind('', f.value) || promptDateKind) : null;

    if (isDateField && filterKind) {
      const rangeFilters = buildDateRangeFilters(field, filterKind, timeZone);
      if (rangeFilters) {
        cleanedFilters.push(...rangeFilters);
        replacedDateFilter = true;
        continue;
      }
    }

    const nextFilter = { ...f };
    if (typeof nextFilter.value === 'string') {
      const unquoted = nextFilter.value.trim().replace(/^'+|'+$/g, '');
      const upper = unquoted.toUpperCase();
      const isLiteral =
        dateLiterals.has(upper) || /^(LAST|NEXT)_N_(DAYS|WEEKS|MONTHS):\d+$/.test(upper);

      nextFilter.value = isLiteral ? upper : unquoted;
      if (isLiteral) nextFilter.isDateLiteral = true;
    }
    cleanedFilters.push(nextFilter);
  }

  if (!replacedDateFilter && promptDateKind) {
    const fallbackRange = buildDateRangeFilters('CreatedDate', promptDateKind, timeZone);
    if (fallbackRange) {
      cleanedFilters.push(...fallbackRange);
    }
  }

  plan.filters = cleanedFilters;
  if (!plan.action) {
    plan.action = 'query';
  }
  if (plan.action === 'query' && !plan.orderByField) {
    plan.orderByField = 'CreatedDate';
    plan.orderByDir = 'DESC';
  }
  return plan;
}

async function planSalesforceQuery(prompt, objects, timeZone) {
  const compactCatalog = objects
    .slice(0, 250)
    .filter((o) => o.apiName !== 'LoginHistory')
    .map((o) => `${o.apiName} (${o.label})`)
    .join(', ');

  const localNow = getLocalCalendarParts(timeZone, new Date());
  const localDateStr = `${localNow.year}-${String(localNow.month).padStart(2, '0')}-${String(localNow.day).padStart(2, '0')}`;

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: [
      {
        role: 'user',
        parts: [
          {
            text:
              `Current org local date (${timeZone}): ${localDateStr}.\n` +
              'Map the user request to a Salesforce query JSON plan using ONLY objects from this catalog:\n' +
              compactCatalog +
              '\nReturn ONLY valid JSON with shape:\n' +
              '{"action":"list_objects"|"count"|"query","sobjectApiName":"Contact","fields":["Id","Name","CreatedDate"],' +
              '"filters":[{"field":"CreatedDate","op":">=","value":"2026-12-22T00:00:00.000Z"}],"orderByField":"CreatedDate","orderByDir":"DESC","limitRows":20}\n' +
              'Allowed ops: =, !=, <, <=, >, >=, LIKE, IN.\n' +
              'NEVER query LoginTime. Use action "query" when the user asks for a list/records.\n' +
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
    plan = { action: 'query', sobjectApiName: 'Contact', fields: ['Id', 'Name', 'CreatedDate'], limitRows: 20 };
  }

  return normalizeDateFilters(prompt, plan, timeZone);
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

function toPlainTextReply(text) {
  return (text || '').replace(/\*\*/g, '').trim();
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

    const orgTimeZone = await getOrgTimeZone();

    if (isGeneralQuestion(message)) {
      const nowLocal = new Date().toLocaleDateString('en-US', {
        timeZone: orgTimeZone,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
      const generalRes = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: `Current date (${orgTimeZone}): ${nowLocal}. Answer concisely in plain text without markdown asterisks: ${message}`
      });
      return res.json({
        reply: toPlainTextReply(generalRes.text) || nowLocal,
        plan: null,
        data: null
      });
    }

    const objects = await getOrgObjects();
    const plan = await planSalesforceQuery(message, objects, orgTimeZone);
    console.log('Executing SF plan:', JSON.stringify(plan), 'tz:', orgTimeZone);

    const sfResult = await callApexRest(SF_APEX_PATH, {
      method: 'POST',
      body: JSON.stringify(plan)
    });

    const normalizedData = {
      ...sfResult,
      records: normalizeRecords(sfResult?.records)
    };
    console.log('SF records returned:', normalizedData.records.length, 'count:', normalizedData.count ?? null);

    const summaryRes = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents:
        `User asked: "${message}". Org timezone: ${orgTimeZone}. Plan used: ${JSON.stringify(plan)}. ` +
        `Salesforce returned: ${JSON.stringify(normalizedData).slice(0, 12000)}. ` +
        'Answer clearly and concisely in plain text without markdown asterisks.'
    });

    return res.json({
      reply: toPlainTextReply(summaryRes.text) || JSON.stringify(normalizedData),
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

app.get('/health', async (_req, res) => {
  const tz = cachedTimeZone || (await getOrgTimeZone());
  res.json({
    ok: true,
    model: GEMINI_MODEL,
    timezone: tz,
    hasToken: Boolean(sfAccessToken),
    cachedObjectCount: cachedObjects ? cachedObjects.length : 0
  });
});

app.post('/api/chat', handleChat);
app.post('/chat', handleChat);

app.listen(PORT, () => {
  console.log(`Gemini + MCP Salesforce chat server running on port ${PORT}`);
});
