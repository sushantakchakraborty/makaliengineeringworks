const fs = require('fs');
const path = require('path');
const { getSmtpConfig, createTransporter } = require('./api/contact.js');

const PLACEHOLDERS = new Set([
  'YOUR_SENDER_GMAIL',
  'YOUR_GMAIL_APP_PASSWORD',
  'YOUR_RECEIVER_GMAIL'
]);

function loadLocalEnv(envPath) {
  if (!fs.existsSync(envPath)) return false;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
  return true;
}

function maskStatus(value, hideValue = false) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return 'MISSING';
  if (PLACEHOLDERS.has(trimmed)) return 'PLACEHOLDER (not configured)';
  return hideValue ? 'SET (hidden)' : trimmed;
}

async function main() {
  const envLoaded = loadLocalEnv(path.join(__dirname, '.env'));
  console.log(`.env file present: ${envLoaded ? 'YES' : 'NO'}`);

  const smtp = getSmtpConfig();
  console.log(`SMTP_HOST:      ${smtp.host}`);
  console.log(`SMTP_PORT:      ${smtp.port}`);
  console.log(`SMTP_SECURE:    ${smtp.secure}`);
  console.log(`SMTP_USER:      ${maskStatus(smtp.user, false)}`);
  console.log(`SMTP_PASS:      ${maskStatus(smtp.pass, true)}`);
  console.log(`RECEIVER_EMAIL: ${maskStatus(process.env.RECEIVER_EMAIL, false)}`);

  if (!smtp.isAuthConfigured) {
    console.error('\nSMTP verification skipped: SMTP_USER or SMTP_PASS is missing or still a placeholder.');
    process.exit(1);
  }

  console.log('\nVerifying SMTP connection and authentication via Nodemailer transporter.verify()...');
  try {
    const transporter = createTransporter(smtp);
    await transporter.verify();
    console.log('SUCCESS: SMTP connection and authentication verified (no email sent).');
    if (smtp.receivers.length === 0) {
      console.warn('NOTE: RECEIVER_EMAIL is still a placeholder/missing in .env; configure RECEIVER_EMAIL before submitting enquiries.');
    }
  } catch (err) {
    console.error(`FAILED: SMTP verification failed (${err && err.code ? err.code : 'ERROR'}): ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

main();
