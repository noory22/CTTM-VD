/**
 * Shared normalization, phase splitting, and deduplication helpers for
 * Process Mode live data and Process Logs CSV/graph consistency.
 */

export function roundTo2(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
}

/**
 * Returns true when a newly observed force at an already-recorded distance
 * should replace the stored force (keeps peak magnitude without creating duplicates).
 */
export function shouldReplaceForce(existingForce, candidateForce) {
  if (!Number.isFinite(candidateForce)) return false;
  if (!Number.isFinite(existingForce)) return true;
  return (
    candidateForce !== existingForce &&
    Math.abs(candidateForce) >= Math.abs(existingForce)
  );
}

export function normalizeDirection(direction) {
  if (typeof direction !== "string") return null;
  const normalized = direction.trim().toLowerCase();
  if (normalized === "insertion") return "Insertion";
  if (normalized === "retraction") return "Retraction";
  return null;
}

/**
 * Collapses duplicate distances within a single motion direction while preserving
 * point order and keeping the peak-magnitude force for each unique distance.
 */
export function deduplicateMotionSeries(points, directionLabel) {
  if (!Array.isArray(points) || points.length === 0) return [];

  const byDistance = new Map();

  for (const point of points) {
    const distance = roundTo2(point?.distance);
    const force = roundTo2(point?.force);
    if (distance === null || force === null) continue;

    const distKey = distance.toFixed(2);
    const existing = byDistance.get(distKey);

    if (!existing) {
      byDistance.set(distKey, {
        ...point,
        distance,
        force,
        direction: directionLabel,
      });
    } else if (shouldReplaceForce(existing.force, force)) {
      byDistance.set(distKey, {
        ...existing,
        ...point,
        distance,
        force,
        direction: directionLabel,
      });
    }
  }

  return Array.from(byDistance.values());
}

/**
 * Splits raw log entries into canonical Insertion (`forwardData`) and
 * Retraction (`backwardData`) series so the graph and exported CSV share
 * the exact same points with zero duplicate distances per direction.
 */
export function extractFullMotionData(rawData) {
  if (!Array.isArray(rawData) || rawData.length === 0) {
    return { forwardData: [], backwardData: [] };
  }

  const validPoints = [];
  let hasExplicitDirection = false;

  for (const row of rawData) {
    const distance = roundTo2(row?.distance);
    const force = roundTo2(row?.force);
    if (distance === null || force === null) continue;

    const dir = normalizeDirection(row?.direction);
    if (dir !== null) {
      hasExplicitDirection = true;
    }

    validPoints.push({
      ...row,
      distance,
      force,
      direction: dir,
    });
  }

  if (validPoints.length === 0) {
    return { forwardData: [], backwardData: [] };
  }

  let rawForward = [];
  let rawBackward = [];

  if (hasExplicitDirection) {
    for (const point of validPoints) {
      if (point.direction === "Retraction") {
        rawBackward.push(point);
      } else {
        rawForward.push(point);
      }
    }
  } else {
    // Legacy CSV files without a Direction column: split at the end of the
    // peak-distance plateau rather than a fixed `maxDistance - 0.5` cutoff.
    let maxObservedDist = Number.NEGATIVE_INFINITY;
    for (const point of validPoints) {
      if (point.distance > maxObservedDist) {
        maxObservedDist = point.distance;
      }
    }

    const peakTolerance = 0.05;
    let peakIdx = 0;
    for (let i = 0; i < validPoints.length; i++) {
      if (validPoints[i].distance >= maxObservedDist - peakTolerance) {
        peakIdx = i;
      }
    }

    const trailingPoints = validPoints.slice(peakIdx + 1);
    const minTrailingDist =
      trailingPoints.length > 0
        ? Math.min(...trailingPoints.map((p) => p.distance))
        : maxObservedDist;

    const hasRetractionPhase =
      trailingPoints.length > 0 && minTrailingDist < maxObservedDist - 0.2;

    if (hasRetractionPhase) {
      rawForward = validPoints.slice(0, peakIdx + 1);
      rawBackward = trailingPoints;
    } else {
      rawForward = validPoints;
      rawBackward = [];
    }
  }

  return {
    forwardData: deduplicateMotionSeries(rawForward, "Insertion"),
    backwardData: deduplicateMotionSeries(rawBackward, "Retraction"),
  };
}
