/* global document */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import './styles.css';

function App() {
  return (
    <main className="shell">
      <p className="eyebrow">Email security</p>
      <h1>Reporting dashboard</h1>
      <p>
        Sign in to review received reports, domain posture, and source
        observations.
      </p>
      <a href="/source">Source availability</a>
      <p className="status">API status is checked after sign-in.</p>
    </main>
  );
}

const root = document.querySelector('#root');
if (root === null) throw new Error('Application root is missing.');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
