/**
 * Classify why an SSE completion round ended (pure, no DOM).
 */
export type StreamEndKind = 'complete' | 'truncated' | 'aborted' | 'provider_error' | 'incomplete';
/** A reply that streamed text but ended without a finish reason or `[DONE]`. */
export declare const STREAM_CUT_OFF_MESSAGE: string;
/** A round that ended before any output. */
export declare const STREAM_NO_OUTPUT_MESSAGE: string;
export declare function classifyStreamEnd(input: {
    finishReason: string | undefined;
    toolCallsCount: number;
    textLength: number;
    streamError?: string | null;
    endStatus?: 'complete' | 'error' | 'cancelled';
    /** The stream ended with `data: [DONE]`. */
    streamDone?: boolean;
}): {
    kind: StreamEndKind;
    message?: string;
    /** Complete only because `[DONE]` arrived; the provider sent no finish_reason. */
    finishReasonMissing?: true;
};
/** Throw or return truncation flag based on {@link classifyStreamEnd}. */
export declare function applyClassifiedStreamEnd(classified: ReturnType<typeof classifyStreamEnd>, context: {
    hasPostToolTail: boolean;
    textLength: number;
}): {
    truncated: boolean;
};
