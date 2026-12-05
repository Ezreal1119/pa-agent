import { UCRM_RECEIPT, WINDOWS_TOOLS_RECEIPT } from "../sub-agents/metrics.js";
import { ONES_RECEIPT } from "../ones-agent/store.js";
import { historyRounds } from "./session-history.js";
import { OnesAgentService, removeOnesParent } from "../ones-agent/service.js";
import { createOnesTool } from "../ones-agent/tool.js";
import { UcrmAgentService } from "../ucrm/service.js";
import { makeUcrmDelegation } from "../ucrm/tool.js";
import { WindowsToolsService } from "../windows-tools/service.js";
import { createWindowsToolsDelegationTool } from "../windows-tools/tool.js";
import { meterSession } from "../usage/ledger.js";
import fs from "node:fs/promises";
import path from "node:path";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  resolveConfig,
  type AgentConfig,
  type AgentConfigOptions,
} from "../config.js";
import { agentExtension } from "../extensions/index.js";
import { loadSystemPrompt } from "../prompts/index.js";
import { capabilityGuidance, promptSkillPaths, promptTools, staticPromptSections, attachmentSection } from "../prompts/composition.js";
import { loadRunKnowledge } from "./knowledge.js";
import { SessionRetention } from "./retention.js";
import { installSessionPolicy } from "./session-policy.js";
import { installToolBudget } from "./tool-budget.js";
import { isDeepSeekModel } from "./reasoning.js";
import { registerGeneratedFile } from "../file-tools/outputs.js";
import { FileTools } from "../file-tools/index.js";
import { attachedFileIds, installMessageAttachments, attachmentReadInfo } from "./message-attachments.js";
import { windowsAttachments } from "../windows-tools/attachments.js";
import { FileStore } from "../file-tools/store.js";
import { knowledgeLock } from "../knowledge-sync/core.js";
import { guardNativeReads } from "../file-tools/read-guard.js";
import { ChatCompaction } from "./chat-compaction.js";
import { MemoryStore } from "../memory/store.js";
import type { MemoryCallerContext, TurnEvidenceTracker } from "../tools/memory.js";

const PROVIDER_ID = "openai-compatible";
const BINARY_READ_TOOLS = new Set(["pdf_read", "docx_read", "pptx_read", "excel_read", "image_read"]);

export class AgentRuntime {
  private readonly retention: SessionRetention;
  readonly files?: FileTools;
  readonly ones?: OnesAgentService;
  readonly windowsTools?: WindowsToolsService;
  readonly ucrm?: UcrmAgentService;
  readonly memoryStore: MemoryStore;
  private fileCleanupTimer?: NodeJS.Timeout;

  private constructor(
    readonly config: AgentConfig,
    private readonly modelRuntime: ModelRuntime,
  ) {
    this.memoryStore = new MemoryStore(config.dataDir);
    if (config.fileTools.enabled) {
      this.files = new FileTools(config.fileTools);
      this.fileCleanupTimer = setInterval(() => { void this.cleanupFiles().catch(console.error); }, 3600000);
      this.fileCleanupTimer.unref();
    }
    if (config.ones.enabled) this.ones = new OnesAgentService(config.ones, config, modelRuntime);
    if (config.ucrm.enabled) this.ucrm = new UcrmAgentService(config, modelRuntime);
    if (config.windowsTools.enabled) this.windowsTools = new WindowsToolsService(config, modelRuntime);
    this.retention = new SessionRetention(config.sessionsDir, console.error, async id => { await this.removeSubAgentSessions(id); await new FileStore(config.fileTools).remove(id); });
    this.retention.start();
  }

  static async create(options: AgentConfigOptions = {}): Promise<AgentRuntime> {
    const config = resolveConfig(options);

    if (config.webTools.enabled && config.webTools.tools.length && !config.webTools.apiKey) throw new Error("联网工具需要 DeepSeek API Key：直连 DeepSeek 时复用 API_KEY，否则请配置 DEEPSEEK_API_KEY。");

    await fs.mkdir(config.sessionsDir, { recursive: true });
    await fs.mkdir(config.agentDir, { recursive: true });

    await loadRunKnowledge(config.dataDir);
    await new SessionRetention(config.sessionsDir, console.error, async id => { await removeOnesParent(config.dataDir, id); await new FileStore(config.fileTools).remove(id); }).cleanup();

    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(config.agentDir, "auth.json"),
      modelsPath: null,
    });

    const deepseek = isDeepSeekModel(config.model);

    modelRuntime.registerProvider(PROVIDER_ID, {
      name: "OpenAI Compatible",
      baseUrl: config.model.baseUrl,
      api: "openai-completions",
      authHeader: true,
      models: [
        {
          id: config.model.modelId,
          name: config.model.modelId,
          reasoning: true,
          ...(deepseek ? { thinkingLevelMap: { off: "none", minimal: "low", low: "low", medium: "high", high: "high", xhigh: "high", max: "max" } } : {}),
          input: ["text"],
          contextWindow: config.model.contextWindow,
          maxTokens: config.model.maxTokens,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: deepseek,
            ...(deepseek ? { thinkingFormat: "deepseek" as const, maxTokensField: "max_tokens" as const, requiresReasoningContentOnAssistantMessages: true } : {}),
          },
        },
      ],
    });

    await modelRuntime.setRuntimeApiKey(PROVIDER_ID, config.model.apiKey);

    const runtime = new AgentRuntime(config, modelRuntime);
    try { await runtime.ones?.start(); await runtime.cleanupFiles(); return runtime; }
    catch (error) { runtime.dispose(); throw error; }
  }

  async createSession(
    sessionManager = SessionManager.create(
      this.config.cwd,
      this.config.sessionsDir,
    ),
    options: {
      textOnly?: boolean;
      userRoleStyle?: () => string | undefined;
      callerContext?: () => MemoryCallerContext;
    } = {},
  ): Promise<AgentSession> {
    const files = options.textOnly ? undefined : this.files;
    const sessionFile = sessionManager.getSessionFile();
    if (sessionFile) {
      const relative = path.relative(this.config.sessionsDir, sessionFile);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("Sessions must be stored under this runtime's sessionsDir for retention management.");
      }
    }
    const release = await this.retention.activate(sessionFile);
    release();
    await this.retention.cleanup();
    const model = this.modelRuntime.getModel(
      PROVIDER_ID,
      this.config.model.modelId,
    );
    if (!model)
      throw new Error(`Model ${this.config.model.modelId} was not registered`);

    const systemPrompt = await loadSystemPrompt(this.config.resourcesDir);

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: false,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
      branchSummary: {
        reserveTokens: 16_384,
        skipPrompt: false,
      },
      retry: {
        enabled: true,
        maxRetries: 3,
        baseDelayMs: 2_000,
        provider: {
          maxRetryDelayMs: 60_000,
        },
      },
      httpIdleTimeoutMs: 300_000,
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.config.cwd,
      agentDir: this.config.agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt,
      appendSystemPrompt: capabilityGuidance(this.config, !!options.textOnly),
      extensionFactories: [{ name: "agent-core", factory: agentExtension }],
      additionalSkillPaths: await promptSkillPaths(this.config, !!options.textOnly),
    });

    await resourceLoader.reload();

    let boundSession: AgentSession | undefined;
    let parentRun: {
      question: string;
      onesCalls: number;
      windowsToolsCalls: number;
      ucrmCalls: number;
      memoryRevision?: string;
      observedReads: Set<string>;
      observedOnesSources: Set<string>;
    } | undefined;

    const realDataDir = await fs.realpath(this.config.dataDir).catch(() => this.config.dataDir);
    const recordKnowledgeRead = (absOrRelPath: string) => {
      const resolved = path.resolve(this.config.cwd, absOrRelPath);
      const relToData = [
        path.relative(this.config.dataDir, resolved),
        path.relative(realDataDir, resolved),
      ]
        .map(p => p.replace(/\\/g, "/"))
        .find(p => p && !p.startsWith("..") && !path.isAbsolute(p));
      if (relToData) {
        parentRun?.observedReads.add(relToData);
        this.memoryStore.recordFileReadHit(relToData);
      }
    };

    const memoryTracker: TurnEvidenceTracker = {
      sessionId: sessionManager.getSessionId(),
      caller: () => options.callerContext?.() ?? (options.textOnly ? { channel: "mcp" } : { channel: "core" }),
      hasReadFile: relPath => parentRun?.observedReads.has(relPath.replace(/\\/g, "/")) ?? false,
      hasOnesSource: sourceId => parentRun?.observedOnesSources.has(sourceId) ?? false,
      latestRevision: () => parentRun?.memoryRevision,
      updateRevision: revision => {
        if (parentRun) parentRun.memoryRevision = revision;
      },
    };

    const onesTool = this.ones ? createOnesTool(this.config.ones, async (args, signal, notice, toolCallId) => {
      if (!parentRun) throw new Error("ONES delegation requires an active parent question.");
      if (parentRun.onesCalls >= this.config.ones.maxDelegations) throw new Error("本轮 ONES 委派次数已用尽，请根据已有结果回答或询问用户。");
      parentRun.onesCalls++;
      const result = await this.ones!.run(sessionManager.getSessionId(), parentRun.question, args, signal, notice, boundSession?.thinkingLevel, {round: historyRounds(boundSession!), toolCallId: toolCallId!});
      for (const src of result.sources ?? []) {
        if (src.id?.trim()) parentRun.observedOnesSources.add(src.id.trim());
      }
      sessionManager.appendCustomEntry(ONES_RECEIPT, {round: historyRounds(boundSession!), toolCallId, result});
      return result;
    }) : undefined;

    const windowsToolsService = this.windowsTools;
    const windowsToolsTool = windowsToolsService ? createWindowsToolsDelegationTool(async ({attachment_ids, ...input}, toolCallId, signal) => {
      const run = parentRun;
      if (!run || !boundSession) throw new Error("Windows Tools delegation requires an active parent question.");
      if (run.windowsToolsCalls >= this.config.windowsTools.maxDelegations) throw new Error("本轮 Windows Tools 委派次数已用尽。");
      run.windowsToolsCalls++;
      const binding = {round: historyRounds(boundSession), toolCallId};
      const parentId = sessionManager.getSessionId();
      const attachments = attachment_ids?.length
        ? await windowsAttachments(files?.store, parentId, attachedFileIds(boundSession), attachment_ids)
        : [];
      const result = await windowsToolsService.run(parentId, run.question, input, binding, signal, boundSession.thinkingLevel, attachments);
      const {taskId, status, elapsedMs, toolCalls, usage} = result;
      sessionManager.appendCustomEntry(WINDOWS_TOOLS_RECEIPT, {...binding, result: {taskId, status, elapsedMs, toolCalls, usage}});
      return result;
    }) : undefined;

    const ucrmService = this.ucrm;
    const ucrmTool = ucrmService ? makeUcrmDelegation(async (input, toolCallId, signal) => {
      const run = parentRun;
      if (!run || !boundSession) throw new Error("UCRM delegation requires an active parent question.");
      if (run.ucrmCalls >= this.config.ucrm.maxDelegations) throw new Error("本轮 UCRM 委派次数已用尽。");
      run.ucrmCalls++;
      const binding = {round: historyRounds(boundSession), toolCallId};
      const result = await ucrmService.run(sessionManager.getSessionId(), run.question, input, binding, signal, boundSession.thinkingLevel);
      const {answer: _answer, ...receipt} = result;
      sessionManager.appendCustomEntry(UCRM_RECEIPT, {...binding, result: receipt});
      return result;
    }) : undefined;

    const preparedTools = promptTools(this.config, !!options.textOnly, files, sessionManager.getSessionId(), () => {
      const message = boundSession?.messages.findLast(message => message.role === "user");
      if (!message) return undefined;
      return typeof message.content === "string" ? message.content : message.content.filter(block => block.type === "text").map(block => block.text).join("");
    }, (file, userId, toolId) => registerGeneratedFile(sessionManager, userId, toolId, file), onesTool, memoryTracker, windowsToolsTool, ucrmTool);

    const { session } = await createAgentSession({
      cwd: this.config.cwd,
      agentDir: this.config.agentDir,
      model,
      modelRuntime: this.modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      tools: preparedTools.names,
      customTools: preparedTools.custom,
      thinkingLevel: "medium",
    });

    const compactor = this.config.compaction.enabled ? new ChatCompaction(session, {
      config: this.config.compaction, model: this.config.model, dataDir: this.config.dataDir,
      retention: this.retention, stream: session.agent.streamFunction,
    }) : undefined;
    const disposeSession = session.dispose.bind(session);
    const unsubscribeFileReads = session.subscribe(event => {
      if (event.type === "tool_execution_end" && !event.isError && BINARY_READ_TOOLS.has(event.toolName)) {
        const lastAssistant = session.messages.findLast(m => m.role === "assistant");
        if (lastAssistant?.role === "assistant") {
          for (const block of lastAssistant.content) {
            if (block.type === "toolCall" && block.id === event.toolCallId && typeof block.arguments?.path === "string") {
              recordKnowledgeRead(block.arguments.path);
            }
          }
        }
      }
    });
    session.dispose = () => { unsubscribeFileReads(); compactor?.dispose(); disposeSession(); };
    meterSession(session, this.config.dataDir, "chat", this.config.model);
    boundSession = session;
    try {
      const resetToolBudget = installToolBudget(session);
      await installSessionPolicy(session, this.config.dataDir, this.retention, {
        sections: await staticPromptSections(this.config, !!options.textOnly),
        userRoleStyle: options.textOnly ? undefined : options.userRoleStyle,
        attachments: files ? async () => {
          await files.store.touch(session.sessionId);
          const boundIds = attachedFileIds(session);
          const directory = files.store.directory(session.sessionId);
          const catalog = (await files.store.list(session.sessionId)).filter(file => file.direction === "outputs" || !file.messageScoped || boundIds.has(file.id)).map(file => {
            const readInfo = attachmentReadInfo(file, directory);
            return {
              ...(windowsToolsTool && file.direction === "inputs" && boundIds.has(file.id) && readInfo.format === "plain-text" ? {id: file.id} : {}),
              name: file.name, path: file.path, direction: file.direction, bytes: file.bytes, ...readInfo,
            };
          });
          return attachmentSection(catalog);
        } : undefined,
      });
      const prompt = session.prompt.bind(session);
      const abort = session.abort.bind(session);
      let waitingOrRunning: AbortController | undefined;
      session.abort = async () => { waitingOrRunning?.abort(); await abort(); };
      session.prompt = async (text, options) => {
        if (waitingOrRunning) throw new Error("A prompt is already running in this session.");
        const controller = new AbortController(); waitingOrRunning = controller;
        resetToolBudget();
        let release: (() => void) | undefined;
        try {
          release = await knowledgeLock(path.join(this.config.dataDir, "urovo-product-expert")).read(controller.signal);
          controller.signal.throwIfAborted();
          const memCtx = await this.memoryStore.renderPromptContext();
          controller.signal.throwIfAborted();
          parentRun = {
            question: text,
            onesCalls: 0,
            windowsToolsCalls: 0,
            ucrmCalls: 0,
            memoryRevision: memCtx.revision,
            observedReads: new Set(),
            observedOnesSources: new Set(),
          };
          return await prompt(text, options);
        } finally { parentRun = undefined; release?.(); waitingOrRunning = undefined; }
      };
      const excludedReads = [this.config.windowsTools.workspace, this.config.ucrm.directory];
      if (!files && !options.textOnly) guardNativeReads(session, [], this.config.cwd, false, excludedReads, recordKnowledgeRead);
      installMessageAttachments(session, files?.store.directory(session.sessionId));
      if (options.textOnly) guardNativeReads(session, [path.join(this.config.dataDir, "urovo-product-expert"), path.join(this.config.dataDir, "ums-expert"), path.join(this.config.resourcesDir, "skills")], this.config.cwd, true, excludedReads, recordKnowledgeRead);
      if (files) {
        const sessionId = session.sessionId;
        guardNativeReads(session, [...this.config.fileTools.readRoots, files.store.directory(sessionId), path.join(this.config.resourcesDir, "skills"), path.join(this.config.resourcesDir, "file-skills")], this.config.cwd, true, excludedReads, recordKnowledgeRead);
      }
    } catch (error) {
      session.dispose();
      throw error;
    }
    return session;
  }

  private async cleanupFiles(): Promise<void> {
    if (!this.files) return;
    const sessions = await SessionManager.list(this.config.cwd, this.config.sessionsDir);
    const byId = new Map(sessions.map(session => [session.id, session]));
    await this.files.store.cleanup(Date.now(), async id => {
      const session = byId.get(id);
      return session && this.retention.isActive(session.path) ? "active" : session ? "retained" : "missing";
    });
  }

  async cleanupSessions(): Promise<string[]> {
    const removed = await this.retention.cleanup(); await this.cleanupFiles(); return removed;
  }

  async removeSubAgentSessions(id: string) {
    await this.windowsTools?.deleteParent(id);
    await this.ucrm?.deleteParent(id);
    if (this.ones) await this.ones.deleteParent(id);
    else await removeOnesParent(this.config.dataDir, id);
  }

  async close() { await Promise.all([this.ones?.close(), this.windowsTools?.close(), this.ucrm?.close()]); this.dispose(); }

  dispose(): void {
    this.ones?.dispose();
    this.windowsTools?.dispose();
    this.ucrm?.dispose();
    this.retention.dispose();
    if (this.fileCleanupTimer) clearInterval(this.fileCleanupTimer);
  }
}

export async function createAgentRuntime(
  options: AgentConfigOptions = {},
): Promise<AgentRuntime> {
  return AgentRuntime.create(options);
}

export async function createAgent(
  options: AgentConfigOptions = {},
): Promise<AgentSession> {
  const runtime = await AgentRuntime.create(options);
  try {
    const session = await runtime.createSession();
    const dispose = session.dispose.bind(session);
    session.dispose = () => { dispose(); runtime.dispose(); };
    return session;
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}
