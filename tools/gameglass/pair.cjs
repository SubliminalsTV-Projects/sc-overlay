const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const [host, state] = process.argv.slice(2);
if (net.isIP(host) !== 4 || !state) throw new Error('Usage: node pair.cjs LAN_IP PRIVATE_STATE_DIR');
const credentialsFile = path.join(state, 'paired-devices.json');
const linksFile = path.join(state, 'ipad-links.md');
if (fs.existsSync(credentialsFile) || fs.existsSync(linksFile)) {
  throw new Error('Pairing files already exist. Move both to a private backup before issuing replacement links.');
}
const pages = {
  'Mission Tracker': 'missions', 'Mining Scanner': 'mining', Hauling: 'hauling',
  'Infographic Viewer': 'bindingwidget', Journal: 'notepad',
  'Twitch Chat': 'twitchchat', 'SC Overlay Chat': 'chat',
};
const credentials = {};
const links = ['# Private GameGlass pairing links'];
for (let i = 1; i <= 4; i++) {
  const name = 'iPad ' + i;
  const token = crypto.randomBytes(32).toString('base64url');
  credentials[name] = crypto.createHash('sha256').update(token).digest('hex');
  links.push('', '## ' + name, '');
  for (const [label, page] of Object.entries(pages)) {
    links.push('- [' + label + '](https://' + host + ':8443/' + page + '.html?tablet=1#pair=' + token + ')');
  }
}
fs.writeFileSync(credentialsFile, JSON.stringify(credentials, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
fs.writeFileSync(linksFile, links.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
console.log('Created four sets of private links in your state directory.');
