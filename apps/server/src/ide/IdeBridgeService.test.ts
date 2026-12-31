import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";

import * as IdeBridgeService from "./IdeBridgeService.ts";

describe("IdeBridgeService", () => {
  it.effect(
    "sends commands as UTF-8 text frames (not binary Uint8Array) and resolves responses",
    () =>
      Effect.gen(function* () {
        const bridge = yield* IdeBridgeService.IdeBridgeService;
        const inbound = yield* Queue.unbounded<string | Uint8Array>();
        const writtenChunks: Array<string | Uint8Array | Socket.CloseEvent> = [];
        const helloProcessed = yield* Deferred.make<void>();
        const sentCommand = yield* Deferred.make<string>();
        let pullCount = 0;

        const mockSocket = Socket.make({
          reader: Effect.succeed({
            pull: Effect.gen(function* () {
              pullCount += 1;
              if (pullCount === 2) {
                // Reaching the second pull guarantees the first message ("hello") was processed.
                yield* Deferred.succeed(helloProcessed, undefined);
              }
              const chunk = yield* Queue.take(inbound);
              return [chunk] as const;
            }),
            upgrade: () => Effect.void,
          }),
          writer: Effect.succeed({
            write: (chunk) =>
              Effect.gen(function* () {
                writtenChunks.push(chunk);
                if (typeof chunk === "string") {
                  yield* Deferred.succeed(sentCommand, chunk);
                }
              }),
            writeAll: (chunks) =>
              Effect.sync(() => {
                for (const chunk of chunks) {
                  writtenChunks.push(chunk);
                }
              }),
          }),
        });

        const attachFiber = yield* Effect.forkChild(bridge.attachSocket(mockSocket));
        yield* Queue.offer(inbound, JSON.stringify({ type: "hello", workspacePath: "/repo/demo" }));
        yield* Deferred.await(helloProcessed);

        const cmdFiber = yield* Effect.forkChild(
          bridge.sendCommand({
            workspacePath: "/repo/demo",
            command: "ide.openFile",
            params: { path: "src/index.ts", line: 10, endLine: 14 },
          }),
        );

        const outboundText = yield* Deferred.await(sentCommand);
        assert.strictEqual(writtenChunks.length, 1);
        assert.strictEqual(typeof writtenChunks[0], "string");

        const parsed = JSON.parse(outboundText) as {
          type: string;
          requestId: string;
          command: string;
          params: Record<string, unknown>;
        };
        assert.strictEqual(parsed.type, "command");
        assert.strictEqual(parsed.command, "ide.openFile");
        assert.deepStrictEqual(parsed.params, { path: "src/index.ts", line: 10, endLine: 14 });

        yield* Queue.offer(
          inbound,
          JSON.stringify({
            type: "response",
            requestId: parsed.requestId,
            ok: true,
            result: { opened: "/repo/demo/src/index.ts" },
          }),
        );

        const result = yield* Fiber.join(cmdFiber);
        assert.deepStrictEqual(result, { opened: "/repo/demo/src/index.ts" });

        yield* Fiber.interrupt(attachFiber);
      }).pipe(Effect.provide(IdeBridgeService.layer)),
  );

  it.effect(
    "routes commands to the most recently active connection when duplicate workspace sockets exist",
    () =>
      Effect.gen(function* () {
        const bridge = yield* IdeBridgeService.IdeBridgeService;
        const makeMockConn = Effect.gen(function* () {
          const inbound = yield* Queue.unbounded<string | Uint8Array>();
          const written: Array<string> = [];
          const helloProcessed = yield* Deferred.make<void>();
          const sentCommand = yield* Deferred.make<string>();
          let pullCount = 0;

          const socket = Socket.make({
            reader: Effect.succeed({
              pull: Effect.gen(function* () {
                pullCount += 1;
                if (pullCount === 2) {
                  yield* Deferred.succeed(helloProcessed, undefined);
                }
                const chunk = yield* Queue.take(inbound);
                return [chunk] as const;
              }),
              upgrade: () => Effect.void,
            }),
            writer: Effect.succeed({
              write: (chunk) =>
                Effect.gen(function* () {
                  if (typeof chunk === "string") {
                    written.push(chunk);
                    yield* Deferred.succeed(sentCommand, chunk);
                  }
                }),
              writeAll: () => Effect.void,
            }),
          });

          const fiber = yield* Effect.forkChild(bridge.attachSocket(socket));
          yield* Queue.offer(
            inbound,
            JSON.stringify({ type: "hello", workspacePath: "/repo/dup" }),
          );
          yield* Deferred.await(helloProcessed);
          return { inbound, written, sentCommand, fiber };
        });

        const stale = yield* makeMockConn;
        const fresh = yield* makeMockConn;

        const cmdFiber = yield* Effect.forkChild(
          bridge.sendCommand({
            workspacePath: "/repo/dup",
            command: "ide.openFile",
            params: { path: "src/app.ts", line: 1 },
          }),
        );

        const outboundText = yield* Deferred.await(fresh.sentCommand);
        assert.strictEqual(stale.written.length, 0);
        assert.strictEqual(fresh.written.length, 1);

        const parsed = JSON.parse(outboundText) as { requestId: string };
        yield* Queue.offer(
          fresh.inbound,
          JSON.stringify({
            type: "response",
            requestId: parsed.requestId,
            ok: true,
            result: { opened: "/repo/dup/src/app.ts" },
          }),
        );

        const result = yield* Fiber.join(cmdFiber);
        assert.deepStrictEqual(result, { opened: "/repo/dup/src/app.ts" });

        yield* Fiber.interrupt(stale.fiber);
        yield* Fiber.interrupt(fresh.fiber);
      }).pipe(Effect.provide(IdeBridgeService.layer)),
  );
});
