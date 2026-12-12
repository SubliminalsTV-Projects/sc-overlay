const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

const address = process.env.SC_GAMEGLASS_HOST;
const state = process.env.SC_GAMEGLASS_STATE;
if (net.isIP(address) !== 4 || ['0.0.0.0', '127.0.0.1'].includes(address) || !state) {
  throw new Error('Set SC_GAMEGLASS_HOST to your LAN IPv4 address and SC_GAMEGLASS_STATE to your private state directory.');
}
const pairing = process.env.SC_GAMEGLASS_MODE === 'paired';
const pages = new Set(['/missions.html', '/mining.html', '/hauling.html', '/bindingwidget.html',
  '/chat.html', '/twitchchat.html', '/notepad.html']);
const privatePages = new Set(['/chat.html', '/twitchchat.html', '/notepad.html']);
const streams = new Set(['/missions/events', '/mining/events', '/hauling/events']);
const api = new Set(['/api/mission-search', '/api/mission-preview', '/api/binding-image', '/api/ships']);
const pairedReads = new Set(['/chat/events', '/api/chat', '/api/twitch/login', '/api/notes', '/api/config']);
const pairedActions = new Set([
  '/api/chat/send', '/api/chat/dm', '/api/chat/dmlist', '/api/chat/join', '/api/chat/leave',
  '/api/twitch/send', '/api/notes', '/api/mining/target', '/api/mining/remove-job',
  '/api/hauling/plan', '/api/missions/select', '/api/missions/own', '/api/missions/own-item',
]);
const widgetPreferences = ['twitchChannel', 'twitchChatFontScale', 'notepadFontScale',
  'miningAutoShow', 'miningTone', 'overlayScale', 'haulingShip'];
if (!['readonly', 'paired'].includes(process.env.SC_GAMEGLASS_MODE || 'readonly')) {
  throw new Error('SC_GAMEGLASS_MODE must be readonly or paired.');
}
const pairedDevices = new Set(pairing ? Object.values(JSON.parse(
  fs.readFileSync(path.join(state, 'paired-devices.json'), 'utf8')
)) : []);
const pairedClient = fs.readFileSync(path.join(__dirname, 'paired-client.js'));
const asset = /^(?:\/[\w.-]+\.(?:css|js|webp|png|jpe?g|svg|woff2?)|\/logos\/[\w-]+\.png|\/tts\/[\w-]+\.ogg)$/i;
const tabletCardStyle = `
  @media (orientation: landscape) {
    body { overflow: hidden; }
    #panel.wpanel {
      box-sizing: border-box;
      width: auto;
      height: calc(100vh / 1.5);
      margin: 0;
      zoom: 1.5;
      transform: none;
    }
  }
`;
const tabletStyle = `<style id="archverse-tablet-layout">
  @media (orientation: landscape) {
    body:not(.canvas) #panel {
      box-sizing: border-box;
      width: auto;
      min-height: calc(100vh / 1.5);
      margin: 0;
      zoom: 1.5;
      transform: none;
      display: flex;
      flex-direction: column;
    }
    body:not(.canvas) #panel .foot { margin-top: auto; }
    body:not(.canvas).bp-hidden #panel { display: none; }
  }
</style>`;
const credentials = {
  key: fs.readFileSync(path.join(state, 'server.key')),
  cert: fs.readFileSync(path.join(state, 'server.pem')),
  minVersion: 'TLSv1.2',
};

https.createServer(credentials, async (req, res) => {
  const [pathname, query] = req.url.split('?', 2);
  const parameters = new URLSearchParams(query);
  const tablet = parameters.get('tablet') === '1';
  const read = req.method === 'GET' || req.method === 'HEAD';
  const needsPairing = (read && pairedReads.has(pathname)) ||
    (req.method === 'POST' && pairedActions.has(pathname));
  const token = pathname === '/chat/events' ? parameters.get('pair')
    : req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!pairing && (needsPairing || privatePages.has(pathname))) {
    res.writeHead(404).end();
    return;
  }
  if (needsPairing && (!token || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      !pairedDevices.has(crypto.createHash('sha256').update(token).digest('hex')))) {
    res.writeHead(401, { 'Cache-Control': 'no-store' }).end('A paired iPad link is required.');
    return;
  }
  if (read && pathname === '/paired-client.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : pairedClient);
    return;
  }
  if (!needsPairing && !(read &&
      (pages.has(pathname) || streams.has(pathname) || api.has(pathname) || asset.test(pathname)))) {
    res.writeHead(404).end();
    return;
  }
  const headers = { accept: req.headers.accept || '*/*' };
  let body;
  if (!read) {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415).end();
      return;
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 256 * 1024) {
          res.writeHead(413, { Connection: 'close' }).end();
          return;
        }
        chunks.push(chunk);
      }
    } catch {
      res.destroy();
      return;
    }
    body = Buffer.concat(chunks, size);
    headers['content-type'] = 'application/json';
    headers['content-length'] = size;
  }
  parameters.delete('pair');
  const upstreamQuery = parameters.toString();
  const upstream = http.request({
    hostname: '127.0.0.1', port: 8778, method: req.method,
    path: pathname + (upstreamQuery ? '?' + upstreamQuery : ''), headers,
  }, (reply) => {
    const filteredConfig = pathname === '/api/config';
    if ((pages.has(pathname) || filteredConfig) && reply.statusCode === 200 && req.method === 'GET') {
      let html = '';
      reply.setEncoding('utf8');
      reply.on('data', (chunk) => { html += chunk; });
      reply.on('error', () => res.writeHead(502).end());
      reply.on('end', () => {
        if (filteredConfig) {
          try {
            const config = JSON.parse(html);
            const prefs = Object.fromEntries(widgetPreferences.map(key => [key, config[key]]));
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(prefs));
          } catch {
            res.writeHead(502).end();
          }
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        const infographic = pathname === '/bindingwidget.html' ? `
          @media (orientation: landscape) {
            #wrap.fit #chart { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
          }
        ` : '';
        const style = pathname === '/missions.html' ? tabletStyle
          : `<style id="archverse-tablet-layout">${tabletCardStyle}${infographic}</style>`;
        res.end(html.replace(/<head>/i, '$&<script src="/paired-client.js"></script>')
          .replace('</head>', () => (tablet ? style : '') + '</head>'));
      });
      return;
    }
    if (needsPairing) reply.headers['cache-control'] = 'no-store';
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  if (!streams.has(pathname) && pathname !== '/chat/events') upstream.setTimeout(10000, () => upstream.destroy());
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end('Start ArchVerse and retry.');
  });
  res.on('close', () => upstream.destroy());
  upstream.end(body);
}).listen(8443, address);
