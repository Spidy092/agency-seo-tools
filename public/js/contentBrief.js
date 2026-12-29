let contentBriefState = null;
async function initContentBriefPage() {
    const select = document.getElementById("briefProjectSelect");
    if (select && !select.dataset.bound) {
        select.dataset.bound = "1";
        select.addEventListener("change", hydrateBriefFromProject);
    }
    await loadContentBriefProjects();
    hydrateBriefFromProject();
}

async function loadContentBriefProjects() {
    const select = document.getElementById("briefProjectSelect");
    if (!select) return;

    const current = window.workspaceContext?.get().projectId || select.value;
    try {
        const res = await fetch("/api/projects");
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || data.message || "Could not load projects");
        const projects = data.projects || [];
        select.innerHTML = "<option value=\"\">Do not attach to project</option>" + projects.map(project =>
            "<option value=\"" + escapeHtml(project.id) + "\" data-url=\"" + escapeHtml(project.website_url || "") + "\" data-location=\"" + escapeHtml(project.target_location || "") + "\">" + escapeHtml(project.client_name || "Client") + " · " + escapeHtml(project.name) + "</option>"
        ).join("");
        if (current && projects.some(project => String(project.id) === String(current))) select.value = current;
    } catch (err) {
        select.innerHTML = "<option value=\"\">Could not load projects</option>";
        console.error("Failed to load content brief projects:", err);
    }
}

function hydrateBriefFromProject() {
    const select = document.getElementById("briefProjectSelect");
    const changed = document.getElementById('geoHistory').dataset.project !== select.value;
    loadGeoHistory();
    const selected = select?.options[select.selectedIndex];
    if (!selected) return;
    if (changed && !select.value) {
        document.getElementById('briefDomain').value = '';
        document.getElementById('briefLocation').value = 'India';
    }
    if (!select.value) return;

    const domainInput = document.getElementById("briefDomain");
    const locationInput = document.getElementById("briefLocation");
    const website = selected.dataset.url || "";
    const location = selected.dataset.location || "";

    if (changed) {
        domainInput.value = website;
        locationInput.value = location || 'India';
    }
    if (website && domainInput && !domainInput.value.trim()) domainInput.value = website;
    if (location && locationInput && (!locationInput.value.trim() || locationInput.value.trim() === "India")) {
        locationInput.value = location;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('generateBriefBtn')?.addEventListener('click', generateContentBrief);
    document.getElementById('sendBriefToHumanizerBtn')?.addEventListener('click', sendBriefToHumanizer);
    document.getElementById('briefReviewTask')?.addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const result = await api('/api/content/briefs/' + button.dataset.briefId + '/tasks', { method: 'POST', body: '{}' });
            if (!result.task) throw new Error(result.error || 'Could not link review task');
            if (button.dataset.briefId) button.textContent = 'Review task linked';
        } catch (error) {
            button.disabled = false;
            showError(error.message);
        }
    });
    window.addEventListener('workspace-context-selected', event => {
        const select = document.getElementById('briefProjectSelect');
        if (!select?.querySelector(`option[value="${CSS.escape(event.detail.projectId)}"]`)) return;
        select.value = event.detail.projectId;
        hydrateBriefFromProject();
    });
    initContentBriefPage();
});

async function generateContentBrief() {
    const keyword = document.getElementById('briefKeyword')?.value.trim() || '';
    const location = document.getElementById('briefLocation')?.value.trim() || 'India';
    const myDomain = document.getElementById('briefDomain')?.value.trim() || '';
    const audience = document.getElementById('briefAudience')?.value.trim() || '';
    const brandVoice = document.getElementById('briefBrandVoice')?.value.trim() || '';
    const numResults = Number(document.getElementById('briefNumResults')?.value || 10);
    const projectId = document.getElementById('briefProjectSelect')?.value || null;
    const offline = document.getElementById('briefOffline')?.checked === true;
    const useAi = document.getElementById('briefUseAi')?.checked !== false;

    if (!keyword) {
        showError('Enter a keyword to generate a brief.');
        return;
    }

    try {
        const data = await api('/api/content/brief', {
            method: 'POST',
            body: JSON.stringify({ keyword, location, myDomain, audience, brandVoice, projectId, numResults, useAi, offline }),
        });

        if (!data.success) {
            showError(data.error || 'Could not generate content brief.');
            return;
        }

        if ((document.getElementById('briefProjectSelect').value || null) !== projectId) return;
        openBrief(data, projectId);
        loadGeoHistory();
        showSuccess('Content brief generated.');
    } catch (err) {
        console.error('Content brief generation failed:', err);
        showError('Could not generate content brief right now.');
    }
}

function renderContentBrief(brief) {
    document.getElementById('contentBriefResults').style.display = 'block';
    document.getElementById('contentBriefResults').scrollIntoView({ behavior: 'smooth', block: 'start' });

    document.getElementById('briefIntent').textContent = capitalize(brief.searchIntent?.primary || '-');
    document.getElementById('briefPageType').textContent = (brief.searchIntent?.pageType || '-').replaceAll('-', ' ');
    window.renderAiUsage('briefAiUsage', brief.aiUsage);
    const evidence = brief.evidence;
    document.getElementById('briefWordCount').textContent = evidence?.measuredPages
        ? `${evidence.averageWordCount} (${evidence.measuredPages} ${evidence.measuredPages === 1 ? 'page' : 'pages'})` : 'Unavailable';
    document.getElementById('briefEvidence').textContent = evidence?.status === 'observed'
        ? `Observed search results · ${evidence.provider} · ${evidence.location || 'location unavailable'} · ${evidence.language || 'language unavailable'} · ${evidence.collectedAt || 'date unavailable'}`
        : evidence?.status === 'offline' ? 'Offline draft · no external research collected' : 'Search evidence unavailable';
    document.getElementById('briefAiStatus').textContent = brief.aiEnhanced ? 'Yes' : 'No';

    document.getElementById('briefSummary').innerHTML = `
        <div class="recommendation-item" style="margin-bottom:12px;">
            <i class="fas fa-heading"></i>
            <span><strong>Title:</strong> ${escapeHtml(brief.suggestedTitle || '')}</span>
        </div>
        <div class="recommendation-item" style="margin-bottom:12px;">
            <i class="fas fa-align-left"></i>
            <span><strong>Meta:</strong> ${escapeHtml(brief.metaDescription || '')}</span>
        </div>
        <div class="recommendation-item" style="margin-bottom:12px;">
            <i class="fas fa-bullseye"></i>
            <span><strong>Intent:</strong> ${escapeHtml(brief.searchIntent?.description || brief.searchIntent?.stage || '')}</span>
        </div>
        <div class="recommendation-item">
            <i class="fas fa-file-word"></i>
            <span><strong>Word count:</strong> ${escapeHtml(brief.targetWordCount?.basis || '')}</span>
        </div>
        ${brief.aiWarning ? `<p class="text-muted" style="margin-top:12px;">${escapeHtml(brief.aiWarning)}</p>` : ''}
    `;

    const h2 = brief.outline?.h2 || [];
    document.getElementById('briefOutline').innerHTML = h2.length
        ? h2.map(section => `
            <div class="recommendation-item" style="display:block;margin-bottom:12px;">
                <strong>${escapeHtml(section.heading || '')}</strong>
                <p class="text-muted" style="margin:6px 0 0;">${escapeHtml(section.purpose || '')}</p>
                ${(section.h3 || []).length ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">${section.h3.map(item => `<span class="tag tag-outline">${escapeHtml(item)}</span>`).join('')}</div>` : ''}
            </div>
        `).join('')
        : '<p class="text-muted">No outline sections generated.</p>';

    renderTagList('briefEntities', brief.entitiesAndTopics || [], 'No entities or topics found.');
    renderTagList('briefFaqs', brief.faqs || [], 'No FAQ candidates found.');

    const schema = brief.schemaRecommendation || {};
    const links = brief.internalLinkSuggestions || [];
    document.getElementById('briefSchemaLinks').innerHTML = `
        <div class="recommendation-item" style="display:block;margin-bottom:14px;">
            <strong>Primary schema: ${escapeHtml(schema.primary || '-')}</strong>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
                ${(schema.recommendedTypes || []).map(type => `<span class="tag">${escapeHtml(type)}</span>`).join('')}
            </div>
            <p class="text-muted" style="margin:8px 0 0;">${escapeHtml(schema.notes || '')}</p>
        </div>
        ${links.map(link => `
            <div class="recommendation-item" style="display:block;margin-bottom:10px;">
                <strong>${escapeHtml(link.anchorText || '')}</strong>
                <p class="text-muted" style="margin:4px 0 0;">${escapeHtml(link.target || '')} - ${escapeHtml(link.reason || '')}</p>
            </div>
        `).join('')}
    `;

    const competitors = brief.competitorExamples || [];
    document.getElementById('briefCompetitors').innerHTML = competitors.length
        ? competitors.map(item => `
            <div class="recommendation-item" style="display:block;margin-bottom:12px;">
                <strong>#${escapeHtml(item.position || '')} ${escapeHtml(item.domain || '')}</strong>
                <p style="margin:6px 0;">${escapeHtml(item.title || '')}</p>
                <p class="text-muted" style="margin:0 0 6px;">${escapeHtml(item.description || '')}</p>
                <a href="${escapeHtml(/^https?:\/\//i.test(item.url || '') ? item.url : '#')}" target="_blank" rel="noopener">${escapeHtml(item.url || '')}</a>
            </div>
        `).join('')
        : '<p class="text-muted">No competitor examples available.</p>';
}

function renderTagList(containerId, values, emptyText) {
    const container = document.getElementById(containerId);
    container.innerHTML = values.length
        ? `<div style="display:flex;flex-wrap:wrap;gap:8px;">${values.map(value => `<span class="tag tag-outline">${escapeHtml(value)}</span>`).join('')}</div>`
        : `<p class="text-muted">${emptyText}</p>`;
}

function sendBriefToHumanizer() {
    const brief = contentBriefState || latestContentBrief;
    if (!brief) {
        showError('Generate a brief first.');
        return;
    }

    const settings = brief.humanizerSettings || {};
    navigateTo('humanizer');
    window.editorialWorkspace?.attach(brief.savedBriefId, brief);
    document.getElementById('humanizerMode').value = 'seo-blog';
    document.getElementById('humanizerTone').value = settings.tone || 'natural';
    document.getElementById('humanizerAudience').value = settings.audience || '';
    document.getElementById('humanizerVoice').value = settings.brandVoice || '';
    document.getElementById('humanizerPrimaryKeyword').value = settings.primaryKeyword || brief.keyword || '';
    document.getElementById('humanizerRelatedKeywords').value = (settings.relatedKeywords || []).join(', ');
    document.getElementById('humanizerKeywords').value = (settings.preserveKeywords || []).join(', ');
    document.getElementById('humanizerMaxChange').value = settings.maxChange || 'balanced';
    toggleHumanizerModeFields();
    showSuccess('Brief loaded into the humanizer.');
}

function openBrief(data, projectId) {
    contentBriefState = { ...data.brief, savedBriefId: data.briefId };
    latestContentBrief = data.brief;
    renderContentBrief(data.brief);
    const task = document.getElementById('briefReviewTask');
    task.hidden = !projectId || !data.briefId;
    task.dataset.briefId = data.briefId || '';
    task.disabled = false;
    task.textContent = 'Create review task';
    const questions = data.brief.geoQuestions || [data.brief.keyword];
    const plan = document.getElementById('geoPlan');
    plan.replaceChildren(...questions.map(question => new Option(question, question)));
    const form = document.getElementById('geoForm');
    form.reset();
    form.hidden = !projectId;
    document.getElementById('geoHint').hidden = Boolean(projectId);
    plan.onchange = () => { document.getElementById('geoPrompt').value = plan.value; };
    plan.onchange();
    renderGeoLog(data.geo || []);
}

function renderGeoLog(rows) {
    const status = document.getElementById('geoStatus');
    status.textContent = rows.length
        ? rows.filter(row => row.cited).length + ' of ' + rows.length + ' manually sampled answers cited the client site · ' +
            rows.filter(row => row.mentioned).length + ' mentioned the brand. This sample cannot estimate overall visibility.'
        : 'No answers recorded yet.';
    document.getElementById('geoLog').replaceChildren(...rows.slice().reverse().map(row => {
        const item = document.createElement('li');
        item.textContent = [new Date(row.recordedAt).toLocaleString(), row.engine, row.prompt,
            row.mentioned ? 'Mentioned' : 'No mention', row.cited ? 'Cited ' + row.domain : 'No citation for ' + row.domain,
            row.sources.join(', ') || 'No sources'].join(' · ');
        return item;
    }));
}

let geoRequest = 0;
async function loadGeoHistory() {
    const request = ++geoRequest;
    const projectId = document.getElementById('briefProjectSelect').value;
    const history = document.getElementById('geoHistory');
    if (history.dataset.project !== projectId) {
        document.getElementById('contentBriefResults').style.display = 'none';
        history.dataset.project = projectId;
    }
    history.replaceChildren(new Option(projectId ? 'Loading…' : 'Choose a project above', ''));
    if (!projectId) return;
    try {
        const data = await api('/api/content/briefs?limit=25&projectId=' + encodeURIComponent(projectId));
        if (request !== geoRequest) return;
        history.replaceChildren(new Option(data.briefs.length ? 'Choose a recent brief' : 'No project briefs yet', ''),
            ...data.briefs.map(b => new Option(b.keyword + ' · ' + new Date(b.created_at).toLocaleString(), b.id)));
        history.onchange = () => {
            const row = data.briefs.find(b => b.id === history.value);
            if (row) openBrief({ brief: row.brief, briefId: row.id, geo: row.geo }, projectId);
        };
    } catch {
        if (request === geoRequest) history.replaceChildren(new Option('Could not load briefs', ''));
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('geoForm');
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('button');
        const current = contentBriefState;
        if (button.disabled || !current?.savedBriefId) return;
        button.disabled = true;
        try {
            const result = await api('/api/content/briefs/' + current.savedBriefId + '/geo', {
                method: 'POST', body: JSON.stringify({
                    prompt: document.getElementById('geoPrompt').value.trim(),
                    engine: document.getElementById('geoEngine').value,
                    mentioned: document.getElementById('geoMention').value === 'Yes',
                    citations: document.getElementById('geoUrls').value.split('\n').map(line => line.trim()).filter(Boolean),
                }),
            });
            if (!result.geo) throw new Error(result.error || 'Could not save observation');
            if (current !== contentBriefState) return;
            renderGeoLog(result.geo);
            document.getElementById('geoUrls').value = '';
            document.getElementById('geoMention').value = '';
            loadGeoHistory();
        } catch (error) {
            if (current === contentBriefState) document.getElementById('geoStatus').textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });
});
