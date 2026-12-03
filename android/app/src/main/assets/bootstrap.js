/**
 * FORTIVEX — Startup Cache & Legacy Identity Purge (bootstrap.js)
 * Extracted from index.html to enforce strict script-src 'self' CSP.
 */
(function () {
    try {
        if ('caches' in window && window.caches) {
            caches.keys().then(function (names) {
                names.forEach(function (name) {
                    caches.delete(name);
                });
            }).catch(function () {});
        }
    } catch (e) {}
    try {
        if ('serviceWorker' in navigator && navigator.serviceWorker) {
            navigator.serviceWorker.getRegistrations().then(function (regs) {
                regs.forEach(function (r) {
                    r.unregister();
                });
            }).catch(function () {});
        }
    } catch (e) {}
    var oldHandle = localStorage.getItem('barricade_username') || localStorage.getItem('fortivex_username');
    if (!oldHandle || oldHandle.startsWith('user_')) {
        localStorage.removeItem('barricade_username');
        localStorage.removeItem('fortivex_username');
        localStorage.removeItem('barricade_user_id');
        localStorage.removeItem('fortivex_user_id');
        localStorage.removeItem('barricade_signed_in');
        localStorage.removeItem('fortivex_signed_in');
    }
})();
