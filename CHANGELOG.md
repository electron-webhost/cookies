# Changelog

## 0.1.2

- Fix the README example, which never started because a top-level `await app.whenReady()` deadlocks in an ES module.
- Discard malformed restored wake records at startup instead of throwing from startup or later cookie changes.
- Include the cookie domain in the debug log for rejected server cookies.
- Document that preload bundles must not preserve function names, and that server cookies for a parent domain are rejected.

## 0.1.1

- No package changes. First release published from GitHub Actions with npm provenance.

## 0.1.0

- Initial release for Electron 45. The main, preload and shared ESM entry points connect server cookies, window cookie APIs and service worker subscriptions to one session store for a custom-scheme origin.
