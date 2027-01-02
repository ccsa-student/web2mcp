import type { ToolSpec, ValidationResult } from '../../shared/types.js';
import { findsKnown, type KnownItem } from './knownItem.js';

export interface CanaryVerificationResult {
  passed: boolean;
  notes: string[];
}

export interface CanaryVerificationOptions {
  isFilteredSearch?: boolean;
  known?: KnownItem;
}

const MIN_REQUIRED_COVERAGE = 0.7;
const MIN_TYPE_ACCURACY = 0.7;
const CATASTROPHIC_COLLAPSE_RATIO = 0.15;

function normalizeEmittedValue(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (Array.isArray(val)) {
    return val
      .map((entry) => (entry === undefined || entry === null ? '' : String(entry).trim()))
      .filter(Boolean)
      .join(', ')
      .trim();
  }
  return String(val).replace(/\s+/g, ' ').trim();
}

export function verifyHealCanary(
  oldTool: ToolSpec,
  repairedTool: ToolSpec,
  extractedItems: Record<string, unknown>[],
  validation: ValidationResult | undefined,
  confidence: number,
  options: CanaryVerificationOptions = {},
): CanaryVerificationResult {
  const failures: string[] = [];
  const passedNotes: string[] = [];
  const itemCount = extractedItems.length;
  const isFilteredSearch = Boolean(options.isFilteredSearch);

  if (options.known && !findsKnown(extractedItems, options.known)) {
    failures.push('The repaired rows do not hold the item that the test search showed');
  }

  if (oldTool.fields.length > 0 && repairedTool.fields.length === 0) {
    failures.push('Repaired tool dropped all extraction fields');
  }

  if (validation) {
    if (!validation.valid) {
      failures.push(`Contract validation did not pass (${validation.failureKind})`);
    }
    if (validation.requiredCoverage < MIN_REQUIRED_COVERAGE) {
      failures.push(
        `Required field coverage ${Math.round(validation.requiredCoverage * 100)}% is below ${Math.round(MIN_REQUIRED_COVERAGE * 100)}% floor`,
      );
    }
    if (validation.typeAccuracy < MIN_TYPE_ACCURACY) {
      failures.push(
        `Field type accuracy ${Math.round(validation.typeAccuracy * 100)}% is below ${Math.round(MIN_TYPE_ACCURACY * 100)}% floor`,
      );
    }
  } else if (oldTool.kind !== 'structured' && itemCount === 0 && !isFilteredSearch) {
    failures.push('No items extracted during canary verification');
  }

  const baseline = oldTool.baselineSampleCount ?? 0;
  const isCollectionLike = oldTool.kind !== 'detail' && oldTool.kind !== 'structured';

  if (isCollectionLike && !isFilteredSearch) {
    if (baseline >= 10 && itemCount <= 1 && confidence < 0.9) {
      failures.push(
        `Catastrophic item-count collapse: extracted ${itemCount} item(s) vs baseline ${baseline} with confidence ${confidence.toFixed(2)} (< 0.90)`,
      );
    } else if (baseline >= 8 && itemCount / baseline < CATASTROPHIC_COLLAPSE_RATIO) {
      failures.push(
        `Catastrophic item-count collapse: extracted ${itemCount}/${baseline} items (${Math.round((itemCount / baseline) * 100)}% < 15% baseline floor)`,
      );
    }
  }

  const requiredFields = oldTool.fields.filter((f) => f.required);
  const checkedFields = requiredFields.length > 0 ? requiredFields : oldTool.fields;

  if (itemCount >= 4) {
    for (const oldField of checkedFields) {
      if (oldField.valueType === 'boolean' || oldField.valueType === 'currency') {
        continue;
      }
      const baselineDistinct = new Set(
        oldField.fingerprint.sampleValues
          .map((v) => String(v).replace(/\s+/g, ' ').trim().toLowerCase())
          .filter((v) => v.length > 0),
      );
      if (baselineDistinct.size < 2) {
        continue;
      }

      const emittedValues = extractedItems
        .map((row) => normalizeEmittedValue(row[oldField.name]))
        .filter((v) => v.length > 0);

      if (emittedValues.length < 4) {
        continue;
      }

      const distinctEmitted = new Set(emittedValues.map((v) => v.toLowerCase()));
      if (distinctEmitted.size === 1) {
        const sample = emittedValues[0].slice(0, 60);
        failures.push(
          `Constant-value collapse on field "${oldField.name}": all ${emittedValues.length} rows emitted "${sample}" (baseline had ${baselineDistinct.size} distinct values)`,
        );
      }
    }
  }

  if (failures.length > 0) {
    return {
      passed: false,
      notes: failures,
    };
  }

  passedNotes.push(
    baseline > 0
      ? `Item count verified: ${itemCount} item(s) vs baseline ${baseline}`
      : `Item count verified: ${itemCount} item(s)`,
  );
  if (validation) {
    passedNotes.push(
      `Contract quality verified: ${Math.round(validation.requiredCoverage * 100)}% required coverage, ${Math.round(validation.typeAccuracy * 100)}% type accuracy`,
    );
  }
  if (itemCount >= 4) {
    passedNotes.push(
      `Row variance verified across ${checkedFields.length} checked field(s)`,
    );
  }

  return {
    passed: true,
    notes: passedNotes,
  };
}
