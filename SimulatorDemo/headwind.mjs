import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Serve the production Angular component with the demo service as its tenant.
// All device operations still pass through the Velox admin API and command queue.
export function headwindPanel(root, api, admin, id) {
  const component = join(root, 'HeadwindIntegration/overlay/server/src/main/webapp/app/components/apple-mdm');
  const assets = process.env.HEADWIND_WEBAPP || join(root, '.build/headwind/server/src/main/webapp');
  const files = new Map([
    ['angular.js', [join(assets, 'lib/angular/angular.js'), 'text/javascript']],
    ['bootstrap.css', [join(assets, 'lib/bootstrap-css-only/css/bootstrap.css'), 'text/css']],
    ...['apple-mdm.js', 'apple-mdm.css'].map(name => [name, [join(component, name),
      name.endsWith('.js') ? 'text/javascript' : 'text/css']]),
  ]);
  return async function serve(req, res, origin) {
    const path = req.url.slice('/headwind/'.length);
    if (req.method === 'GET' && path === '') {
      const body = await readFile(join(component, 'apple-mdm.html'), 'utf8');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><html lang="en" ng-app="headwind-kiosk"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Headwind · Simulator</title>' +
        '<link rel="stylesheet" href="bootstrap.css"><link rel="stylesheet" href="apple-mdm.css"><script src="angular.js"></script><script>angular.module("headwind-kiosk",[])</script><script src="apple-mdm.js"></script>' +
        '<body><aside class="alert alert-info">Local Simulator session · <a href="/">Demo controls</a></aside>' + body + '</body></html>');
      return;
    }
    if (req.method === 'GET' && files.has(path)) {
      const [file, type] = files.get(path);
      res.setHeader('content-type', type);
      res.end(await readFile(file)); return;
    }
    const prefix = 'rest/private/apple-mdm/';
    if (!path.startsWith(prefix) || req.headers['x-apple-mdm-admin'] !== '1' ||
        (req.headers.origin && req.headers.origin !== origin)) { res.writeHead(403).end(); return; }
    const route = path.slice(prefix.length);
    if (!['devices', 'byod', 'ade', 'devices/' + id, ...['commands', 'messages', 'content', 'work-apps'].map(s => 'devices/' + id + '/' + s)].includes(route)) {
      res.writeHead(404).end(); return;
    }
    const chunks = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 65536) { res.writeHead(413).end(); return; }
      chunks.push(part);
    }
    const result = await api(req.method, '/api/admin/' + route, size ? JSON.parse(Buffer.concat(chunks)) : null, admin);
    res.writeHead(result.status, { 'content-type': 'application/json' }).end(JSON.stringify(result.data));
  };
}
