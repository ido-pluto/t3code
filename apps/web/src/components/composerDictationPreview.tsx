import { Extension } from "@tiptap/core";
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  flatToMarkdown,
  pmToFlat,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  computeLiveAppendDelta,
  reconcileMultiSegmentLiveDictation,
} from "@t3tools/client-runtime/voice-input";
import { useLayoutEffect } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import {
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
} from "~/speech/voiceInputSession";

export const DICTATION_INSERT_META = "composer-dictation-insert";

type LiveDictationTentativeRange = {
  readonly from: number;
  readonly to: number;
  readonly outerFrom: number;
  readonly outerTo: number;
};

type LiveDictationSpan = {
  readonly from: number;
  readonly to: number;
  readonly outerFrom: number;
  readonly outerTo: number;
  readonly committedInjected: string;
  readonly injected: string;
  readonly userEdited: boolean;
};

type LiveDictationPluginState = {
  readonly spans: ReadonlyArray<LiveDictationSpan>;
  readonly tentativeRange: LiveDictationTentativeRange | null;
  readonly tentativeInjected: string;
  readonly committedWatermark: string;
  readonly lastInsertPos: number | null;
};

const EMPTY_LIVE_DICTATION_STATE: LiveDictationPluginState = {
  spans: [],
  tentativeRange: null,
  tentativeInjected: "",
  committedWatermark: "",
  lastInsertPos: null,
};

// Keep one stable PluginKey instance across Vite HMR module reloads.
const DICTATION_PREVIEW_PLUGIN_KEY_SYMBOL = Symbol.for("t3code.composerDictationPreviewPluginKey");
const globalPluginKeys = globalThis as Record<symbol, PluginKey<LiveDictationPluginState>>;
const DictationPreviewPluginKey = (globalPluginKeys[DICTATION_PREVIEW_PLUGIN_KEY_SYMBOL] ??=
  new PluginKey<LiveDictationPluginState>("composer-dictation-preview"));

const selectDictationPreview = (activity: VoiceInputSessionActivity) => activity.preview;

function joinStreamText(prefix: string, suffix: string): string {
  const left = prefix.trim();
  const right = suffix.trim();
  if (!left) return right;
  if (!right) return left;
  return /^[,.;:!?)\]]/u.test(right) ? `${left}${right}` : `${left} ${right}`;
}

function isEditableInlineRange(doc: ProseMirrorNode, from: number, to: number): boolean {
  const docSize = doc.content.size;
  if (from < 0 || to < from || to > docSize) return false;
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if (!$from.parent.inlineContent || !$from.sameParent($to) || $from.parent.type.spec.code) {
    return false;
  }
  let hasAtom = false;
  doc.nodesBetween(from, to, (node) => {
    if (hasAtom) return false;
    if (node.isInline && node.isAtom && !node.isText) {
      hasAtom = true;
      return false;
    }
    return true;
  });
  return !hasAtom;
}

function isTentativeRangeIntact(
  doc: ProseMirrorNode,
  live: LiveDictationPluginState,
): live is LiveDictationPluginState & { readonly tentativeRange: LiveDictationTentativeRange } {
  const range = live.tentativeRange;
  if (!range || live.tentativeInjected.length === 0) return false;
  if (!isEditableInlineRange(doc, range.from, range.to)) return false;
  return doc.textBetween(range.from, range.to, "\n", "\ufffc") === live.tentativeInjected;
}

function resolveDictationInsertPos(state: EditorState, lastInsertPos: number | null): number {
  const docSize = state.doc.content.size;
  if (state.selection.empty) {
    return Math.max(0, Math.min(state.selection.head, docSize));
  }
  if (lastInsertPos !== null) {
    return Math.max(0, Math.min(lastInsertPos, docSize));
  }
  return Math.max(0, Math.min(state.selection.to, docSize));
}

function safeDeleteTentativeRange(tr: Transaction, range: LiveDictationTentativeRange): number {
  const docSize = tr.doc.content.size;
  const from = Math.max(0, Math.min(range.from, docSize));
  const to = Math.max(from, Math.min(range.to, docSize));
  const outerFrom = Math.max(0, Math.min(range.outerFrom, from));
  const outerTo = Math.max(to, Math.min(range.outerTo, docSize));
  let delFrom = from;
  let delTo = to;
  if (outerFrom < from && /^\s+$/u.test(tr.doc.textBetween(outerFrom, from, "\n", "\ufffc"))) {
    delFrom = outerFrom;
  }
  if (outerTo > to && /^\s+$/u.test(tr.doc.textBetween(to, outerTo, "\n", "\ufffc"))) {
    delTo = outerTo;
  }
  if (delTo > delFrom && isEditableInlineRange(tr.doc, delFrom, delTo)) {
    tr.delete(delFrom, delTo);
  }
  return delFrom;
}

function buildTentativeRangeForCombined(
  contentStart: number,
  contentEnd: number,
  outerFrom: number,
  outerTo: number,
  cleanCommitted: string,
  cleanTentative: string,
  combined: string,
): LiveDictationTentativeRange | null {
  if (cleanTentative.length === 0) return null;
  if (cleanCommitted.length === 0) {
    return { from: contentStart, to: contentEnd, outerFrom, outerTo };
  }
  const sepLen = combined.length - cleanCommitted.length - cleanTentative.length;
  const tentativeOuterFrom = contentStart + cleanCommitted.length;
  return {
    from: tentativeOuterFrom + sepLen,
    to: contentEnd,
    outerFrom: tentativeOuterFrom,
    outerTo,
  };
}

function insertCommittedAndTentativeAtPos(
  tr: Transaction,
  targetPos: number,
  committedText: string,
  tentativeText: string,
  followCaret: boolean,
): {
  readonly contentStart: number;
  readonly nextPos: number;
  readonly outerFrom: number;
  readonly outerTo: number;
  readonly tentativeRange: LiveDictationTentativeRange | null;
} | null {
  const cleanCommitted = committedText.trim();
  const cleanTentative = tentativeText.trim();
  const combined = joinStreamText(cleanCommitted, cleanTentative);
  if (combined.length === 0) return null;

  const docSize = tr.doc.content.size;
  const safePos = TextSelection.near(
    tr.doc.resolve(Math.max(0, Math.min(targetPos, docSize))),
  ).head;
  const $anchor = tr.doc.resolve(safePos);

  let insertAt = safePos;
  let leadSpace = "";
  let trailSpace = "";

  if ($anchor.parent.type.spec.code) {
    const afterCodeBlock = $anchor.after();
    const nextNode = tr.doc.resolve(afterCodeBlock).nodeAfter;
    if (nextNode?.type.name !== "paragraph") {
      tr.insert(afterCodeBlock, tr.doc.type.schema.nodes.paragraph!.create());
    }
    insertAt = afterCodeBlock + 1;
  } else {
    if (!$anchor.parent.inlineContent) return null;
    const beforeText = $anchor.parent.textBetween(0, $anchor.parentOffset, "\n", "\ufffc");
    const afterText = $anchor.parent.textBetween(
      $anchor.parentOffset,
      $anchor.parent.content.size,
      "\n",
      "\ufffc",
    );
    const startsWithPunct = /^[,.;:!?)\]]/u.test(combined);
    if (!startsWithPunct && beforeText.length > 0 && !/\s$/u.test(beforeText)) {
      leadSpace = " ";
    }
    if (afterText.length > 0 && !/^\s/u.test(afterText)) {
      trailSpace = " ";
    }
  }

  tr.insertText(`${leadSpace}${combined}${trailSpace}`, insertAt, insertAt);
  const contentStart = insertAt + leadSpace.length;
  const contentEnd = contentStart + combined.length;
  const outerTo = contentEnd + trailSpace.length;
  if (followCaret) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(contentEnd)));
  }

  const tentativeRange = buildTentativeRangeForCombined(
    contentStart,
    contentEnd,
    insertAt,
    outerTo,
    cleanCommitted,
    cleanTentative,
    combined,
  );
  return { contentStart, nextPos: contentEnd, outerFrom: insertAt, outerTo, tentativeRange };
}

function replaceTentativeRangeInTransaction(
  tr: Transaction,
  range: LiveDictationTentativeRange,
  committedText: string,
  tentativeText: string,
  followCaret: boolean,
): {
  readonly nextPos: number;
  readonly outerTo: number;
  readonly tentativeRange: LiveDictationTentativeRange | null;
} {
  const cleanCommitted = committedText.trim();
  const cleanTentative = tentativeText.trim();
  const combined = joinStreamText(cleanCommitted, cleanTentative);
  if (combined.length === 0) {
    const delPos = safeDeleteTentativeRange(tr, range);
    if (followCaret) {
      const clamped = Math.max(1, Math.min(delPos, tr.doc.content.size));
      tr.setSelection(TextSelection.near(tr.doc.resolve(clamped)));
    }
    return { nextPos: delPos, outerTo: delPos, tentativeRange: null };
  }

  const trailPad = Math.max(0, range.outerTo - range.to);
  tr.insertText(combined, range.from, range.to);
  const contentStart = range.from;
  const contentEnd = contentStart + combined.length;
  const outerTo = contentEnd + trailPad;
  if (followCaret) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(contentEnd)));
  }

  const tentativeRange = buildTentativeRangeForCombined(
    contentStart,
    contentEnd,
    range.outerFrom,
    outerTo,
    cleanCommitted,
    cleanTentative,
    combined,
  );
  return { nextPos: contentEnd, outerTo, tentativeRange };
}

function mapSpansThroughTransaction(
  tr: Transaction,
  spans: ReadonlyArray<LiveDictationSpan>,
): LiveDictationSpan[] {
  const docSize = tr.doc.content.size;
  return spans.map((span) => {
    const from = Math.max(0, Math.min(tr.mapping.map(span.from, 1), docSize));
    const to = Math.max(from, Math.min(tr.mapping.map(span.to, -1), docSize));
    const outerFrom = Math.min(
      from,
      Math.max(0, Math.min(tr.mapping.map(span.outerFrom, 1), docSize)),
    );
    const outerTo = Math.max(to, Math.max(0, Math.min(tr.mapping.map(span.outerTo, -1), docSize)));
    return { ...span, from, to, outerFrom, outerTo };
  });
}

function clearLiveDictationFromEditor(editor: TiptapEditor, silentSelectionMeta?: string): void {
  if (editor.isDestroyed) return;
  const live = DictationPreviewPluginKey.getState(editor.state);
  if (
    !live ||
    (live.spans.length === 0 &&
      live.tentativeRange === null &&
      live.tentativeInjected.length === 0 &&
      live.committedWatermark.length === 0 &&
      live.lastInsertPos === null)
  ) {
    return;
  }
  const tr = editor.state.tr
    .setMeta(DictationPreviewPluginKey, EMPTY_LIVE_DICTATION_STATE)
    .setMeta("addToHistory", false);
  if (silentSelectionMeta) {
    tr.setMeta(silentSelectionMeta, true);
  }
  editor.view.dispatch(tr);
}

export function reconcileLiveDictationFromEditor(
  editor: TiptapEditor,
  finalTranscript: string,
): {
  readonly transcript: string;
  readonly draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  };
  readonly allowEmpty?: boolean;
} | null {
  if (editor.isDestroyed) return null;
  const live = DictationPreviewPluginKey.getState(editor.state);
  if (
    !live ||
    (live.spans.length === 0 && !live.tentativeRange && live.committedWatermark.length === 0)
  ) {
    return null;
  }

  const cleanFinal = finalTranscript.trim();
  const doc = editor.state.doc;
  const docSize = doc.content.size;
  const selection = editor.state.selection;
  const tr = editor.state.tr
    .setMeta(DictationPreviewPluginKey, EMPTY_LIVE_DICTATION_STATE)
    .setMeta(DICTATION_INSERT_META, true);

  const editableSpans = live.spans
    .map((span) => ({
      span,
      from: Math.max(0, Math.min(span.from, docSize)),
      to: Math.max(Math.max(0, Math.min(span.from, docSize)), Math.min(span.to, docSize)),
    }))
    .filter(({ from, to }) => isEditableInlineRange(doc, from, to));

  if (editableSpans.length === 1 && !editableSpans[0]!.span.userEdited) {
    // Fast path: user did not edit or delete inside the gray dictated text — swap cleanly in
    // one shot with the full-context final transcript (0 reconciliation ambiguity).
    const entry = editableSpans[0]!;
    const followCaret = selection.empty && selection.head === entry.to;
    replaceTentativeRangeInTransaction(tr, entry.span, cleanFinal, "", followCaret);
  } else if (editableSpans.length > 0) {
    // User edited/deleted words or split across Enter/pasted code blocks: reconcile against the
    // full-context final transcript so every edit/deletion stays preserved.
    const segmentInputs = editableSpans.map(({ span, from, to }) => ({
      injected: span.injected,
      edited: to > from ? doc.textBetween(from, to, "\n", "\ufffc") : "",
    }));
    const reconciledTexts = reconcileMultiSegmentLiveDictation(segmentInputs, cleanFinal);
    const editsByDescendingPos = editableSpans
      .map((entry, idx) => ({
        ...entry,
        isChronologicallyLast: idx === editableSpans.length - 1,
        replacement: (reconciledTexts[idx] ?? "").trim(),
      }))
      .toSorted((a, b) => b.from - a.from);

    let lastSpokenCaretPos: number | null = null;
    for (const entry of editsByDescendingPos) {
      const { span, from, to, replacement, isChronologicallyLast } = entry;
      if (replacement.length === 0) {
        const delPos = safeDeleteTentativeRange(tr, span);
        if (isChronologicallyLast) lastSpokenCaretPos = delPos;
      } else {
        tr.insertText(replacement, from, to);
        if (isChronologicallyLast) {
          lastSpokenCaretPos = from + replacement.length;
        } else if (lastSpokenCaretPos !== null && from <= lastSpokenCaretPos) {
          lastSpokenCaretPos += replacement.length - (to - from);
        }
      }
    }
    if (lastSpokenCaretPos !== null && selection.empty) {
      const clamped = Math.max(1, Math.min(lastSpokenCaretPos, tr.doc.content.size));
      tr.setSelection(TextSelection.near(tr.doc.resolve(clamped)));
    }
  } else if (cleanFinal.length > 0) {
    const trailingDelta = computeLiveAppendDelta(live.committedWatermark, cleanFinal).trim();
    if (trailingDelta.length > 0) {
      const targetPos = resolveDictationInsertPos(editor.state, live.lastInsertPos);
      insertCommittedAndTentativeAtPos(tr, targetPos, trailingDelta, "", selection.empty);
    } else {
      tr.setMeta("addToHistory", false);
    }
  } else {
    tr.setMeta("addToHistory", false);
  }
  editor.view.dispatch(tr);

  const map = serializeEditorDoc(editor.state.doc);
  const caretOffset = Math.max(
    0,
    Math.min(map.value.length, flatToMarkdown(map, pmToFlat(map, editor.state.selection.from))),
  );
  return {
    transcript: "",
    draft: {
      text: map.value,
      selection: { start: caretOffset, end: caretOffset },
    },
    allowEmpty: true,
  };
}

export const ComposerDictationPreviewExtension = Extension.create({
  name: "composer-dictation-preview",
  addProseMirrorPlugins() {
    return [
      new Plugin<LiveDictationPluginState>({
        key: DictationPreviewPluginKey,
        state: {
          init: () => EMPTY_LIVE_DICTATION_STATE,
          apply(tr, value) {
            const meta = tr.getMeta(DictationPreviewPluginKey) as
              | LiveDictationPluginState
              | undefined;
            if (meta !== undefined) return meta;
            if (!tr.docChanged) return value;

            const docSize = tr.doc.content.size;
            const nextLastInsertPos =
              value.lastInsertPos !== null
                ? Math.max(0, Math.min(tr.mapping.map(value.lastInsertPos, 1), docSize))
                : null;

            const mappedSpans = mapSpansThroughTransaction(tr, value.spans).map((span, idx) => {
              const prev = value.spans[idx]!;
              if (prev.userEdited) return span;
              let touchedSpan = false;
              let curFrom = prev.from;
              let curTo = prev.to;
              for (const stepMap of tr.mapping.maps) {
                stepMap.forEach((oldStart, oldEnd) => {
                  if (oldEnd >= curFrom && oldStart <= curTo) {
                    touchedSpan = true;
                  }
                });
                curFrom = stepMap.map(curFrom, 1);
                curTo = Math.max(curFrom, stepMap.map(curTo, -1));
              }
              return touchedSpan ? { ...span, userEdited: true } : span;
            });

            if (!value.tentativeRange) {
              return {
                ...value,
                spans: mappedSpans,
                lastInsertPos: nextLastInsertPos,
              };
            }

            let touchedAtOrAfterTentative = false;
            let curTentativeFrom = value.tentativeRange.from;
            for (const stepMap of tr.mapping.maps) {
              stepMap.forEach((_oldStart, oldEnd) => {
                if (oldEnd >= curTentativeFrom) {
                  touchedAtOrAfterTentative = true;
                }
              });
              curTentativeFrom = stepMap.map(curTentativeFrom, 1);
            }

            const mappedFrom = Math.max(
              0,
              Math.min(tr.mapping.map(value.tentativeRange.from, 1), docSize),
            );
            const mappedTo = Math.max(
              mappedFrom,
              Math.min(tr.mapping.map(value.tentativeRange.to, -1), docSize),
            );
            const mappedOuterFrom = Math.min(
              mappedFrom,
              Math.max(0, Math.min(tr.mapping.map(value.tentativeRange.outerFrom, 1), docSize)),
            );
            const mappedOuterTo = Math.max(
              mappedTo,
              Math.max(0, Math.min(tr.mapping.map(value.tentativeRange.outerTo, -1), docSize)),
            );

            const currentText =
              mappedTo > mappedFrom ? tr.doc.textBetween(mappedFrom, mappedTo, "\n", "\ufffc") : "";
            const stillIntact =
              !touchedAtOrAfterTentative &&
              isEditableInlineRange(tr.doc, mappedFrom, mappedTo) &&
              currentText === value.tentativeInjected;

            if (!stillIntact) {
              const frozen = joinStreamText(value.committedWatermark, value.tentativeInjected);
              const frozenSpans = mappedSpans.map((span, idx) =>
                idx === mappedSpans.length - 1
                  ? {
                      ...span,
                      committedInjected: span.injected,
                      userEdited: true,
                    }
                  : span,
              );
              return {
                spans: frozenSpans,
                tentativeRange: null,
                tentativeInjected: "",
                committedWatermark: frozen,
                lastInsertPos: nextLastInsertPos,
              };
            }

            return {
              ...value,
              spans: mappedSpans,
              tentativeRange: {
                from: mappedFrom,
                to: mappedTo,
                outerFrom: mappedOuterFrom,
                outerTo: mappedOuterTo,
              },
              lastInsertPos: nextLastInsertPos,
            };
          },
        },
        props: {
          decorations(state) {
            const live = DictationPreviewPluginKey.getState(state) ?? EMPTY_LIVE_DICTATION_STATE;
            if (live.spans.length === 0) return DecorationSet.empty;
            const docSize = state.doc.content.size;
            const decorations: Decoration[] = [];
            for (const span of live.spans) {
              const from = Math.max(0, Math.min(span.from, docSize));
              const to = Math.max(from, Math.min(span.to, docSize));
              if (to > from) {
                decorations.push(
                  Decoration.inline(from, to, {
                    class: "text-muted-foreground/70",
                    "data-composer-dictation-preview": "true",
                  }),
                );
              }
            }
            return decorations.length === 0
              ? DecorationSet.empty
              : DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

function scrollCaretIntoView(editor: TiptapEditor): void {
  editor.view.dispatch(editor.state.tr.scrollIntoView());
}

/** Subscribes only to live dictation updates so the composer itself never re-renders while recording. */
export function ComposerDictationInlineBridge({
  editor,
  ownerKey,
  silentSelectionMeta,
  onHasPreviewChange,
}: {
  readonly editor: TiptapEditor | null;
  readonly ownerKey: string | null | undefined;
  readonly silentSelectionMeta: string;
  readonly onHasPreviewChange: (hasPreview: boolean) => void;
}) {
  const { session } = useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const snapshot = useVoiceInputSessionSnapshot(ownerKey ? session : null);
  const preview = useVoiceInputSessionActivity(
    ownerKey ? session : null,
    ownerKey ?? null,
    selectDictationPreview,
  );
  const owns = Boolean(ownerKey && snapshot.target?.ownerKey === ownerKey);
  const phase = owns ? snapshot.state.phase : "idle";
  const active = phase === "recording" || phase === "transcribing" || phase === "post-processing";
  const hasPreview =
    active && Boolean(preview && `${preview.committed}${preview.tentative}`.trim());
  const onChangeStable = useStableCallback(onHasPreviewChange);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams all dictated words as real editable gray text and swaps cleanly on Stop with full-context transcription
  useLayoutEffect(() => {
    onChangeStable(hasPreview);
    if (!editor || editor.isDestroyed) return;
    if (!active) {
      clearLiveDictationFromEditor(editor);
      return;
    }

    const current = DictationPreviewPluginKey.getState(editor.state) ?? EMPTY_LIVE_DICTATION_STATE;
    const nextCommitted = (preview?.committed ?? "").trim();
    const nextTentative = (preview?.tentative ?? "").trim();
    const nextFull = joinStreamText(nextCommitted, nextTentative);
    const { doc, selection } = editor.state;
    const lastSpan = current.spans.at(-1);

    if (isTentativeRangeIntact(doc, current) && lastSpan) {
      const caretAtTentativeEnd = selection.empty && selection.head === current.tentativeRange.to;
      if (caretAtTentativeEnd) {
        const committedDelta = computeLiveAppendDelta(
          current.committedWatermark,
          nextCommitted,
        ).trim();
        const afterCommitted =
          committedDelta.length > 0 ? nextCommitted : current.committedWatermark;
        const tentativeDelta = computeLiveAppendDelta(afterCommitted, nextFull).trim();
        if (committedDelta.length === 0 && tentativeDelta === current.tentativeInjected) {
          return;
        }
        const tr = editor.state.tr.setMeta(DICTATION_INSERT_META, true);
        if (committedDelta.length === 0) {
          tr.setMeta("addToHistory", false);
        }
        const res = replaceTentativeRangeInTransaction(
          tr,
          current.tentativeRange,
          committedDelta,
          tentativeDelta,
          true,
        );
        const mappedPrevSpans = mapSpansThroughTransaction(tr, current.spans.slice(0, -1));
        const nextSpanCommitted = joinStreamText(lastSpan.committedInjected, committedDelta);
        const nextSpanInjected = joinStreamText(nextSpanCommitted, tentativeDelta);
        const updatedLastSpan: LiveDictationSpan = {
          ...lastSpan,
          to: res.nextPos,
          outerTo: res.outerTo,
          committedInjected: nextSpanCommitted,
          injected: nextSpanInjected,
        };
        const nextSpans =
          updatedLastSpan.to > updatedLastSpan.from
            ? [...mappedPrevSpans, updatedLastSpan]
            : mappedPrevSpans;
        tr.setMeta(DictationPreviewPluginKey, {
          spans: nextSpans,
          tentativeRange: res.tentativeRange,
          tentativeInjected: tentativeDelta,
          committedWatermark: afterCommitted,
          lastInsertPos: res.nextPos,
        } satisfies LiveDictationPluginState);
        editor.view.dispatch(tr);
        scrollCaretIntoView(editor);
        return;
      }

      // User moved the caret away from the end of the gray text: stay calm until genuinely new
      // words arrive, then open a new gray span right at the user's caret.
      const prevFull = joinStreamText(current.committedWatermark, current.tentativeInjected);
      const newWords = computeLiveAppendDelta(prevFull, nextFull).trim();
      if (newWords.length === 0 || !selection.empty) return;

      const committedDelta = computeLiveAppendDelta(prevFull, nextCommitted).trim();
      const afterCommitted = committedDelta.length > 0 ? nextCommitted : prevFull;
      const tentativeDelta = computeLiveAppendDelta(afterCommitted, nextFull).trim();
      if (committedDelta.length === 0 && tentativeDelta.length === 0) return;

      const tr = editor.state.tr.setMeta(DICTATION_INSERT_META, true);
      const res = insertCommittedAndTentativeAtPos(
        tr,
        selection.head,
        committedDelta,
        tentativeDelta,
        true,
      );
      if (!res) return;
      const mappedPrev = mapSpansThroughTransaction(tr, current.spans).map((span, idx) =>
        idx === current.spans.length - 1 ? { ...span, committedInjected: span.injected } : span,
      );
      const freshSpan: LiveDictationSpan = {
        from: res.contentStart,
        to: res.nextPos,
        outerFrom: res.outerFrom,
        outerTo: res.outerTo,
        committedInjected: committedDelta,
        injected: joinStreamText(committedDelta, tentativeDelta),
        userEdited: false,
      };
      tr.setMeta(DictationPreviewPluginKey, {
        spans: [...mappedPrev, freshSpan],
        tentativeRange: res.tentativeRange,
        tentativeInjected: tentativeDelta,
        committedWatermark: afterCommitted,
        lastInsertPos: res.nextPos,
      } satisfies LiveDictationPluginState);
      editor.view.dispatch(tr);
      scrollCaretIntoView(editor);
      return;
    }

    const committedDelta = computeLiveAppendDelta(current.committedWatermark, nextCommitted).trim();
    const afterCommitted = committedDelta.length > 0 ? nextCommitted : current.committedWatermark;
    const tentativeDelta = computeLiveAppendDelta(afterCommitted, nextFull).trim();
    if (committedDelta.length === 0 && tentativeDelta.length === 0) return;
    if (!selection.empty && committedDelta.length === 0) return;

    const targetPos = resolveDictationInsertPos(editor.state, current.lastInsertPos);
    const followCaret = selection.empty;
    const tr = editor.state.tr.setMeta(DICTATION_INSERT_META, true);
    const res = insertCommittedAndTentativeAtPos(
      tr,
      targetPos,
      committedDelta,
      tentativeDelta,
      followCaret,
    );
    if (!res) return;

    const extendsLastSpan =
      lastSpan !== undefined &&
      isEditableInlineRange(doc, lastSpan.from, lastSpan.to) &&
      targetPos === lastSpan.to &&
      res.outerFrom === lastSpan.to;

    let nextSpans: LiveDictationSpan[];
    if (extendsLastSpan && lastSpan) {
      const mappedPrev = mapSpansThroughTransaction(tr, current.spans.slice(0, -1));
      const nextCommittedInjected = joinStreamText(lastSpan.committedInjected, committedDelta);
      nextSpans = [
        ...mappedPrev,
        {
          ...lastSpan,
          to: res.nextPos,
          outerTo: res.outerTo,
          committedInjected: nextCommittedInjected,
          injected: joinStreamText(nextCommittedInjected, tentativeDelta),
        },
      ];
    } else {
      const mappedPrev = mapSpansThroughTransaction(tr, current.spans);
      nextSpans = [
        ...mappedPrev,
        {
          from: res.contentStart,
          to: res.nextPos,
          outerFrom: res.outerFrom,
          outerTo: res.outerTo,
          committedInjected: committedDelta,
          injected: joinStreamText(committedDelta, tentativeDelta),
          userEdited: false,
        },
      ];
    }

    tr.setMeta(DictationPreviewPluginKey, {
      spans: nextSpans,
      tentativeRange: res.tentativeRange,
      tentativeInjected: tentativeDelta,
      committedWatermark: afterCommitted,
      lastInsertPos: res.nextPos,
    } satisfies LiveDictationPluginState);
    editor.view.dispatch(tr);
    if (followCaret) {
      scrollCaretIntoView(editor);
    }
  }, [active, editor, hasPreview, onChangeStable, preview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- silently clears tentative dictation styling on draft switch or unmount without touching committed text
  useLayoutEffect(
    () => () => {
      if (editor && !editor.isDestroyed) {
        clearLiveDictationFromEditor(editor, silentSelectionMeta);
      }
    },
    [editor, silentSelectionMeta],
  );

  return null;
}
