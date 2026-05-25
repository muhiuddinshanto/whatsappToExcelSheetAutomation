const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { GoogleSpreadsheet } = require('google-spreadsheet');
const { JWT } = require('google-auth-library');

const CONFIG = {
  spreadsheetId: process.env.SPREADSHEET_ID || '1zsP1B5LP6m1I2meiszF8oeCjayLo8QYcaGA9j1raP3A',
  credentialsPath: process.env.GOOGLE_CREDENTIALS_PATH || path.join(__dirname, 'google-credentials.json'),
  timezone: process.env.TIMEZONE || 'Asia/Dhaka',
  headless: process.env.HEADLESS !== 'false',
  debugMessages: process.env.DEBUG_MESSAGES !== 'false',
  ignoredNameParts: [],
};

const REQUIRED_HEADERS = ['Name', 'Phone', 'Message', 'Date'];

let sheet;
let sheetReadyPromise;
let saveQueue = Promise.resolve();
const processedMessageIds = new Set();

function log(message, ...details) {
  console.log(`[${new Date().toISOString()}] ${message}`, ...details);
}

function loadCredentials() {
  if (!fs.existsSync(CONFIG.credentialsPath)) {
    throw new Error(`Google credentials file not found: ${CONFIG.credentialsPath}`);
  }

  return require(CONFIG.credentialsPath);
}

function createGoogleDoc() {
  const credentials = loadCredentials();
  const auth = new JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  return new GoogleSpreadsheet(CONFIG.spreadsheetId, auth);
}

async function ensureSheetHeaders(activeSheet) {
  try {
    await activeSheet.loadHeaderRow();
  } catch (error) {
    if (!error.message.includes('header cells are blank')) {
      throw error;
    }

    await activeSheet.setHeaderRow(REQUIRED_HEADERS);
    log(`Header row created in sheet: ${activeSheet.title}`);
    return;
  }

  const currentHeaders = activeSheet.headerValues.filter(Boolean);
  const missingHeaders = REQUIRED_HEADERS.filter((header) => !currentHeaders.includes(header));

  if (missingHeaders.length > 0) {
    await activeSheet.setHeaderRow([...currentHeaders, ...missingHeaders]);
    log(`Missing headers added: ${missingHeaders.join(', ')}`);
  }
}

async function getSheet() {
  if (sheet) {
    return sheet;
  }

  if (!sheetReadyPromise) {
    sheetReadyPromise = (async () => {
      try {
        const doc = createGoogleDoc();
        await doc.loadInfo();

        const firstSheet = doc.sheetsByIndex[0];
        if (!firstSheet) {
          throw new Error('No worksheet found in the spreadsheet.');
        }

        await ensureSheetHeaders(firstSheet);
        return firstSheet;
      } catch (error) {
        sheetReadyPromise = null;
        throw error;
      }
    })();
  }

  sheet = await sheetReadyPromise;
  return sheet;
}

function cleanStaleSessionLock() {
  const lockPath = path.join(__dirname, '.wwebjs_auth', 'session', 'Default', 'SingletonLock');

  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
      log('Removed stale WhatsApp session lock.');
    }
  } catch (error) {
    log('Could not remove session lock. If Chrome is already running, close it first.', error.message);
  }
}

function isPrivateUserMessage(message) {
  const chatId = message.from || '';
  const isDirectChat = chatId.endsWith('@c.us') || chatId.endsWith('@lid');

  return (
    isDirectChat &&
    chatId !== 'status@broadcast' &&
    !message.fromMe &&
    Boolean(message.body && message.body.trim())
  );
}

function getIgnoreReason(message) {
  const chatId = message.from || '';

  if (message.fromMe) return 'sent by this account';
  if (!message.body || !message.body.trim()) return 'empty/non-text message';
  if (chatId === 'status@broadcast') return 'status broadcast';
  if (chatId.endsWith('@g.us')) return 'group message';
  if (!chatId.endsWith('@c.us') && !chatId.endsWith('@lid')) return `unsupported chat id: ${chatId}`;

  return null;
}

function shouldIgnoreContact(contact) {
  const displayName = contact.pushname || contact.name || contact.shortName || '';

  return CONFIG.ignoredNameParts.some((ignored) =>
    displayName.toLowerCase().includes(ignored.toLowerCase())
  );
}

function withTimeout(promise, timeoutMs, fallbackValue) {
  let timer;

  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function getContactSafely(message) {
  try {
    return await withTimeout(message.getContact(), 5000, null);
  } catch (error) {
    log('Contact lookup failed:', error.message);
    return null;
  }
}

function getFallbackName(message) {
  return (
    message._data?.notifyName ||
    message._data?.sender?.pushname ||
    message._data?.sender?.name ||
    'Unknown'
  );
}

function getContactName(contact, message) {
  return (contact?.pushname || contact?.name || contact?.shortName || getFallbackName(message)).trim();
}

function formatPhoneForSheet(contact, message) {
  const rawNumber = contact?.number || contact?.id?.user || (message.from || '').split('@')[0];
  const digits = String(rawNumber).replace(/\D/g, '');

  if (digits.length < 8 || digits.length > 15) {
    return null;
  }

  return `'+${digits}`;
}

function formatTimestamp() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: CONFIG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(new Date());
}

function getMessageKey(message) {
  return message.id?._serialized || `${message.from}:${message.timestamp}:${message.body}`;
}

async function saveMessageToSheet(row) {
  saveQueue = saveQueue
    .then(async () => {
      const activeSheet = await getSheet();
      await activeSheet.addRow(row);
      log(`Saved: ${row.Name} (${row.Phone})`);
    })
    .catch((error) => {
      log('Google Sheets save failed:', error.message);
    });

  return saveQueue;
}

async function handleMessage(message) {
  try {
    const messageKey = getMessageKey(message);
    if (processedMessageIds.has(messageKey)) {
      return;
    }

    if (CONFIG.debugMessages) {
      log(
        `Message event: from=${message.from || 'unknown'} fromMe=${Boolean(message.fromMe)} body="${(message.body || '').slice(0, 80)}"`
      );
    }

    if (!isPrivateUserMessage(message)) {
      const reason = getIgnoreReason(message);
      if (CONFIG.debugMessages) {
        log(`Message ignored: ${reason || 'not a private user message'}`);
      }
      return;
    }

    processedMessageIds.add(messageKey);
    if (processedMessageIds.size > 1000) {
      processedMessageIds.clear();
    }

    const contact = await getContactSafely(message);
    if (CONFIG.debugMessages && contact) {
      log(
        `Contact resolved: name="${getContactName(contact, message)}" number="${contact.number || contact.id?.user || ''}" isGroup=${Boolean(contact.isGroup)}`
      );
    }

    if (shouldIgnoreContact(contact || {})) {
      if (CONFIG.debugMessages) {
        log('Message ignored: ignored contact name');
      }
      return;
    }

    const phone = formatPhoneForSheet(contact, message);
    if (!phone) {
      if (CONFIG.debugMessages) {
        log(`Message ignored: could not resolve phone from ${message.from || 'unknown'}`);
      }
      return;
    }

    const name = getContactName(contact, message);
    log(`Incoming message found: ${name} (${phone})`);

    await saveMessageToSheet({
      Name: name,
      Phone: phone,
      Message: message.body.trim(),
      Date: formatTimestamp(),
    });
  } catch (error) {
    log('Message tracking failed:', error.message);
  }
}

cleanStaleSessionLock();

const client = new Client({
  authStrategy: new LocalAuth(),
  takeoverOnConflict: true,
  takeoverTimeoutMs: 0,
  puppeteer: {
    headless: CONFIG.headless,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  },
});

const readyTimer = setTimeout(() => {
  log('Still waiting for WhatsApp ready event. If this stays here, run with HEADLESS=false and check the browser screen.');
}, 90000);

const stateTimer = setInterval(async () => {
  try {
    const state = await client.getState();
    log('WhatsApp current state:', state || 'UNKNOWN');
  } catch (error) {
    log('WhatsApp state check failed:', error.message);
  }
}, 30000);

client.on('qr', (qr) => {
  qrcode.generate(qr, { small: true });
  log('Scan the QR code above to log in.');
});

client.on('loading_screen', (percent, message) => {
  log(`WhatsApp loading: ${percent}% ${message || ''}`.trim());
});

client.on('authenticated', () => {
  log('WhatsApp authentication successful.');
});

client.on('remote_session_saved', () => {
  log('WhatsApp remote session saved.');
});

client.on('ready', async () => {
  clearTimeout(readyTimer);
  clearInterval(stateTimer);

  try {
    await getSheet();
    log(`WhatsApp client is ready as ${client.info?.pushname || client.info?.wid?.user || 'Unknown'} and Google Sheet is connected.`);
  } catch (error) {
    log('WhatsApp is ready, but Google Sheet connection failed:', error.message);
  }
});

client.on('auth_failure', (message) => {
  log('WhatsApp authentication failed:', message);
});

client.on('disconnected', (reason) => {
  log('WhatsApp client disconnected:', reason);
});

client.on('change_state', (state) => {
  log('WhatsApp state changed:', state);
});

client.on('message', handleMessage);
client.on('message_create', handleMessage);

async function shutdown(signal) {
  log(`Received ${signal}. Shutting down...`);

  try {
    clearTimeout(readyTimer);
    clearInterval(stateTimer);
    await saveQueue;
    await client.destroy();
  } catch (error) {
    log('Shutdown error:', error.message);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (error) => {
  log('Unhandled promise rejection:', error && error.message ? error.message : String(error));
});

log('Initializing WhatsApp client...');
client.initialize().catch((error) => {
  log('WhatsApp client failed to initialize:', error.message);
  process.exit(1);
});
