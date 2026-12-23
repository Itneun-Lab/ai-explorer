import { mount } from 'svelte';
import App from './App.svelte';
import { watchInstall } from './install';

// The install offer fires once, early: catch it before the app mounts.
watchInstall();

// Registered at once (not only for notifications), so the browser treats the
// page as an installable app. The worker only shows notifications.
if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* notifications retry it */ });
}

const target = document.getElementById('app');
if (!target) throw new Error('#app not found');

mount(App, { target });
