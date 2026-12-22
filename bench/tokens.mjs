// One neutral tokenizer for every tool, so comparisons measure payload size, not one model's bill.
import { getEncoding } from "js-tiktoken";

const enc = getEncoding("o200k_base");
export const countTokens = (text) => enc.encode(String(text)).length;

/** Tokens a client sends the model for a tool list: names, descriptions, input schemas, and instructions. */
export function toolListTokens(tools, instructions = "") {
  const shown = tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  return countTokens(JSON.stringify(shown)) + (instructions ? countTokens(instructions) : 0);
}

/** Tokens of a tool result's text parts. Images are measured separately by bytes & dimensions. */
export function resultTokens(result) {
  return (result?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .reduce((n, c) => n + countTokens(c.text), 0);
}

/** Total decoded byte size of image attachments in a tool result. */
export function resultImageBytes(result) {
  return (result?.content ?? [])
    .filter((c) => c.type === "image" && typeof c.data === "string")
    .reduce((n, c) => n + Buffer.from(c.data, "base64").length, 0);
}
