import type { McpToolResult } from './inprocess-mcp';

type Step = { tool: string; arguments?: Record<string, unknown>; delayMs?: number };
type Batch = Record<string, unknown> & { steps: Step[] };
type Part = NonNullable<McpToolResult['content']>[number];

// These helpers are embedded in the standalone stdio bridge as well. Keep them
// self-contained so both Playwright transports enforce the same public contract.
export function clickTarget(target: unknown): string {
  if (typeof target === 'string') return target;
  const { role, name } = (target ?? {}) as Record<string, unknown>;
  if (typeof role !== 'string' || !/^[a-z]+$/.test(role) || typeof name !== 'string' || !name.trim()) {
    throw new Error('browser_click requires a selector, a ref, or {role, name} with an exact accessible name.');
  }
  // Same selector as Playwright getByRole(..., { name, exact: true }).
  // Keep locator strictness, modifiers, double clicks and completion handling.
  return 'internal:role=' + role + '[name=' + JSON.stringify(name.trim().replace(/\s+/g, ' ')) + 's]';
}

export function validateBatch(
  args: Record<string, unknown>,
  allowed: Set<string>,
  invalid: string,
  unsupported: (name: string) => string,
): asserts args is Batch {
  const steps = args.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 30) throw new Error(invalid);
  for (const step of steps) {
    if (!step || !allowed.has(step.tool)) throw new Error(unsupported(String(step?.tool)));
    if (step.arguments !== undefined && (!step.arguments || typeof step.arguments !== 'object' || Array.isArray(step.arguments))) {
      throw new Error(invalid);
    }
  }
  if (args.returnLastScreenshot !== undefined && typeof args.returnLastScreenshot !== 'boolean') throw new Error(invalid);
  if (args.output !== undefined && args.output !== 'compact' && args.output !== 'full') {
    throw new Error('browser_batch output must be compact or full.');
  }
  if (args.returnLastScreenshot === true) {
    const last = steps.findLast(step => step.tool === 'browser_take_screenshot');
    if (!last || last.arguments?.filename !== undefined) {
      throw new Error('returnLastScreenshot requires a browser_take_screenshot step without filename as the last screenshot.');
    }
  }
}

export async function runBatch(
  args: Batch,
  call: (tool: string, input: Record<string, unknown>) => Promise<McpToolResult>,
  signal?: AbortSignal,
): Promise<McpToolResult> {
  const { steps } = args;
  const compact = args.output !== 'full';
  const results: { index: number; tool: string; ok: boolean; output?: string; truncated?: boolean }[] = [];
  const batch = {
    interrupted(reviewStepIndex?: number): McpToolResult {
      const progress = {
        ok: false, interrupted: true, completedSteps: results.length, totalSteps: steps.length,
        steps: results.map(({ index, tool, ok }) => ({ index, tool, ok })),
        nextStepIndex: reviewStepIndex === undefined && results.length < steps.length ? results.length : null,
        reviewStepIndex,
        message: 'The user has taken control. After handoff, inspect the current page and verify any uncertain step. Do not replay prior actions.',
      };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(progress) }] };
    },
  };
  const stop = args.stopOnError !== false;
  const final = args.finalSnapshot;
  const imageIndex = args.returnLastScreenshot === true ? steps.findLastIndex(step => step.tool === 'browser_take_screenshot') : -1;
  let image: Part | undefined;
  let failed = false;
  for (const [index, step] of steps.entries()) {
    const { tool } = step;
    if (signal?.aborted) return batch.interrupted();
    // An in-flight write may already have landed. Wait for its result before reporting progress.
    let result: McpToolResult;
    try { result = await call(tool, step.arguments ?? {}); }
    catch (error) {
      if (signal?.aborted) return batch.interrupted(index);
      throw error;
    }
    let ok = !result.isError;
    let output = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (ok && index === imageIndex) {
      image = result.content?.find(item => item.type === 'image' && item.data && item.mimeType);
      if (!image) {
        ok = false;
        output = 'Playwright returned no inline screenshot. ' + output;
      }
    }
    const observation = ['browser_evaluate', 'browser_snapshot', 'browser_find', 'browser_take_screenshot', 'browser_read_page'].includes(tool);
    if (compact && ok && tool !== 'browser_read_page') {
      output = output.replace(/(^|\n)### Ran Playwright code\n[\s\S]*?(?=\n### |$)/, '').trim();
      if (!observation && (index < steps.length - 1 || final) && !output.includes('### Modal state')) output = '';
    }
    // Keep the reader's JSON intact. It already enforces maxChars and reports truncation.
    const truncated = tool !== 'browser_read_page' && output.length > 4000;
    if (truncated) output = output.slice(0, 4000) + '…';
    results.push({ index, tool, ok, ...(output ? { output } : {}), ...(truncated ? { truncated } : {}) });
    if (signal?.aborted) return batch.interrupted();
    if (!ok) {
      failed = true;
      if (stop) break;
    }
    const delay = step.delayMs;
    if (typeof delay === 'number' && delay > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', listener.cancel);
          resolve();
        }, Math.min(10000, delay));
        const listener = { cancel() { clearTimeout(timer); resolve(); } };
        signal?.addEventListener('abort', listener.cancel, { once: true });
      });
      if (signal?.aborted) return batch.interrupted();
    }
  }
  let finalSnapshot: string | undefined;
  let finalSnapshotError: string | undefined;
  if ((final === true || (final && typeof final === 'object' && !Array.isArray(final))) && !(failed && stop)) {
    const options = final === true ? {} : final as Record<string, unknown>;
    const { interactiveOnly, filter, maxLines } = options;
    let result: McpToolResult;
    try { result = await call('browser_snapshot', { interactiveOnly, filter, maxLines }); }
    catch (error) {
      if (signal?.aborted) return batch.interrupted();
      throw error;
    }
    if (signal?.aborted) return batch.interrupted();
    const text = (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (result.isError) {
      failed = true;
      finalSnapshotError = text;
    } else finalSnapshot = text;
  }
  const payload = { ok: !failed, completedSteps: results.length, totalSteps: steps.length, steps: results, finalSnapshot, finalSnapshotError };
  const content: Part[] = [{ type: 'text', text: JSON.stringify(payload, null, compact ? 0 : 2) }];
  if (image) content.push(image);
  return { ...(failed ? { isError: true } : {}), content };
}
