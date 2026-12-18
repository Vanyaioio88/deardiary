// Code-based evaluators: deterministic metrics that need no model.

export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

const mean = (values) => {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
};

/** Mean over an array of numbers, ignoring null/undefined. Returns null when nothing is left. */
export { mean };

export function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

/**
 * Id retrieval metrics.
 *   returned  ids the system gave back
 *   expected  ids that must be found
 *   optional  ids that are acceptable but neither required nor noise
 * Returns null for a metric when it is undefined (nothing expected / nothing returned).
 */
export function idMetrics(returned = [], expected = [], optional = []) {
  const uniq = (arr) => [...new Set(arr.map(String))];
  const got = uniq(returned);
  const want = uniq(expected);
  const maybe = uniq(optional);
  const hits = got.filter((id) => want.includes(id));
  const relevant = got.filter((id) => !maybe.includes(id));
  return {
    recall: ratio(hits.length, want.length),
    precision: ratio(hits.length, relevant.length),
    returned: got.length,
    hits: hits.length,
    noise: relevant.filter((id) => !want.includes(id)).length,
  };
}

/** True when any keyword (after normalization) appears in the text. */
export function mentionsAny(text, keywords = []) {
  const haystack = normalize(text);
  return keywords.some((k) => normalize(k) && haystack.includes(normalize(k)));
}

/**
 * Todo extraction metrics. `groups` is an array of keyword groups; a group is satisfied when any
 * of its keywords appears in an extracted todo, and an extracted todo is relevant when it
 * satisfies any group.
 */
export function todoMetrics(extracted = [], groups = []) {
  const hit = groups.map((g) => extracted.some((t) => mentionsAny(t, g)));
  const relevant = extracted.filter((t) => groups.some((g) => mentionsAny(t, g))).length;
  const recall = ratio(hit.filter(Boolean).length, groups.length);
  const precision = ratio(relevant, extracted.length);
  const f1 = recall !== null && precision !== null && recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : null;
  return { recall, precision, f1 };
}

/** Proposal metrics for chat: did the agent propose the expected todos, and only those. */
export const proposalMetrics = todoMetrics;
