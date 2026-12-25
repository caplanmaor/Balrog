import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// The theme is set before the first paint so the window never flashes the wrong one.
document.documentElement.dataset.theme = localStorage.getItem('balrog.theme') === 'light' ? 'light' : 'dark';

createRoot(document.getElementById('root')!).render(<App />);
