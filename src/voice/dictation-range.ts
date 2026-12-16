/**
 * Tracks caret anchor + committed/interim text while live STT dictation runs.
 *
 * The range rewrites the composer on every partial, so it must notice when
 * someone else changed the field in between: the message was sent, the user
 * typed or pasted. Then what dictation wrote so far belongs to the field and
 * dictation goes on at the caret. The utterance that was on screen keeps
 * arriving with its earlier words in it, so those words are dropped from it.
 */

/** Mutable dictation span inside a composer textarea. */
export class DictationRange {
  private anchor = 0;
  private beforeAnchor = '';
  private afterAnchor = '';
  private committed = '';
  private interim = '';
  private interimUtterance: number | null = null;
  /** The field's value when the range last wrote it (or started). */
  private written = '';
  /** Words of an utterance the field already has, left out of that utterance's later text. */
  private handedOver: { utterance: number; words: number } | null = null;

  /** Snapshot caret and split surrounding text at dictation start. */
  start(input: HTMLTextAreaElement): void {
    this.anchorAt(input);
    this.committed = '';
    this.interim = '';
    this.interimUtterance = null;
    this.handedOver = null;
  }

  /**
   * Take up the field as it is when someone else changed it since the last
   * render: the dictated text stays where it is and dictation goes on at the caret.
   */
  sync(input: HTMLTextAreaElement): void {
    if (input.value === this.written) return;
    if (this.interim && this.interimUtterance !== null) {
      const earlier = this.handedOver?.utterance === this.interimUtterance ? this.handedOver.words : 0;
      this.handedOver = { utterance: this.interimUtterance, words: earlier + countWords(this.interim) };
    }
    this.anchorAt(input);
    this.committed = '';
    this.interim = '';
  }

  /** Append a finalized segment and clear interim preview. */
  applySegment(text: string, utterance?: number): void {
    const trimmed = this.withoutHandedOver(text, utterance);
    if (utterance !== undefined && this.handedOver?.utterance === utterance) this.handedOver = null;
    this.interim = '';
    this.interimUtterance = null;
    if (trimmed) this.committed = this.committed ? `${this.committed} ${trimmed}` : trimmed;
  }

  /** Set in-flight partial text after committed segments. */
  setInterim(text: string, utterance?: number): void {
    this.interim = this.withoutHandedOver(text, utterance);
    this.interimUtterance = utterance ?? null;
  }

  /** Replace the entire dictation range with reconciled final text. */
  setFinal(text: string): void {
    this.committed = text.trim();
    this.interim = '';
    this.interimUtterance = null;
  }

  /** Rewrite textarea value and move caret to end of dictation range. True when the value changed. */
  render(input: HTMLTextAreaElement): boolean {
    const dictation = this.buildDictationText();
    const value = `${this.beforeAnchor}${dictation}${this.afterAnchor}`;
    const changed = input.value !== value;
    if (changed) input.value = value;
    // Read back: the field normalizes line endings.
    this.written = input.value;
    const caret = this.beforeAnchor.length + dictation.length;
    input.setSelectionRange(caret, caret);
    return changed;
  }

  /** Restore pre-dictation value on error. */
  restore(input: HTMLTextAreaElement): void {
    input.value = `${this.beforeAnchor}${this.afterAnchor}`;
    input.setSelectionRange(this.anchor, this.anchor);
    this.written = input.value;
  }

  /** Current dictation text (committed + interim). */
  getDictationText(): string {
    return this.buildDictationText();
  }

  private anchorAt(input: HTMLTextAreaElement): void {
    this.anchor = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? this.anchor;
    this.beforeAnchor = input.value.slice(0, this.anchor);
    this.afterAnchor = input.value.slice(end);
    this.written = input.value;
  }

  private withoutHandedOver(text: string, utterance?: number): string {
    const trimmed = text.trim();
    if (utterance === undefined || this.handedOver?.utterance !== utterance) return trimmed;
    return trimmed.split(/\s+/).slice(this.handedOver.words).join(' ');
  }

  /** Committed then interim words, with a space from the text before them (partials too, not only finals). */
  private buildDictationText(): string {
    const text = [this.committed, this.interim].filter(Boolean).join(' ');
    if (!text || !this.beforeAnchor || /\s$/.test(this.beforeAnchor)) return text;
    return ` ${text}`;
  }
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}
