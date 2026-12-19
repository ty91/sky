import { startSkyd as startProductSkyd } from '../../dist/skyd/app.js';

export function startSkyd(options = {}) {
  return startProductSkyd({ hostApi: false, ...options });
}
