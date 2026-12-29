(() => {
    const key = 'evidence-desk.workspace-context';
    let clients = [];
    let projects = [];
    let selection = { clientId: '', projectId: '' };
    let loaded = false;
    let pending;
    try {
        const stored = JSON.parse(sessionStorage.getItem(key));
        selection = { clientId: stored?.clientId || '', projectId: stored?.projectId || '' };
    } catch {
        // Storage can be unavailable in restricted browser contexts.
    }

    function render() {
        const client = document.getElementById('workspaceClient');
        const project = document.getElementById('workspaceProject');
        client.replaceChildren(new Option('Choose client', ''), ...clients.map(row => new Option(row.name, row.id)));
        project.replaceChildren(new Option('Choose project', ''), ...projects
            .filter(row => row.client_id === selection.clientId).map(row => new Option(row.name, row.id)));
        client.value = selection.clientId;
        project.value = selection.projectId;
        client.disabled = !loaded;
        project.disabled = !selection.clientId;
    }

    function set(clientId = '', projectId = '') {
        const project = projects.find(row => row.id === projectId && (!clientId || row.client_id === clientId));
        const nextClient = project?.client_id || clientId;
        selection = clients.some(row => row.id === nextClient)
            ? { clientId: nextClient, projectId: project?.id || '' }
            : { clientId: '', projectId: '' };
        try { sessionStorage.setItem(key, JSON.stringify(selection)); } catch {}
        render();
        window.dispatchEvent(new CustomEvent('workspace-context-selected', {
            detail: { ...selection, clientName: clients.find(row => row.id === selection.clientId)?.name },
        }));
        return { ...selection };
    }

    async function ready({ refresh = false } = {}) {
        if (pending) return pending;
        if (loaded && !refresh) return;
        pending = Promise.all(['/api/clients', '/api/projects'].map(async url => {
            const response = await fetch(url);
            if (!response.ok) throw new Error('Workspace context unavailable');
            return response.json();
        })).then(([clientData, projectData]) => {
            clients = clientData.clients || [];
            projects = projectData.projects || [];
            loaded = true;
            document.getElementById('workspaceContextError').hidden = true;
            set(selection.clientId, selection.projectId);
        }).catch(() => {
            loaded = false;
            clients = [];
            projects = [];
            render();
            document.getElementById('workspaceContextError').hidden = false;
        }).finally(() => { pending = null; });
        return pending;
    }

    document.addEventListener('DOMContentLoaded', () => {
        const client = document.getElementById('workspaceClient');
        const project = document.getElementById('workspaceProject');
        const apply = (clientId, projectId) => {
            set(clientId, projectId);
            window.dispatchEvent(new Event('workspace-context-change'));
        };
        client.addEventListener('change', () => apply(client.value, ''));
        project.addEventListener('change', () => apply(client.value, project.value));
        ready();
    });

    window.workspaceContext = {
        ready, set,
        get: () => loaded ? { ...selection } : { clientId: '', projectId: '' },
    };
})();
