import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';
import './styles.css';
import '@xterm/xterm/css/xterm.css';

const container = document.getElementById('root');
if (!container) throw new Error('#root is missing from index.html');

// Deliberately not wrapped in StrictMode: its double-invoked effects would open
// two terminal sockets against the same session in development.
createRoot(container).render(<App />);
