import type { Boxline } from "./client.js";
import type { RequestOptions } from "./core.js";
import { CaptchaTimeoutError, CredentialLoginFailedError, makeError } from "./errors.js";
import type { PagePromise, Page } from "./pagination.js";
import type {
  MousePathPage,
  Action,
  ActionItem,
  ActionResult,
  AgentProvider,
  CaptchaKind,
  ComputerAction,
  ComputerOptions,
  ComputerResult,
  CredentialField,
  LoginValue,
  DragTarget,
  ExecExit,
  ExecOptions,
  ExecResult,
  ExtractValue,
  FileList,
  FileRef,
  GotoResult,
  PageContent,
  PageElements,
  Recording,
  RunScriptOptions,
  ScreenshotValue,
  ScriptResult,
  SessionData,
  SessionEvent,
  SessionEventsParams,
  StepOptions,
  StepResult,
  TabList,
  TabRef,
  UpdateSessionParams,
  VisitedPage,
  WaitUntil,
  ListParams,
  MouseButton,
  Point,
} from "./types.js";

/** HTTP status an action result's code stands for, when one action of a list fails (the call itself answered 200). */
const ACTION_STATUS: Record<string, number> = {
  captcha_timeout: 409,
  model_refused: 422,
  credential_not_found: 404,
  credential_code_timeout: 408,
  credential_link_wrong_site: 400,
  credential_login_failed: 422,
  credential_login_timeout: 408,
  feature_not_in_plan: 402,
};

export interface ClickOptions {
  button?: MouseButton;
  /** 2 = double click, 3 = triple click. */
  count?: 1 | 2 | 3;
  /** Keys held during the click, e.g. ["Shift"]. */
  modifiers?: string[];
}

/**
 * One session: a machine with a browser and/or a shell and a shared /workspace disk. `data` is the session as the
 * API last returned it; lifecycle calls (stop, resume, update, refresh, …) refresh it.
 */
export class Session {
  private declare readonly client: Boxline;
  public data: SessionData;

  constructor(client: Boxline, data: SessionData) {
    // Not enumerable: logging a session shows its data, never the client (and its API key).
    Object.defineProperty(this, "client", { value: client, enumerable: false });
    this.data = data;
  }

  get id() {
    return this.data.id;
  }
  get status() {
    return this.data.status;
  }
  /** WebSocket URL for Playwright/Puppeteer `connectOverCDP`; null without a browser. Treat it like a password. */
  get connectUrl() {
    return this.data.connectUrl;
  }
  /** The live view page; null without a browser. Treat it like a password. */
  get liveUrl() {
    return this.data.liveUrl;
  }
  /** A view-only link to the live view (the viewer cannot click or type); null without a browser. Treat it like a password. */
  get liveViewUrl() {
    return this.data.liveViewUrl;
  }
  /** The terminal WebSocket; null without a shell. Treat it like a password. */
  get terminalUrl() {
    return this.data.terminalUrl;
  }
  get workspacePath() {
    return this.data.workspacePath;
  }

  private set(s: Session) {
    this.data = s.data;
    return this;
  }

  // ----- lifecycle

  /** Reads the session again (also fresh signed `connectUrl`, `liveUrl` and `terminalUrl`). */
  async refresh(options?: RequestOptions) {
    return this.set(await this.client.sessions.get(this.id, options));
  }
  /** Saves the session exactly as it is (the whole browser and its files), frees the machine and stops billing. */
  async stop(options?: RequestOptions) {
    return this.set(await this.client.sessions.stop(this.id, options));
  }
  /** Brings a stopped session back on a fresh machine, as it was. */
  async resume(options?: RequestOptions) {
    return this.set(await this.client.sessions.resume(this.id, options));
  }
  /** Ends the session for good: what it saved, its recording and its logs are deleted now. It cannot be undone. */
  async delete(options?: RequestOptions) {
    return this.set(await this.client.sessions.delete(this.id, options));
  }
  /**
   * Changes the running session with the field names and shapes `sessions.create` has: `keepAlive`, `timeout` (its length in
   * seconds from its last start), `idleTimeout`, `userMetadata`, `proxy` (`null` removes it), `captcha`, `browser` settings,
   * `blockAds`, `cookieBanners`, plus `rotateProxy: true` (a new proxy IP now) and `rotateUrls: true` (the current
   * connectUrl, liveUrl and terminalUrl stop working and the session gets fresh ones). The fields fixed at create throw
   * NotUpdatableError.
   */
  async update(patch: UpdateSessionParams, options?: RequestOptions) {
    return this.set(await this.client.sessions.update(this.id, patch, options));
  }

  /**
   * Waits until no CAPTCHA is waiting for a person (someone solved it in the live view, or the page moved on).
   * Throws CaptchaTimeoutError after `timeoutMs` (default 5 minutes).
   */
  async waitForHuman(opts: { timeoutMs?: number; intervalMs?: number } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
    for (;;) {
      await this.refresh();
      const a = this.data.attention;
      if (!a || this.data.status !== "RUNNING") return this;
      if (Date.now() > deadline) throw new CaptchaTimeoutError(408, "captcha_timeout", `nobody solved the CAPTCHA on ${a.url} in time`);
      await new Promise((r) => setTimeout(r, opts.intervalMs ?? 1000));
    }
  }

  /**
   * Calls `handler` when a CAPTCHA starts waiting for a person ("detected") and when it is gone ("cleared").
   * Polls the session's events every `intervalMs` (default 2 s), starting after event number `after` (default 0:
   * challenges seen before you subscribed are reported too). It stops by itself when the session ends; the
   * returned function stops it sooner.
   */
  onCaptcha(
    handler: (e: { state: "detected" | "cleared"; kind: CaptchaKind; url: string; event: SessionEvent }) => void | Promise<void>,
    opts: { intervalMs?: number; after?: number } = {},
  ): () => void {
    let stopped = false;
    void (async () => {
      let after = opts.after ?? 0;
      for (let round = 1; !stopped; round++) {
        try {
          const page = await this.events({ types: ["captcha"], after });
          for (const event of page.data) {
            if (stopped) return;
            const d = (event.data ?? {}) as { state?: "detected" | "cleared"; kind?: CaptchaKind };
            if ((d.state === "detected" || d.state === "cleared") && d.kind) await handler({ state: d.state, kind: d.kind, url: event.url ?? "", event });
          }
          after = page.nextAfter;
          if (round % 5 === 0) await this.refresh(); // stop by itself once the session has ended
          if (this.data.status !== "RUNNING") return;
        } catch {
          /* keep polling; the session may be moving */
        }
        await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
      }
    })();
    return () => {
      stopped = true;
    };
  }

  // ----- logs and recording

  /** Console, network, navigation, error, lifecycle, action, exec (`data.by`, `data.runId`) and captcha events (oldest first). */
  events(params: SessionEventsParams = {}, options?: RequestOptions): PagePromise<SessionEvent, Page<SessionEvent> & { nextAfter: number }> {
    return this.client.sessions.events(this.id, params, options);
  }
  /** Events as they happen (the backlog after `after` first). Stop with `break` or the signal. */
  streamEvents(params: { after?: number; runId?: string } = {}, options?: RequestOptions): AsyncGenerator<SessionEvent> {
    return this.client.sessions.streamEvents(this.id, params, options);
  }
  /** Pages visited in this session. */
  pages(params: ListParams = {}, options?: RequestOptions): PagePromise<VisitedPage> {
    return this.client.sessions.pages(this.id, params, options);
  }
  /** Replay frames (JPEG) kept while the session ran. */
  recording(options?: RequestOptions): Promise<Recording> {
    return this.client.sessions.recording(this.id, options);
  }
  /** One replay frame as JPEG bytes. */
  recordingFrame(index: number, options?: RequestOptions): Promise<Uint8Array> {
    return this.client.sessions.recordingFrame(this.id, index, options);
  }
  /** The live view's pointer path (created with `recordMousePath: true`); pass `next` as `after` for the next page. */
  recordingMouse(params: { after?: number; limit?: number } = {}, options?: RequestOptions): Promise<MousePathPage> {
    return this.client.sessions.recordingMouse(this.id, params, options);
  }
  /** The page's HTML after an action (created with `recordDom: true`; `n` is `data.dom` of the action event). */
  recordingDom(n: number, options?: RequestOptions): Promise<string> {
    return this.client.sessions.recordingDom(this.id, n, options);
  }
  /** The video while the session runs, as an HLS playlist (created with `recordVideo: true`). */
  recordingPlaylist(options?: RequestOptions): Promise<string> {
    return this.client.sessions.recordingPlaylist(this.id, options);
  }
  /** The session's MP4 video (created with `recordVideo: true`; after it stopped). */
  recordingVideo(options?: RequestOptions): Promise<Uint8Array> {
    return this.client.sessions.recordingVideo(this.id, options);
  }

  // ----- browser

  /** Runs actions next to the browser (one HTTP call for the whole list); a bare string is a plain-English step. */
  actions(actions: ActionItem[] | ActionItem, opts: { timeoutMs?: number } = {}, options?: RequestOptions): Promise<ActionResult[]> {
    return this.client.sessions.actions(this.id, actions, opts, options);
  }
  private async one<T>(action: Action, options?: RequestOptions): Promise<T> {
    const [r] = await this.actions(action, {}, options);
    if (!r?.ok) {
      const code = r?.code ?? "action_failed";
      throw makeError(ACTION_STATUS[code] ?? 400, code, r?.error ?? "action failed");
    }
    return r.value as T;
  }
  /**
   * Signs the browser in with a password credential in one call (default: the one the session's profile links;
   * `url` is the sign-in page, on one of the credential's sites, default the first site without `*.`; 400 when every site
   * is a wildcard). A short agent run does it (at
   * most 15 steps, browser tools only, only that credential and its sites; the project's default model, counted like an
   * agent run), and a credential with `codeSource` "push" or "url" waits for its code or sign-in link, which the run never
   * sees. Resolves to the page it ends on (no query or fragment) and the run's id. Throws CredentialLoginFailedError (its
   * `runId` is the run; CredentialLoginTimeoutError when it ran out of time and was canceled), CredentialCodeTimeoutError
   * (no code in time) or CredentialLinkWrongSiteError; needs the plan's
   * `loginDetails` and `agentRuns` (FeatureNotInPlanError) and a session with a browser, and counts against the
   * agent-run rate limit. It runs alone as one action.
   */
  async login(credential?: string, opts: { url?: string; allowWithExtensions?: boolean } = {}, options?: RequestOptions): Promise<LoginValue> {
    const [r] = await this.actions({ action: "login", ...(credential ? { credential } : {}), ...opts }, {}, options);
    if (r?.ok) return r.value as LoginValue;
    const code = r?.code ?? "credential_login_failed";
    const err = makeError(ACTION_STATUS[code] ?? 400, code, r?.error ?? "could not sign in");
    if (err instanceof CredentialLoginFailedError) err.runId = r?.runId ?? null;
    throw err;
  }
  /**
   * Runs one plain-English step ("click Sign in", "type %email% into the email field"). `credentials: ["NAME"]` lets it
   * use credentials as placeholders (`%NAME%`, `%SHOP.password%`), each on its own sites (see StepOptions).
   */
  step(instruction: string, opts: StepOptions = {}, options?: RequestOptions) {
    return this.one<StepResult>({ action: "step", instruction, ...opts }, options);
  }
  /** Structured data from the current page. */
  extract<T = unknown>(instruction: string, opts: { schema?: Record<string, unknown>; provider?: AgentProvider; model?: string } = {}, options?: RequestOptions) {
    return this.one<ExtractValue<T>>({ action: "extract", instruction, ...opts }, options);
  }
  goto(url: string, opts: { waitUntil?: WaitUntil } = {}, options?: RequestOptions) {
    return this.one<GotoResult>({ action: "goto", url, ...opts }, options);
  }
  /** Clicks an element (CSS selector) or a point ({x, y}); `count: 2` double-clicks, `button: "right"` right-clicks. */
  click(target: string | Point, opts: ClickOptions = {}, options?: RequestOptions) {
    return this.one<null>(typeof target === "string" ? { action: "click", selector: target, ...opts } : { action: "click", x: target.x, y: target.y, ...opts }, options);
  }
  /** Moves the pointer over an element (CSS selector) or to a point. */
  hover(target: string | Point, options?: RequestOptions) {
    return this.one<null>(typeof target === "string" ? { action: "hover", selector: target } : { action: "hover", x: target.x, y: target.y }, options);
  }
  /** Where the pointer is on this tab (where the API last moved it; 0, 0 before any move). */
  cursor(options?: RequestOptions) {
    return this.one<Point>({ action: "cursor" }, options);
  }
  fill(selector: string, value: string, options?: RequestOptions) {
    return this.one<null>({ action: "fill", selector, value }, options);
  }
  /** Types text with the keyboard (into `selector` if given). */
  type(text: string, opts: { selector?: string; delayMs?: number } = {}, options?: RequestOptions) {
    return this.one<null>({ action: "type", text, ...opts }, options);
  }
  /**
   * Types a credential's value without it passing through you: `field` is `"username"`, `"password"` or `"otp"` (the
   * current 2FA code, made when it is typed; with `codeSource` "push" or "url" it waits for a fresh one, up to
   * `codeTimeoutSeconds`, and throws CredentialCodeTimeoutError without one) for a password credential, and left out for a secret. A credential with
   * sites (every password) goes only into the field `selector` names, whose own frame must be on one of its sites,
   * checked right before writing; one without sites may be typed where the focus is. The value is never in the reply
   * or the session's log. Needs scope "agent" or "all" (CredentialNotAllowedError for "shell"); the first use per
   * session is audited. In a session with Chrome extensions it needs `allowWithExtensions: true`.
   */
  typeCredential(credential: string, opts: { field?: CredentialField; selector?: string; allowWithExtensions?: boolean } = {}, options?: RequestOptions) {
    return this.one<null>({ action: "type", credential, ...opts }, options);
  }
  press(key: string, options?: RequestOptions) {
    return this.one<null>({ action: "press", key }, options);
  }
  /** Turns the wheel by `deltaY` pixels (and `deltaX`), over x/y when given. */
  scroll(deltaY: number, at: { x?: number; y?: number; deltaX?: number; modifiers?: string[] } = {}, options?: RequestOptions) {
    return this.one<null>({ action: "scroll", deltaY, ...at }, options);
  }
  /** Waits for a selector, or a number of milliseconds. */
  wait(target: string | number, options?: RequestOptions) {
    return this.one<null>(typeof target === "number" ? { action: "wait", ms: target } : { action: "wait", selector: target }, options);
  }
  /** Picks an option of a select element by its label or value. */
  select(selector: string, option: string, options?: RequestOptions) {
    return this.one<null>({ action: "select", selector, option }, options);
  }
  /** The page as a model sees it: title, URL, visible text and numbered interactive elements. */
  elements(options?: RequestOptions) {
    return this.one<PageElements>({ action: "elements" }, options);
  }
  evaluate<T = unknown>(expression: string, options?: RequestOptions) {
    return this.one<T>({ action: "evaluate", expression }, options);
  }
  content(format: "markdown" | "html" | "text" = "markdown", options?: RequestOptions) {
    return this.one<PageContent>({ action: "content", format }, options);
  }
  /**
   * A screenshot of the current tab: `{data (base64), mimeType}`. `maxWidth` scales it down and `cursor` draws the
   * pointer (then also `width`, `height`, `scale`).
   */
  screenshot(opts: { fullPage?: boolean; format?: "png" | "jpeg"; quality?: number; maxWidth?: number; cursor?: boolean } = {}, options?: RequestOptions) {
    return this.one<ScreenshotValue>({ action: "screenshot", ...opts }, options);
  }
  /** Sets a file input to a file in the workspace (e.g. one written with files.write). */
  upload(selector: string, path: string, options?: RequestOptions) {
    return this.one<null>({ action: "upload", selector, path }, options);
  }
  tabs(options?: RequestOptions) {
    return this.one<TabList>({ action: "tabs" }, options);
  }
  /** Opens a tab (in front, so later actions work in it); its `id` stays while it is open. */
  newTab(url?: string, options?: RequestOptions) {
    return this.one<TabRef>({ action: "newTab", url }, options);
  }
  /** Brings a tab to the front: its `id` from `tabs()` (stays while it is open), or its index in `tabs()`' order. */
  switchTab(tab: number | string, options?: RequestOptions) {
    return this.one<TabRef>({ action: "switchTab", ...(typeof tab === "string" ? { id: tab } : { index: tab }) }, options);
  }
  /** Closes a tab (its `id` or index), or the current one. */
  closeTab(tab?: number | string, options?: RequestOptions) {
    return this.one<null>({ action: "closeTab", ...(typeof tab === "string" ? { id: tab } : tab === undefined ? {} : { index: tab }) }, options);
  }
  back(options?: RequestOptions) {
    return this.one<{ url: string }>({ action: "back" }, options);
  }
  forward(options?: RequestOptions) {
    return this.one<{ url: string }>({ action: "forward" }, options);
  }
  reload(options?: RequestOptions) {
    return this.one<{ url: string }>({ action: "reload" }, options);
  }
  /**
   * The mouse, in viewport CSS pixels (the session's viewport, 1280×720 by default). Straight lines only: `steps`
   * spreads a move over that many evenly spaced points. It acts on the page, never on the machine's desktop.
   */
  readonly mouse = {
    move: (x: number, y: number, opts: { steps?: number } = {}, options?: RequestOptions) => this.one<Point>({ action: "move", x, y, ...opts }, options),
    /** Moves by dx/dy from where the pointer is. */
    moveBy: (dx: number, dy: number, opts: { steps?: number } = {}, options?: RequestOptions) => this.one<Point>({ action: "move", dx, dy, ...opts }, options),
    click: (x: number, y: number, opts: ClickOptions = {}, options?: RequestOptions) => this.one<null>({ action: "click", x, y, ...opts }, options),
    down: (opts: { button?: MouseButton } = {}, options?: RequestOptions) => this.one<null>({ action: "mouse_down", ...opts }, options),
    up: (opts: { button?: MouseButton } = {}, options?: RequestOptions) => this.one<null>({ action: "mouse_up", ...opts }, options),
    /**
     * Presses at `from`, moves to `to` (in `steps` points, default 10) and releases; each end is a point or a selector.
     * Or pass a path of 2–200 points to follow.
     */
    drag: (fromOrPath: DragTarget | Point[], to?: DragTarget | DragOptions, opts: DragOptions = {}, options?: RequestOptions) => {
      if (Array.isArray(fromOrPath)) return this.one<{ from: Point; to: Point }>({ action: "drag", path: fromOrPath, ...((to ?? {}) as DragOptions) }, options);
      return this.one<{ from: Point; to: Point }>({ action: "drag", from: fromOrPath, to: to as DragTarget, ...opts }, options);
    },
  };

  /** The keyboard. Key names are Playwright's (Enter, Tab, ArrowLeft, Control, Shift, Meta…); ctrl, cmd, Return work too. */
  readonly keyboard = {
    /** A combination held together, "Control+A" or ["Control", "A"]; several separated by spaces run one after the other. */
    key: (keys: string | string[], opts: { holdMs?: number } = {}, options?: RequestOptions) => this.one<null>({ action: "key", keys, ...opts }, options),
    type: (text: string, opts: { delayMs?: number } = {}, options?: RequestOptions) => this.one<null>({ action: "type", text, ...opts }, options),
    press: (key: string, options?: RequestOptions) => this.one<null>({ action: "press", key }, options),
  };

  /**
   * Runs ONE computer-use action as the model's tool gave it (Anthropic `computer` input, or one OpenAI
   * `computer_call` action) and returns the screen after it (see Sessions.computer).
   */
  computer(action: ComputerAction, opts: ComputerOptions = {}, options?: RequestOptions): Promise<ComputerResult> {
    return this.client.sessions.computer(this.id, action, opts, options);
  }

  /** Writes the browser's cookies as a Netscape cookie file inside the workspace, for curl -b / wget. */
  exportCookies(path?: string, options?: RequestOptions) {
    return this.client.sessions.exportCookies(this.id, path, options);
  }

  // ----- shell

  /** Runs a shell command (persistent bash by default: cd/export survive between calls). */
  exec(command: string, opts: ExecOptions = {}, options?: RequestOptions): Promise<ExecResult> {
    return this.client.sessions.exec(this.id, command, opts, options);
  }
  /** Runs a command and streams its output. Aborting `signal` stops the command. */
  execStream(command: string, onData: (stream: "stdout" | "stderr", data: string) => void, opts: ExecOptions & { signal?: AbortSignal } = {}, options?: RequestOptions): Promise<ExecExit> {
    return this.client.sessions.execStream(this.id, command, onData, opts, options);
  }
  /**
   * Runs Playwright code inside the session (needs a browser and a shell). `page`, `context`, `browser`, `env`, and the AI helpers
   * `step()`, `extract()` and `useModel(model)` / `useModel(provider, model)` are in scope; top-level await works. A
   * step or extract uses the call's own `{provider, model}`, else the last `useModel()`, else `ai`, else the default.
   */
  runScript(code: string, opts: RunScriptOptions = {}, options?: RequestOptions): Promise<ScriptResult> {
    return this.client.sessions.runScript(this.id, code, opts, options);
  }
  /** Restarts the persistent shell (or the named one). */
  restartShell(name?: string, options?: RequestOptions): Promise<void> {
    return this.client.sessions.restartShell(this.id, name, options);
  }

  // ----- files in /workspace

  /**
   * Files in the session's /workspace. `list`, `read` and `archive` also work on a stopped session (read-only, no machine
   * started); `write`, `delete` and `waitFor` need it running.
   */
  readonly files = {
    list: (path = ".", options?: RequestOptions): Promise<FileList> => this.client.sessions.files.list(this.id, path, options),
    read: (path: string, options?: RequestOptions): Promise<Uint8Array> => this.client.sessions.files.read(this.id, path, options),
    /** A folder (default: the whole workspace) and everything in it as one `.tar.gz`. */
    archive: (path?: string, options?: RequestOptions): Promise<Uint8Array> => this.client.sessions.files.archive(this.id, path, options),
    readText: (path: string, options?: RequestOptions): Promise<string> => this.client.sessions.files.readText(this.id, path, options),
    write: (path: string, data: string | Uint8Array | Blob, options?: RequestOptions): Promise<FileRef> => this.client.sessions.files.write(this.id, path, data, options),
    delete: (path: string, options?: RequestOptions): Promise<void> => this.client.sessions.files.delete(this.id, path, options),
    /** Waits for a file matching a glob (e.g. `downloads/*.csv`) that has finished writing. */
    waitFor: (pattern: string, timeoutMs = 30_000, options?: RequestOptions): Promise<FileRef> => this.client.sessions.files.waitFor(this.id, pattern, timeoutMs, options),
  };

  toJSON() {
    return this.data;
  }
}

export interface DragOptions {
  /** Points per move (from/to: default 10; a path: per segment, default 1). */
  steps?: number;
  button?: MouseButton;
  modifiers?: string[];
}
