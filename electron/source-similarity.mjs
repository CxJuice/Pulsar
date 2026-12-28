import leven from 'leven'

// Shared by the text worker, editor and Electron. Compare complete UTF-16
// strings without folding case, normalizing whitespace or stripping tags.
/** @param {string} original @param {string} current */
export function sourceSimilarity(original, current) {
  if (typeof original !== 'string' || typeof current !== 'string') return 0
  if (original === current) return 1
  return 1 - leven(original, current) / Math.max(original.length, current.length)
}

/** @param {string} original @param {string | undefined} current @param {number | undefined} score */
export function similarityPercent(original, current, score) {
  if (!current || typeof original !== 'string' || !original) return null
  if (original === current) return 100
  // Suppress stale perfect scores while the replacement worker request runs.
  if (score === undefined || !(score >= 0 && score < 1)) return null
  const length = Math.max(original.length, current.length)
  // Recover the integer numerator before truncation (e.g. 1 - 4/5).
  const matched = Math.round(score * length)
  return matched < length ? Math.floor(matched * 100 / length) : null
}
