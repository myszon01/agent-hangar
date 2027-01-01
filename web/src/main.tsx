import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { installKeyGuard } from './key-guard.ts';
import './styles.css';

// Before anything else listens: a held key never acts where it didn't go down (section 6.14).
installKeyGuard(window);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
