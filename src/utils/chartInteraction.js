import { Interaction } from 'chart.js';
import { getRelativePosition } from 'chart.js/helpers';

export const NEAREST_X_PER_DATASET_MODE = 'nearestXPerDataset';

const X_SPAN_TOLERANCE_PX = 16;
const CURVE_HIT_TOLERANCE_PX = 8;

/**
 * Finds the visible element in a dataset closest in pixel X to `targetX`,
 * breaking ties by closest pixel Y to `targetY`, and computes the dataset's X span.
 */
function findNearestInMeta(meta, targetX, targetY, useFinalPosition) {
  let best = null;
  let bestDx = Number.POSITIVE_INFINITY;
  let bestDy = Number.POSITIVE_INFINITY;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < meta.data.length; i++) {
    const element = meta.data[i];
    if (!element || element.skip) continue;

    const center = element.getCenterPoint(useFinalPosition);
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) continue;

    if (center.x < minX) minX = center.x;
    if (center.x > maxX) maxX = center.x;

    const dx = Math.abs(center.x - targetX);
    const dy = Math.abs(center.y - targetY);

    if (dx < bestDx || (dx === bestDx && dy < bestDy)) {
      bestDx = dx;
      bestDy = dy;
      best = { element, datasetIndex: meta.index, index: i, center, dx, dy };
    }
  }

  return best ? { best, minX, maxX } : null;
}

/**
 * Registers a Chart.js interaction mode that returns one nearest-in-X point per
 * visible dataset covering the hovered X position, so overlapping curves (such as
 * Insertion and Retraction with identical forces) both appear in the tooltip.
 */
export function registerChartInteractionModes() {
  if (Interaction.modes[NEAREST_X_PER_DATASET_MODE]) return;

  Interaction.modes[NEAREST_X_PER_DATASET_MODE] = function (chart, e, _options, useFinalPosition) {
    const position = getRelativePosition(e, chart);
    if (!chart.isPointInArea(position)) {
      return [];
    }

    const visibleMetas = chart.getSortedVisibleDatasetMetas();
    const primaryMetas = [];
    const curveMetas = [];

    for (const meta of visibleMetas) {
      const label = chart.data.datasets[meta.index]?.label || '';
      if (label.includes('Curve')) {
        curveMetas.push(meta);
      } else {
        primaryMetas.push(meta);
      }
    }

    let anchor = null;
    for (const meta of primaryMetas) {
      const result = findNearestInMeta(meta, position.x, position.y, useFinalPosition);
      if (!result) continue;

      const { best } = result;
      if (
        !anchor ||
        best.dx < anchor.dx ||
        (best.dx === anchor.dx && best.dy < anchor.dy)
      ) {
        anchor = best;
      }
    }

    const items = [];

    if (anchor) {
      const anchorX = anchor.center.x;
      for (const meta of primaryMetas) {
        const result = findNearestInMeta(meta, anchorX, position.y, useFinalPosition);
        if (!result) continue;

        if (anchorX >= result.minX - X_SPAN_TOLERANCE_PX && anchorX <= result.maxX + X_SPAN_TOLERANCE_PX) {
          items.push({
            element: result.best.element,
            datasetIndex: result.best.datasetIndex,
            index: result.best.index,
          });
        }
      }
    }

    for (const meta of curveMetas) {
      const result = findNearestInMeta(meta, position.x, position.y, useFinalPosition);
      if (result && result.best.dx <= CURVE_HIT_TOLERANCE_PX) {
        items.push({
          element: result.best.element,
          datasetIndex: result.best.datasetIndex,
          index: result.best.index,
        });
      }
    }

    items.sort((a, b) => a.datasetIndex - b.datasetIndex);
    return items;
  };
}
