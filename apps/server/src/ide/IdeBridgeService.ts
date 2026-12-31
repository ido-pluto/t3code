import {
  IdeBridgeCommandName,
  IdeEditorContextSchema,
  type IdeEditorContext,
} from "@t3tools/contracts/embeddedIde";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";

export class IdeBridgeError extends Schema.TaggedError<IdeBridgeError>()("IdeBridgeError", {
  code: Schema.Literals(["not_connected", "timeout", "command_failed"]),
  message: Schema.String,
}) {}

const BridgeHelloMessage = Schema.Struct({
  type: Schema.Literal("hello"),
  workspacePath: Schema.String,
});

const BridgeContextMessage = Schema.Struct({
  type: Schema.Literal("context"),
  context: IdeEditorContextSchema,
});

const BridgeResponseMessage = Schema.Struct({
  type: Schema.Literal("response"),
  requestId: Schema.String,
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});

const BridgeInboundMessage = Schema.Union([
  BridgeHelloMessage,
  BridgeContextMessage,
  BridgeResponseMessage,
]);

const BridgeOutboundCommand = Schema.Struct({
  type: Schema.Literal("command"),
  requestId: Schema.String,
  command: IdeBridgeCommandName,
  params: Schema.Record(Schema.String, Schema.Unknown),
});

const decodeInboundJson = Schema.decodeUnknownOption(Schema.fromJsonString(BridgeInboundMessage));
const encodeOutboundJson = Schema.encodeSync(Schema.fromJsonString(BridgeOutboundCommand));

const COMMAND_TIMEOUT = "15 seconds";

interface BridgeConnection {
  readonly id: string;
  workspacePath: string;
  lastActivitySeq: number;
  readonly sendText: (payload: string) => Effect.Effect<void, Socket.SocketError>;
}

const normalizeWorkspaceKey = (workspacePath: string): string =>
  workspacePath.replace(/\/+$/u, "") || "/";

const generateBridgeSecret = (): string => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

export class IdeBridgeService extends Context.Service<
  IdeBridgeService,
  {
    readonly bridgeToken: string;
    readonly attachSocket: (socket: Socket.Socket) => Effect.Effect<void>;
    readonly getContext: (workspacePath?: string) => Effect.Effect<{
      readonly connected: boolean;
      readonly context: IdeEditorContext | null;
    }>;
    readonly sendCommand: (input: {
      readonly workspacePath?: string | undefined;
      readonly command: IdeBridgeCommandName;
      readonly params: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<unknown, IdeBridgeError>;
    readonly listConnectedWorkspaces: () => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/ide/IdeBridgeService") {}

const make = Effect.sync(() => {
  const bridgeToken = generateBridgeSecret();
  const connections = new Map<string, BridgeConnection>();
  const contextByWorkspace = new Map<
    string,
    { readonly connId: string; readonly context: IdeEditorContext }
  >();
  const pending = new Map<
    string,
    {
      readonly connId: string;
      readonly deferred: Deferred.Deferred<unknown, IdeBridgeError>;
    }
  >();
  let seq = 0;
  let activitySeq = 0;

  const findConnection = (workspacePath?: string): BridgeConnection | null => {
    if (connections.size === 0) return null;
    if (workspacePath && workspacePath.trim().length > 0) {
      const target = normalizeWorkspaceKey(workspacePath.trim());
      // Prefer the most recently active matching connection so reloaded/new browser tabs
      // take precedence over orphaned VS Code extensionHost processes still in reconnection grace.
      let best: BridgeConnection | null = null;
      for (const conn of connections.values()) {
        if (conn.workspacePath && normalizeWorkspaceKey(conn.workspacePath) === target) {
          if (best === null || conn.lastActivitySeq >= best.lastActivitySeq) {
            best = conn;
          }
        }
      }
      // Strict match: never fall back to an unrelated repository window.
      return best;
    }
    if (connections.size === 1) {
      return [...connections.values()][0] ?? null;
    }
    return null;
  };

  const attachSocket: IdeBridgeService["Service"]["attachSocket"] = (socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const connId = `ide-conn-${++seq}`;
        const writer = yield* socket.writer;
        const reader = yield* socket.reader;
        const decoder = new TextDecoder();

        const conn: BridgeConnection = {
          id: connId,
          workspacePath: "",
          lastActivitySeq: ++activitySeq,
          sendText: (payload) => writer.write(payload),
        };
        connections.set(connId, conn);

        return yield* Effect.gen(function* () {
          while (true) {
            const batch = yield* reader.pull;
            for (const chunk of batch) {
              const text =
                typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: false });
              const parsed = decodeInboundJson(text);
              if (Option.isNone(parsed)) continue;
              const msg = parsed.value;
              conn.lastActivitySeq = ++activitySeq;
              if (msg.type === "hello") {
                conn.workspacePath = msg.workspacePath;
              } else if (msg.type === "context") {
                conn.workspacePath = msg.context.workspacePath;
                contextByWorkspace.set(normalizeWorkspaceKey(msg.context.workspacePath), {
                  connId,
                  context: msg.context,
                });
              } else if (msg.type === "response") {
                const waiter = pending.get(msg.requestId);
                if (waiter) {
                  pending.delete(msg.requestId);
                  if (msg.ok) {
                    yield* Deferred.succeed(waiter.deferred, msg.result ?? null);
                  } else {
                    yield* Deferred.fail(
                      waiter.deferred,
                      new IdeBridgeError({
                        code: "command_failed",
                        message: msg.error ?? "Embedded IDE command failed.",
                      }),
                    );
                  }
                }
              }
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              connections.delete(connId);
              for (const [wsKey, entry] of contextByWorkspace) {
                if (entry.connId === connId) {
                  contextByWorkspace.delete(wsKey);
                }
              }
              const orphaned: Array<Deferred.Deferred<unknown, IdeBridgeError>> = [];
              for (const [reqId, entry] of pending) {
                if (entry.connId === connId) {
                  pending.delete(reqId);
                  orphaned.push(entry.deferred);
                }
              }
              for (const waiter of orphaned) {
                yield* Deferred.fail(
                  waiter,
                  new IdeBridgeError({
                    code: "not_connected",
                    message: "Embedded VS Code window disconnected before completing the command.",
                  }),
                ).pipe(Effect.ignore);
              }
            }),
          ),
        );
      }),
    ).pipe(Effect.ignoreCause);

  const getContext: IdeBridgeService["Service"]["getContext"] = (workspacePath) =>
    Effect.sync(() => {
      const conn = findConnection(workspacePath);
      if (workspacePath && workspacePath.trim().length > 0) {
        const key = normalizeWorkspaceKey(workspacePath.trim());
        const exact = contextByWorkspace.get(key) ?? null;
        return {
          connected: conn !== null,
          context: conn !== null && exact !== null ? exact.context : null,
        };
      }
      const latest = [...contextByWorkspace.values()].at(-1)?.context ?? null;
      return { connected: conn !== null, context: conn !== null ? latest : null };
    });

  const sendCommand: IdeBridgeService["Service"]["sendCommand"] = Effect.fn(
    "IdeBridgeService.sendCommand",
  )(function* ({ workspacePath, command, params }) {
    const conn = findConnection(workspacePath);
    if (conn === null) {
      const activeList = [...connections.values()]
        .map((c) => c.workspacePath)
        .filter((ws) => ws.length > 0);
      return yield* new IdeBridgeError({
        code: "not_connected",
        message:
          activeList.length > 0
            ? `No embedded VS Code window matches workspacePath "${workspacePath ?? ""}". Connected workspaces: ${activeList.join(", ")}. Pass workspacePath explicitly.`
            : "No embedded VS Code window is connected. Open the Embedded VS Code pane in T3 Code first.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const requestId = `req-${now}-${++seq}`;
    const deferred = yield* Deferred.make<unknown, IdeBridgeError>();
    pending.set(requestId, { connId: conn.id, deferred });

    const payload = encodeOutboundJson({
      type: "command",
      requestId,
      command,
      params: { ...params },
    });

    yield* conn.sendText(payload).pipe(
      Effect.mapError((cause) => {
        pending.delete(requestId);
        return new IdeBridgeError({
          code: "command_failed",
          message: `Failed to send ${command} to embedded VS Code: ${String(cause)}`,
        });
      }),
    );

    const resultOption = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(COMMAND_TIMEOUT),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          pending.delete(requestId);
        }),
      ),
    );
    if (Option.isNone(resultOption)) {
      pending.delete(requestId);
      return yield* new IdeBridgeError({
        code: "timeout",
        message: `Embedded VS Code did not respond to ${command} within ${COMMAND_TIMEOUT}.`,
      });
    }
    return resultOption.value;
  });

  const listConnectedWorkspaces: IdeBridgeService["Service"]["listConnectedWorkspaces"] = () =>
    Effect.sync(() =>
      [...connections.values()].map((conn) => conn.workspacePath).filter((ws) => ws.length > 0),
    );

  return IdeBridgeService.of({
    bridgeToken,
    attachSocket,
    getContext,
    sendCommand,
    listConnectedWorkspaces,
  });
});

export const layer = Layer.effect(IdeBridgeService, make);
