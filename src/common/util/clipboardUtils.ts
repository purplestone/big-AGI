import type { ClipboardEvent as ReactClipboardEvent } from 'react';

import { addSnackbar } from '../components/snackbar/useSnackbarsStore';
import { Is, isBrowser } from './pwaUtils';


/**
 * Copies text to the clipboard. Tries the deprecated but permission-free `execCommand('copy')` path first: unlike the
 * async Clipboard API it also works on insecure origins (plain-HTTP self-hosting) and needs no user permission. The
 * Clipboard API stays as the fallback for browsers that refuse the synchronous copy (e.g. an await lost the gesture).
 */
export function copyToClipboard(text: string, typeLabel: string) {
  if (!isBrowser)
    return;

  if (_copyTextWithExecCommand(text)) {
    _showCopySnackbar(typeLabel);
    return;
  }

  if (!window.navigator.clipboard?.writeText) {
    alert('Failed to copy to clipboard. Clipboard access is blocked or not supported in this browser.');
    return;
  }
  window.navigator.clipboard.writeText(text)
    .then(() => _showCopySnackbar(typeLabel))
    .catch((err) => {
      alert(`Failed to copy to clipboard${err?.name ? ' (' + err.name + ')' : ''}.\n\n${err?.message || 'Unknown error, likely a permission issue.'}`);
    });
}

/**
 * Synchronous copy through a temporary offscreen textarea. Restores the user's selection and focus afterwards.
 * Returns false when the browser refuses the command (execCommand returns false or throws).
 */
function _copyTextWithExecCommand(text: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true; // no mobile keyboard
  // off-screen, but still focusable and selectable (display:none would make select() a no-op)
  textarea.style.cssText = 'position:fixed;top:0;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(textarea);

  const selection = document.getSelection();
  const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let copied = false;
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length); // iOS: select() alone focuses without selecting the contents
    copied = document.execCommand('copy');
  } catch (error) {
    console.warn('[copyToClipboard] execCommand copy failed:', error);
  } finally {
    textarea.remove();
    if (selection && previousRange) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
    previousFocus?.focus({ preventScroll: true });
  }
  return copied;
}

function _showCopySnackbar(typeLabel: string) {
  addSnackbar({
    key: 'copy-to-clipboard',
    message: `${typeLabel} copied to clipboard`,
    type: 'success',
    closeButton: false,
    overrides: {
      autoHideDuration: 2000,
    },
  });
}

/**
 * Writes a Blob to the clipboard as a ClipboardItem. Browsers accept few types here (text/plain, text/html, image/png),
 * so callers gate on the mime type and catch the rejection: this throws instead of alerting, so the failure can be
 * shown where the action was taken.
 */
export async function copyBlobPromiseToClipboard(mimeType: string, blobPromise: Promise<Blob>, typeLabel: string): Promise<void> {
  if (!isBrowser)
    return;
  if (!navigator.clipboard || !navigator.clipboard.write)
    throw new Error('Clipboard access is blocked or not supported in this browser.');
  try {
    await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blobPromise })]);
  } catch (err: any) {
    throw new Error(`Copy failed${err?.name ? ` (${err.name})` : ''}: ${err?.message || 'likely a permission issue'}`);
  }
  addSnackbar({
    key: 'copy-blob-to-clipboard',
    message: `${typeLabel} copied to clipboard`,
    type: 'success',
    closeButton: false,
    overrides: {
      autoHideDuration: 2000,
    },
  });
}

export function supportsClipboardRead() {
  return !Is.Browser.Firefox;
}

export async function getClipboardItems(): Promise<ClipboardItem[] | null> {
  if (!isBrowser || !window.navigator.clipboard?.read)
    return [];
  try {
    return await window.navigator.clipboard.read();
  } catch (error: any) {
    console.warn('Failed to read clipboard: ', error);
    return null;
  }
}


// --- HTML copy (from DOM Elements / Selection) with cleaning ---

/**
 * Copy selection (if within container) or entire container content to clipboard.
 * Strips theme colors and no-copy elements. Shows snackbar notification.
 */
export function clipboardCopyDOMSelectionOrFallback(containerElement: HTMLElement | null, fallbackText: string, typeLabel: string) {
  if (!isBrowser) return;

  const selection = window.getSelection();
  const hasSelectionInContainer = selection && !selection.isCollapsed && containerElement?.contains(selection.anchorNode);

  // Clone content: selection or full container
  const div = document.createElement('div');
  if (hasSelectionInContainer) {
    div.appendChild(selection.getRangeAt(0).cloneContents());
  } else if (containerElement) {
    div.innerHTML = containerElement.innerHTML;
  } else {
    copyToClipboard(fallbackText, typeLabel);
    return;
  }

  _cleanElementForCopy(div);
  const cleanedHtml = div.innerHTML;
  const cleanedText = _getInnerTextFromFloatingElement(div, fallbackText);

  // No rich copy without ClipboardItem (Firefox before 127): plain text only
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    copyToClipboard(cleanedText, typeLabel);
    return;
  }

  // Write both HTML and plain text to clipboard
  const htmlBlob = new Blob([cleanedHtml], { type: 'text/html' });
  const textBlob = new Blob([cleanedText], { type: 'text/plain' });

  navigator.clipboard.write([new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob })])
    .then(() => addSnackbar({ key: 'copy-to-clipboard', message: `${hasSelectionInContainer ? 'Selection' : typeLabel} copied to clipboard`, type: 'success', closeButton: false, overrides: { autoHideDuration: 2000 } }))
    .catch(() => copyToClipboard(cleanedText, typeLabel));
}

/**
 * Intercept copy event (Ctrl+C) to clean HTML before copying.
 * Call this from onCopy handlers. Returns true if handled.
 */
export function clipboardInterceptCtrlCForCleanup(event: ReactClipboardEvent): boolean {
  if (!isBrowser) return false;

  // not over a clipboard that is already written: the text editor copies its text, also the lines it does not draw
  if (event.defaultPrevented) return false;

  // require a valid selection
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !event.clipboardData) return false;

  // clone selection content and clean it
  const div = document.createElement('div');
  div.appendChild(selection.getRangeAt(0).cloneContents());
  _cleanElementForCopy(div);

  // get formatted text (innerText respects block elements for line breaks)
  const cleanedHtml = div.innerHTML;
  const cleanedText = _getInnerTextFromFloatingElement(div, selection.toString());

  // set cleaned data to clipboard
  event.clipboardData?.setData('text/html', cleanedHtml);
  event.clipboardData?.setData('text/plain', cleanedText);
  event.preventDefault();
  return true;
}


function _cleanElementForCopy(element: HTMLElement) {
  // remove elements marked with data-agi-no-copy (buttons, reasoning, citations, etc.)
  element.querySelectorAll('[data-agi-no-copy]').forEach((el) => el.remove());

  // clean all elements
  [element, ...element.querySelectorAll('*')].forEach((el) => {
    if (!(el instanceof HTMLElement)) return;

    // strip theme-dependent colors, but keeps formatting like font sizes
    ['color', 'background', 'background-color'].forEach(p => el.style.removeProperty(p));

    // preserve whitespace formatting for code elements (newlines would collapse otherwise)
    const tagName = el.tagName.toLowerCase();
    if (tagName === 'pre' || tagName === 'code')
      el.style.whiteSpace = 'pre-wrap';

    // remove framework/accessibility cruft
    el.removeAttribute('class');
    el.removeAttribute('tabindex');
    el.removeAttribute('role');
    [...el.attributes].filter(a => a.name.startsWith('aria-')).forEach(a => el.removeAttribute(a.name));
  });

  // remove empty divs (wrapper cruft)
  element.querySelectorAll('div:empty').forEach((el) => el.remove());
}

/** Get properly formatted text from element (with line breaks for block elements) */
function _getInnerTextFromFloatingElement(element: HTMLElement, fallback: string): string {
  // innerText requires element to be in DOM to respect CSS layout
  // Note: can't use visibility:hidden as innerText won't return text from hidden elements
  // Note: white-space:pre-wrap preserves newlines in code (partial selections may not include <code> wrapper)
  element.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;white-space:pre-wrap';
  document.body.appendChild(element);
  try {
    const text = element.innerText || fallback;
    // Nested block elements (wrapper divs, markdown-body, etc.) each add a \n via innerText,
    // multiplying newlines beyond the intended paragraph breaks - collapse 3+ to 2 and trim edges
    return text.replace(/\n{3,}/g, '\n\n').trim();
  } finally {
    element.remove();
  }
}
