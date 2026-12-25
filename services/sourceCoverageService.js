// Delivered source-coverage summary (Content Intelligence Phase 2, Part F).
//
// Recomputed from the FINAL accepted question payload — never the
// pre-quality-gate candidate pool — so the review-time coverage summary can
// never over-report source verification. A top-up / standard question (no
// frozen source references) is counted as AI-supplemented and is NEVER shown
// as source-verified.
export const buildDeliveredSourceCoverage = ({
  questions = [],
  evidencePlanSummary = null,
  selectedSourceCount = 0,
} = {}) => {
  const byResource = new Map();
  const chapters = new Set();
  let sourceVerifiedCount = 0;
  let contextDerivedCount = 0;
  let supplementedCount = 0;
  let unsupportedCount = 0;

  (Array.isArray(questions) ? questions : []).forEach((question) => {
    const provenance = question?.provenance || {};
    const references = Array.isArray(provenance.sourceReferences) ? provenance.sourceReferences : [];
    if (!references.length) {
      supplementedCount += 1;
      return;
    }
    if (provenance.groundingVerdict !== 'SUPPORTED') {
      unsupportedCount += 1;
    } else if (provenance.groundingMode === 'CONTEXT_DERIVED') {
      contextDerivedCount += 1;
    } else {
      sourceVerifiedCount += 1;
    }
    references.forEach((reference) => {
      const title = reference.resourceTitleSnapshot || reference.fileTitleSnapshot || 'Source metadata unavailable';
      byResource.set(title, (byResource.get(title) || 0) + 1);
      if (reference.chapterSnapshot) chapters.add(reference.chapterSnapshot);
    });
  });

  return {
    ...(evidencePlanSummary || {}),
    requestedCount: questions.length,
    sourcesSelected: evidencePlanSummary?.sourcesSelected ?? selectedSourceCount,
    sourcesRelevant: evidencePlanSummary?.sourcesRelevant ?? byResource.size,
    chaptersUsed: chapters.size,
    questionsByResource: Object.fromEntries(byResource),
    sourceVerifiedCount,
    contextDerivedCount,
    supplementedQuestionCount: supplementedCount,
    unsupportedCount,
    notFullyGroundedCount: unsupportedCount,
    // Compatibility keys used by the existing review UI.
    groundedQuestionCount: sourceVerifiedCount + contextDerivedCount + unsupportedCount,
  };
};
