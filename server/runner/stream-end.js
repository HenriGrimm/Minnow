const STREAM_CUT_OFF_MESSAGE = "The model's reply was cut off before it finished. The partial reply was kept.";
const STREAM_NO_OUTPUT_MESSAGE = "The model returned no output (the stream ended early).";
function classifyStreamEnd(input) {
  const streamError = input.streamError?.trim();
  if (streamError) {
    return { kind: "provider_error", message: streamError };
  }
  if (input.endStatus === "error") {
    return { kind: "provider_error", message: "Generation failed" };
  }
  if (input.endStatus === "cancelled") {
    return { kind: "aborted" };
  }
  if (input.finishReason === "length") {
    return { kind: "truncated" };
  }
  if (input.finishReason || input.toolCallsCount > 0) {
    return { kind: "complete" };
  }
  // Some providers end a finished reply with [DONE] but never send a
  // finish_reason. Only a stream that also lacks [DONE] was really cut off.
  if (input.streamDone && input.textLength > 0) {
    return { kind: "complete", finishReasonMissing: true };
  }
  return { kind: "incomplete" };
}
function applyClassifiedStreamEnd(classified, context) {
  switch (classified.kind) {
    case "provider_error":
      throw new Error(classified.message ?? "Generation failed");
    case "aborted":
      throw new DOMException("Aborted", "AbortError");
    case "truncated":
      return { truncated: true };
    case "incomplete": {
      if (context.textLength === 0 && context.hasPostToolTail) {
        return { truncated: false };
      }
      throw new Error(context.textLength > 0 ? STREAM_CUT_OFF_MESSAGE : STREAM_NO_OUTPUT_MESSAGE);
    }
    case "complete":
      return { truncated: false };
    default:
      return { truncated: false };
  }
}
export {
  STREAM_CUT_OFF_MESSAGE,
  STREAM_NO_OUTPUT_MESSAGE,
  applyClassifiedStreamEnd,
  classifyStreamEnd
};
