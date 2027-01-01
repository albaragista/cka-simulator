import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@xterm/xterm' || specifier === '@xterm/addon-fit') return { url: `virtual:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:@xterm/xterm') return { format: 'module', source: 'export class Terminal {}', shortCircuit: true };
    if (url === 'virtual:@xterm/addon-fit') return { format: 'module', source: 'export class FitAddon {}', shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { createTerminalInputCoalescer, TERMINAL_INPUT_CHUNK_BYTES } = await import('../src/hooks/useTerminal.ts');

test('coalesces rapid input and splits UTF-8 pastes into <=4 KiB frames', () => {
  const sent: string[] = [];
  const timers: Array<() => void> = [];
  const coalescer = createTerminalInputCoalescer(
    (data) => sent.push(data),
    (fn) => { timers.push(fn); return timers.length as unknown as ReturnType<typeof setTimeout>; },
    () => {},
  );

  coalescer.push('kubectl ');
  coalescer.push('get pods\n');
  assert.equal(sent.length, 0);
  timers.shift()?.();
  assert.deepEqual(sent, ['kubectl get pods\n']);

  const multilinePaste = `${'🙂'.repeat(5000)}\napiVersion: v1\nkind: Pod\n`;
  coalescer.push(multilinePaste);
  assert.ok(sent.length > 1);
  assert.ok(sent.every((chunk) => new TextEncoder().encode(chunk).byteLength <= TERMINAL_INPUT_CHUNK_BYTES));
  assert.equal(sent.slice(1).join(''), multilinePaste);
  assert.equal(sent.at(-1)?.endsWith('\n'), true);
  coalescer.dispose();
});
