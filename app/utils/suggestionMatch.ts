import { sourceSimilarity, similarityPercent } from '../../electron/source-similarity.mjs'
import type { Suggestion } from '~/types/editor'

export { sourceSimilarity }

export function prepareSuggestions(candidates: Suggestion[], current: string): Suggestion[] {
  return candidates.filter(suggestion => typeof suggestion?.original === 'string' && suggestion.original.length > 0)
    .map(suggestion => {
      const localMatching = sourceSimilarity(suggestion.original, current)
      // Never propagate an upstream percentage, even on a containment match.
      return { ...suggestion, matching: localMatching, localMatching }
    })
    .sort((a, b) => b.localMatching - a.localMatching || a.id - b.id)
}

export function suggestionBadge(suggestion: Suggestion, current: string | undefined): string {
  const percent = similarityPercent(suggestion.original, current, suggestion.localMatching)
  return percent === null ? '—' : `${percent}%`
}
