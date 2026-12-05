import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../config.js";
import { installToolBudget } from "../agent/tool-budget.js";
import { runChildModel } from "../sub-agents/model.js";
import { delegatedResultGuidance } from "../sub-agents/delegation.js";
import { SubAgentTasks, type ParentBinding } from "../sub-agents/tasks.js";
import { UcrmCatalogClient } from "./catalog-client.js";
import { UcrmClient } from "./client.js";
import { startupProfile, ucrmReadTools, type UcrmAnswer, type UcrmDelegation } from "./tool.js";

export class UcrmAgentService {
  private readonly tasks: SubAgentTasks;
  private readonly client: UcrmClient;
  private readonly catalogClient: UcrmCatalogClient;
  constructor(private config: AgentConfig, private models: ModelRuntime) {
    const settings = config.ucrm;
    this.tasks = new SubAgentTasks(settings);
    this.client = new UcrmClient(config.resourcesDir, settings.directory, settings.connection);
    this.catalogClient = new UcrmCatalogClient(config.resourcesDir, settings.connection, settings.catalogFilters);
  }

  run(parentId: string, question: string, input: UcrmDelegation, binding: ParentBinding,
    signal?: AbortSignal, effort?: AgentSession["thinkingLevel"]) {
    const settings = this.config.ucrm;
    if (JSON.stringify(input).length > 32_000) throw new Error("The UCRM task background is too long.");
    return this.tasks.run(parentId, binding, signal, async task => {
      const result: UcrmAnswer = {...task.receipt, status: "failed", answer: ""};
      let session: AgentSession | undefined;
      try {
        await task.enter();
        const model = this.models.getModel("openai-compatible", this.config.model.modelId);
        if (!model) throw new Error("The UCRM agent model is unavailable.");
        const settingsManager = SettingsManager.inMemory({
          compaction: {enabled: false}, retry: {enabled: false}, httpIdleTimeoutMs: settings.timeoutMs,
        });
        const cwd = settings.directory;
        const agentDir = this.config.agentDir;
        const resourceLoader = new DefaultResourceLoader({
          cwd, agentDir, settingsManager, noExtensions: true,
          systemPrompt: `${settings.prompt}\n\n${delegatedResultGuidance(input.detail_level)}`,
          noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        });
        await resourceLoader.reload();
        const tools = ucrmReadTools(settings.database, this.client, task.signal, () => {
          task.signal.throwIfAborted();
          if (result.toolCalls >= settings.maxToolCalls) throw new Error("The UCRM tool call limit was reached.");
          result.toolCalls++;
        }, this.catalogClient);
        ({session} = await createAgentSession({
          cwd, agentDir, modelRuntime: this.models, model, sessionManager: SessionManager.inMemory(cwd), settingsManager,
          resourceLoader, tools: tools.map(tool => tool.name), customTools: tools, thinkingLevel: effort ?? "medium",
        }));
        session.agent.toolExecution = "sequential";
        session.agent.shouldStopAfterTurn = () => task.signal.aborted;
        installToolBudget(session, {
          lastRequest: () => result.usage.requests >= settings.maxModelRequests - 1 || result.toolCalls >= settings.maxToolCalls,
        });
        await runChildModel({session, task, source: "ucrm", dataDir: this.config.dataDir, model: this.config.model, effort,
          maxRequests: settings.maxModelRequests, prompt: JSON.stringify({
            question, delegation: input, localStartup: startupProfile(settings.database, input, question),
          })});
        const message = session.messages.findLast(entry => entry.role === "assistant");
        const answer = message?.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error"
          ? message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim() : "";
        if (!answer) throw new Error("The UCRM agent returned no analysis.");
        result.status = message?.stopReason === "stop" && answer.length <= 10_000 ? "completed" : "partial";
        result.answer = answer.slice(0, 10_000);
      } catch {
        result.status = task.closing() ? "interrupted" : task.signal.aborted ? "cancelled" : "failed";
        result.answer = task.signal.reason?.name === "TimeoutError" ? "UCRM 查询超时。"
          : task.signal.aborted ? "UCRM 查询已停止。" : "UCRM Agent 查询未完成，请检查数据快照或缩小查询范围。";
      } finally {
        session?.dispose();
        result.elapsedMs = task.elapsed();
      }
      return result;
    });
  }

  deleteParent(id: string) { return this.tasks.deleteParent(id); }
  close() { return this.tasks.close(); }
  dispose() { this.tasks.dispose(); }
}
