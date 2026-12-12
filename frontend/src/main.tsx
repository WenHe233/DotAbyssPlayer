import { render } from 'preact';
import './styles/theme.css';
import './styles/hub.css';
import './styles/player.css';
import { App } from './App';

const root = document.getElementById('root');
if (root) {
  render(<App />, root);
}
