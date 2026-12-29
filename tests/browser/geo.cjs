const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const db = require(process.cwd() + '/src/db');
(async () => {
    const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome' });
    const base = 'http://127.0.0.1:4216';
    try {
        const page = await browser.newPage();
        await page.route(url => url.hostname !== '127.0.0.1', route => route.abort());
        const registration = await page.request.post(base + '/register', {
            form: { email: 'geo@example.test', password: 'synthetic-password' }, maxRedirects: 0,
        });
        assert.equal(registration.status(), 302);
        const { rows: [owner] } = await db.query("SELECT u.id, m.agency_id FROM users u JOIN agency_members m ON m.user_id=u.id WHERE u.email='geo@example.test'");
        const {rows:[project]} = await db.query("WITH c AS (INSERT INTO seo_clients(user_id,agency_id,name,website_url) VALUES ($1,$2,'Sample','https://example.org') RETURNING id) INSERT INTO seo_projects(client_id,name) SELECT id,'Sample site' FROM c RETURNING id,client_id",[owner.id,owner.agency_id]);
        page.setDefaultTimeout(6000);
        page.on('pageerror', e=>console.log(e.message));
        page.on('response',r=>{if(r.status()>=400) console.log(r.status(),r.url())});
        await page.goto(base+'/dashboard',{waitUntil:'domcontentloaded'});
        await page.goto(base + '/content-brief', { waitUntil: 'domcontentloaded' });
        await page.selectOption('#briefProjectSelect',project.id);
        await page.fill('#briefKeyword','coffee brewing');
        await page.check('#briefOffline');
        await page.click('#generateBriefBtn');
        await page.selectOption('#geoEngine','ChatGPT Search');
        await page.selectOption('#geoMention','No');
        await page.fill('#geoUrls','https://docs.example.org/guide');
        await page.click('#geoForm button');
        await page.getByText(/1 of 1 manually/).waitFor();
        await page.setViewportSize({width:390,height:844});
        await page.selectOption('#geoMention','Yes');
        await page.fill('#geoUrls','https://example.org.invalid');
        await page.click('#geoForm button');
        await page.getByText(/1 of 2 manually/).waitFor();
        await page.locator('#geoHistory option:nth-child(2)').waitFor({state:'attached'});
        await page.selectOption('#geoHistory',{index:1});
        assert.equal(await page.locator('#geoLog li').count(),2);
        const {gatherReportData} = require(process.cwd()+'/src/services/reportService');
        const opts = {clientId:project.client_id,projectId:project.id,agencyId:owner.agency_id,includePageSpeed:false};
        await db.query("UPDATE content_briefs SET created_at=NOW()-INTERVAL '45 days' WHERE project_id=$1",[project.id]);
        const data = await gatherReportData(db,opts);
        assert.equal(data.contentBriefs[0].geo.length,2);
        assert.equal(data.contentBriefs[0].geo.filter(g=>g.cited).length,1);
        assert.equal(data.contentBriefs[0].geo[0].prompt,undefined);
        assert.equal((await gatherReportData(db,{...opts,projectId:project.client_id})).contentBriefs.length,0);
        const other = await browser.newContext();
        const reg = await other.request.post(base+'/register',{form:{email:'other@example.test',password:'synthetic-password'},maxRedirects:0});
        assert.equal(reg.status(),302);
        const id = await page.locator('#geoHistory').inputValue();
        const denied = await other.request.post(base+'/api/content/briefs/'+id+'/geo',{data:{engine:'Gemini',mentioned:true,citations:[],prompt:'Test'}});
        assert.equal(denied.status(),404);
        await other.close();
        assert.ok(await page.locator('#geoTitle').evaluate(e=>e.closest('section').getBoundingClientRect().right) <= 390);
    } finally { await browser.close(); await db.pool.end(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
