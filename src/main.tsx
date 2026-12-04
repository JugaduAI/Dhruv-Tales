import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Clean up any previously registered Vite dev service worker so dynamic module imports never hit stale dev caches.
if (import.meta.env.DEV && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .getRegistrations()
    .then((registrations) => {
      for (const reg of registrations) {
        const scriptUrl = reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
        if (scriptUrl.includes('dev-sw.js') || scriptUrl.includes('sw.js')) {
          void reg.unregister();
        }
      }
    })
    .catch(() => {
      // Non-blocking cleanup
    });
}

createRoot(document.getElementById('root')!).render(<App />);
