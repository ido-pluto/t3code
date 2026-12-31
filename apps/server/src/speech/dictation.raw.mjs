let speech;
let model;
let threads;
let vadModel;
let vad;
let session;
let offlineSession;
let stream;
let audio;
let options;
let nativeStreaming;
let liveWindowedPreview;
let lowLatency;
let useVad;
let scored;
let revision;
let texts;
let heardAudio;
let lastPreviewSamples;
let lastPreviewAt;
let lastPreviewMs;
let localAgreement;
const PREVIEW_MIN_SAMPLES = 12_800; // 0.8 s of voiced speech (lets TinyLID lock language at 0.7 s first)
const PREVIEW_MIN_DELTA_SAMPLES = 4_800; // 0.3 s of new voiced speech before re-decoding
const PREVIEW_MAX_SAMPLES = 16_000 * 24; // Cap live preview window to 24 s
const PREVIEW_MIN_INTERVAL_MS = 450;
const PREVIEW_MAX_INTERVAL_MS = 2_500;
const PREVIEW_SLOW_CUTOFF_MS = 2_000;
const PAUSE_SEAL_MIN_WINDOW_MS = 7_500;
const PAUSE_SEAL_MIN_SILENCE_MS = 700;
const warnVad = () =>
  console.warn(
    "Silero silence filtering unavailable; preserving raw recording and using bounded ASR chunks.",
  );
const resetAsr = () => {
  if (stream) stream.reset();
  if (session) session.dispose();
  if (offlineSession) offlineSession.dispose();
  stream = session = offlineSession = undefined;
};
const newAudio = (filterSilence) =>
  createSpeechAudio({
    frameSamples: 512,
    filterSilence,
    nativeStreaming,
    longForm: model.supports("long_form"),
    maxAudioMs: model.capabilities.maxAudioMs,
  });
const openAsr = async () => {
  if (nativeStreaming) {
    session = model.createSession(threads);
    stream = await session.stream(lowLatency ? { ...options, family: lowLatency } : options);
  }
};
const disposeVad = () => {
  vad?.dispose();
  vadModel?.dispose();
  vad = vadModel = undefined;
};
const loadVad = async (vadPath) => {
  if (vadModel) return;
  vadModel = await speech.TranscribeModel.load(vadPath, { backend: "cpu" });
  if (vadModel.vadInfo.sampleRate !== 16000 || vadModel.vadInfo.frameSamples !== 512)
    throw new Error("Unsupported Silero model frames.");
  vad = vadModel.createVadSession({ nThreads: 1 });
};
const begin = async (message, live) => {
  resetAsr();
  options = message.options;
  nativeStreaming = live && model.capabilities.supportsStreaming;
  const accelerated =
    model.device?.deviceType === "gpu" ||
    model.device?.deviceType === "igpu" ||
    (typeof model.backend === "string" &&
      model.backend.length > 0 &&
      !/^cpu$/i.test(model.backend));
  liveWindowedPreview = live && !nativeStreaming && Boolean(message.livePreview) && accelerated;
  texts = [];
  scored = revision = 0;
  heardAudio = false;
  lastPreviewSamples = 0;
  lastPreviewAt = 0;
  lastPreviewMs = 0;
  localAgreement = liveWindowedPreview
    ? createLocalAgreementStream({ tailContextWords: 3 })
    : undefined;
  useVad =
    Boolean(message.vadPath) &&
    (message.filterSilence ||
      liveWindowedPreview ||
      (!nativeStreaming && !model.supports("long_form")));
  if (useVad) {
    try {
      await loadVad(message.vadPath);
      await vad.streamReset();
    } catch {
      disposeVad();
      useVad = false;
      warnVad();
    }
  }
  audio = newAudio(useVad && message.filterSilence);
  await openAsr();
};
const transcribe = async (pcm) => {
  try {
    // One session serves every chunk of a recording. model.transcribe would open its own with
    // the library's default thread count.
    offlineSession ??= model.createSession(threads);
    texts.push((await offlineSession.run(pcm, options)).text);
  } catch (error) {
    // A session that failed a run is not trusted with the next one.
    offlineSession?.dispose();
    offlineSession = undefined;
    if (
      (error?.constructor?.name !== "OutputTruncated" &&
        error?.constructor?.name !== "InputTooLong") ||
      pcm.length <= 4000
    )
      throw error;
    const middle = Math.floor(pcm.length / 2);
    await transcribe(pcm.subarray(0, middle));
    await transcribe(pcm.subarray(middle));
  }
};
const decode = async (final) => {
  let preview = null;
  let committedUpdated = false;
  const sealOfflineChunk = async (pcm) => {
    const prevCount = texts.length;
    await transcribe(pcm);
    committedUpdated = true;
    lastPreviewSamples = 0;
    const chunkText = texts.slice(prevCount).join(" ").trim();
    if (localAgreement) {
      const sealed = localAgreement.sealChunk(chunkText);
      if (sealed) preview = sealed;
    } else {
      preview = { committed: texts.join(" ").trim(), tentative: "" };
    }
  };
  for (const pcm of audio.take(final)) {
    if (!pcm.length) continue;
    heardAudio = true;
    if (nativeStreaming) {
      const update = await stream.feed(pcm);
      if (update.committedChanged || update.tentativeChanged) {
        const text = stream.text;
        preview = { committed: text.committed, tentative: text.tentative };
      }
    } else {
      await sealOfflineChunk(pcm);
    }
  }
  if (!final && liveWindowedPreview && !committedUpdated) {
    // Seal completed phrases on a clean pause so the active audio window stays short (~130ms GPU).
    const pauseChunk = audio.takeCompletedPause(
      PAUSE_SEAL_MIN_WINDOW_MS,
      PAUSE_SEAL_MIN_SILENCE_MS,
    );
    if (pauseChunk) {
      heardAudio = true;
      await sealOfflineChunk(pauseChunk);
    }
  }
  if (!final && liveWindowedPreview && !committedUpdated && localAgreement) {
    const windowPcm = audio.preview();
    const now = performance.now();
    const interval = Math.max(
      PREVIEW_MIN_INTERVAL_MS,
      Math.min(PREVIEW_MAX_INTERVAL_MS, Math.round(lastPreviewMs * 2)),
    );
    if (
      windowPcm.length >= PREVIEW_MIN_SAMPLES &&
      windowPcm.length - lastPreviewSamples >= PREVIEW_MIN_DELTA_SAMPLES &&
      now - lastPreviewAt >= interval
    ) {
      const slice =
        windowPcm.length > PREVIEW_MAX_SAMPLES
          ? windowPcm.subarray(windowPcm.length - PREVIEW_MAX_SAMPLES)
          : windowPcm;
      const startedAt = performance.now();
      try {
        offlineSession ??= model.createSession(threads);
        const result = await offlineSession.run(slice, options);
        const elapsed = performance.now() - startedAt;
        lastPreviewAt = performance.now();
        lastPreviewMs = Math.min(elapsed, PREVIEW_SLOW_CUTOFF_MS);
        lastPreviewSamples = windowPcm.length;
        const update = localAgreement.updateWindow(String(result?.text ?? ""));
        if (update) preview = update;
      } catch {
        // Preview is best-effort: reset the offline session so the final pass starts clean.
        offlineSession?.dispose();
        offlineSession = undefined;
      }
    }
  }
  return preview;
};
const feed = async (pcm, final = false) => {
  if (pcm) audio.append(pcm);
  try {
    if (useVad) {
      if (pcm) {
        const result = await vad.streamFeed(pcm);
        audio.score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.floor(audio.samples() / 512))
          throw new Error("Incomplete Silero frames.");
      }
      if (final) {
        const result = await vad.streamFlush();
        audio.score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.ceil(audio.samples() / 512))
          throw new Error("Incomplete Silero tail.");
      }
    } else {
      const count = final ? Math.ceil(audio.samples() / 512) : Math.floor(audio.samples() / 512);
      audio.score(scored, new Array(count - scored).fill(1));
      scored = count;
    }
  } catch {
    // Replay on optional VAD failure, including audio it had withheld; ASR errors stay separate.
    const raw = audio.audio();
    useVad = false;
    warnVad();
    resetAsr();
    texts = [];
    heardAudio = false;
    audio = newAudio(false);
    audio.append(raw);
    scored = final ? Math.ceil(raw.length / 512) : Math.floor(raw.length / 512);
    audio.score(0, new Array(scored).fill(1));
    await openAsr();
  }
  return await decode(final);
};
process.on("message", async (message) => {
  try {
    if (message.kind === "load") {
      speech = await loadSpeechModule(message.moduleUrl);
      const { TranscribeModel, getAvailableBackends } = speech;
      const device = message.acceleration.startsWith("gpu:")
        ? getAvailableBackends().find(
            (item) =>
              (item.deviceType === "gpu" || item.deviceType === "igpu") &&
              JSON.stringify([item.kind, item.deviceId ?? item.name]) ===
                message.acceleration.slice(4),
          )
        : undefined;
      if (message.acceleration.startsWith("gpu:") && !device)
        throw new Error("The selected speech GPU is unavailable.");
      model = await TranscribeModel.load(
        message.path,
        device ? { device } : { backend: message.acceleration },
      );
      threads = { nThreads: message.nThreads };
      // A smaller window finalizes sooner but costs several times the compute, which only a
      // dedicated GPU absorbs; CPUs and integrated GPUs keep the model's own window.
      const buffered = { kind: "parakeet_buffered", chunkMs: 560, rightMs: 560 };
      lowLatency =
        model.device?.deviceType === "gpu" &&
        model.capabilities.supportsStreaming &&
        model.accepts?.(buffered)
          ? buffered
          : undefined;
      // Loading Silero with the model keeps the first recording from waiting on it.
      if (message.vadPath) await loadVad(message.vadPath).catch(disposeVad);
      process.send({
        type: "t3-speech-reply",
        ok: true,
        backend: model.backend,
        languages: model.capabilities.languages,
        supportsStreaming: model.capabilities.supportsStreaming,
        supportsLongForm: model.supports("long_form"),
        supportsTranslation: model.capabilities.supportsTranslate,
        supportsVocabulary: model.supports("vocabulary"),
      });
    } else if (message.kind === "begin") {
      await begin(message, true);
      process.send({ type: "t3-speech-reply", ok: true });
    } else if (message.kind === "feed") {
      if (message.language && options) {
        options = { ...options, language: message.language };
      }
      const preview = await feed(message.pcm);
      process.send({ type: "t3-speech-reply", ok: true, revision: ++revision, preview });
    } else if (message.kind === "finish") {
      if (message.language && options) {
        options = { ...options, language: message.language };
      }
      await feed(undefined, true);
      if (nativeStreaming && heardAudio) await stream.finalize();
      const text = nativeStreaming
        ? heardAudio
          ? stream.text.full
          : ""
        : localAgreement
          ? localAgreement.fullText()
          : texts.join(" ").trim();
      localAgreement?.reset();
      localAgreement = undefined;
      resetAsr();
      audio = undefined;
      process.send({ type: "t3-speech-reply", ok: true, text });
    } else if (message.kind === "reset") {
      resetAsr();
      if (vad) await vad.streamReset();
      audio = undefined;
      process.send({ type: "t3-speech-reply", ok: true });
    } else if (message.kind === "transcribe") {
      let text;
      try {
        await begin(message, false);
        await feed(message.pcm, true);
        text = texts.join(" ").trim();
      } finally {
        // The offline session lives for this batch only; a loaded model can idle for minutes.
        resetAsr();
        audio = undefined;
      }
      process.send({ type: "t3-speech-reply", ok: true, text });
    }
  } catch (error) {
    process.send({
      type: "t3-speech-reply",
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
// Exit teardown under in-flight native inference segfaults, so terminate without it.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
