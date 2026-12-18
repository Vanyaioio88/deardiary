// Pure prompt-text helpers with no imports, so the fallback generator can use them before
// lib/prompts-fallback.mjs exists.

export function listPromptVariables(text = '') {
  return [...new Set([...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))];
}

/** Fill {{name}} placeholders. Missing variables compile to an empty string. */
export function compilePrompt(template, vars = {}) {
  return String(template).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, key) => {
    const value = vars[key];
    return value === undefined || value === null ? '' : String(value);
  });
}
