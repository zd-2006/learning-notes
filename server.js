const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

const PORT = 3456;
const BLOG_DIR = 'C:\\Users\\Z\\Desktop\\my-blog';
const BLOG_POSTS_DIR = path.join(BLOG_DIR, 'source', '_posts');
const TARGET_URL = new URL(process.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic');

function log(level, msg) {
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${ts}] [${level}] ${msg}`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.xml': 'application/xml',
};

const server = http.createServer((req, res) => {
  // CORS for all responses
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, anthropic-version');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- Health check ---
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, upstream: TARGET_URL.href + '/v1/messages' }));
    return;
  }

  // --- Save to blog: write file + hexo generate + hexo deploy ---
  if (req.method === 'POST' && req.url === '/save-to-blog') {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', async () => {
      try {
        const { content, filename } = JSON.parse(body);
        if (!content || !filename) throw new Error('缺少 content 或 filename');

        const safeName = String(filename).replace(/[/\\:*?"<>|]/g, '-');
        const filePath = path.join(BLOG_POSTS_DIR, safeName);

        // 1. Write file
        fs.mkdirSync(BLOG_POSTS_DIR, { recursive: true });
        fs.writeFileSync(filePath, content, 'utf-8');
        log('INFO', `已写入: ${filePath}`);

        // 2. hexo generate
        log('INFO', '执行 hexo generate...');
        await execAsync('npx hexo generate', { cwd: BLOG_DIR, timeout: 60000 });
        log('INFO', 'hexo generate 完成');

        // 3. hexo deploy
        log('INFO', '执行 hexo deploy...');
        await execAsync('npx hexo deploy', { cwd: BLOG_DIR, timeout: 120000 });
        log('INFO', 'hexo deploy 完成');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: filePath, deployed: true }));
      } catch (err) {
        log('ERROR', `保存到博客失败: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // --- API proxy: forward POST /v1/messages to DeepSeek ---
  if (req.method === 'POST' && req.url === '/v1/messages') {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const upstreamPath = TARGET_URL.pathname.replace(/\/$/, '') + '/v1/messages';
      log('INFO', `→ POST ${upstreamPath}`);

      try {
        const parsed = JSON.parse(body);
        log('DEBUG', `model=${parsed.model}, max_tokens=${parsed.max_tokens}, msgs=${parsed.messages?.length || 0}`);
      } catch {}

      const options = {
        hostname: TARGET_URL.hostname,
        port: 443,
        path: upstreamPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
      };
      if (req.headers['authorization']) options.headers['Authorization'] = req.headers['authorization'];
      if (req.headers['x-api-key']) options.headers['x-api-key'] = req.headers['x-api-key'];

      const proxy = https.request(options, upstream => {
        let respBody = '';
        upstream.on('data', chunk => (respBody += chunk));
        upstream.on('end', () => {
          log('INFO', `← ${upstream.statusCode} (${respBody.length} bytes)`);
          if (upstream.statusCode >= 400) log('ERROR', respBody.substring(0, 500));
        });
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
      });
      proxy.on('error', err => {
        log('ERROR', `Upstream: ${err.message}`);
        res.writeHead(502);
        res.end(JSON.stringify({ error: '代理错误: ' + err.message }));
      });
      proxy.write(body);
      proxy.end();
    });
    return;
  }

  // --- Blog preview: serve hexo public/ directory ---
  if (req.method === 'GET' && req.url.startsWith('/blog')) {
    let blogPath = req.url === '/blog' || req.url === '/blog/'
      ? '/index.html'
      : req.url.replace('/blog', '');
    blogPath = path.join(BLOG_DIR, 'public', blogPath);
    const ext = path.extname(blogPath);

    fs.readFile(blogPath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('博客未找到，请先点击「保存到博客」生成静态页面');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(data);
    });
    return;
  }

  // --- Static file serving ---
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(__dirname, filePath);
  const ext = path.extname(filePath);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  log('INFO', `服务已启动: http://localhost:${PORT}`);
  log('INFO', `API 转发: ${TARGET_URL.href}/v1/messages`);
});
