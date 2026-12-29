let seoPerfClientsRequest;
let seoPerfRequest = 0;

function seoPerfEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[char]));
}

function seoPerfNumber(value) {
    if (value == null) return 'Unavailable';
    const n = Number(value);
    return n.toLocaleString();
}

function seoPerfPct(value) {
    if (value == null) return 'Unavailable';
    const n = Number(value);
    return `${n.toFixed(1)}%`;
}

async function initSeoPerformancePage() {
    const select = document.getElementById('seoPerfClientSelect');
    const refresh = document.getElementById('seoPerfRefreshBtn');
    if (!select) return;

    if (!seoPerfClientsRequest) {
        refresh?.addEventListener('click', () => loadSeoPerformanceData());
        select.addEventListener('change', () => {
            const current = window.workspaceContext.get();
            window.workspaceContext.set(select.value, select.value === current.clientId ? current.projectId : '');
            loadSeoPerformanceData();
        });
        seoPerfClientsRequest = loadSeoPerformanceClients();
    }

    await Promise.all([seoPerfClientsRequest, window.workspaceContext.ready()]);
    select.value = window.workspaceContext.get().clientId;
    await loadSeoPerformanceData();
}

async function loadSeoPerformanceClients() {
    const select = document.getElementById('seoPerfClientSelect');
    if (!select) return;

    try {
        const res = await fetch('/api/ga4/clients');
        const data = await res.json();
        const clients = data.clients || [];
        select.innerHTML = clients.length
            ? '<option value="">Choose a client</option>' + clients.map(client => `<option value="${seoPerfEscape(client.id)}">${seoPerfEscape(client.name)}${client.ga4_property_id ? '' : ' (GA4 not connected)'}</option>`).join('')
            : '<option value="">No clients found</option>';
    } catch (err) {
        select.innerHTML = '<option value="">Could not load clients</option>';
    }
}

async function loadSeoPerformanceData() {
    const clientId = document.getElementById('seoPerfClientSelect')?.value;
    const revision = ++seoPerfRequest;

    const kpis = document.getElementById('seoPerfKpis');
    const opportunities = document.getElementById('seoPerfOpportunities');
    const keywordPages = document.getElementById('seoPerfKeywordPages');

    if (!clientId) {
        if (kpis) kpis.textContent = 'Choose a client to view its stored performance.';
        opportunities?.replaceChildren();
        keywordPages?.replaceChildren();
        return;
    }

    if (kpis) kpis.innerHTML = '<div class="card"><p class="text-muted">Loading SEO performance...</p></div>';
    if (opportunities) opportunities.innerHTML = '<p class="text-muted">Loading opportunities...</p>';
    if (keywordPages) keywordPages.innerHTML = '<p class="text-muted">Loading keyword-page data...</p>';

    try {
        const [overviewRes, oppRes, keywordRes] = await Promise.all([
            fetch(`/api/seo-performance/overview/${encodeURIComponent(clientId)}`).then(r => r.json()),
            fetch(`/api/seo-performance/opportunities/${encodeURIComponent(clientId)}?limit=20`).then(r => r.json()),
            fetch(`/api/seo-performance/keyword-pages/${encodeURIComponent(clientId)}?limit=30`).then(r => r.json()),
        ]);

        if (revision !== seoPerfRequest) return;
        if (![overviewRes, oppRes, keywordRes].every(response => response.ok)) throw new Error('Could not load stored performance.');
        renderSeoPerformanceKpis(overviewRes.data || {});
        renderSeoPerformanceOpportunities(oppRes.data || []);
        renderSeoPerformanceKeywordPages(keywordRes.data || []);
    } catch (err) {
        if (revision === seoPerfRequest && kpis) kpis.innerHTML = `<div class="card"><p class="text-danger">${seoPerfEscape(err.message || 'Could not load SEO performance.')}</p></div>`;
    }
}

function renderSeoPerformanceKpis(data) {
    const el = document.getElementById('seoPerfKpis');
    if (!el) return;

    const cards = [
        ['Sampled GSC page clicks', seoPerfNumber(data.clicks), 'fa-mouse-pointer'],
        ['Sampled GA4 page views', seoPerfNumber(data.views), 'fa-chart-line'],
        ['CTR', seoPerfPct(data.ctrPct), 'fa-percent'],
        ['Pages Analyzed', seoPerfNumber(data.pagesAnalyzed), 'fa-file-lines'],
        ['High Priority Issues', seoPerfNumber(data.highPriorityIssues), 'fa-triangle-exclamation'],
    ];

    const windows = [['GSC', data.gscWindow], ['GA4', data.ga4Window]].map(([source, window]) =>
        window ? `${source} ${window.property} · ${window.start} to ${window.end}` : `${source} window unavailable`
    );
    el.innerHTML = cards.map(([label, value, icon]) => `
        <div class="metric-card">
            <div class="metric-header">
                <span class="metric-label">${label}</span>
                <span class="metric-icon"><i class="fas ${icon}"></i></span>
            </div>
            <div class="metric-value">${value}</div>
        </div>
    `).join('') + `<p>${windows.map(seoPerfEscape).join('<br>')}<br>Totals cover up to 200 stored pages. GA4 views include all traffic sources.</p>`;
}

function renderSeoPerformanceOpportunities(rows) {
    const el = document.getElementById('seoPerfOpportunities');
    if (!el) return;

    if (!rows.length) {
        el.innerHTML = '<p class="text-muted">No supported opportunities in the stored Search Console page sample.</p>';
        return;
    }

    const context = window.workspaceContext.get();
    el.innerHTML = `
        <div class="ed-table-wrap"><table class="data-table premium">
            <thead><tr><th>Page</th><th>Issue</th><th>Clicks</th><th>GA4 page views</th><th>Action</th></tr></thead>
            <tbody>
                ${rows.map((row, index) => `
                    <tr>
                        <td style="max-width:260px;word-break:break-word;">${seoPerfEscape(row.page || row.normalizedUrl)}</td>
                        <td><span class="badge">${seoPerfEscape(row.insightTitle)}</span></td>
                        <td>${seoPerfNumber(row.clicks)}</td>
                        <td>${seoPerfNumber(row.views)}</td>
                        <td>${seoPerfEscape(row.recommendedAction)}
                            ${context.projectId ? `<button type="button" class="btn btn-outline" data-performance-task="${index}">Create task</button>` : ''}
                        </td>
                    </tr>
                `).join('')}
            </tbody>
        </table></div>
    `;
    el.querySelectorAll('[data-performance-task]').forEach(button => button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            const row = rows[Number(button.dataset.performanceTask)];
            const response = await fetch(`/api/seo-performance/create-tasks/${encodeURIComponent(context.clientId)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectId: context.projectId, normalizedUrl: row.normalizedUrl }),
            });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || 'Could not create a task');
            button.textContent = 'Task added';
            if (window.workspaceContext.get().projectId === context.projectId) navigateTo('tasks');
        } catch (err) {
            button.disabled = false;
            showError(err.message);
        }
    }));
}

function renderSeoPerformanceKeywordPages(rows) {
    const el = document.getElementById('seoPerfKeywordPages');
    if (!el) return;

    if (!rows.length) {
        el.innerHTML = '<p class="text-muted">No keyword-page rows yet. Run a fresh GSC sync after this update.</p>';
        return;
    }

    el.innerHTML = `
        <table class="data-table premium">
            <thead><tr><th>Keyword</th><th>Page</th><th>Clicks</th><th>Impr.</th><th>CTR</th><th>Pos.</th></tr></thead>
            <tbody>
                ${rows.map(row => `
                    <tr>
                        <td>${seoPerfEscape(row.keyword || '-')}</td>
                        <td style="max-width:260px;word-break:break-word;">${seoPerfEscape(row.page || row.normalizedUrl)}</td>
                        <td>${seoPerfNumber(row.clicks)}</td>
                        <td>${seoPerfNumber(row.impressions)}</td>
                        <td>${seoPerfPct(row.ctrPct)}</td>
                        <td>${row.avgPosition == null ? 'Unavailable' : Number(row.avgPosition).toFixed(1)}</td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    `;
}
