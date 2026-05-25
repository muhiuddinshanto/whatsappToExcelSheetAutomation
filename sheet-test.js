const path = require('path');
const { GoogleSpreadsheet } = require('google-spreadsheet');
const { JWT } = require('google-auth-library');

const SPREADSHEET_ID = process.env.SPREADSHEET_ID || '1zsP1B5LP6m1I2meiszF8oeCjayLo8QYcaGA9j1raP3A';
const CREDENTIALS_PATH = process.env.GOOGLE_CREDENTIALS_PATH || path.join(__dirname, 'google-credentials.json');
const REQUIRED_HEADERS = ['Name', 'Phone', 'Message', 'Date'];

async function ensureSheetHeaders(sheet) {
  try {
    await sheet.loadHeaderRow();
  } catch (error) {
    if (!error.message.includes('header cells are blank')) {
      throw error;
    }

    await sheet.setHeaderRow(REQUIRED_HEADERS);
    return;
  }

  const currentHeaders = sheet.headerValues.filter(Boolean);
  const missingHeaders = REQUIRED_HEADERS.filter((header) => !currentHeaders.includes(header));

  if (missingHeaders.length > 0) {
    await sheet.setHeaderRow([...currentHeaders, ...missingHeaders]);
  }
}

async function main() {
  const credentials = require(CREDENTIALS_PATH);
  const auth = new JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  const doc = new GoogleSpreadsheet(SPREADSHEET_ID, auth);
  await doc.loadInfo();

  const sheet = doc.sheetsByIndex[0];
  if (!sheet) {
    throw new Error('No worksheet found in the spreadsheet.');
  }

  await ensureSheetHeaders(sheet);
  await sheet.addRow({
    Name: 'Sheet Test',
    Phone: "'+8800000000000",
    Message: 'Google Sheets write test from bot',
    Date: new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }),
  });

  console.log(`Test row saved to "${sheet.title}".`);
}

main().catch((error) => {
  console.error('Sheet test failed:', error.message);
  process.exit(1);
});
