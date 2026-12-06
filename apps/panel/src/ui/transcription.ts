/**
 * Transcribing the recording can also trigger a paid classification.
 *
 * Transcription adds utterances to the timeline and queues a fresh summary. If call outcome or analysis is
 * enabled, the summary queues classification, which makes another paid provider call. Show this before the
 * operator clicks "Transcrever".
 */
export const transcribeAlsoClassifies = (settings: { outcome: boolean; analysis: boolean }): boolean => settings.outcome || settings.analysis;
