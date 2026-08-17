/* global document */

import './styles.css';

const status = document.createElement('p');
status.className = 'status';
status.textContent = 'API status is checked after sign-in.';
document.querySelector('main')?.append(status);
