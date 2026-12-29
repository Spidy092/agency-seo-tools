const http = require('node:http');
function start(port, kind) {
    let fixed = false;
    const base = `http://127.0.0.1:${port}`;
    const page = (title, body = '') => `<!doctype html><html lang="en"><head>${title ? '<title>'+title+'</title>' : ''}</head><body><h1>Fixture heading</h1>${body}</body></html>`;
    return http.createServer((req, res) => {
        const path = new URL(req.url, base).pathname;
        const send = (code, data, type = 'text/html') => { res.writeHead(code, { 'Content-Type': type }); res.end(data); };
        if (path === '/fixture-fix' && req.method === 'POST') { fixed = true; return send(200, 'ok', 'text/plain'); }
        if (path === '/robots.txt') return send(200, `User-agent: *\nDisallow: /private\nSitemap: ${base}/sitemap.xml\n`, 'text/plain');
        if (path === '/sitemap.xml' && kind === 'sitemap') return send(200, `<sitemapindex><sitemap><loc>${base}/nested.xml</loc></sitemap></sitemapindex>`, 'application/xml');
        if (path === '/nested.xml' && kind === 'sitemap') return send(200, `<urlset><url><loc>\n${base}/sitemap-only\n</loc></url></urlset>`, 'application/xml');
        if (path === '/sitemap-only' && kind === 'sitemap') return send(200, page(fixed ? 'Fixed title' : ''));
        if (path === '/') return send(200, page('Root', kind === 'links' ? '<a href="/docs">Docs</a><a href="/gone">Gone</a>' : ''));
        if (path === '/docs') { res.writeHead(308, { Location: '/docs/' }); return res.end(); }
        if (path === '/docs/') return send(200, page('Docs', '<a href="guide">Guide</a>'));
        if (path === '/docs/guide') return send(200, page('Guide'));
        return send(404, page('Not found'));
    }).listen(port, '127.0.0.1');
}
start(4210, 'links');
start(4211, 'sitemap');
