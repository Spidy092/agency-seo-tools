(() => {
    const element = id => document.getElementById(id);
    const select = element('editorBrief');
    if (!select) return;
    const source = element('humanizerInput');
    const draft = element('humanizerOutput');
    const status = element('editorialStatus');
    const notes = element('editorialNotes');
    const confirmed = element('editorialConfirmed');
    let briefs = new Map();
    let attached = '';
    let listVersion = 0;
    let editVersion = 0;

    function showFindings(findings) {
        const list = element('editorialFindings');
        list.replaceChildren();
        for (const { type, removed, added } of findings) {
            const item = document.createElement('li');
            item.textContent = `${capitalize(type)} · Removed: ${removed.join(', ') || 'none'} · Added: ${added.join(', ') || 'none'}`;
            list.append(item);
        }
    }

    function resetReview() {
        editVersion++;
        confirmed.checked = false;
        status.textContent = '';
        showFindings([]);
    }

    function attach(id, brief) {
        if (id && brief && !briefs.has(id)) {
            briefs.set(id, brief);
            select.add(new Option(brief.keyword, id));
        }
        attached = id || '';
        select.value = attached;
        const reference = element('editorBriefReference');
        reference.replaceChildren();
        reference.hidden = !brief;
        if (brief) {
            const title = document.createElement('p');
            title.textContent = brief.suggestedTitle || brief.keyword;
            const outline = document.createElement('ul');
            for (const { heading } of brief.outline?.h2 || []) {
                const item = document.createElement('li');
                item.textContent = heading;
                outline.append(item);
            }
            reference.append(title, outline);
            for (const citation of brief.evidence?.sources || []) {
                if (!/^https?:\/\//i.test(citation.url || '')) continue;
                const link = document.createElement('a');
                link.href = citation.url;
                link.textContent = citation.title || citation.url;
                link.target = '_blank';
                link.rel = 'noopener';
                reference.append(link, document.createElement('br'));
            }
        }
        notes.value = '';
        resetReview();
    }

    async function loadBriefs() {
        const version = ++listVersion;
        const projectId = window.workspaceContext?.get().projectId;
        const query = projectId ? '?projectId=' + encodeURIComponent(projectId) : '';
        try {
            const response = await fetch('/api/content/briefs' + query);
            if (!response.ok) throw new Error();
            const data = await response.json();
            if (version !== listVersion) return;
            briefs = new Map(data.briefs.map(row => [row.id, row.brief]));
            select.replaceChildren(new Option('No brief attached', ''));
            for (const [id, brief] of briefs) select.add(new Option(brief.keyword, id));
            if (attached && briefs.has(attached)) select.value = attached;
            else if (attached) attach('', null);
        } catch {
            if (version === listVersion) status.textContent = 'Could not load saved briefs.';
        }
    }

    select.addEventListener('change', () => {
        const brief = briefs.get(select.value);
        attach(select.value, brief);
        if (!brief) return;
        const settings = brief.humanizerSettings || {};
        element('humanizerMode').value = 'seo-blog';
        element('humanizerPrimaryKeyword').value = settings.primaryKeyword || brief.keyword;
        element('humanizerRelatedKeywords').value = (settings.relatedKeywords || []).join(', ');
        element('humanizerKeywords').value = (settings.preserveKeywords || []).join(', ');
        element('humanizerAudience').value = settings.audience || '';
        element('humanizerVoice').value = settings.brandVoice || '';
        toggleHumanizerModeFields();
    });
    window.addEventListener('workspace-context-selected', loadBriefs);
    document.addEventListener('DOMContentLoaded', loadBriefs);
    function updateSourceCount() {
        const count = source.value.match(/\S+/gu)?.length || 0;
        element('sourceWordCount').textContent = count === 1 ? '1 word' : count + ' words';
    }
    updateSourceCount();
    source.addEventListener('input', () => {
        updateSourceCount();
        element('humanizerAiConsent').checked = false;
        resetReview();
    });
    draft.addEventListener('input', resetReview);

    element('openManualEditor').addEventListener('click', () => {
        if (!source.value.trim()) {
            showError('Enter a source draft first.');
            return;
        }
        if (!draft.value.trim()) {
            draft.value = source.value;
            window.renderAiUsage('humanizerAiUsage');
        }
        element('humanizerResults').style.display = 'block';
        resetReview();
        draft.focus();
    });

    async function review(reviewed) {
        if (reviewed && !confirmed.checked) {
            status.textContent = 'Confirm that you reviewed this draft before recording the review.';
            return;
        }
        const version = ++editVersion;
        const data = await api('/api/content/editorial-review', {
            method: 'POST',
            body: JSON.stringify({
                source: source.value, draft: draft.value, briefId: attached || undefined,
                reviewed, notes: notes.value,
            }),
        }).catch(error => ({ error: error.message }));
        if (version !== editVersion) return;
        showFindings(data.findings || []);
        status.textContent = data.error || (data.reviewId
            ? 'Editorial review recorded for this version.'
            : data.findings?.length
                ? 'Review the differences before recording your review.'
                : 'No differences found in the checked items. Verify the meaning and attribution against the source.');
        if (data.reviewId) {
            confirmed.checked = false;
            loadHumanizerHistory();
        }
    }

    element('compareEditorialDraft').addEventListener('click', () => review(false));
    element('recordEditorialReview').addEventListener('click', () => review(true));
    window.editorialWorkspace = {
        briefId: () => attached,
        attach,
        setReview(findings) {
            resetReview();
            showFindings(findings);
        },
        restore(item) {
            attach(item.brief_id, briefs.get(item.brief_id));
            if (!item.editorial_review) return;
            notes.value = item.editorial_review.notes;
            showFindings(item.editorial_review.findings);
            status.textContent = 'Loaded a recorded editorial review.';
        },
    };
})();
