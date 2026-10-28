// One TerminalWrapper owns the single xterm instance. It is bound to whichever
// session is active, and switchTo rebinds it, replaying that session's buffer.
class TerminalWrapper {
  private container: HTMLElement;
  private terminal: Terminal;
  private fitAddon: FitAddon.FitAddon;
  private _resizeObserver: ResizeObserver;
  private onInputCallback: ((sessionId: string, data: string) => void) | null = null;
  private onResizeCallback: ((sessionId: string, cols: number, rows: number) => void) | null = null;

  /** The session currently bound to this terminal; empty before the first switch. */
  sessionId = '';

  constructor(container: HTMLElement) {
    this.container = container;

    this.terminal = new Terminal({
      theme: {
        background: '#1e1e2e',
        foreground: '#cdd6f4',
        cursor: '#f5e0dc',
        cursorAccent: '#1e1e2e',
        selectionBackground: '#45475a',
        black: '#45475a',
        red: '#f38ba8',
        green: '#a6e3a1',
        yellow: '#f9e2af',
        blue: '#89b4fa',
        magenta: '#cba6f7',
        cyan: '#94e2d5',
        white: '#bac2de',
        brightBlack: '#585b70',
        brightRed: '#f38ba8',
        brightGreen: '#a6e3a1',
        brightYellow: '#f9e2af',
        brightBlue: '#89b4fa',
        brightMagenta: '#cba6f7',
        brightCyan: '#94e2d5',
        brightWhite: '#a6adc8',
      },
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      // Claude Code enables mouse reporting (DECSET 1000/1006) while its TUI is
      // up, so xterm forwards mouse events to the PTY instead of selecting text.
      // On macOS the Option+drag override is gated behind this option, which
      // xterm defaults to false — without it there is no way to select at all.
      macOptionClickForcesSelection: true,
      // Claude Code writes OSC 8 hyperlinks, which do NOT go through WebLinksAddon — that only
      // matches bare URLs in the text. Without a linkHandler, xterm's default asks for
      // confirmation in a blocking dialog and then calls window.open(), which under Electron is
      // a new BrowserWindow carrying none of the user's browser profile. Same destination as a
      // plain link: the real browser, via the main process.
      linkHandler: {
        activate: (_event: MouseEvent, uri: string) => { (window as any).api.openUrl(uri); },
      },
      // ...and this one has to come off, or it fights the line above: xterm
      // reads any Alt gesture shorter than 500ms that selected 0-1 characters
      // as "move the cursor here" and writes a run of arrow keys to the PTY.
      // Claude Code treats Up as history recall, so a quick Option+drag that
      // lands on another row replaces the prompt with an earlier one.
      altClickMovesCursor: false,
    });

    this.fitAddon = new FitAddon.FitAddon();
    this.terminal.loadAddon(this.fitAddon);

    const webLinksAddon = new WebLinksAddon.WebLinksAddon((_event: MouseEvent, url: string) => {
      (window as any).api.openUrl(url);
    });
    this.terminal.loadAddon(webLinksAddon);

    this.terminal.open(container);
    this.fit();

    this.terminal.onData((data: string) => {
      if (this.onInputCallback && this.sessionId !== '') {
        this.onInputCallback(this.sessionId, data);
      }
    });

    this._resizeObserver = new ResizeObserver(() => this.fit());
    this._resizeObserver.observe(container);
  }

  fit(): void {
    try {
      this.fitAddon.fit();
      if (this.onResizeCallback && this.sessionId !== '') {
        this.onResizeCallback(this.sessionId, this.terminal.cols, this.terminal.rows);
      }
    } catch {
      // Container may not be visible yet
    }
  }

  onResize(callback: (sessionId: string, cols: number, rows: number) => void): void {
    this.onResizeCallback = callback;
  }

  onInput(callback: (sessionId: string, data: string) => void): void {
    this.onInputCallback = callback;
  }

  getDimensions(): { cols: number; rows: number } {
    return { cols: this.terminal.cols, rows: this.terminal.rows };
  }

  /** Bind to a session and replay its scrollback. */
  switchTo(sessionId: string, buffer: string): void {
    this.sessionId = sessionId;
    this.load(buffer);
  }

  /** Replay a session's scrollback. */
  load(buffer: string): void {
    this.terminal.clear();
    this.terminal.reset();
    if (buffer) {
      this.terminal.write(buffer);
    }
    this.fit();
  }

  write(data: string): void {
    this.terminal.write(data);
  }

  focus(): void {
    this.terminal.focus();
  }

  dispose(): void {
    this._resizeObserver.disconnect();
    this.terminal.dispose();
  }
}
