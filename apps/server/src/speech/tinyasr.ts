import * as NodeZlib from "node:zlib";
import type { SpeechStreamText } from "@t3tools/contracts/speech";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const TINYASR_WASM_URL =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/tinyasr-relaxed.wasm";
const TINYASR_WASM_FALLBACK_URL =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/tinyasr.wasm";
const TINYASR_HF_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models";

const SILERO_VAD_FILE = "silero_vad.onnx.gz";
const TINYLID_FILE = "tinylid.bin.gz";
const WASM_FILE = "tinyasr-relaxed.wasm";

export interface TinyAsrTarget {
  readonly file: string;
  readonly lang: string;
}

const LANGUAGE_TO_TARGET: Readonly<Record<string, TinyAsrTarget>> = {
  en: { file: "en-ru-uk.tzf.gz", lang: "en" },
  ru: { file: "en-ru-uk.tzf.gz", lang: "ru" },
  uk: { file: "en-ru-uk.tzf.gz", lang: "uk" },
  es: { file: "en-es-it-pt.tzf.gz", lang: "es" },
  it: { file: "en-es-it-pt.tzf.gz", lang: "it" },
  pt: { file: "en-es-it-pt.tzf.gz", lang: "pt" },
  fr: { file: "fr-de.tzf.gz", lang: "fr" },
  de: { file: "fr-de.tzf.gz", lang: "de" },
  he: { file: "he.tzf.gz", lang: "he" },
  iw: { file: "he.tzf.gz", lang: "he" },
  ar: { file: "ar.tzf.gz", lang: "ar" },
  fa: { file: "fa.tzf.gz", lang: "fa" },
  id: { file: "id-ms.tzf.gz", lang: "id" },
  ms: { file: "id-ms.tzf.gz", lang: "ms" },
  tr: { file: "tr-az.tzf.gz", lang: "tr" },
  az: { file: "tr-az.tzf.gz", lang: "az" },
  hi: { file: "hi-mr-ur.tzf.gz", lang: "hi" },
  mr: { file: "hi-mr-ur.tzf.gz", lang: "mr" },
  ur: { file: "hi-mr-ur.tzf.gz", lang: "ur" },
  pl: { file: "pl-cs-sk.tzf.gz", lang: "pl" },
  cs: { file: "pl-cs-sk.tzf.gz", lang: "cs" },
  sk: { file: "pl-cs-sk.tzf.gz", lang: "sk" },
  bg: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "bg" },
  sr: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "sr" },
  hr: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "hr" },
  bs: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "bs" },
  sl: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "sl" },
  mk: { file: "bg-sr-hr-bs-sl-mk.tzf.gz", lang: "mk" },
  ko: { file: "ko.tzf.gz", lang: "ko" },
  vi: { file: "vi.tzf.gz", lang: "vi" },
  nl: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "nl" },
  sv: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "sv" },
  no: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "no-Bokmål" },
  nb: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "no-Bokmål" },
  nn: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "no-Nynorsk" },
  da: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "da" },
  is: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "is" },
  af: { file: "nl-sv-no-da-is-af.tzf.gz", lang: "af" },
  ja: { file: "ja.tzf.gz", lang: "ja" },
  th: { file: "th-lo.tzf.gz", lang: "th" },
  lo: { file: "th-lo.tzf.gz", lang: "lo" },
  kk: { file: "kk-ky.tzf.gz", lang: "kk" },
  ky: { file: "kk-ky.tzf.gz", lang: "ky" },
  my: { file: "my.tzf.gz", lang: "my" },
  gu: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "gu" },
  bn: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "bn" },
  pa: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "pa" },
  si: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "si" },
  or: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "or" },
  as: { file: "gu-bn-pa-si-or-as.tzf.gz", lang: "as" },
  ta: { file: "ta-te-kn-ml.tzf.gz", lang: "ta" },
  te: { file: "ta-te-kn-ml.tzf.gz", lang: "te" },
  kn: { file: "ta-te-kn-ml.tzf.gz", lang: "kn" },
  ml: { file: "ta-te-kn-ml.tzf.gz", lang: "ml" },
  hu: { file: "hu-fi-et.tzf.gz", lang: "hu" },
  fi: { file: "hu-fi-et.tzf.gz", lang: "fi" },
  et: { file: "hu-fi-et.tzf.gz", lang: "et" },
  ro: { file: "ro-sq.tzf.gz", lang: "ro" },
  sq: { file: "ro-sq.tzf.gz", lang: "sq" },
  el: { file: "el.tzf.gz", lang: "el" },
  ka: { file: "ka-hy.tzf.gz", lang: "ka" },
  hy: { file: "ka-hy.tzf.gz", lang: "hy" },
  yue: { file: "yue.tzf.gz", lang: "yue" },
  lt: { file: "lt-lv.tzf.gz", lang: "lt" },
  lv: { file: "lt-lv.tzf.gz", lang: "lv" },
  am: { file: "am.tzf.gz", lang: "am" },
  be: { file: "be.tzf.gz", lang: "be" },
  mn: { file: "mn.tzf.gz", lang: "mn" },
  tg: { file: "tg.tzf.gz", lang: "tg" },
  tk: { file: "tk.tzf.gz", lang: "tk" },
  uz: { file: "uz.tzf.gz", lang: "uz-Latn" },
  km: { file: "en-km.tzf.gz", lang: "km" },
  tt: { file: "tt-ba.tzf.gz", lang: "tt" },
  ba: { file: "tt-ba.tzf.gz", lang: "ba" },
  ku: { file: "ku.tzf.gz", lang: "ku" },
};

export function resolveTinyAsrTarget(language: string | undefined): TinyAsrTarget | null {
  if (!language || language === "auto") return null;
  const normalized = language.trim().toLowerCase();
  const base = normalized.split(/[-_]/, 1)[0] ?? "";
  if (base === "zh") {
    const traditional =
      normalized.includes("hant") || normalized.includes("tw") || normalized.includes("hk");
    return { file: "zh.tzf.gz", lang: traditional ? "zh-Hant" : "zh-Hans" };
  }
  return LANGUAGE_TO_TARGET[base] ?? null;
}

const TinyAsrWordSchema = Schema.Struct({
  text: Schema.String,
  start: Schema.optionalKey(Schema.Number),
  end: Schema.optionalKey(Schema.Number),
});

const TinyAsrEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("commit"),
    words: Schema.Array(TinyAsrWordSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("replace"),
    words: Schema.Array(TinyAsrWordSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("partial"),
    open: Schema.Array(TinyAsrWordSchema),
    tail: Schema.optionalKey(Schema.Array(TinyAsrWordSchema)),
  }),
  Schema.Struct({
    type: Schema.String,
  }),
]);

export type TinyAsrEvent = typeof TinyAsrEventSchema.Type;
const decodeTinyAsrEvents = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(TinyAsrEventSchema)),
);

function joinWords(words: ReadonlyArray<string>): string {
  let out = "";
  for (const raw of words) {
    const token = raw.trim();
    if (!token) continue;
    if (out.length === 0) {
      out = token;
    } else if (/^[,.;:!?)\]]/u.test(token)) {
      out += token;
    } else {
      out += ` ${token}`;
    }
  }
  return out;
}

function normalizeWordKey(word: string): string {
  return word
    .trim()
    .toLowerCase()
    .replace(/^[\p{P}]+|[\p{P}]+$/gu, "");
}

/** Appends `incoming` onto `base`, skipping any overlapping suffix/prefix seam (up to 8 words). */
function appendWithoutOverlap(base: string[], incoming: ReadonlyArray<string>): void {
  if (incoming.length === 0) return;
  const maxOverlap = Math.min(base.length, incoming.length, 8);
  let overlap = 0;
  for (let len = maxOverlap; len >= 1; len -= 1) {
    let matches = true;
    for (let i = 0; i < len; i += 1) {
      if (normalizeWordKey(base[base.length - len + i]!) !== normalizeWordKey(incoming[i]!)) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = len;
      break;
    }
  }
  for (let i = overlap; i < incoming.length; i += 1) {
    base.push(incoming[i]!);
  }
}

/** Finds any unshown tail of `finalWords` after the already-displayed `lockedWords` without duplicating the seam. */
function tailAfterLocked(
  lockedWords: ReadonlyArray<string>,
  finalWords: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (lockedWords.length === 0) return finalWords;
  if (finalWords.length === 0) return [];
  // Prefer matching the last 1-3 words of `lockedWords` inside `finalWords` to survive word splits/merges.
  const maxAnchor = Math.min(3, lockedWords.length, finalWords.length);
  for (let anchorLen = maxAnchor; anchorLen >= 1; anchorLen -= 1) {
    for (let pos = finalWords.length - anchorLen; pos >= 0; pos -= 1) {
      let matches = true;
      for (let i = 0; i < anchorLen; i += 1) {
        if (
          normalizeWordKey(finalWords[pos + i]!) !==
          normalizeWordKey(lockedWords[lockedWords.length - anchorLen + i]!)
        ) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return finalWords.slice(pos + anchorLen);
      }
    }
  }
  return finalWords.length > lockedWords.length ? finalWords.slice(lockedWords.length) : [];
}

const TRAILING_WORD_SETTLE_SEC = 0.45;

/**
 * Locks each spoken word into editable `committed` text as soon as a newer word follows, it agrees
 * across two ticks, or 450ms of audio passes without it changing. Shows the single in-progress
 * trailing word in `tentative` immediately so the last word of a sentence is never hidden live.
 */
export function createMonotonicTinyAsrStabilizer() {
  const committedWords: string[] = [];
  let lockedOpenWords: string[] = [];
  let pendingTrailingWord: string | null = null;
  let pendingSinceSec = 0;
  let lastEmittedCommitted = "";
  let lastEmittedTentative = "";

  return {
    apply(events: ReadonlyArray<TinyAsrEvent>, audioDurationSec: number): SpeechStreamText | null {
      for (const event of events) {
        if (event.type === "commit" && "words" in event) {
          const finalWords = event.words.map((word) => word.text.trim()).filter(Boolean);
          if (lockedOpenWords.length > 0) {
            appendWithoutOverlap(committedWords, lockedOpenWords);
            appendWithoutOverlap(committedWords, tailAfterLocked(lockedOpenWords, finalWords));
          } else {
            appendWithoutOverlap(committedWords, finalWords);
          }
          lockedOpenWords = [];
          pendingTrailingWord = null;
        } else if (event.type === "replace" && "words" in event) {
          const next = event.words.map((w) => w.text.trim()).filter(Boolean);
          if (lockedOpenWords.length > 0) {
            appendWithoutOverlap(committedWords, lockedOpenWords);
          }
          appendWithoutOverlap(committedWords, tailAfterLocked(committedWords, next));
          lockedOpenWords = [];
          pendingTrailingWord = null;
        } else if (event.type === "partial" && "open" in event) {
          const currentWords = event.open.map((word) => word.text.trim()).filter(Boolean);
          if (currentWords.length === 0) continue;

          let unseen: ReadonlyArray<string>;
          if (lockedOpenWords.length > 0) {
            unseen = tailAfterLocked(lockedOpenWords, currentWords);
          } else if (
            committedWords.length > 0 &&
            normalizeWordKey(committedWords[committedWords.length - 1]!) ===
              normalizeWordKey(currentWords[0]!)
          ) {
            unseen = currentWords.slice(1);
          } else {
            unseen = currentWords;
          }

          if (unseen.length === 0) {
            if (
              pendingTrailingWord !== null &&
              audioDurationSec - pendingSinceSec >= TRAILING_WORD_SETTLE_SEC
            ) {
              lockedOpenWords.push(pendingTrailingWord);
              pendingTrailingWord = null;
            }
            continue;
          }

          // Every word followed by another word in the same tick is immediately stable and locked.
          for (let i = 0; i < unseen.length - 1; i += 1) {
            lockedOpenWords.push(unseen[i]!);
          }
          const lastWord = unseen[unseen.length - 1]!;
          if (
            pendingTrailingWord !== null &&
            normalizeWordKey(lastWord) === normalizeWordKey(pendingTrailingWord)
          ) {
            lockedOpenWords.push(lastWord);
            pendingTrailingWord = null;
          } else {
            pendingTrailingWord = lastWord;
            pendingSinceSec = audioDurationSec;
          }
        }
      }

      // If no events arrived for 450ms (user paused at the end of a sentence), promote the
      // trailing word into editable `committed` text so the user can edit or delete it too.
      if (
        events.length === 0 &&
        pendingTrailingWord !== null &&
        audioDurationSec - pendingSinceSec >= TRAILING_WORD_SETTLE_SEC
      ) {
        lockedOpenWords.push(pendingTrailingWord);
        pendingTrailingWord = null;
      }

      const committed = joinWords([...committedWords, ...lockedOpenWords]);
      const tentative =
        pendingTrailingWord !== null
          ? committed.length > 0
            ? ` ${pendingTrailingWord}`
            : pendingTrailingWord
          : "";
      if (committed === lastEmittedCommitted && tentative === lastEmittedTentative) {
        return null;
      }
      lastEmittedCommitted = committed;
      lastEmittedTentative = tentative;
      return { committed, tentative };
    },
  };
}

interface WasmMemory {
  readonly buffer: ArrayBuffer;
}

interface WasmGlobal {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    module: object,
    imports: Record<string, Record<string, unknown>>,
  ) => { readonly exports: unknown };
}

interface TinyAsrWasmExports {
  readonly memory: WasmMemory;
  readonly tinyasr_alloc: (size: number) => number;
  readonly tinyasr_dealloc: (ptr: number, size: number) => void;
  readonly tinyasr_clock: () => number;
  readonly tinyasr_load: (
    modelPtr: number,
    modelLen: number,
    vadPtr: number,
    vadLen: number,
    errPtr: number,
    errLen: number,
  ) => number;
  readonly tinyasr_session_new: (
    model: number,
    langPtr: number,
    clock: number,
    beam: number,
    flags: number,
    errPtr: number,
    errLen: number,
  ) => number;
  readonly tinyasr_session_push: (session: number, pcmPtr: number, count: number) => number;
  readonly tinyasr_session_free: (session: number) => void;
  readonly tinylid_alloc: (size: number) => number;
  readonly tinylid_dealloc: (ptr: number, size: number) => void;
  readonly tinylid_load: (modelPtr: number, len: number) => number;
  readonly tinylid_set_vad: (handle: number, vadPtr: number, vadLen: number) => number;
  readonly tinylid_speech: (
    handle: number,
    audioPtr: number,
    count: number,
    outPtr: number,
  ) => bigint;
  readonly tinylid_detect: (
    handle: number,
    audioPtr: number,
    count: number,
    candidatesPtr: number,
    langOutPtr: number,
    langOutLen: number,
    probOutPtr: number,
  ) => number;
  readonly tinylid_num_languages: (handle: number) => number;
  readonly tinylid_language: (handle: number, index: number) => number;
  readonly tinylid_predict: (
    handle: number,
    audioPtr: number,
    count: number,
    sampleRate: number,
    exact: number,
    probsOut: number,
  ) => number;
}

export interface TinyAsrPreviewSession {
  readonly push: (pcm: Float32Array) => SpeechStreamText | null;
  readonly detectedLanguage: () => string | null;
  readonly dispose: () => void;
}

export interface TinyAsrLanguageDetector {
  readonly push: (pcm: Float32Array) => string | null;
  readonly detectedLanguage: () => string | null;
  readonly dispose: () => void;
}

export class TinyAsrPreviewService extends Context.Service<
  TinyAsrPreviewService,
  {
    /** Ensures WASM + model pack are downloading in the background (non-blocking). */
    readonly prewarm: (
      language: string | undefined,
      hintLanguage?: string | undefined,
    ) => Effect.Effect<void>;
    /** Opens a live streaming preview session if assets are ready; otherwise starts background download and returns null. */
    readonly openSession: (
      language: string | undefined,
      hintLanguage?: string | undefined,
    ) => Effect.Effect<TinyAsrPreviewSession | null>;
    /** Opens a lightweight TinyLID-only detector (no ASR pack loaded) for GPU models running their own LocalAgreement-2 streaming. */
    readonly openLanguageDetector: (
      hintLanguage?: string | undefined,
    ) => Effect.Effect<TinyAsrLanguageDetector | null>;
    /** Frees loaded WASM instances when the speech runtime goes idle. */
    readonly release: Effect.Effect<void>;
  }
>()("t3/speech/tinyasr/TinyAsrPreviewService") {}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const readCString = (memory: WasmMemory, ptr: number): string => {
  if (!ptr) return "";
  const bytes = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < bytes.length && bytes[end] !== 0) end += 1;
  return utf8Decoder.decode(bytes.subarray(ptr, end));
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const cacheDir = path.join(config.stateDir, "speech", "tinyasr");

  const inFlightDownloads = new Map<string, Deferred.Deferred<boolean>>();
  let wasmExports: TinyAsrWasmExports | null = null;
  let vadBytes: Uint8Array | null = null;
  const loadedModels = new Map<string, number>();
  let lidHandle: number | null = null;
  let lastAutoTarget: TinyAsrTarget | null = null;

  const filePath = (name: string) => path.join(cacheDir, name);

  const fileExists = (name: string) =>
    fs.stat(filePath(name)).pipe(
      Effect.map((info) => info.type === "File" && Number(info.size) > 0),
      Effect.orElseSucceed(() => false),
    );

  const downloadAsset = Effect.fn("TinyAsrPreviewService.downloadAsset")(function* (
    name: string,
    urls: ReadonlyArray<string>,
  ) {
    if (yield* fileExists(name)) return true;
    const existing = inFlightDownloads.get(name);
    if (existing) {
      return yield* Deferred.await(existing);
    }
    const target = filePath(name);
    const partial = `${target}.part`;
    const deferred = Deferred.makeUnsafe<boolean>();
    inFlightDownloads.set(name, deferred);
    const run = Effect.gen(function* () {
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      for (const url of urls) {
        const ok = yield* http.execute(HttpClientRequest.get(url)).pipe(
          Effect.flatMap((response) => {
            if (response.status !== 200) return Effect.succeed(false);
            return response.stream.pipe(
              Stream.run(fs.sink(partial, { flag: "w", mode: 0o600 })),
              Effect.andThen(fs.rename(partial, target)),
              Effect.as(true),
            );
          }),
          Effect.timeoutOrElse({
            duration: "60 seconds",
            orElse: () => Effect.succeed(false),
          }),
          Effect.orElseSucceed(() => false),
        );
        if (ok) return true;
        yield* fs.remove(partial, { force: true }).pipe(Effect.ignore);
      }
      return false;
    }).pipe(
      Effect.orElseSucceed(() => false),
      Effect.tap((result) =>
        Effect.sync(() => {
          inFlightDownloads.delete(name);
        }).pipe(Effect.andThen(Deferred.succeed(deferred, result))),
      ),
    );
    yield* Effect.forkIn(run, scope);
    return yield* Deferred.await(deferred);
  });

  const startBackgroundDownloads = Effect.fn("TinyAsrPreviewService.startBackgroundDownloads")((
    language: string | undefined,
    hintLanguage?: string | undefined,
  ) => {
    const explicitTarget = resolveTinyAsrTarget(language);
    const hintTarget = resolveTinyAsrTarget(hintLanguage);
    const packFiles = new Set<string>();
    if (explicitTarget) {
      packFiles.add(explicitTarget.file);
    } else {
      if (hintTarget) packFiles.add(hintTarget.file);
      if (lastAutoTarget) packFiles.add(lastAutoTarget.file);
      // Always ensure English pack is cached in auto mode so auto-detect never deadlocks with 0 packs.
      packFiles.add("en-ru-uk.tzf.gz");
    }
    const tasks: Array<Effect.Effect<boolean>> = [
      downloadAsset(WASM_FILE, [TINYASR_WASM_URL, TINYASR_WASM_FALLBACK_URL]),
      downloadAsset(SILERO_VAD_FILE, [`${TINYASR_HF_BASE}/${SILERO_VAD_FILE}`]),
    ];
    if (!language || language === "auto") {
      tasks.push(downloadAsset(TINYLID_FILE, [`${TINYASR_HF_BASE}/${TINYLID_FILE}`]));
    }
    for (const packFile of packFiles) {
      tasks.push(downloadAsset(packFile, [`${TINYASR_HF_BASE}/${packFile}`]));
    }
    return Effect.forEach(tasks, (task) => task.pipe(Effect.ignore), {
      concurrency: 3,
      discard: true,
    }).pipe(Effect.forkIn(scope), Effect.asVoid);
  });

  const ensureWasmLoaded = Effect.fn("TinyAsrPreviewService.ensureWasmLoaded")(function* () {
    if (wasmExports && vadBytes) return true;
    const [hasWasm, hasVad] = yield* Effect.all(
      [fileExists(WASM_FILE), fileExists(SILERO_VAD_FILE)],
      { concurrency: 2 },
    );
    if (!hasWasm || !hasVad) return false;
    const files = yield* Effect.all(
      [fs.readFile(filePath(WASM_FILE)), fs.readFile(filePath(SILERO_VAD_FILE))],
      { concurrency: 2 },
    ).pipe(Effect.orElseSucceed(() => null));
    if (!files) return false;
    const [wasmRaw, vadGz] = files;
    const loaded = yield* Effect.try({
      try: () => {
        const wasmRuntime = (globalThis as unknown as { WebAssembly?: WasmGlobal }).WebAssembly;
        if (!wasmRuntime) return false;
        const mod = new wasmRuntime.Module(wasmRaw);
        const inst = new wasmRuntime.Instance(mod, {
          env: { now: () => performance.now() / 1000 },
        });
        wasmExports = inst.exports as TinyAsrWasmExports;
        vadBytes = new Uint8Array(NodeZlib.gunzipSync(vadGz));
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (!loaded) {
      yield* Effect.all(
        [
          fs.remove(filePath(WASM_FILE)).pipe(Effect.ignore),
          fs.remove(filePath(SILERO_VAD_FILE)).pipe(Effect.ignore),
        ],
        { concurrency: 2 },
      );
    }
    return loaded;
  });

  const ensureLidLoaded = Effect.fn("TinyAsrPreviewService.ensureLidLoaded")(function* () {
    if (lidHandle !== null) return true;
    if (!wasmExports || !vadBytes) return false;
    if (!(yield* fileExists(TINYLID_FILE))) return false;
    const rawGz = yield* fs.readFile(filePath(TINYLID_FILE)).pipe(Effect.orElseSucceed(() => null));
    if (!rawGz) return false;
    const x = wasmExports;
    const vad = vadBytes;
    const loaded = yield* Effect.try({
      try: () => {
        const bytes = new Uint8Array(NodeZlib.gunzipSync(rawGz));
        const ptr = x.tinylid_alloc(bytes.byteLength);
        if (!ptr) return false;
        let handle = 0;
        try {
          new Uint8Array(x.memory.buffer).set(bytes, ptr);
          handle = x.tinylid_load(ptr, bytes.byteLength);
        } finally {
          x.tinylid_dealloc(ptr, bytes.byteLength);
        }
        if (!handle) return false;
        const vadPtr = x.tinylid_alloc(vad.byteLength);
        if (!vadPtr) return false;
        try {
          new Uint8Array(x.memory.buffer).set(vad, vadPtr);
          x.tinylid_set_vad(handle, vadPtr, vad.byteLength);
        } finally {
          x.tinylid_dealloc(vadPtr, vad.byteLength);
        }
        lidHandle = handle;
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (!loaded) {
      yield* fs.remove(filePath(TINYLID_FILE)).pipe(Effect.ignore);
    }
    return loaded;
  });

  const ensurePackLoaded = Effect.fn("TinyAsrPreviewService.ensurePackLoaded")(function* (
    packFile: string,
  ) {
    const cached = loadedModels.get(packFile);
    if (cached !== undefined) return cached;
    if (!wasmExports || !vadBytes) return null;
    if (!(yield* fileExists(packFile))) return null;
    const rawGz = yield* fs.readFile(filePath(packFile)).pipe(Effect.orElseSucceed(() => null));
    if (!rawGz) return null;
    const x = wasmExports;
    const vad = vadBytes;
    const handle = yield* Effect.try({
      try: () => {
        const modelBytes = new Uint8Array(NodeZlib.gunzipSync(rawGz));
        const mPtr = x.tinyasr_alloc(modelBytes.byteLength);
        const vPtr = x.tinyasr_alloc(vad.byteLength);
        const errPtr = x.tinyasr_alloc(256);
        let loadedHandle = 0;
        try {
          if (!mPtr || !vPtr || !errPtr) return null;
          new Uint8Array(x.memory.buffer).set(modelBytes, mPtr);
          new Uint8Array(x.memory.buffer).set(vad, vPtr);
          loadedHandle = x.tinyasr_load(
            mPtr,
            modelBytes.byteLength,
            vPtr,
            vad.byteLength,
            errPtr,
            256,
          );
        } finally {
          if (mPtr) x.tinyasr_dealloc(mPtr, modelBytes.byteLength);
          if (vPtr) x.tinyasr_dealloc(vPtr, vad.byteLength);
          if (errPtr) x.tinyasr_dealloc(errPtr, 256);
        }
        if (!loadedHandle) return null;
        loadedModels.set(packFile, loadedHandle);
        return loadedHandle;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (handle === null) {
      yield* fs.remove(filePath(packFile)).pipe(Effect.ignore);
    }
    return handle;
  });

  const createNativeSession = (modelHandle: number, lang: string): TinyAsrPreviewSession | null => {
    const x = wasmExports;
    if (!x) return null;
    const langBytes = utf8Encoder.encode(`${lang}\0`);
    const langPtr = x.tinyasr_alloc(langBytes.byteLength);
    const errPtr = x.tinyasr_alloc(512);
    let sessionPtr = 0;
    try {
      if (!langPtr || !errPtr) return null;
      new Uint8Array(x.memory.buffer).set(langBytes, langPtr);
      new Uint8Array(x.memory.buffer)[errPtr] = 0;
      sessionPtr = x.tinyasr_session_new(
        modelHandle,
        langPtr,
        x.tinyasr_clock(),
        1,
        0,
        errPtr,
        512,
      );
    } finally {
      if (langPtr) x.tinyasr_dealloc(langPtr, langBytes.byteLength);
      if (errPtr) x.tinyasr_dealloc(errPtr, 512);
    }
    if (!sessionPtr) return null;

    let activePtr = sessionPtr;
    let totalSamples = 0;
    const stabilizer = createMonotonicTinyAsrStabilizer();

    return {
      push(pcm: Float32Array): SpeechStreamText | null {
        if (!activePtr || pcm.length === 0) return null;
        totalSamples += pcm.length;
        const ptr = x.tinyasr_alloc(pcm.length * 4);
        if (!ptr) return null;
        let rawJson = "";
        try {
          new Float32Array(x.memory.buffer, ptr, pcm.length).set(pcm);
          rawJson = readCString(x.memory, x.tinyasr_session_push(activePtr, ptr, pcm.length));
        } finally {
          x.tinyasr_dealloc(ptr, pcm.length * 4);
        }
        if (!rawJson) {
          return stabilizer.apply([], totalSamples / 16_000);
        }
        const decoded = decodeTinyAsrEvents(rawJson);
        if (Option.isNone(decoded)) {
          return stabilizer.apply([], totalSamples / 16_000);
        }
        return stabilizer.apply(decoded.value, totalSamples / 16_000);
      },
      detectedLanguage() {
        return lang;
      },
      dispose() {
        if (!activePtr) return;
        const ptr = activePtr;
        activePtr = 0;
        x.tinyasr_session_free(ptr);
      },
    };
  };

  const loadedCandidateLanguages = (): string => {
    const langs = new Set<string>();
    for (const target of Object.values(LANGUAGE_TO_TARGET)) {
      if (loadedModels.has(target.file)) {
        langs.add(target.lang);
      }
    }
    if (loadedModels.has("zh.tzf.gz")) {
      langs.add("zh-Hans");
    }
    return [...langs].join(",");
  };

  /**
   * Uses Silero VAD + tinylid_detect to measure real speech duration (excluding silence) and
   * detect the spoken language. Checks all languages first so new language packs can be downloaded,
   * and also checks loaded packs for higher accuracy on short utterances.
   */
  const detectSpeechLanguage = (
    pcm: Float32Array,
    candidatesCsv: string,
  ): {
    readonly speechSamples: number;
    readonly target: TinyAsrTarget | null;
    readonly prob: number;
  } => {
    const x = wasmExports;
    if (!x || lidHandle === null || pcm.length === 0) {
      return { speechSamples: 0, target: null, prob: 0 };
    }
    const aPtr = x.tinylid_alloc(pcm.length * 4);
    const speechPtr = x.tinylid_alloc(pcm.length * 4);
    const langOutPtr = x.tinylid_alloc(64);
    const probOutPtr = x.tinylid_alloc(4);
    const candBytes = utf8Encoder.encode(`${candidatesCsv}\0`);
    const candPtr = x.tinylid_alloc(candBytes.byteLength);
    try {
      if (!aPtr || !speechPtr || !langOutPtr || !probOutPtr || !candPtr) {
        return { speechSamples: 0, target: null, prob: 0 };
      }
      new Float32Array(x.memory.buffer, aPtr, pcm.length).set(pcm);
      const speechCount = Number(x.tinylid_speech(lidHandle, aPtr, pcm.length, speechPtr));
      if (speechCount <= 0) {
        return { speechSamples: 0, target: null, prob: 0 };
      }
      new Uint8Array(x.memory.buffer).set(candBytes, candPtr);
      new Uint8Array(x.memory.buffer)[langOutPtr] = 0;
      new Float32Array(x.memory.buffer, probOutPtr, 1)[0] = 0;
      const rc = x.tinylid_detect(
        lidHandle,
        aPtr,
        pcm.length,
        candidatesCsv.length > 0 ? candPtr : 0,
        langOutPtr,
        64,
        probOutPtr,
      );
      if (rc !== 1) {
        return { speechSamples: speechCount, target: null, prob: 0 };
      }
      const detectedCode = readCString(x.memory, langOutPtr);
      const prob = new Float32Array(x.memory.buffer, probOutPtr, 1)[0] ?? 0;
      return {
        speechSamples: speechCount,
        target: resolveTinyAsrTarget(detectedCode),
        prob,
      };
    } finally {
      if (aPtr) x.tinylid_dealloc(aPtr, pcm.length * 4);
      if (speechPtr) x.tinylid_dealloc(speechPtr, pcm.length * 4);
      if (langOutPtr) x.tinylid_dealloc(langOutPtr, 64);
      if (probOutPtr) x.tinylid_dealloc(probOutPtr, 4);
      if (candPtr) x.tinylid_dealloc(candPtr, candBytes.byteLength);
    }
  };

  // Re-verify spoken language at 0.7s, 2.0s, and 3.5s of *actual speech* (ignoring silence!) so a
  // brief initial sound never locks the wrong language; if a later check is confident in a different
  // language, hot-swap the session and replay the buffered audio seamlessly.
  const MAX_REPLAY_BUFFER_SAMPLES = 16_000 * 12; // Keep up to 12 s of audio for late language switch
  const RECHECK_SPEECH_THRESHOLDS = [11_200, 32_000, 56_000] as const; // 0.7s, 2.0s, 3.5s of real speech
  const pendingPackLoads = new Set<string>();

  const schedulePackDownloadAndLoad = (packFile: string): void => {
    if (loadedModels.has(packFile) || pendingPackLoads.has(packFile)) return;
    pendingPackLoads.add(packFile);
    runFork(
      downloadAsset(packFile, [`${TINYASR_HF_BASE}/${packFile}`]).pipe(
        Effect.flatMap((ok) => (ok ? ensurePackLoaded(packFile) : Effect.succeed(null))),
        Effect.ensuring(
          Effect.sync(() => {
            pendingPackLoads.delete(packFile);
          }),
        ),
        Effect.ignore,
      ),
    );
  };

  const createAutoDetectSession = (hintTarget: TinyAsrTarget | null): TinyAsrPreviewSession => {
    const buffered: Float32Array[] = [];
    let bufferedSamples = 0;
    let delegate: TinyAsrPreviewSession | null = null;
    let activeTarget: TinyAsrTarget | null = null;
    let desiredTarget: TinyAsrTarget | null = null;
    let activeTargetConfidence = 0;
    let emittedWordCount = 0;
    let nextCheckIndex = 0;
    let samplesSinceCheck = 0;
    let disposed = false;

    const mergeBuffer = (): Float32Array => {
      const merged = new Float32Array(bufferedSamples);
      let offset = 0;
      for (const chunk of buffered) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return merged;
    };

    const activateTarget = (target: TinyAsrTarget, confidence: number): SpeechStreamText | null => {
      desiredTarget = target;
      const handle = loadedModels.get(target.file);
      if (handle === undefined) {
        schedulePackDownloadAndLoad(target.file);
        return null;
      }
      delegate?.dispose();
      const next = createNativeSession(handle, target.lang);
      if (!next) {
        delegate = null;
        activeTarget = null;
        return null;
      }
      delegate = next;
      activeTarget = target;
      activeTargetConfidence = confidence;
      lastAutoTarget = target;
      let latest: SpeechStreamText | null = null;
      for (const chunk of buffered) {
        const update = delegate.push(chunk);
        if (update) latest = update;
      }
      if (latest) {
        emittedWordCount = latest.committed.trim()
          ? latest.committed.trim().split(/\s+/u).length
          : 0;
      }
      return latest;
    };

    return {
      push(pcm: Float32Array): SpeechStreamText | null {
        if (disposed || pcm.length === 0) return null;

        const keepReplayBuffer =
          nextCheckIndex < RECHECK_SPEECH_THRESHOLDS.length || delegate === null;
        if (keepReplayBuffer) {
          buffered.push(pcm.slice());
          bufferedSamples += pcm.length;
          while (bufferedSamples > MAX_REPLAY_BUFFER_SAMPLES && buffered.length > 1) {
            bufferedSamples -= buffered.shift()!.length;
          }
        }

        // If a previously requested language pack finished downloading/loading, hot-start immediately.
        if (delegate === null && desiredTarget !== null && loadedModels.has(desiredTarget.file)) {
          const started = activateTarget(desiredTarget, activeTargetConfidence || 0.7);
          if (nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length && delegate !== null) {
            buffered.length = 0;
            bufferedSamples = 0;
          }
          if (started) return started;
        }

        if (nextCheckIndex < RECHECK_SPEECH_THRESHOLDS.length) {
          samplesSinceCheck += pcm.length;

          // Poll tinylid roughly every 0.5 s until all speech milestones pass.
          if (samplesSinceCheck >= 8_000) {
            samplesSinceCheck = 0;
            const merged = mergeBuffer();
            const candidatesCsv = loadedCandidateLanguages();
            const restricted =
              candidatesCsv.length > 0
                ? detectSpeechLanguage(merged, candidatesCsv)
                : detectSpeechLanguage(merged, "");
            const milestone = RECHECK_SPEECH_THRESHOLDS[nextCheckIndex]!;
            if (restricted.speechSamples >= milestone) {
              nextCheckIndex += 1;
              let chosen = restricted.target;
              let chosenProb = restricted.prob;
              if (candidatesCsv.length > 0 && chosenProb < 0.6) {
                const open = detectSpeechLanguage(merged, "");
                if (open.target && open.prob > chosenProb + 0.12) {
                  chosen = open.target;
                  chosenProb = open.prob;
                }
              }
              const isDifferent =
                chosen !== null &&
                (activeTarget === null ||
                  activeTarget.file !== chosen.file ||
                  activeTarget.lang !== chosen.lang);

              // Do not flip language mid-sentence once the active session is already confidently
              // streaming words (prevents mixed Hebrew + English tech terms from resetting the stream).
              const canSwitch =
                activeTarget === null
                  ? chosenProb >= 0.45
                  : nextCheckIndex <= 2 &&
                    emittedWordCount < 3 &&
                    activeTargetConfidence < 0.7 &&
                    chosenProb >= 0.8;

              if (isDifferent && chosen && canSwitch) {
                const switched = activateTarget(chosen, chosenProb);
                if (nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length && delegate !== null) {
                  buffered.length = 0;
                  bufferedSamples = 0;
                }
                return switched;
              }
              const fallbackTarget = hintTarget ?? lastAutoTarget;
              if (
                activeTarget === null &&
                desiredTarget === null &&
                nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length &&
                fallbackTarget
              ) {
                const fallback = activateTarget(fallbackTarget, 0.5);
                if (delegate !== null) {
                  buffered.length = 0;
                  bufferedSamples = 0;
                }
                return fallback;
              }
              if (nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length && delegate !== null) {
                buffered.length = 0;
                bufferedSamples = 0;
              }
            }
          }
        }

        if (!delegate) return null;
        const update = delegate.push(pcm);
        if (update?.committed.trim()) {
          emittedWordCount = update.committed.trim().split(/\s+/u).length;
        }
        return update;
      },
      detectedLanguage() {
        return activeTarget?.lang ?? desiredTarget?.lang ?? null;
      },
      dispose() {
        disposed = true;
        buffered.length = 0;
        bufferedSamples = 0;
        delegate?.dispose();
        delegate = null;
        activeTarget = null;
        desiredTarget = null;
      },
    };
  };

  const createLanguageDetectorSession = (
    hintTarget: TinyAsrTarget | null,
  ): TinyAsrLanguageDetector => {
    const buffered: Float32Array[] = [];
    let bufferedSamples = 0;
    let detected: string | null = null;
    let detectedConfidence = 0;
    let nextCheckIndex = 0;
    let samplesSinceCheck = 0;
    let disposed = false;

    const mergeBuffer = (): Float32Array => {
      const merged = new Float32Array(bufferedSamples);
      let offset = 0;
      for (const chunk of buffered) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return merged;
    };

    return {
      push(pcm: Float32Array): string | null {
        if (disposed || pcm.length === 0 || nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length) {
          return detected;
        }
        buffered.push(pcm.slice());
        bufferedSamples += pcm.length;
        while (bufferedSamples > MAX_REPLAY_BUFFER_SAMPLES && buffered.length > 1) {
          bufferedSamples -= buffered.shift()!.length;
        }
        samplesSinceCheck += pcm.length;
        if (samplesSinceCheck >= 8_000) {
          samplesSinceCheck = 0;
          const merged = mergeBuffer();
          const res = detectSpeechLanguage(merged, "");
          const milestone = RECHECK_SPEECH_THRESHOLDS[nextCheckIndex]!;
          if (res.speechSamples >= milestone) {
            nextCheckIndex += 1;
            const canAdopt =
              detected === null
                ? res.prob >= 0.45
                : nextCheckIndex <= 2 && detectedConfidence < 0.7 && res.prob >= 0.8;
            if (res.target && canAdopt) {
              detected = res.target.lang;
              detectedConfidence = res.prob;
              lastAutoTarget = res.target;
            } else if (
              detected === null &&
              nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length &&
              hintTarget
            ) {
              detected = hintTarget.lang;
            }
            if (nextCheckIndex >= RECHECK_SPEECH_THRESHOLDS.length) {
              buffered.length = 0;
              bufferedSamples = 0;
            }
          }
        }
        return detected;
      },
      detectedLanguage() {
        return detected;
      },
      dispose() {
        disposed = true;
        buffered.length = 0;
        bufferedSamples = 0;
      },
    };
  };

  const release = Effect.sync(() => {
    wasmExports = null;
    vadBytes = null;
    loadedModels.clear();
    lidHandle = null;
  });

  yield* Effect.addFinalizer(() => release);

  return TinyAsrPreviewService.of({
    prewarm: Effect.fn("TinyAsrPreviewService.prewarm")((language, hintLanguage) =>
      startBackgroundDownloads(language, hintLanguage),
    ),
    openLanguageDetector: Effect.fn("TinyAsrPreviewService.openLanguageDetector")(
      function* (hintLanguage) {
        yield* Effect.forEach(
          [
            downloadAsset(WASM_FILE, [TINYASR_WASM_URL, TINYASR_WASM_FALLBACK_URL]),
            downloadAsset(SILERO_VAD_FILE, [`${TINYASR_HF_BASE}/${SILERO_VAD_FILE}`]),
            downloadAsset(TINYLID_FILE, [`${TINYASR_HF_BASE}/${TINYLID_FILE}`]),
          ],
          (task) => task.pipe(Effect.ignore),
          { concurrency: 3, discard: true },
        ).pipe(Effect.forkIn(scope));
        const wasmReady = yield* ensureWasmLoaded();
        if (!wasmReady) return null;
        const lidReady = yield* ensureLidLoaded();
        if (!lidReady) return null;
        return createLanguageDetectorSession(resolveTinyAsrTarget(hintLanguage));
      },
    ),
    openSession: Effect.fn("TinyAsrPreviewService.openSession")(function* (language, hintLanguage) {
      yield* startBackgroundDownloads(language, hintLanguage);
      const wasmReady = yield* ensureWasmLoaded();
      if (!wasmReady) return null;

      const explicitTarget = resolveTinyAsrTarget(language);
      if (explicitTarget) {
        const handle = yield* ensurePackLoaded(explicitTarget.file);
        if (handle === null) return null;
        return createNativeSession(handle, explicitTarget.lang);
      }

      const hintTarget = resolveTinyAsrTarget(hintLanguage);
      // Auto-detect mode: pre-load tinylid + any already-cached language pack on disk.
      const lidReady = yield* ensureLidLoaded();
      if (hintTarget) {
        yield* ensurePackLoaded(hintTarget.file);
      }
      if (lastAutoTarget) {
        yield* ensurePackLoaded(lastAutoTarget.file);
      }
      // Also pre-load any other cached `.tzf.gz` packs in memory when auto-detecting.
      const cachedFiles = yield* fs
        .readDirectory(cacheDir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const entry of cachedFiles) {
        if (entry.endsWith(".tzf.gz") && !loadedModels.has(entry)) {
          yield* ensurePackLoaded(entry);
        }
      }
      // Open auto-detect whenever tinylid is ready (even before the first `.tzf.gz` finishes
      // downloading) so detected packs hot-load immediately without deadlocking on 0 packs.
      if (lidReady) {
        return createAutoDetectSession(hintTarget);
      }
      const fallbackTarget = hintTarget ?? lastAutoTarget;
      if (fallbackTarget) {
        const handle = loadedModels.get(fallbackTarget.file);
        if (handle !== undefined) return createNativeSession(handle, fallbackTarget.lang);
      }
      return null;
    }),
    release,
  });
});

export const layer = Layer.effect(TinyAsrPreviewService, make);
