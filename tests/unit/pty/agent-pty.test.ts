import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// node-pty is native; stub it so constructing AgentPTY never touches it.
vi.mock('node-pty', () => ({ spawn: vi.fn() }));

// existsSync=false → the local/*.md system-prompt block is skipped in buildClaudeArgs.
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    readFileSync: vi.fn(),
    readdirSync: vi.fn().mockReturnValue([]),
  };
});

const { AgentPTY } = await import('../../../src/pty/agent-pty.js');

const mockEnv = {
  instanceId: 'test',
  ctxRoot: '/tmp/test-ctx',
  frameworkRoot: '/tmp/fw',
  agentName: 'alice',
  agentDir: '/tmp/fw/orgs/acme/agents/alice',
  org: 'acme',
  projectRoot: '/tmp/fw',
} as any;

function argsFor(config: any): string[] {
  const pty = new AgentPTY(mockEnv, config);
  return (pty as unknown as { buildClaudeArgs(m: 'fresh' | 'continue', p: string): string[] })
    .buildClaudeArgs('fresh', 'PROMPT');
}

describe('AgentPTY --dangerously-skip-permissions toggle', () => {
  it('includes the flag by default (back-compat: skip stays ON)', () => {
    expect(argsFor({})).toContain('--dangerously-skip-permissions');
  });

  it('includes the flag when dangerously_skip_permissions is explicitly true', () => {
    expect(argsFor({ dangerously_skip_permissions: true })).toContain('--dangerously-skip-permissions');
  });

  it('does NOT include the flag when dangerously_skip_permissions is false (permission gate engaged)', () => {
    expect(argsFor({ dangerously_skip_permissions: false })).not.toContain('--dangerously-skip-permissions');
  });

  it('includes the flag when dangerously_skip_permissions is explicitly undefined (treated as default)', () => {
    expect(argsFor({ dangerously_skip_permissions: undefined })).toContain('--dangerously-skip-permissions');
  });

  it('fails safe (keeps the flag) and warns on a non-boolean value, e.g. the string "false"', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // A typo'd string must NOT silently disable the skip flag.
      expect(argsFor({ dangerously_skip_permissions: 'false' as any })).toContain('--dangerously-skip-permissions');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

// A stub node-pty handle injected via spawnFn so spawn() never touches the native addon.
const mockPty = { pid: 7, write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), resize: vi.fn() };

function newPty(config: any) {
  const pty = new AgentPTY(mockEnv, config);
  (pty as any).spawnFn = () => mockPty;
  return pty;
}

describe('AgentPTY working_directory validation', () => {
  beforeEach(() => { vi.useFakeTimers(); mockPty.write.mockClear(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('rejects a whitespace-only working_directory', async () => {
    await expect(newPty({ working_directory: '   ' }).spawn('fresh', 'P'))
      .rejects.toThrow(/whitespace-only/);
  });

  it('rejects a nonexistent working_directory (existsSync=false)', async () => {
    await expect(newPty({ working_directory: '/no/such/dir' }).spawn('fresh', 'P'))
      .rejects.toThrow(/does not exist/);
  });

  it('does NOT validate an unset working_directory (falls through to agentDir)', async () => {
    const pty = newPty({});
    await expect(pty.spawn('fresh', 'P')).resolves.toBeUndefined();
    pty.kill();
  });

  it('does NOT reject the empty-string "unset" sentinel', async () => {
    const pty = newPty({ working_directory: '' });
    await expect(pty.spawn('fresh', 'P')).resolves.toBeUndefined();
    pty.kill();
  });
});

describe('AgentPTY first-run wedge detection (awaiting interactive confirmation)', () => {
  beforeEach(() => { vi.useFakeTimers(); mockPty.write.mockClear(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('flags awaiting when a bypass prompt is still showing at the backstop and not bootstrapped', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    // Capital-P "Permissions" is NOT the lowercase "permissions" bootstrap token.
    pty.getOutputBuffer().push('2. Yes, I accept - Bypass Permissions mode');
    await vi.advanceTimersByTimeAsync(46000);
    expect(pty.isAwaitingInteractiveConfirmation()).toBe(true);
  });

  it('never flags once the session has bootstrapped', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('accept edits · permissions');
    await vi.advanceTimersByTimeAsync(46000);
    expect(pty.isAwaitingInteractiveConfirmation()).toBe(false);
  });

  it('clears the wedge flag on late recovery (bootstrap after the backstop)', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('2. Yes, I accept - Bypass Permissions mode');
    await vi.advanceTimersByTimeAsync(46000);
    expect(pty.isAwaitingInteractiveConfirmation()).toBe(true);
    pty.getOutputBuffer().push('permissions');
    expect(pty.isAwaitingInteractiveConfirmation()).toBe(false);
  });
});

describe('AgentPTY broadened auto-accept token match (rec B)', () => {
  beforeEach(() => { vi.useFakeTimers(); mockPty.write.mockClear(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('injects Enter for a "directory" trust-prompt variant', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('Do you trust the files in this directory? ❯ 1. Yes, proceed  2. No, exit');
    await vi.advanceTimersByTimeAsync(1300);
    expect(mockPty.write).toHaveBeenCalledWith('\r');
  });

  it('injects Down+Enter for a lowercase "bypass" prompt variant', async () => {
    // Fixture avoids the lowercase "permissions" bootstrap token so the poll's
    // top-of-tick bootstrap self-stop does not fire before the bypass branch.
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('bypass mode ... ❯ 1. No, exit  2. Yes, I accept');
    await vi.advanceTimersByTimeAsync(1700);
    expect(mockPty.write).toHaveBeenCalledWith('\x1b[B');
  });

  it('does NOT inject on benign single-token output', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('please accept the changes and open the directory');
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockPty.write).not.toHaveBeenCalled();
  });
});

describe('AgentPTY structural no-keystroke-into-live-session invariant', () => {
  beforeEach(() => { vi.useFakeTimers(); mockPty.write.mockClear(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('writes NO keystroke once bootstrapped even if prompt tokens linger in the buffer', async () => {
    // The real session is up ("permissions" status bar) but the recent buffer
    // still carries first-run prompt tokens. The poll must self-stop at the top
    // of the tick BEFORE any bypass/trust branch, so no stray Down/Enter leaks
    // into the live session. Fails against the old ordering (branches first).
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('Bypass Permissions ... 2. Yes, I accept · permissions');
    await vi.advanceTimersByTimeAsync(2000);
    expect(mockPty.write).not.toHaveBeenCalled();
  });
});

// Screens captured from Claude Code 2.1.332 on Windows (ConPTY renders the cursor
// as ">") and the "❯" glyph used by other terminals. ANSI already stripped.
const TRUST_NEW = [
  ' Accessing workspace:', ' C:\\nova-test\\dlg-a3',
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
  " Claude Code'll be able to read, edit, and execute files here.",
  ' ‼ This folder pre-approves 6 tool permissions in .claude/settings.json:',
  '   Bash, Edit, Write, WebFetch, WebSearch, and Read',
  ' These will apply without asking. Only proceed if you trust this configuration.',
  ' ‼ This folder configures hooks that can run commands without asking, declared in .claude/settings.json',
  ' Trusting this folder loads .claude/settings.json (runs commands).',
  ' Security guide', ' > No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel',
].join('\r\n');
const TRUST_BACKSTOP = [
  ' Accessing workspace:', ' C:\\nova-test\\parB\\agentX',
  ' Quick safety check: Is this a project you created or one you trust?',
  ' ‼ This folder pre-approves 6 tool permissions in .claude/settings.json:',
  ' These will apply without asking. Only proceed if you trust this configuration.',
  ' Security guide', ' ❯ No, continue without these permissions', '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\r\n');
// What the TUI writes after one Down arrow: a diff render of the option lines.
const AFTER_DOWN_NEW = '  No, exit> Yes, I trust this folder';
const AFTER_DOWN_BACKSTOP = '  No, continue without these permissions❯ Yes, I trust this folder';
const STATUS_BAR = '>\u00a0Try "refactor <filepath>"\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents';

function keysWritten(): string[] {
  return mockPty.write.mock.calls.map((c: unknown[]) => c[0] as string);
}

describe('AgentPTY first-run prompts: explicitly choose "Yes" (Claude Code 2.1.332)', () => {
  beforeEach(() => { vi.useFakeTimers(); mockPty.write.mockClear(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('new-folder trust ("> No, exit" preselected): Down, then Enter only once "Yes" is selected', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push(TRUST_NEW);
    await vi.advanceTimersByTimeAsync(1300);
    expect(keysWritten()).toEqual(['\x1b[B']);
    // No Enter while "No" is still the selected option, even on later ticks.
    pty.getOutputBuffer().push(AFTER_DOWN_NEW);
    await vi.advanceTimersByTimeAsync(1200);
    expect(keysWritten()).toEqual(['\x1b[B', '\r']);
    pty.getOutputBuffer().push(STATUS_BAR);
    await vi.advanceTimersByTimeAsync(5000);
    expect(keysWritten()).toEqual(['\x1b[B', '\r']);
    expect(pty.getOutputBuffer().isBootstrapped()).toBe(true);
  });

  it('parent-trusted backstop ("No, continue without these permissions" preselected): picks "Yes, I trust this folder"', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push(TRUST_BACKSTOP);
    await vi.advanceTimersByTimeAsync(1300);
    expect(keysWritten()).toEqual(['\x1b[B']);
    pty.getOutputBuffer().push(AFTER_DOWN_BACKSTOP);
    await vi.advanceTimersByTimeAsync(1200);
    expect(keysWritten()).toEqual(['\x1b[B', '\r']);
  });

  it('older trust screen with "Yes, proceed" preselected: bare Enter, no arrow', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('Do you trust the files in this folder?\r\n❯ 1. Yes, proceed\r\n  2. No, exit\r\nEnter to confirm');
    await vi.advanceTimersByTimeAsync(1300);
    expect(keysWritten()).toEqual(['\r']);
  });

  it('"No" selected with "Yes" listed above it: moves Up, not Down', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push('Do you trust the files in this folder?\r\n  1. Yes, proceed\r\n❯ 2. No, exit\r\nEnter to confirm');
    await vi.advanceTimersByTimeAsync(1300);
    expect(keysWritten()).toEqual(['\x1b[A']);
  });

  it('trust then Bypass Permissions mode: each screen gets its own "Yes"', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push(TRUST_NEW);
    await vi.advanceTimersByTimeAsync(1300);
    pty.getOutputBuffer().push(AFTER_DOWN_NEW);
    await vi.advanceTimersByTimeAsync(1200);
    pty.getOutputBuffer().push('WARNING: Claude Code running in Bypass Permissions mode\r\n❯ 1. No, exit\r\n  2. Yes, I accept\r\nEnter to confirm');
    await vi.advanceTimersByTimeAsync(1200);
    pty.getOutputBuffer().push('  1. No, exit❯ 2. Yes, I accept');
    await vi.advanceTimersByTimeAsync(1200);
    expect(keysWritten()).toEqual(['\x1b[B', '\r', '\x1b[B', '\r']);
    pty.getOutputBuffer().push(STATUS_BAR);
    await vi.advanceTimersByTimeAsync(5000);
    expect(keysWritten()).toHaveLength(4);
  });

  it('gives up after 3 arrows if "Yes" never becomes selected, and flags the wedge', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push(TRUST_NEW);
    await vi.advanceTimersByTimeAsync(46000);
    expect(keysWritten()).toEqual(['\x1b[B', '\x1b[B', '\x1b[B']);
    expect(pty.isAwaitingInteractiveConfirmation()).toBe(true);
  });

  it('waits (no keystroke) while the options are not rendered yet', async () => {
    const pty = newPty({});
    await pty.spawn('fresh', 'P');
    pty.getOutputBuffer().push(' Quick safety check: Is this a project you created or one you trust? ... trust this folder');
    await vi.advanceTimersByTimeAsync(2500);
    expect(keysWritten()).toEqual([]);
  });
});
