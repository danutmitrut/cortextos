import { join } from 'path';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { platform } from 'os';
import type { AgentConfig, CtxEnv } from '../types/index.js';
import { OutputBuffer } from './output-buffer.js';
import {
  injectMessage as injectMessageIntoPty,
  injectMessageAndConfirm as injectMessageAndConfirmIntoPty,
} from './inject.js';

// node-pty types
interface IPty {
  pid: number;
  write(data: string): void;
  onData(callback: (data: string) => void): { dispose(): void };
  onExit(callback: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  kill(signal?: string): void;
  resize(cols: number, rows: number): void;
}

interface IPtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string>;
}

type SpawnFn = (file: string, args: string[], options: IPtySpawnOptions) => IPty;

/**
 * Manages a single Claude Code PTY session.
 * Replaces the tmux session management in agent-wrapper.sh.
 */
export class AgentPTY {
  private pty: IPty | null = null;
  private _alive = false;
  // first-run observability fix: set at the auto-accept backstop when the PTY is
  // still parked on a first-run prompt and never bootstrapped (a wedge).
  private _awaitingInteractiveConfirmation = false;
  private outputBuffer: OutputBuffer;
  protected env: CtxEnv;
  protected config: AgentConfig;
  private onExitHandler: ((exitCode: number, signal?: number) => void) | null = null;
  private spawnFn: SpawnFn | null = null;

  constructor(env: CtxEnv, config: AgentConfig, logPath?: string, bootstrapPattern?: string) {
    this.env = env;
    this.config = config;
    this.outputBuffer = new OutputBuffer(1000, logPath, bootstrapPattern);
  }

  /**
   * Spawn Claude Code in a PTY process.
   *
   * @param mode 'fresh' for new conversation, 'continue' for preserving history
   * @param prompt The startup or continue prompt to pass to Claude
   */
  async spawn(mode: 'fresh' | 'continue', prompt: string): Promise<void> {
    if (this.pty) {
      throw new Error('PTY already spawned. Kill first.');
    }

    // Lazy-load node-pty (native addon)
    if (!this.spawnFn) {
      const nodePty = require('node-pty');
      this.spawnFn = nodePty.spawn;
    }

    const configuredCwd = this.config.working_directory;
    // first-run observability fix: validate an explicitly-set working_directory so a
    // typo'd/nonexistent/whitespace path fails loudly HERE instead of making node-pty
    // error cryptically (or silently running in the wrong dir). The empty string is the
    // framework's "unset" sentinel (import-agent.ts writes working_directory: '') so it
    // still falls through to agentDir — only a non-empty value is validated.
    if (configuredCwd !== undefined && configuredCwd !== '') {
      const trimmed = configuredCwd.trim();
      if (trimmed === '') {
        throw new Error(`[agent-pty] ${this.env.agentName}: working_directory is whitespace-only; set a valid path or remove it`);
      }
      if (!existsSync(trimmed)) {
        throw new Error(`[agent-pty] ${this.env.agentName}: working_directory does not exist: ${trimmed}`);
      }
    }
    const cwd = (configuredCwd && configuredCwd.trim()) || this.env.agentDir || process.cwd();

    // Build environment variables for the PTY process
    const ptyEnv: Record<string, string> = {
      ...this.getBaseEnv(),
      CTX_INSTANCE_ID: this.env.instanceId,
      CTX_ROOT: this.env.ctxRoot,
      CTX_FRAMEWORK_ROOT: this.env.frameworkRoot,
      CTX_AGENT_NAME: this.env.agentName,
      CTX_ORG: this.env.org,
      CTX_AGENT_DIR: this.env.agentDir,
      CTX_PROJECT_ROOT: this.env.projectRoot,
      // Backward compat
      CRM_AGENT_NAME: this.env.agentName,
      CRM_TEMPLATE_ROOT: this.env.frameworkRoot,
    };

    // Source org-level shared secrets (orgs/{org}/secrets.env).
    // These are shared across all agents in the org: OPENAI_KEY, APIFY_TOKEN, GEMINI_API_KEY, etc.
    // Agent .env is loaded after and overrides org values — agent-specific keys win.
    if (this.env.org && this.env.projectRoot) {
      const orgEnvFile = join(this.env.projectRoot, 'orgs', this.env.org, 'secrets.env');
      if (existsSync(orgEnvFile)) {
        const content = readFileSync(orgEnvFile, 'utf-8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            ptyEnv[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
          }
        }
      }
    }

    // Source agent .env file (overrides org secrets.env for same key names).
    // Contains agent-specific secrets: BOT_TOKEN, CHAT_ID, CLAUDE_CODE_OAUTH_TOKEN.
    const agentEnvFile = join(this.env.agentDir, '.env');
    if (existsSync(agentEnvFile)) {
      const content = readFileSync(agentEnvFile, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          ptyEnv[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
        }
      }
    }

    // Add convenience CTX_* aliases used throughout agent templates.
    // CTX_TELEGRAM_CHAT_ID: alias for CHAT_ID from the agent's .env
    if (ptyEnv['CHAT_ID']) {
      ptyEnv['CTX_TELEGRAM_CHAT_ID'] = ptyEnv['CHAT_ID'];
    }
    // CTX_TIMEZONE: from config.json timezone field, falls back to system TZ
    const configTimezone = this.config.timezone;
    if (configTimezone) {
      ptyEnv['CTX_TIMEZONE'] = configTimezone;
      ptyEnv['TZ'] = configTimezone; // also set TZ so date/time system calls use correct zone
    } else if (process.env.TZ) {
      ptyEnv['CTX_TIMEZONE'] = process.env.TZ;
    }
    // CTX_ORCHESTRATOR_AGENT: read from org context.json so agents can route to orchestrator
    if (this.env.projectRoot && this.env.org) {
      try {
        const contextPath = join(this.env.projectRoot, 'orgs', this.env.org, 'context.json');
        if (existsSync(contextPath)) {
          const ctx = JSON.parse(readFileSync(contextPath, 'utf-8'));
          if (ctx.orchestrator) {
            ptyEnv['CTX_ORCHESTRATOR_AGENT'] = ctx.orchestrator;
          }
        }
      } catch { /* leave unset if context.json is missing or malformed */ }
    }

    this.customizeEnv(ptyEnv);

    // Spawn the agent binary directly (no shell wrapper) — cross-platform, no shell escaping needed.
    // env is passed natively via node-pty options; no bash export commands required.
    // On Windows, npm global installs create .cmd wrappers, not .exe binaries.
    // node-pty's CreateProcess requires the exact wrapper name to resolve correctly.
    const claudeArgs = this.buildClaudeArgs(mode, prompt);
    const claudeCmd = this.getBinaryName();

    this.pty = this.spawnFn!(claudeCmd, claudeArgs, {
      name: 'xterm-256color',
      cols: 200,
      rows: 50,
      cwd,
      env: ptyEnv,
    });

    this._alive = true;

    // Set up output capture
    this.pty.onData((data: string) => {
      this.outputBuffer.push(data);
    });

    // Set up exit handler
    this.pty.onExit(({ exitCode, signal }) => {
      this._alive = false;
      this.pty = null;
      if (this.onExitHandler) {
        this.onExitHandler(exitCode, signal);
      }
    });

    // Claude Code shows interactive prompts on first run that must be auto-accepted
    // when running headless (no human at the PTY). Two kinds of screen:
    //   1. Folder trust. Variants seen on Claude Code 2.1.332 (Windows and Mac):
    //      - new folder:     "> No, exit" (DEFAULT) / "Yes, I trust this folder"
    //      - parent folder already trusted, but this folder's .claude/settings.json
    //        pre-approves tools: "> No, continue without these permissions"
    //        (DEFAULT) / "Yes, I trust this folder". Shown at EVERY start until Yes.
    //      - older releases: "Do you trust the files in this folder?" with
    //        "1. Yes, proceed" as the default.
    //   2. "Bypass Permissions mode": "1. No, exit" (DEFAULT) / "2. Yes, I accept".
    // The default option differs per variant and per release, so a blind Enter is
    // wrong: it picks "No" (quits the agent, or silently drops the project's
    // permissions and leaves the agent reported as unhealthy). Instead we read the
    // option the TUI marks as selected (">" or "❯") and only press Enter when that
    // option starts with "Yes". Otherwise we move the selection one step towards
    // the "Yes" option and re-check on the next tick, after the TUI re-rendered.
    // The TUI separates words with cursor-positioning escape codes, so we strip ANSI
    // and match on CO-OCCURRING, prompt-specific tokens (not stray single words) so
    // normal agent output can never trigger a stray keystroke.
    const confirmed = { trust: false, bypass: false };
    const moves = { trust: 0, bypass: 0 };
    const promptPoll = setInterval(() => {
      if (!this.pty) { clearInterval(promptPoll); return; }
      // first-run observability fix: stop BEFORE evaluating any prompt branch — once the
      // real session is up, never write a stray keystroke (arrow/CR/Enter) into it.
      if (this.outputBuffer.isBootstrapped()) { clearInterval(promptPoll); return; }
      const recent = this.outputBuffer.getRecent().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
      const kind = this.detectFirstRunPrompt(recent);
      if (kind === null || confirmed[kind]) return;
      const key = this.firstRunPromptKey(recent);
      if (key === null) return; // options not rendered yet: wait for the next tick
      if (key === '\r') {
        confirmed[kind] = true;
        this.pty.write('\r');
        // Bypass is the last first-run screen: stop polling right after it, without
        // relying on the "permissions" status bar (fragile to TUI text changes).
        if (kind === 'bypass') clearInterval(promptPoll);
        return;
      }
      // Never cycle forever on a screen we do not understand: the backstop below
      // then reports the agent as awaiting confirmation instead.
      if (moves[kind] >= 3) return;
      moves[kind]++;
      this.pty.write(key);
    }, 1200);
    // first-run observability fix: broaden window (20s -> 45s) so a late second screen
    // still auto-accepts, and at the backstop surface a wedge instead of a false 'running'.
    setTimeout(() => {
      clearInterval(promptPoll);
      if (this.pty && !this.outputBuffer.isBootstrapped()) {
        const recent = this.outputBuffer.getRecent().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        if (this.detectFirstRunPrompt(recent) !== null) {
          this._awaitingInteractiveConfirmation = true;
          console.warn(`[agent-pty] ${this.env.agentName}: awaiting interactive confirmation — first-run prompt still showing at backstop, not bootstrapped`);
        }
      }
    }, 45000);
  }

  // first-run observability fix: co-occurring, prompt-specific tokens only — never a
  // single word — so live agent output can't trigger a keystroke. Broadened (B) to
  // catch case + folder/directory variants of the same two first-run screens.
  private detectFirstRunPrompt(recent: string): 'bypass' | 'trust' | null {
    if ((recent.includes('Bypass') || recent.includes('bypass')) && recent.includes('accept')) return 'bypass';
    if (recent.includes('trust') && (recent.includes('folder') || recent.includes('directory'))) return 'trust';
    return null;
  }

  // The key that moves a first-run prompt towards "Yes": '\r' when the selected
  // option already starts with "Yes", an arrow towards the "Yes" option otherwise,
  // or null when no selected option is visible yet. The selected option is the last
  // cursor glyph (">" on ConPTY, "❯" elsewhere) followed by an option that starts
  // with "Yes" or "No"; "last" because each re-render appends to the buffer.
  private firstRunPromptKey(recent: string): '\r' | '\x1b[B' | '\x1b[A' | null {
    const re = /[>❯›]\s*(?:\d+\.\s*)?(Yes|No)\b/g;
    let last: RegExpExecArray | null = null;
    for (let m = re.exec(recent); m !== null; m = re.exec(recent)) last = m;
    if (!last) return null;
    if (last[1] === 'Yes') return '\r';
    // "No" is selected. The full-frame render lists the options in screen order,
    // so a "Yes" option after the selected line means Yes is below it.
    const after = recent.slice(last.index + last[0].length);
    return /(?:^|[\s.])Yes,/.test(after) ? '\x1b[B' : '\x1b[A';
  }

  /**
   * Returns the binary name for the agent process.
   * Protected so HermesPTY can override to return 'hermes'.
   */
  protected getBinaryName(): string {
    if (platform() !== 'win32') return 'claude';
    // The Claude Code Windows installer historically shipped a `claude.cmd`
    // shim alongside `claude.exe`. Newer installers (e.g. when claude lives
    // under `~/.local/bin`) ship only `claude.exe` and have no `.cmd` shim.
    // Hardcoding `claude.cmd` causes node-pty/ConPTY to fail with an empty
    // "File not found" error before the agent ever boots.
    //
    // Probe PATH for whichever extension is present and prefer `.exe` —
    // it spawns more cleanly under ConPTY than a `.cmd` wrapper, and matches
    // what `where.exe claude` returns on current installs.
    const pathDirs = (process.env.PATH || '').split(';').filter(Boolean);
    for (const ext of ['.exe', '.cmd']) {
      for (const dir of pathDirs) {
        if (existsSync(join(dir, `claude${ext}`))) {
          return `claude${ext}`;
        }
      }
    }
    // Neither found on PATH — fall back to the legacy default so the error
    // message from node-pty surfaces a recognizable filename for debugging.
    return 'claude.cmd';
  }

  /**
   * Build the claude CLI argument array.
   * Returns args suitable for passing directly to node-pty spawn (no shell escaping needed).
   * Protected so HermesPTY can override this for its own spawn args.
   */
  protected buildClaudeArgs(mode: 'fresh' | 'continue', prompt: string): string[] {
    const args: string[] = [];

    if (mode === 'continue') {
      args.push('--continue');
    }

    // Skip Claude Code's permission system by default (back-compat: agents have
    // historically run unattended). Set `dangerously_skip_permissions: false` in
    // the agent config to KEEP the gate on — then Claude Code's PermissionRequest
    // flow (and the hook-permission-telegram approval) actually engages. Without
    // this flag the CLI override would suppress any settings.json permission mode.
    // Only the literal boolean `false` disables the skip; warn on a non-boolean so
    // a typo (e.g. the string "false") can't silently leave an agent ungated when
    // the operator intended to engage the gate.
    const skipPermissions = this.config.dangerously_skip_permissions;
    if (skipPermissions !== undefined && typeof skipPermissions !== 'boolean') {
      console.warn(
        `[agent-pty] ${this.env.agentName}: dangerously_skip_permissions must be true or false ` +
        `(got ${JSON.stringify(skipPermissions)}); defaulting to skip-on.`,
      );
    }
    if (skipPermissions !== false) {
      args.push('--dangerously-skip-permissions');
    }

    if (this.config.model) {
      args.push('--model', this.config.model);
    }

    // Local override pattern (feat #20): concatenate {agentDir}/local/*.md files
    // and append as system prompt. The local/ dir is gitignored so users can customize
    // agent behavior without merge conflicts on framework updates.
    const agentDir = this.env.agentDir;
    if (agentDir) {
      const localDir = join(agentDir, 'local');
      if (existsSync(localDir)) {
        try {
          const mdFiles = readdirSync(localDir)
            .filter(f => f.endsWith('.md'))
            .sort()
            .map(f => join(localDir, f));
          if (mdFiles.length > 0) {
            const localContent = mdFiles
              .map(f => readFileSync(f, 'utf-8'))
              .join('\n\n');
            args.push('--append-system-prompt', localContent);
          }
        } catch { /* ignore read errors */ }
      }
    }

    // Pass prompt as a plain string — no shell escaping needed when using node-pty directly
    args.push(prompt);

    return args;
  }

  /**
   * Runtime-specific env hook. Subclasses such as OpencodePTY use this to add
   * CLI-specific isolation variables while keeping AgentPTY's shared cortextOS
   * env/secrets loading path in one place.
   */
  protected customizeEnv(_env: Record<string, string>): void {
    // Default Claude Code runtime has no extra env.
  }

  /**
   * Write data to the PTY.
   */
  write(data: string): void {
    if (!this.pty) {
      throw new Error('PTY not spawned');
    }
    this.pty.write(data);
  }

  /**
   * Inject a complete inbound message into the runtime.
   *
   * Claude Code accepts bracketed paste reliably, so the base implementation
   * keeps the historical shared injector. Runtime subclasses can override this
   * when their TUI has different paste semantics.
   */
  injectMessage(content: string): void {
    injectMessageIntoPty((data) => this.write(data), content);
  }

  /** Wait for composer evidence before sending Enter. */
  async injectMessageAndConfirm(content: string): Promise<void> {
    await injectMessageAndConfirmIntoPty((data) => this.write(data), content, {
      readRecent: () => this.outputBuffer.getRecent(),
      log: (message) => console.log(`[agent-pty] ${message}`),
    });
  }

  /**
   * Kill the PTY process.
   */
  kill(): void {
    const pty = this.pty;
    if (pty) {
      this._alive = false;
      this.pty = null;
      pty.kill();
    }
  }

  /**
   * Check if the PTY process is alive.
   * Uses an internal flag set by the onExit handler — cross-platform safe.
   * (process.kill(pid, 0) is unreliable on Windows.)
   */
  isAlive(): boolean {
    return this._alive && this.pty !== null;
  }

  /**
   * Get the PTY PID.
   */
  getPid(): number | null {
    return this.pty?.pid || null;
  }

  /**
   * Register an exit handler.
   */
  onExit(handler: (exitCode: number, signal?: number) => void): void {
    this.onExitHandler = handler;
  }

  /**
   * Get the output buffer for inspection.
   */
  getOutputBuffer(): OutputBuffer {
    return this.outputBuffer;
  }

  // first-run observability fix: true only while genuinely wedged — AND-gated with
  // !isBootstrapped so a late recovery auto-reports healthy without extra clearing.
  isAwaitingInteractiveConfirmation(): boolean {
    return this._awaitingInteractiveConfirmation && !this.outputBuffer.isBootstrapped();
  }

  /**
   * Get a clean base environment (excluding potentially harmful vars).
   */
  private getBaseEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    // Copy essential env vars
    const keepVars = [
      'PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'LANG', 'LC_ALL',
      'TMPDIR', 'TEMP', 'TMP', 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY',
      'NODE_PATH', 'COMSPEC', 'USERPROFILE',
      // Windows path-expansion essentials. Stripping these causes phantom
      // %SystemDrive% directories from inherited Search Indexer processes
      // and Unity batchmode UPM IPC crashes (path.join(undefined,...)).
      'SystemDrive', 'SystemRoot', 'windir',
      'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ALLUSERSPROFILE',
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
      'HOMEDRIVE', 'HOMEPATH', 'PUBLIC',
    ];
    for (const key of keepVars) {
      if (process.env[key]) {
        env[key] = process.env[key]!;
      }
    }

    // Windows: ensure UTF-8 locale so emoji and Unicode pass through the PTY
    if (platform() === 'win32') {
      if (!env['LANG']) env['LANG'] = 'en_US.UTF-8';
      if (!env['LC_ALL']) env['LC_ALL'] = 'en_US.UTF-8';
      if (!process.env['PYTHONIOENCODING']) env['PYTHONIOENCODING'] = 'utf-8';
    }

    return env;
  }
}
