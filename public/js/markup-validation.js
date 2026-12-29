(() => {
    const form = document.getElementById('markup-validation-form');
    if (!form) return;
    const status = document.getElementById('markup-status');
    const findings = document.getElementById('markup-findings');
    const currentProject = () => window.workspaceContext?.get().projectId || '';
    let project = currentProject();
    let generation = 0;

    async function post(url, body) {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Request failed');
        return result;
    }

    function render(result, projectId) {
        if (projectId !== currentProject()) return;
        findings.replaceChildren();
        status.textContent = result.findings.length
            ? `${result.findings.length} findings${result.validationId ? ' saved to the selected project' : ''}.`
            : 'No findings in the local checks.';
        result.findings.forEach((finding, findingIndex) => {
            const item = document.createElement('li');
            item.textContent = `${finding.severity} · ${finding.message} `;
            if (result.validationId) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn btn-secondary';
                button.textContent = 'Create task';
                button.addEventListener('click', async () => {
                    button.disabled = true;
                    try {
                        await post(`/api/project-validations/${result.validationId}/tasks`, { findingIndex });
                        if (button.isConnected) button.textContent = 'Task linked';
                    } catch (error) {
                        if (button.isConnected) {
                            status.textContent = error.message;
                            button.disabled = false;
                        }
                    }
                });
                item.append(button);
            }
            findings.append(item);
        });
    }

    window.addEventListener('workspace-context-selected', () => {
        if (project === currentProject()) return;
        project = currentProject();
        generation++;
        findings.replaceChildren();
        status.textContent = '';
    });

    window.renderSavedSitemapValidation = (result, projectId) => {
        if (projectId !== currentProject()) return;
        generation++;
        render(result, projectId);
        status.scrollIntoView({ block: 'nearest' });
    };

    form.addEventListener('submit', async event => {
        event.preventDefault();
        const version = ++generation;
        const projectId = currentProject();
        const schema = document.getElementById('markup-kind').value === 'schema';
        const documentText = document.getElementById('markup-document').value;
        const body = schema ? { schemaJson: documentText } : { xml: documentText };
        if (projectId) body.projectId = projectId;
        findings.replaceChildren();
        status.textContent = 'Validating document…';
        try {
            const result = await post(schema ? '/api/schema/validate' : '/api/sitemap/validate-xml', body);
            if (version === generation) render(result, projectId);
        } catch (error) {
            if (version === generation) status.textContent = error.message;
        }
    });
})();
