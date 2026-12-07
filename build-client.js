#!/usr/bin/env node
/* Assembles public/index.html = public/index.base.html + client/mp-client.js (inserted as the last boot script). */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const base = fs.readFileSync(path.join(root, 'public', 'index.base.html'), 'utf8');
const mp = fs.readFileSync(path.join(root, 'client', 'mp-client.js'), 'utf8');
if (mp.includes('</script')) throw new Error('mp-client.js must not contain </script');
const marker = '</script>\n<script>\n';
const i = base.lastIndexOf(marker);
if (i < 0) throw new Error('loader script not found');
const out = base.slice(0, i) + '</script><script type="text/plain" data-boot>\n' + mp + '\n</script><script>' + base.slice(i + marker.length);
fs.writeFileSync(path.join(root, 'public', 'index.html'), out);
console.log('built public/index.html', out.length, 'bytes');
