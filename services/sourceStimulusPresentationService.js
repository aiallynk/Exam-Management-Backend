// Candidate-facing source stimuli are a presentation of immutable
// ContextChunk text, never a replacement for it.  The original chunk remains
// the only provenance/grounding authority; this small cleaner only removes
// parsing artefacts that make an otherwise usable passage unpleasant to read.

const normalizeLine = (value) => String(value || '')
  .replace(/\u00ad/g, '')
  .replace(/\s+/g, ' ')
  .trim();

const isPresentationNoise = (line) => {
  if (!line) return true;
  if (/^(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?$/i.test(line)) return true;
  if (/^(?:printed|downloaded|generated|reprinted|revised)\s*(?:on|:)?\s*\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/i.test(line)) return true;
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(line)) return true;
  if (/^[\w .-]+\.(?:pdf|docx?|pptx?|xlsx?)$/i.test(line)) return true;
  return false;
};

export const cleanSourceStimulusText = (rawText = '') => {
  const lines = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(normalizeLine)
    .filter((line) => !isPresentationNoise(line));

  const deduped = [];
  for (const line of lines) {
    // PDF headers/footers commonly occur as adjacent duplicate lines. Do not
    // remove non-adjacent repetitions: they may be meaningful source prose.
    if (deduped.length && deduped[deduped.length - 1].toLowerCase() === line.toLowerCase()) continue;
    deduped.push(line);
  }

  return deduped
    .join('\n')
    // Join only a clear hyphenated line break; ordinary hyphens stay intact.
    .replace(/([\p{L}])-[ \t]*\n[ \t]*([\p{L}])/gu, '$1$2')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
};

export const sourceStimulusPresentationInternals = Object.freeze({
  normalizeLine,
  isPresentationNoise,
});
