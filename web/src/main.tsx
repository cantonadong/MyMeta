import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
import { t } from './i18n';

// Project rule: Ctrl+A never selects page text; it still selects inside editable fields.
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a' &&
    !(event.target instanceof Element && event.target.closest('input,textarea,[contenteditable="true"]'))) event.preventDefault();
});

// Same Y / N / Enter dialog shortcuts as MyBI.
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (!['y', 'n', 'enter'].includes(key)) return;
  const dialog = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].pop();
  if (!dialog) return;
  const buttons = [...([...dialog.querySelectorAll<HTMLElement>('.modal-actions')].pop()?.querySelectorAll<HTMLButtonElement>('button') || [])];
  const cancel = buttons.find(button => button.textContent?.trim() === t('取消'));
  const confirm = buttons.find(button => button.classList.contains('primary'));
  if (!cancel || !confirm) return;
  const editing = event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable="true"]');
  if (editing && (key !== 'enter' || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) return;
  event.preventDefault();
  const button = key === 'n' ? cancel : confirm;
  if (!button.disabled) button.click();
});

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
