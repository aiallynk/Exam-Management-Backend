import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  SOURCE_GROUNDING_CLASSES,
  assessSourceDependency,
  buildTypeAwareRetrievalIntent,
  countTypeSpecificEvidenceCandidates,
  getSourceGroundingRequirement,
  isGenericPedagogicalFiller,
} from '../services/sourceGroundingContract.js';
import { verifyGroundingAgainstEvidence } from '../services/groundingValidatorService.js';
import { buildSufficiencyDiagnostics } from '../services/sourceSufficiencyPreflightService.js';
import { applyFinalGenerationQualityGate } from '../services/finalGenerationQualityGate.js';
import { canGenerateAiSupplement } from '../utils/sourceGroundedFulfilment.js';

const waterPassage = `For three summers, the village of Kalyanpur faced a severe water shortage. The community built rooftop channels that carried rainwater into a shared storage tank beside the school. Students measured daily use, repaired leaking taps, and asked every household to reuse water for gardens. By the end of the season, the tank still held enough water for drinking and the vegetable plots remained green.`;
const floodPassage = `When the river flooded after two days of rain, Meera's family left their home before dawn with only a small bag of clothes. They stayed in the school hall, where neighbours shared food and blankets. Meera kept looking at the river and worried about the books she had left behind, but her brother made a paper boat to cheer the younger children.`;
const photosynthesisPassage = `Photosynthesis is the process by which green plants use sunlight, water, and carbon dioxide to make glucose. Chlorophyll in the leaves captures light energy. Oxygen is released as a by-product, and the glucose provides energy for growth.`;

const chunks = [
  { _id: 'water-source', text: waterPassage, sourceId: 'source-a', chunkIndex: 0 },
  { _id: 'flood-source', text: floodPassage, sourceId: 'source-b', chunkIndex: 0 },
  { _id: 'science-source', text: photosynthesisPassage, sourceId: 'source-c', chunkIndex: 0 },
];

describe('source-grounded semantic fidelity contract', () => {
  test('maps the affected writing types to type-aware contracts', () => {
    assert.equal(getSourceGroundingRequirement('PARAGRAPH').kind, SOURCE_GROUNDING_CLASSES.PASSAGE_ANCHORED);
    assert.equal(getSourceGroundingRequirement('ESSAY').kind, SOURCE_GROUNDING_CLASSES.CONTEXT_CREATIVE);
    assert.equal(getSourceGroundingRequirement('ESSAY_STORY').groundingMode, 'CONTEXT_DERIVED');
    assert.equal(getSourceGroundingRequirement('ESSAY_LETTER').requiresStimulus, true);
    assert.equal(getSourceGroundingRequirement('MULTIPLE_CHOICE').kind, SOURCE_GROUNDING_CLASSES.DIRECT_FACT);
  });

  test('builds different bounded retrieval intents for passage, essay, story, letter and factual work', () => {
    assert.match(buildTypeAwareRetrievalIntent({ questionType: 'PARAGRAPH' }), /coherent/i);
    assert.match(buildTypeAwareRetrievalIntent({ questionType: 'ESSAY_STORY' }), /narrative event/i);
    assert.match(buildTypeAwareRetrievalIntent({ questionType: 'ESSAY_LETTER' }), /communication/i);
    assert.match(buildTypeAwareRetrievalIntent({ questionType: 'MULTIPLE_CHOICE' }), /answer-bearing/i);
  });

  test('Paragraph requires an authoritative source passage and a question about concrete details', async () => {
    const dependency = assessSourceDependency({
      questionType: 'PARAGRAPH',
      passage: waterPassage,
      questionText: 'According to the passage, how did Kalyanpur use rooftop channels and the shared storage tank to address the water shortage?',
      evidenceChunks: [chunks[0]],
    });
    assert.equal(dependency.valid, true);
    const grounded = await verifyGroundingAgainstEvidence({
      questionType: 'PARAGRAPH',
      passage: waterPassage,
      questionText: 'According to the passage, how did Kalyanpur use rooftop channels and the shared storage tank to address the water shortage?',
      correctAnswer: 'A response explaining rainwater collection in the shared tank and conservation by the village.',
      evidenceChunks: [chunks[0]],
      escalateFn: async () => ({ byId: new Map([['scenario', true]]), answerSupported: true }),
    });
    assert.equal(grounded.verdict, 'SUPPORTED');
    assert.equal(grounded.groundingMode, 'PASSAGE_ANCHORED');
  });

  test('generic paragraph/essay/story filler cannot pass on one broad word overlap', async () => {
    const generic = 'Write a creative story inspired by English.';
    assert.equal(isGenericPedagogicalFiller({ questionType: 'ESSAY_STORY', questionText: generic }), true);
    assert.equal(isGenericPedagogicalFiller({ questionType: 'PARAGRAPH', questionText: 'Sample paragraph question about English?' }), true);
    assert.equal(assessSourceDependency({ questionType: 'ESSAY', questionText: 'Write an essay on English.', evidenceChunks: [{ text: 'English language lessons are held weekly.' }] }).valid, false);
    const result = await verifyGroundingAgainstEvidence({
      questionType: 'ESSAY_STORY',
      questionText: generic,
      correctAnswer: 'Any coherent story.',
      evidenceChunks: [{ text: 'English language lessons are held weekly.' }],
      escalateFn: async () => { throw new Error('generic prompts must not escalate'); },
    });
    assert.equal(result.verdict, 'UNSUPPORTED');
  });

  test('essay, story and letter prompts need concrete source anchors', () => {
    assert.equal(assessSourceDependency({
      questionType: 'ESSAY',
      questionText: 'Using Kalyanpur\'s water shortage and rooftop rainwater tank, write an essay evaluating community participation.',
      evidenceChunks: [chunks[0]],
    }).valid, true);
    assert.equal(assessSourceDependency({
      questionType: 'ESSAY_STORY',
      questionText: 'Using Meera\'s family leaving home after the flood and the school hall shelter, write a story from Meera\'s point of view.',
      evidenceChunks: [chunks[1]],
    }).valid, true);
    assert.equal(assessSourceDependency({
      questionType: 'ESSAY_LETTER',
      questionText: 'After reading about Kalyanpur\'s leaking taps and shared water tank, write a formal letter to the school principal proposing two conservation actions.',
      evidenceChunks: [chunks[0]],
    }).valid, true);
  });

  test('ambiguous contextual support performs no more than one bounded verification call', async () => {
    let calls = 0;
    await verifyGroundingAgainstEvidence({
      questionType: 'ESSAY',
      questionText: 'Write an essay on the village water shortage and rooftop tank while evaluating an unmentioned solar dam.',
      correctAnswer: 'A response about the solar dam.',
      evidenceChunks: [chunks[0]],
      escalateFn: async () => { calls += 1; return { byId: new Map([['scenario', false]]), answerSupported: false }; },
    });
    assert.ok(calls <= 1);
  });
});

describe('type-aware source sufficiency', () => {
  test('many generic chunks cannot fake type support, while coherent passages can', () => {
    const generic = Array.from({ length: 9 }, () => ({ text: 'English.' }));
    assert.equal(countTypeSpecificEvidenceCandidates({ questionType: 'PARAGRAPH', chunks: generic }), 0);
    const result = buildSufficiencyDiagnostics({
      selectedSourceCount: 1,
      relevantSourceIds: ['source-a'],
      relevantChunkCount: 9,
      requestedCount: 6,
      requestedTypes: [{ type: 'PARAGRAPH', count: 2 }, { type: 'ESSAY_STORY', count: 2 }, { type: 'ESSAY', count: 2 }],
      retrievedChunks: generic,
    });
    assert.equal(result.requestedQuestionTypes.every((entry) => entry.likelySupportable === false), true);

    const supported = buildSufficiencyDiagnostics({
      selectedSourceCount: 2,
      relevantSourceIds: ['source-a', 'source-b'],
      relevantChunkCount: 3,
      requestedCount: 2,
      requestedTypes: [{ type: 'PARAGRAPH', count: 2 }],
      retrievedChunks: [chunks[0], { ...chunks[0], _id: 'water-second' }, chunks[1]],
    });
    assert.equal(supported.requestedQuestionTypes[0].evidenceCandidates, 3);
    assert.equal(supported.requestedQuestionTypes[0].likelySupportable, true);
  });
});

describe('final source generation gate', () => {
  const alwaysAllow = async () => ({ decision: 'ALLOW', outcomes: [] });
  const alwaysNovel = async () => ({ likelyDuplicate: false });
  const reserve = async ({ question }) => ({ novel: true, exactSignature: `exact-${question.questionText}`, nearSignature: 'near', blueprintSignature: 'blueprint' });

  test('exact and near duplicate supplements cannot reach the final payload', async () => {
    const result = await applyFinalGenerationQualityGate({
      tenantId: 'tenant', userId: 'user', generationRunId: 'run', topic: 'Water conservation',
      questions: [
        { questionType: 'SHORT_ANSWER', questionText: 'How did the village conserve water?', correctAnswer: 'By harvesting rainwater.' },
        { questionType: 'SHORT_ANSWER', questionText: 'How did the village conserve water', correctAnswer: 'By harvesting rainwater.' },
        { questionType: 'SHORT_ANSWER', questionText: 'Which repairs reduced water waste at school?', correctAnswer: 'Leaking taps.' },
      ],
      repeatPolicyFn: alwaysAllow,
      noveltyProbeFn: alwaysNovel,
      noveltyReserveFn: reserve,
    });
    assert.equal(result.questions.length, 2);
    assert.equal(result.rejectionReasons.DUPLICATE_BATCH_EXACT, 1);
  });

  test('a generic supplemented writing prompt is rejected rather than relabelled as source evidence', async () => {
    const result = await applyFinalGenerationQualityGate({
      tenantId: 'tenant', userId: 'user', generationRunId: 'run', topic: 'English',
      questions: [{ questionType: 'ESSAY', questionText: 'Write an essay on English.', correctAnswer: 'Any essay.' }],
      repeatPolicyFn: alwaysAllow,
      noveltyProbeFn: alwaysNovel,
      noveltyReserveFn: reserve,
    });
    assert.equal(result.questions.length, 0);
    assert.equal(result.rejectionReasons.GENERIC_FILLER, 1);
  });

  test('Strict Source never enables a standard/top-up path, while explicitly non-strict modes may try a labelled supplement', () => {
    assert.equal(canGenerateAiSupplement('STRICT_SOURCE'), false);
    assert.equal(canGenerateAiSupplement('SELECTED_CONTEXT'), true);
    assert.equal(canGenerateAiSupplement('AUTO_CONTEXT'), true);
  });
});
