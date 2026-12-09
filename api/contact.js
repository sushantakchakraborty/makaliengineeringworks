const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const MAX_BODY_BYTES = 32 * 1024; // 32 KB limit
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX_REQUESTS = 5;
const rateLimitStore = new Map();

const LOGO_PATH = path.join(__dirname, '..', 'img', 'logo.png');
const LOGO_CID = 'makali-logo@makaliengineeringworks';

const PLACEHOLDER_VALUES = new Set([
  'YOUR_SENDER_GMAIL',
  'YOUR_GMAIL_APP_PASSWORD',
  'YOUR_RECEIVER_GMAIL'
]);

/**
 * Escape HTML special characters to prevent HTML/XSS injection in emails.
 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Normalize single-line text and strip control characters.
 */
function cleanLine(value, maxLen) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Check if an input contains CR/LF header-injection characters before normalization.
 */
function hasLineBreaks(value) {
  return /[\r\n]/.test(String(value ?? ''));
}

/**
 * Extract client IP safely from proxy headers or socket.
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * Basic in-memory rate limiter to mitigate automated spam bursts.
 */
function isRateLimited(ip) {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    if (now > entry.resetAt) {
      rateLimitStore.delete(key);
    }
  }

  const current = rateLimitStore.get(ip);
  if (!current || now > current.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }

  if (current.count >= RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }

  current.count += 1;
  return false;
}

/**
 * Parse JSON or URL-encoded request body with strict byte limit.
 */
async function readBody(req) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();

  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    if (contentType.includes('application/json')) {
      return JSON.parse(req.body || '{}');
    }
    return Object.fromEntries(new URLSearchParams(req.body));
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};

  if (contentType.includes('application/json')) {
    return JSON.parse(raw);
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

/**
 * Send consistent JSON response across Vercel and local Node HTTP server.
 */
function sendJson(res, statusCode, ok, message) {
  return res.status(statusCode).json({
    status: ok ? 'success' : 'error',
    message
  });
}

/**
 * Parse boolean-like SMTP_SECURE env setting.
 */
function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

/**
 * Read and validate SMTP configuration from environment variables.
 */
function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = Number.parseInt(String(process.env.SMTP_PORT || '465'), 10);
  // Port 465 uses implicit TLS (secure: true); port 587 uses STARTTLS (secure: false)
  const secure =
    port === 465
      ? true
      : port === 587
        ? false
        : parseBoolean(process.env.SMTP_SECURE, false);
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  const receiverRaw = String(process.env.RECEIVER_EMAIL || '').trim();

  const isAuthConfigured =
    Boolean(host) &&
    Number.isInteger(port) &&
    port > 0 &&
    Boolean(user) &&
    Boolean(pass) &&
    !PLACEHOLDER_VALUES.has(user) &&
    !PLACEHOLDER_VALUES.has(pass);

  const receivers = receiverRaw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => Boolean(item) && !PLACEHOLDER_VALUES.has(item));

  const isValidConfig = isAuthConfigured && receivers.length > 0;

  return { host, port, secure, user, pass, receivers, isAuthConfigured, isValidConfig };
}

/**
 * Create Nodemailer SMTP transporter from validated configuration.
 */
function createTransporter(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
}

/**
 * Format submission timestamp in IST for clear business record keeping.
 */
function formatSubmissionTime(date = new Date()) {
  try {
    return (
      new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      }).format(date) + ' IST'
    );
  } catch (_) {
    return date.toISOString();
  }
}

/**
 * Build responsive, Gmail-friendly HTML email template for MA KALI ENGINEERING WORKS.
 */
function buildEmailHtml(data, hasLogo) {
  const row = (label, valueHtml) => `
    <tr>
      <td style="padding:10px 12px;width:185px;color:#536273;font-size:13px;font-weight:600;border-bottom:1px solid #e6eef6;vertical-align:top;">
        ${esc(label)}
      </td>
      <td style="padding:10px 12px;color:#102235;font-size:14px;border-bottom:1px solid #e6eef6;vertical-align:top;word-break:break-word;">
        ${valueHtml}
      </td>
    </tr>`;

  const logoBlock = hasLogo
    ? `<img src="cid:${LOGO_CID}" alt="MA KALI ENGINEERING WORKS" width="210" style="display:block;max-width:210px;height:auto;margin:0 auto 10px auto;border:0;" />`
    : `<div style="font-size:20px;font-weight:800;color:#0b3d70;letter-spacing:0.4px;margin-bottom:4px;">MA KALI ENGINEERING WORKS</div>`;

  const formattedMessage = esc(data.message).replace(/\r?\n/g, '<br>');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>New Customer Enquiry - MA KALI ENGINEERING WORKS</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f8fc;font-family:Arial,Helvetica,sans-serif;color:#102235;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f8fc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #dce7f1;border-radius:10px;overflow:hidden;">
          <!-- Brand Logo Header -->
          <tr>
            <td align="center" style="padding:22px 24px 16px 24px;background-color:#ffffff;border-bottom:3px solid #4fb3e8;">
              ${logoBlock}
              <div style="font-size:12px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#125b9a;">
                MA KALI ENGINEERING WORKS
              </div>
              <div style="font-size:11px;color:#536273;margin-top:3px;">
                Industrial Manufacturing &amp; Engineering Services · Howrah, West Bengal
              </div>
            </td>
          </tr>

          <!-- Enquiry Banner -->
          <tr>
            <td style="background-color:#0b3d70;padding:18px 24px;">
              <div style="font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#bfe9ff;margin-bottom:4px;">
                Website RFQ &amp; Contact Desk
              </div>
              <h1 style="margin:0;font-size:21px;line-height:1.3;font-weight:700;color:#ffffff;">
                New Customer Enquiry
              </h1>
            </td>
          </tr>

          <!-- Enquiry Content -->
          <tr>
            <td style="padding:24px;">
              <p style="margin:0 0 18px 0;font-size:14px;line-height:1.6;color:#536273;">
                A new enquiry has been submitted through the <strong style="color:#102235;">MA KALI ENGINEERING WORKS</strong> website contact form. Details are summarized below:
              </p>

              <!-- Customer Contact Information -->
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#0b3d70;margin:0 0 8px 0;">
                Customer Contact Information
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#ffffff;border:1px solid #e6eef6;border-radius:6px;margin-bottom:22px;">
                ${row('Full Name', `<strong>${esc(data.fullName)}</strong>`)}
                ${row('Company Name', esc(data.companyName || 'Not provided'))}
                ${row('Email Address', `<a href="mailto:${esc(data.email)}" style="color:#125b9a;text-decoration:none;">${esc(data.email)}</a>`)}
                ${row('Phone Number', `<a href="tel:${esc(data.phone.replace(/\s+/g, ''))}" style="color:#125b9a;text-decoration:none;">${esc(data.phone)}</a>`)}
              </table>

              <!-- Enquiry Details -->
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#0b3d70;margin:0 0 8px 0;">
                Enquiry Details
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#ffffff;border:1px solid #e6eef6;border-radius:6px;margin-bottom:22px;">
                ${row('Service Category', `<strong>${esc(data.serviceCategory)}</strong>`)}
                ${row('Drawing / Sample Status', esc(data.specStatus))}
                ${row('Submitted On', esc(data.submittedAt))}
              </table>

              <!-- Project Description -->
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#0b3d70;margin:0 0 8px 0;">
                Project Details / Message
              </div>
              <div style="background-color:#f4f8fc;border-left:4px solid #0b3d70;padding:14px 16px;border-radius:4px;font-size:14px;line-height:1.65;color:#102235;">
                ${formattedMessage}
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#061d33;padding:16px 24px;text-align:center;">
              <div style="font-size:12px;color:#dceafa;font-weight:600;margin-bottom:4px;">
                MA KALI ENGINEERING WORKS
              </div>
              <div style="font-size:11px;color:#9fb4c8;line-height:1.5;">
                Madhya Khalia (Kona More), Howrah - 711114, West Bengal, India<br>
                Reply directly to this email to respond to ${esc(data.fullName)}.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Build plain-text email fallback.
 */
function buildEmailText(data) {
  return [
    'MA KALI ENGINEERING WORKS - New Customer Enquiry',
    '=================================================',
    '',
    'CUSTOMER CONTACT INFORMATION',
    `Full Name: ${data.fullName}`,
    `Company Name: ${data.companyName || 'Not provided'}`,
    `Email Address: ${data.email}`,
    `Phone Number: ${data.phone}`,
    '',
    'ENQUIRY DETAILS',
    `Service Category: ${data.serviceCategory}`,
    `Drawing / Sample Status: ${data.specStatus}`,
    `Submitted On: ${data.submittedAt}`,
    '',
    'PROJECT DETAILS / MESSAGE',
    data.message,
    '',
    '---',
    'Sent from the MA KALI ENGINEERING WORKS website contact form.'
  ].join('\n');
}

async function contactHandler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return sendJson(res, 405, false, 'Method not allowed. Please submit the contact form via POST.');
  }

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return sendJson(
      res,
      429,
      false,
      'Too many enquiry attempts. Please wait a few minutes or contact us directly by phone.'
    );
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    if (err && err.code === 'PAYLOAD_TOO_LARGE') {
      return sendJson(res, 413, false, 'Submitted form data is too large.');
    }
    return sendJson(res, 400, false, 'Invalid request payload.');
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, false, 'Invalid form submission.');
  }

  // Honeypot spam protection: real users never fill this hidden field
  if (String(body.hp_check || '').trim() !== '') {
    return sendJson(res, 400, false, 'Unable to process submission.');
  }

  const rawFullName = body.fullName ?? body.name ?? '';
  const rawCompanyName = body.companyName ?? body.company ?? '';
  const rawEmail = body.email ?? '';
  const rawPhone = body.phone ?? body.mobile_no ?? '';
  const rawServiceCategory = body.serviceCategory ?? body.requirement_type ?? body.subject ?? '';
  const rawSpecStatus = body.specStatus ?? body.specType ?? '';
  const rawMessage = body.message ?? '';

  if (
    hasLineBreaks(rawFullName) ||
    hasLineBreaks(rawCompanyName) ||
    hasLineBreaks(rawEmail) ||
    hasLineBreaks(rawPhone) ||
    hasLineBreaks(rawServiceCategory) ||
    hasLineBreaks(rawSpecStatus)
  ) {
    return sendJson(res, 400, false, 'Invalid characters detected in form fields.');
  }

  const fullName = cleanLine(rawFullName, 100);
  const companyName = cleanLine(rawCompanyName, 120);
  const email = cleanLine(rawEmail, 150);
  const phone = cleanLine(rawPhone, 30);
  const serviceCategory = cleanLine(rawServiceCategory, 150);
  const specStatus = cleanLine(rawSpecStatus, 100) || 'Not specified';
  const message = String(rawMessage).trim().slice(0, 3000);

  if (!fullName || fullName.length < 2) {
    return sendJson(res, 400, false, 'Please enter your full name.');
  }

  if (!phone) {
    return sendJson(res, 400, false, 'Please enter your phone or mobile number.');
  }

  const phoneDigits = phone.replace(/\D/g, '');
  if (!/^[+\d\s\-().]+$/.test(phone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
    return sendJson(res, 400, false, 'Please enter a valid phone or mobile number.');
  }

  if (!email) {
    return sendJson(res, 400, false, 'Please enter your email address.');
  }

  const emailRegex = /^[^\s@<>()[\]\\.,;:\s@"]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!emailRegex.test(email)) {
    return sendJson(res, 400, false, 'Please enter a valid email address.');
  }

  if (!serviceCategory) {
    return sendJson(res, 400, false, 'Please select a service or sector category.');
  }

  if (!message || message.length < 5) {
    return sendJson(res, 400, false, 'Please enter project details or your enquiry message.');
  }

  const smtp = getSmtpConfig();
  if (!smtp.isValidConfig || smtp.receivers.length === 0) {
    console.error('SMTP configuration is incomplete or still using placeholder credentials.');
    return sendJson(
      res,
      503,
      false,
      'Email delivery service is currently unavailable. Please call +91 9903258251 or email chittaranjannaskar2015@gmail.com directly.'
    );
  }

  const submittedAt = formatSubmissionTime(new Date());
  const enquiryData = {
    fullName,
    companyName,
    email,
    phone,
    serviceCategory,
    specStatus,
    message,
    submittedAt
  };

  const hasLogo = fs.existsSync(LOGO_PATH);
  const attachments = hasLogo
    ? [
        {
          filename: 'logo.png',
          path: LOGO_PATH,
          cid: LOGO_CID,
          contentDisposition: 'inline'
        }
      ]
    : [];

  try {
    const transporter = createTransporter(smtp);

    await transporter.sendMail({
      from: {
        name: 'MA KALI ENGINEERING WORKS',
        address: smtp.user
      },
      to: smtp.receivers,
      replyTo: {
        name: fullName,
        address: email
      },
      subject: `New Customer Enquiry - ${serviceCategory} (${fullName})`,
      html: buildEmailHtml(enquiryData, hasLogo),
      text: buildEmailText(enquiryData),
      attachments
    });

    return sendJson(
      res,
      200,
      true,
      'Thank you! Your enquiry has been sent successfully. Our engineering team will contact you shortly.'
    );
  } catch (err) {
    console.error('SMTP sendMail error:', err && err.code ? err.code : 'UNKNOWN', err && err.message ? err.message : err);
    return sendJson(
      res,
      500,
      false,
      'Unable to send your enquiry right now due to a mail server error. Please try again later or call +91 9903258251.'
    );
  }
}

contactHandler.getSmtpConfig = getSmtpConfig;
contactHandler.createTransporter = createTransporter;

module.exports = contactHandler;
