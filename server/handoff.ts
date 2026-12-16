import type { BrowserPage } from './browser-types';
import { withTimeout } from './budgets';

// i18n-ignore: site labels matched in each frame. Only a boolean leaves the page.
const editingOrSigningIn = `(() => {
  const sensitive = 'input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=current-password],input[autocomplete~=new-password],input[autocomplete~=cc-number],input[autocomplete~=cc-csc],input[name*=otp i],input[name*=captcha i],input[name*=verification i]';
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  function check(root) {
    const active = root.activeElement;
    if (active?.isContentEditable || active?.matches('input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio]),textarea,select,[role=textbox],[role=combobox]')) return true;
    if (active?.shadowRoot && check(active.shadowRoot)) return true;
    if ([...root.querySelectorAll(sensitive)].some(el => visible(el) || el.value)) return true;
    return [...root.querySelectorAll('form')].some(form => visible(form) && form.querySelector('input') && /登录|登入|验证码|sign[ -]?in|log[ -]?in|verification code/i.test(form.innerText.slice(0,1500)));
  }
  return check(document);
})()`;

export async function needsManualControl(page: BrowserPage): Promise<boolean> {
  try {
    const frames = page.frames();
    if (!frames.length) return true;
    const checks = frames.map(frame => frame.evaluate<boolean>(editingOrSigningIn));
    return await withTimeout(Promise.all(checks).then(values => values.some(Boolean)), 750, () => true);
  } catch {
    // Navigation or an unresponsive document cannot confirm that control can be returned.
    return true;
  }
}

export type Handoff = {
  deadline?: number;
  timer?: ReturnType<typeof setTimeout>;
  finished: Promise<void>;
  finish: () => void;
};

export function temporaryHandoff(): Handoff {
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  return { finished, finish };
}
