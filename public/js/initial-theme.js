// Run before stylesheets so reloads start with the saved theme.
try {
    if (localStorage.getItem('theme') === 'dark') {
        document.documentElement.dataset.theme = 'dark';
    }
} catch {
    // Storage can be disabled. The default light theme still works.
}
