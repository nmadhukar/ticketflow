/**
 * The CopilotKit runtime, wired to the TicketFlow triage agent.
 *
 * CopilotKit speaks the AG-UI protocol to an agent; @ag-ui/mastra bridges a Mastra
 * agent into that protocol. So the popup in the browser talks to the SAME triage
 * agent the standalone Mastra service exposes, which drives the SAME MCP tools the
 * DeepSeek Harness uses. There is one brain and one tool surface; CopilotKit is
 * only another way to reach them.
 *
 * Everything here is loaded lazily, on the first request, and only while
 * COPILOTKIT_ENABLED is true. Two reasons: building the agent lists the MCP tools
 * over HTTP, and the server is not listening yet while routes are being
 * registered; and a deployment that never enables the copilot never pays for
 * importing these packages.
 */
import type { RequestHandler } from "express";
import { describeError } from "../http/errors";
import { copilotMemoryDeps, saveCopilotTurn } from "./memory";
import { readMastraAgentConfig, type MastraAgentConfig } from "../mastra/config";
import type { CopilotActor } from "../mastra/agents/ticket-agent";
import { ensureProposalCard } from "../assistant/proposalCard";
import type { User } from "@shared/schema";
import type { CopilotKitRuntimeConfig } from "./config";
import { createContentGuardMiddleware } from "./guard";

interface BuiltCopilotKit {
  handler: RequestHandler;
  /** Releases the MCP connection the agent holds. */
  dispose: () => Promise<void>;
}

/** One built runtime per signed-in user (see buildOnce). */
const perUser = new Map<string, Promise<BuiltCopilotKit>>();

/**
 * What the cached agent was built with. An entry is dropped when the model settings change, because
 * the built agent holds the model id it was created with: after switching from a model the key
 * cannot serve (the old openrouter/gpt-5-mini) the cached agent kept failing with
 * "AI API error: API key expired" until the container restarted. Keyed by user id, one value each.
 */
const builtWith = new Map<string, string>();

/** The model + provider a built agent depends on; one string, only used for comparison. */
function modelSignature(): string {
  const parts = [process.env.ASSISTANT_MODEL_PROVIDER, process.env.ASSISTANT_MODEL, process.env.MASTRA_MODEL_ID];
  return parts.map((p) => (p ?? "").trim()).join("|");
}

/**
 * Builds the runtime handler once. Subsequent callers share the first promise, so
 * concurrent first requests start one agent, not several.
 *
 * `actor` is the signed-in user the copilot is speaking for. The agent is built to act as that
 * person (see server/mcp/actAs.ts), so a ticket it creates belongs to the customer rather than
 * to the API key's owner, and every tool call is limited to what that person may do.
 */
function buildOnce(
  config: CopilotKitRuntimeConfig,
  _mastraConfig: MastraAgentConfig,
  /** The full signed-in user: its identity scopes the agent, and its id/role make the proposal. */
  actor: CopilotActor & { user: User },
): Promise<BuiltCopilotKit> {
  // The agent is per-user: sharing one build across users would give every later visitor the
  // first visitor's identity. Cached per user, so a returning user does not rebuild the agent,
  // but rebuilt when the model settings change (modelSignature).
  const signature = modelSignature();
  if (builtWith.get(actor.id) !== signature) {
    perUser.delete(actor.id);
    builtWith.delete(actor.id);
  }
  const cached = perUser.get(actor.id);
  if (cached) return cached;

  const building = (async () => {
    // CopilotKit ships opt-out telemetry: its runtime sends anonymous usage events to a
    // vendor endpoint. This project makes no outbound call it was not asked to make (the e2e
    // no-egress guard enforces it), so telemetry is off unless the operator explicitly turns
    // it on. Set before the runtime is imported, because it reads the switch at load time.
    process.env.COPILOTKIT_TELEMETRY_DISABLED ??= "true";

    // One run at a time per agent: the run's identity is what its MCP calls act for.
    const { createTicketFlowAgentService } = await import("../mastra/index");
    const { getLocalAgents } = await import("@ag-ui/mastra");
    const { CopilotRuntime } = await import("@copilotkit/runtime/v2");
    const { createCopilotExpressHandler } = await import("@copilotkit/runtime/v2/express");

    // The same agent service the standalone Mastra process builds, but scoped to this person:
    // identical model and key, the tools their role may use, and their identity on every call.
    // The copilot builds its agent on the TicketFlow origin itself, so the agent reaches MCP at
    // the LOCAL port. TICKETFLOW_MCP_URL is left for the standalone service (Docker/localhost).
    const port = process.env.PORT?.trim() || "5000";
    const localMcpUrl = `http://127.0.0.1:${port}/api/mcp`;
    const service = await createTicketFlowAgentService(
      { ...process.env, TICKETFLOW_MCP_URL: localMcpUrl },
      actor,
    );
    if (!service) throw new Error("mastra agent service is unavailable");

    // One agent, registered as "default" so the client needs no agentId. The AG-UI worker names
    // the memory resource for every run: it must be THIS user's resource (user:<id>), the same one
    // the sidecar's auth scopes the staff memory to and the postmortem reads by. A shared label
    // (config.resourceId, "ticketflow-copilot") would file every user's runs under one resource.
    const discovered = getLocalAgents({ mastra: service.mastra, resourceId: `user:${actor.id}` });
    const agent = Object.values(discovered)[0];
    if (!agent) throw new Error("mastra agent was not found");

    // @ag-ui/mastra builds the agent against the root @ag-ui/client copy, while
    // @copilotkit/runtime resolves its own nested copy. The two are the same
    // protocol classes but TypeScript treats them as distinct (a private field
    // differs), so the record is cast across the boundary.
    const runtime = new CopilotRuntime({ agents: { default: agent } as never });
    const handler = createCopilotExpressHandler({
      runtime,
      basePath: config.basePath,
      mode: "multi-route",
      // No managed channels here; skipping them avoids opening sockets a route
      // mounted on an existing app does not own.
      activateChannels: false,
    }) as unknown as RequestHandler;

    // The card a customer must never be left without. THIS is the runtime the browser talks to
    // (agent "default" on /api/copilotkit); server/assistant/bridge.ts serves a different, second
    // runtime on a different agent id and is never reached from the popup. Measured without this:
    // "please raise a ticket" produced 12-14 lookups and no proposal, and the turn ended with no
    // reply and no card. The app now proposes it itself, through the same proposals.ts code the tool
    // calls (same validation, guard, audit and 15-minute expiry) - and only after the model's own
    // turn, so a model that did propose always wins.
    //
    // ALSO: this agent runs in the APP process and has no Mastra memory (the sidecar owns the
    // `mastra` schema, the History page and the reopen postmortem). So after each turn the app
    // copies what was said into the sidecar's memory (copilot/memory.ts), under the keys those
    // readers look up - otherwise Ask AI conversations were never saved anywhere.
    const withCard: RequestHandler = (req, res, next) => {
      const runPath = req.method === "POST" && /\/run$/.test(req.originalUrl.split("?")[0]);
      if (runPath) {
        res.once("close", () =>
          void ensureProposalCard({ user: actor.user, agentId: "support-assistant" }, req.body).catch(
            (error: unknown) => console.error(`assistant proposal fallback failed [${error instanceof Error ? error.name : "error"}]`),
          ),
        );
        // Capture this turn's text as it streams, and save it to the sidecar when the response ends.
        attachTurnCapture(req, res, actor.user);
      }
      handler(req, res, next);
    };

    return { handler: withCard, dispose: () => service.disconnect() };
  })().catch((error) => {
    // A failed build must not be cached: a later request (after the operator fixes
    // the key, say) should be able to try again.
    perUser.delete(actor.id);
    throw error;
  });
  perUser.set(actor.id, building);
  builtWith.set(actor.id, signature);
  return building;
}

/** True when path is the base path itself or a child of it. */
function isUnderBasePath(path: string, basePath: string): boolean {
  return path === basePath || path.startsWith(`${basePath}/`);
}

/** The one turn the run is about: its user text (from the request body) and its assistant text. */
export interface CapturedTurn {
  threadId: string | null;
  userText: string;
  assistantText: string;
}

/**
 * The newest user message in the run body: CopilotKit sends the whole conversation in `messages`,
 * so the last one with role "user" is what this turn asked. Pure, so a test can pin it.
 */
export function newestUserTextFromBody(body: unknown): string {
  const messages = (body as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (!m || m.role !== "user") continue;
    const text = textOfContent(m.content);
    if (text) return text;
  }
  return "";
}

/** A message content in any CopilotKit/AG-UI shape: a string, or an array of text parts. */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type?: unknown; text?: string } => !!p && typeof p === "object")
    .filter((p) => typeof p.text === "string" && (p.type === undefined || p.type === "text"))
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Reads one AG-UI SSE line ("data: {...}") into the assistant's reply text it carries. Returns
 * null for any non-text event: a run also streams tool calls and state, which are not the answer.
 * Pure, so the SSE reading is testable without a server.
 */
export function assistantTextFromSseLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  let event: { type?: unknown; delta?: unknown; message?: { content?: unknown } };
  try {
    event = JSON.parse(trimmed.slice(5).trim()) as typeof event;
  } catch {
    return null;
  }
  if (event.type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string") return event.delta;
  // Some bridges send a whole message in one event rather than deltas.
  if (event.type === "TEXT_MESSAGE_CHUNK" && typeof event.delta === "string") return event.delta;
  if (event.type === "TEXT_MESSAGE_CHUNK" && !event.delta && typeof event.message?.content === "string") {
    return event.message.content;
  }
  return null;
}

/**
 * Captures the turn's text from the streamed run response and, when the response ends, copies it
 * into the sidecar memory (copilot/memory.ts) so the History page and the reopen postmortem have
 * something to read. A bookkeeping side-effect: it must never change the response or fail the
 * request, so every hook is wrapped and the save is fire-and-forget.
 */
export function attachTurnCapture(
  req: { body?: unknown },
  res: { write?: unknown; end?: unknown },
  user: User,
  deps: ReturnType<typeof copilotMemoryDeps> | undefined = undefined,
): void {
  const threadId = typeof (req.body as { threadId?: unknown } | undefined)?.threadId === "string"
    ? (req.body as { threadId: string }).threadId
    : null;
  // No thread id means there is no thread to file this under: nothing to capture.
  if (!threadId) return;
  const turn: CapturedTurn = { threadId, userText: newestUserTextFromBody(req.body), assistantText: "" };
  // Lines can be split across chunks: keep the unterminated tail until the next write.
  let pending = "";
  const originalWrite = res.write;
  const originalEnd = res.end;
  if (typeof originalWrite === "function") {
    (res as { write: unknown }).write = function (this: unknown, ...args: unknown[]): boolean {
      try {
        const chunk = args[0];
        // Chunks from the fetch bridge are Uint8Array (not Buffer, not string): decoding only
        // Buffer/string dropped every SSE line, so the assistant reply was never captured and
        // only the user message reached the saved thread ("no saved conversation to analyse").
        const text =
          typeof chunk === "string"
            ? chunk
            : chunk instanceof Uint8Array
              ? Buffer.from(chunk).toString("utf8")
              : "";
        if (text) {
          pending += text;
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            const delta = assistantTextFromSseLine(line);
            if (delta) turn.assistantText += delta;
          }
        }
      } catch {
        /* a parse failure must not break the stream */
      }
      return (originalWrite as (...a: unknown[]) => boolean).apply(this, args);
    } as never;
  }
  if (typeof originalEnd === "function") {
    (res as { end: unknown }).end = function (this: unknown, ...args: unknown[]): unknown {
      try {
        // Flush a final line that arrived without a trailing newline.
        if (pending) {
          const delta = assistantTextFromSseLine(pending);
          if (delta) turn.assistantText += delta;
          pending = "";
        }
        const memoryDeps = deps === undefined ? copilotMemoryDeps() : deps;
        const captured = turn.assistantText.trim();
        if (memoryDeps && (turn.userText || captured)) {
          const toSave: Array<{ role: "user" | "assistant"; text: string }> = [];
          if (turn.userText) toSave.push({ role: "user", text: turn.userText });
          if (captured) toSave.push({ role: "assistant", text: captured });
          void saveCopilotTurn(memoryDeps, user, threadId, toSave).catch(() => undefined);
        }
      } catch {
        /* bookkeeping only */
      }
      return (originalEnd as (...a: unknown[]) => unknown).apply(this, args);
    } as never;
  }
}

/**
 * The single middleware mounted on the app root. It acts only on the copilot base
 * path and returns next() for everything else, so it can sit in the route table
 * without touching any other endpoint. On its own path: a signed-in user, then a
 * cheap enablement probe (no agent build), then the lazy build and delegate. A
 * build failure answers 503 with the error contract, never a stack trace.
 */
export function createCopilotKitMiddleware(
  config: CopilotKitRuntimeConfig,
  env: NodeJS.ProcessEnv = process.env,
): RequestHandler {
  // Content guardrails, code-level and before the model: a run whose newest message is only abuse, a
  // threat, or a pasted password/key/card number is refused here and logged by category
  // (server/copilot/guard.ts). Registered inside this middleware so it only ever sees copilot paths.
  const contentGuard = createContentGuardMiddleware();

  return (req, res, next) => {
    if (!isUnderBasePath(req.path, config.basePath)) return next();

    const user = req.user as { id?: string; role?: string } | undefined;
    if (!req.isAuthenticated() || !user?.id || !user.role) {
      return res.status(401).json({
        error: "unauthorized",
        message: "Sign in to use the copilot.",
      });
    }

    // The agent layer the copilot borrows. Checked on every path, including the
    // probe below, so the client never renders a popup that cannot answer.
    const mastraConfig = readMastraAgentConfig(env);
    if (!mastraConfig) {
      return res.status(503).json({
        error: "copilot_disabled",
        message: "The copilot needs the Mastra agent layer: set MASTRA_AGENT_ENABLED=true.",
      });
    }

    // A cheap probe the client calls to decide whether to render the popup. It must
    // not build the agent, so it answers here. The role lets the popup greet a customer
    // differently from staff, without a second request.
    if (req.method === "GET" && req.path === `${config.basePath}/config`) {
      return res.json({ enabled: true, basePath: config.basePath, role: user.role });
    }

    const actor: CopilotActor & { user: User } = { id: user.id, role: user.role, user: user as User };

    contentGuard(req, res, () => {
      buildOnce(config, mastraConfig, actor).then(
        ({ handler }) => {
          // The agent built for this user records each run's identity itself (see
          // createTicketFlowAgentService and server/mcp/actAs.ts), so the agent's MCP calls act as
          // this person rather than as the API key's owner.
          handler(req, res, next);
        },
        (error) => {
          console.error(`CopilotKit runtime failed to start [${describeError(error)}]`);
          if (!res.headersSent) {
            res.status(503).json({
              error: "copilot_unavailable",
              message: "The copilot runtime could not start. Check the server log.",
            });
          }
        },
      );
    });
  };
}

/** Closes every built agent connection (one per user), on shutdown. */
export async function disposeCopilotKit(): Promise<void> {
  const pending = Array.from(perUser.values());
  perUser.clear();
  await Promise.all(
    pending.map(async (build) => {
      try {
        const { dispose } = await build;
        await dispose();
      } catch {
        // A build that already failed has nothing to close.
      }
    }),
  );
}
