/**
 * The keyboard is in a text field, a dialog, a menu or a list, so a terminal
 * (or a closed tab's screen) that appears must not take it. A terminal's own input box
 * doesn't count: moving to another tab takes the keyboard from it.
 */
export function typingElsewhere(): boolean {
  const a = document.activeElement as HTMLElement | null;
  if (!a || a === document.body || a.closest('.terminal-container')) return false;
  return a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA'
    || a.isContentEditable || a.closest('[role="dialog"], [role="menu"], [role="listbox"]') !== null;
}

/**
 * After a menu item was clicked: runs `back` (the keyboard to the terminal)
 * unless the item opened something that needs the keyboard. Items may open
 * theirs in a timeout of their own, set before this one.
 */
export function giveKeyboardBack(back: () => void): void {
  setTimeout(() => {
    if (!typingElsewhere() && !document.querySelector('[role="dialog"], [role="menu"]')) back();
  }, 0);
}
