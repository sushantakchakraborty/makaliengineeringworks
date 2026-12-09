const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

/**
 * Load key=value pairs from a local .env file without overwriting existing environment variables.
 */
function loadLocalEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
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
}

loadLocalEnv(path.join(__dirname, '.env'));

const contactHandler = require('./api/contact.js');

const PORT = process.env.PORT || 3000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.map': 'application/json'
};

function decorateResponse(res) {
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.json = function (obj) {
    if (!this.getHeader('Content-Type')) {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    this.end(JSON.stringify(obj));
    return this;
  };
}

const server = http.createServer(async (req, res) => {
  decorateResponse(res);

  // Enable CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, X-Requested-With');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    return res.end();
  }

  const parsedUrl = url.parse(req.url);
  let pathname = decodeURIComponent(parsedUrl.pathname);

  // API endpoint routing
  if (pathname === '/api/contact' || pathname === '/api/contact.js') {
    try {
      return await contactHandler(req, res);
    } catch (err) {
      console.error('API Error:', err);
      return res.status(500).json({ status: 'error', message: 'Unable to process your request right now. Please try again later.' });
    }
  }

  if (pathname === '/' || pathname === '') {
    pathname = '/index.html';
  }

  const rootDir = path.resolve(__dirname);
  const filePath = path.resolve(rootDir, '.' + pathname);

  // Security check: ensure resolved path stays within root directory and block hidden files
  if (
    !filePath.startsWith(rootDir + path.sep) ||
    path.basename(filePath).startsWith('.')
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h1>404 Not Found</h1>');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, () => {
  const smtpUser = process.env.SMTP_USER || '';
  const isPlaceholder = !smtpUser || smtpUser === 'YOUR_SENDER_GMAIL';
  console.log(`MA KALI ENGINEERING WORKS server running at http://localhost:${PORT}`);
  console.log(`Contact form API active at http://localhost:${PORT}/api/contact`);
  console.log(
    isPlaceholder
      ? 'SMTP status: Placeholder credentials detected in .env (configure real Gmail SMTP credentials before live delivery)'
      : `SMTP configured for sender: ${smtpUser}`
  );
});
