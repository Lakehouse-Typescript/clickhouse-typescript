import { compressionRatioAggregates } from './compression-ratio.js';
import { curveAggregates } from './curves.js';
import { deltaAggregates } from './delta.js';
import { dependenceAggregates } from './dependence.js';
import { distinctTypeAggregates } from './distinct-types.js';
import { flameGraphAggregates } from './flame-graph.js';
import { groupArrayAggregates } from './group-arrays.js';
import { groupFormatAggregates } from './group-format.js';
import { heavyHitterAggregates } from './heavy-hitters.js';
import { histogramAggregates } from './histogram.js';
import { intervalAggregates } from './intervals.js';
import { jsonPatchAggregates } from './json-patch.js';
import { mappedArrayAggregates } from './mapped-arrays.js';
import { meanTestAggregates } from './mean-tests.js';
import { momentAggregates } from './moments.js';
import type { AggregateDefinition } from './registry.js';
import { regressionAggregates } from './regression.js';
import { sampleTestAggregates } from './sample-tests.js';
import { sequenceNextNodeAggregates } from './sequence-next-node.js';
import { sparkbarAggregates } from './sparkbar.js';
import { stochasticRegressionAggregates } from './stochastic-regression.js';
import { timeDecayAggregates } from './time-decay.js';
import { timeSeriesMaskAggregates } from './time-series-masks.js';
import { uniqThetaAggregates } from './uniq-theta.js';
import { valueAggregates } from './values.js';
import { vectorClusterAggregates } from './vector-clusters.js';

/** All registered families. A function, because the modules here and `types.ts` import each other. */
export function aggregateFamilies(): readonly (readonly AggregateDefinition[])[] {
  return [
    valueAggregates, momentAggregates, regressionAggregates, deltaAggregates, dependenceAggregates, histogramAggregates,
    heavyHitterAggregates, sampleTestAggregates, meanTestAggregates, intervalAggregates, curveAggregates,
    timeDecayAggregates, mappedArrayAggregates, groupArrayAggregates, groupFormatAggregates, sparkbarAggregates,
    sequenceNextNodeAggregates, compressionRatioAggregates, distinctTypeAggregates, jsonPatchAggregates,
    stochasticRegressionAggregates, uniqThetaAggregates, timeSeriesMaskAggregates, flameGraphAggregates,
    vectorClusterAggregates,
  ];
}
