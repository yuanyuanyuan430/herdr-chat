// FreeHand 0.1.4+ speaks ACP v1. Reuse the chat's native timeline and command
// queue while FreeHand owns execution, configuration, session IDs and history.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { AcpEvents, mapStopReason } from "../acp-events.ts";
import { JsonRpcProcess, RpcError } from "../jsonrpc.ts";
import { agentEnv } from "../env.ts";
import { AgentError, type AdapterHost, type AdapterOptions, type AgentCommand, type AgentModel, type Capabilities,
  type NormalizedEvent, type Prompt, type ProviderAdapter, type SessionSource, type StartInfo, type StopReason, type UsageInfo } from "../types.ts";
import { data, finite, FreeHandSessions, isSessionId, optionalMetadata, text, type Data, type SavedSession } from "./sessions.ts";
import { FREEHAND_TOOLS } from "./tools.ts";

const MAX_PROMPT_BYTES = 16 * 1024 * 1024 - 1024; // official ACP's frame cap, with room for the envelope
const MAX_IMAGES = 8;
const isBusy = (err: unknown) => err instanceof RpcError && err.code === -32000 && /another Freehand process/i.test(err.message);
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

type Connection = { rpc: JsonRpcProcess; mapper: AcpEvents; id: string | null; replay: NormalizedEvent[] | null;
  saved: SavedSession | null; version: string | null; images: boolean; working: boolean; cancelling: boolean };

export class FreeHandAdapter implements ProviderAdapter {
  readonly id = "freehand";
  readonly name = "FreeHand";
  readonly tools = FREEHAND_TOOLS;
  readonly capabilities: Capabilities = {
    steer: false, followUp: true, modelPicker: false, thinkingLevels: [], permissions: false, permissionModes: [],
    extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false,
    images: false, cost: true, tui: true,
  };

  private opts: AdapterOptions;
  private saved: FreeHandSessions;
  private active: Connection | null = null;
  private opening: Connection | null = null;
  private host: AdapterHost | null = null;
  private loaded: NormalizedEvent[] = [];

  constructor(opts: AdapterOptions) {
    this.opts = opts;
    this.saved = new FreeHandSessions(process.env.FREEHAND_HOME, opts.cwd);
  }

  get alive(): boolean {
    return this.active !== null && !this.active.rpc.exited;
  }

  private emit(event: NormalizedEvent): void {
    this.host?.emit(event);
  }

  private require(): Connection {
    if (!this.active || this.active.rpc.exited || !this.active.id) {
      throw new AgentError("FreeHand is not running. Use /reload to restart it.", true);
    }
    return this.active;
  }

  private inWorkspace(ref: string): SavedSession {
    let saved: SavedSession;
    try {
      saved = this.saved.get(ref);
      if (realpathSync(saved.cwd) === realpathSync(this.opts.cwd)) return saved;
    } catch {
      throw new AgentError("FreeHand session not found or unavailable. Select it again in /resume.");
    }
    throw new AgentError("Open the original workspace to resume this FreeHand conversation.");
  }

  cantResume(ref: string): string | null {
    try { this.inWorkspace(ref); return null; } catch (e) { return errorText(e); }
  }

  async start(ref: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    try {
      await this.open(ref);
      return { streaming: false, hasHistory: this.loaded.length > 0 };
    } catch (e) {
      // The candidate is already disposed; during boot the host needs a final
      // event instead of waiting for an exit from a process it never adopted.
      if (this.host === host && !(e instanceof AgentError && e.sessionBusy)) {
        host.emit({ type: "exited", code: null, signal: null, stderrTail: "", spawnError: errorText(e) });
      }
      throw e;
    }
  }

  private async open(ref: string | null): Promise<void> {
    if (this.opening || this.active?.working) throw new AgentError("Wait for the current FreeHand operation to finish.");
    const cwd = realpathSync(this.opts.cwd);
    const saved = ref === null ? null : this.inWorkspace(ref);
    const env = agentEnv({});
    // The host, not its ACP child, represents the chat in Herdr.
    delete env.OSC7577_TOKEN;
    delete env.HC_TERMINAL_ID;
    delete env.HC_TERMINAL_SOCKET;
    delete env.FREEHAND_SESSION;
    const rpc = new JsonRpcProcess({ command: this.opts.command, args: [...this.opts.args, "acp"], cwd,
      env, label: this.name, jsonrpc: true });
    const link: Connection = { rpc, mapper: new AcpEvents(), id: saved?.id ?? null, saved,
      replay: saved ? [] : null, version: null, images: false, working: false, cancelling: false };
    this.opening = link;
    rpc.onServerRequest = (id) => rpc.respondError(id, -32601, "The chat has not delegated client actions.");
    rpc.onNotification = (method, params) => this.update(link, method, params);
    rpc.onOversized = () => {
      if (this.active === link) this.emit({ type: "notice", source: "host", level: "warning",
        text: "FreeHand sent a record too large to show.", once: "run" });
    };
    rpc.onExit = (info) => {
      if (this.active !== link) return;
      this.active = null;
      this.emit({ type: "exited", code: info.code, signal: info.signal, stderrTail: "", command: this.opts.command });
    };
    try {
      const init = data(await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: "herdr-chat", version: "1.0" } }));
      if (init.protocolVersion !== 1 || data(init.agentInfo).name !== "freehand") {
        throw new AgentError("Configure FreeHand 0.1.4 or later (with the acp command).");
      }
      const caps = data(init.agentCapabilities);
      link.version = text(data(init.agentInfo).version) ?? null;
      link.images = data(caps.promptCapabilities).image === true;
      if (saved && caps.loadSession !== true) throw new AgentError("This FreeHand version cannot load a saved chat.");
      const res = data(await rpc.request(saved ? "session/load" : "session/new",
        { cwd, mcpServers: [], ...(saved ? { sessionId: saved.id } : {}) }));
      if (!saved) {
        if (!isSessionId(res.sessionId)) throw new AgentError("FreeHand returned an invalid session ID.");
        link.id = res.sessionId;
        link.saved = this.inWorkspace(link.id);
      } else if (res.sessionId !== undefined && res.sessionId !== saved.id) {
        throw new AgentError("FreeHand returned a different session than requested.");
      }
      if (this.opening !== link || rpc.exited) throw new AgentError("FreeHand closed before the chat was ready.", true);
      const previous = this.active;
      this.loaded = link.replay ? [...link.replay, ...link.mapper.finishTurn({ replay: true })] : [];
      link.replay = null;
      link.mapper.reset();
      this.active = link;
      this.opening = null;
      if (previous) await previous.rpc.stop();
      if (this.active !== link) throw new AgentError("FreeHand closed before the chat was ready.", true);
      this.emit({ type: "version", version: link.version });
      this.emit({ type: "session", id: link.id, file: link.saved!.file, name: link.saved!.title });
      this.emit({ type: "capabilities", capabilities: { images: link.images } });
      this.showModel(link);
    } catch (e) {
      if (this.opening === link) this.opening = null;
      if (this.active === link) this.active = null;
      await rpc.stop();
      if (isBusy(e)) throw new AgentError("This session is open in another FreeHand process; finish and exit it first.", false, true);
      if (e instanceof RpcError && (e.agentExited || e.method === "initialize")) {
        throw new AgentError("FreeHand ACP did not start. Use FreeHand 0.1.4+ and check the configured executable.", e.agentExited);
      }
      throw e;
    }
  }

  private showModel(link: Connection): void {
    if (!link.saved) return;
    const cfg = optionalMetadata(join(link.saved.directory, "config.json"));
    const id = text(cfg.model);
    if (!id) return;
    const effort = text(cfg.reasoning_effort);
    this.emit({ type: "model", model: { provider: text(cfg.provider) ?? "freehand", id, name: id, reasoning: !!effort && effort !== "none",
      contextWindow: finite(cfg.context_window) ?? null, input: link.images ? ["text", "image"] : ["text"] } });
    if (effort) this.emit({ type: "thinking", level: effort });
  }

  private update(link: Connection, method: string, params: Data): void {
    if ((link !== this.active && link !== this.opening) || method !== "session/update" || params.sessionId !== link.id) return;
    const event = data(params.update);
    if (event.sessionUpdate === "tool_call" && event.kind === "execute") event.name = "bash";
    if (link.replay) {
      for (const normalized of link.mapper.onUpdate(event, { replay: true })) link.replay.push(normalized);
    } else if (this.active === link && link.working && event.sessionUpdate !== "user_message_chunk") {
      this.emit({ type: "heartbeat" });
      for (const normalized of link.mapper.onUpdate(event)) this.emit(normalized);
    }
  }

  async dispose(): Promise<void> {
    const conns = [this.active, this.opening];
    this.active = this.opening = this.host = null;
    await Promise.all(conns.map((c) => c?.rpc.stop()));
  }

  kill(): void {
    const conns = [this.active, this.opening];
    this.active = this.opening = this.host = null;
    for (const c of conns) c?.rpc.killNow();
  }

  async prompt(p: Prompt): Promise<{ disposition: "started" }> {
    const link = this.require();
    if (this.opening || link.working) throw new AgentError("FreeHand is already working.");
    if (p.images.length > MAX_IMAGES || (p.images.length && !link.images)) {
      throw new AgentError("FreeHand accepts up to eight images when its ACP server supports images.");
    }
    const prompt = [
      ...(p.text.trim() ? [{ type: "text", text: p.text }] : []),
      ...p.images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
    ];
    if (!prompt.length) throw new AgentError("Nothing to send.");
    const params = { sessionId: link.id, prompt };
    if (Buffer.byteLength(JSON.stringify(params)) > MAX_PROMPT_BYTES) {
      throw new AgentError("This message and its attachments are too large for FreeHand ACP (16 MiB per request).");
    }
    link.working = true;
    link.mapper.reset();
    this.emit({ type: "user_message", clientId: p.id, text: p.text, images: p.images.length,
      ...(p.images.length ? { imageBlocks: p.images } : {}) });
    this.emit({ type: "run_started" });
    void link.rpc.request("session/prompt", params, 0).then(
      (r) => this.settle(link, mapStopReason(data(r).stopReason)),
      (e) => {
        if (!(e instanceof RpcError && e.agentExited)) this.settle(link, "error", errorText(e));
      },
    );
    return { disposition: "started" };
  }

  private settle(link: Connection, stopReason: StopReason, error?: string): void {
    if (this.active !== link || !link.working) return;
    link.working = false;
    const aborted = link.cancelling || stopReason === "aborted";
    link.cancelling = false;
    for (const ev of link.mapper.finishTurn({ stopReason: aborted ? "aborted" : stopReason,
      error: aborted ? undefined : error ?? (stopReason === "error" ? "FreeHand stopped without a reply." : undefined) })) {
      this.emit(ev);
    }
    this.emit({ type: "turn_end" });
    this.emit({ type: "run_settled", aborted });
  }

  abort(): void {
    const link = this.active;
    if (!link?.id || !link.working || link.cancelling) return;
    link.cancelling = true;
    link.rpc.notify("session/cancel", { sessionId: link.id });
  }

  async clearQueue(): Promise<string[]> { return []; }
  answer(): void {}
  async history(): Promise<NormalizedEvent[]> { return this.loaded; }

  readonly sessions: SessionSource = {
    kind: "files",
    files: () => this.saved.files(),
    describe: (path) => this.saved.describe(path),
  };

  async listModels(): Promise<AgentModel[]> { return []; }
  async commands(): Promise<AgentCommand[]> { return []; }

  async usage(): Promise<UsageInfo> {
    const saved = this.active?.saved;
    if (!saved) return { contextTokens: null, contextWindow: null, percent: null, cost: null };
    const cfg = optionalMetadata(join(saved.directory, "config.json"));
    const meta = optionalMetadata(join(saved.directory, ".state", "meta.json"));
    const used = finite(meta.last_context_tokens);
    const size = finite(cfg.context_window);
    return { contextTokens: used ?? null, contextWindow: size || null,
      percent: (size && used !== undefined) ? Math.min(100, (used / size) * 100) : null,
      cost: meta.cost_known === true ? finite(meta.cost_usd) ?? null : null };
  }

  tuiCommand(ref: string): string[] {
    return [this.opts.command, "--resume", this.inWorkspace(ref).id];
  }

  async setModel(): Promise<void> { throw new AgentError("Set the model in FreeHand before starting the chat."); }
  async setThinking(): Promise<void> { throw new AgentError("Set reasoning effort in FreeHand before starting the chat."); }
  async setPermissionMode(): Promise<void> { throw new AgentError("FreeHand ACP has no permission modes."); }
  async compact(): Promise<void> { throw new AgentError("FreeHand ACP does not expose compaction."); }
  async newSession(): Promise<void> { await this.open(null); }
  async switchSession(ref: string): Promise<void> { await this.open(ref); }
  async setName(): Promise<void> { throw new AgentError("FreeHand ACP does not expose session renaming."); }
}
