// Run before stylesheets so reloads start with the saved theme.
try {
    if (localStorage.getItem('theme') === 'dark') {
        document.documentElement.dataset.theme = 'dark';
    }
} catch {
    // Storage can be disabled. The default light theme still works.
}

// Same-origin social frames follow a theme change without reloading.
window.addEventListener('storage', event => {
    if (event.key !== 'theme') return;
    if (event.newValue === 'dark') document.documentElement.dataset.theme = 'dark';
    else document.documentElement.removeAttribute('data-theme');
});
