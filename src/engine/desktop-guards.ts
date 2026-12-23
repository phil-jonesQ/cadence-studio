import { isTauri } from '@tauri-apps/api/core';

export function installDesktopKeyboardGuards(): () => void {
  if (!isTauri()) return () => undefined;

  const preventReload = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    if (key === 'f5' || (event.ctrlKey && key === 'r')) {
      event.preventDefault();
    }
  };

  window.addEventListener('keydown', preventReload, true);
  return () => window.removeEventListener('keydown', preventReload, true);
}
