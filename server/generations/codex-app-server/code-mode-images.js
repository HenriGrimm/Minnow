// Codex versions may return a dynamic tool's images inside a string or as
// content blocks. Printing the raw result can tokenize the image bytes as text.
export const CODEX_CODE_MODE_IMAGE_OUTPUT = String.raw`for (const block of r?.content ?? (Array.isArray(r) ? r : [r])) {
  if (block?.type === "image") {
    image(block);
    continue;
  }
  const value = typeof block === "string" ? block : block?.text ?? JSON.stringify(block);
  if (!value) continue;
  text(value.replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, url => {
    image(url);
    return "[screenshot]";
  }));
}`;
