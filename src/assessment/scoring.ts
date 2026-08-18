import type { Check, Finding } from '../shared/types';

export interface WeightedFinding {
  finding: Finding;
  severity: Check['severity'];
}

export interface ScoreComponent {
  checkId: string;
  status: Finding['status'];
  severity: Check['severity'];
  weight: number;
  credit: number;
  earnedWeight: number;
  included: boolean;
}

export type AssessmentGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface AssessmentScore {
  score: number | null;
  grade: AssessmentGrade | null;
  earnedWeight: number;
  availableWeight: number;
  components: readonly ScoreComponent[];
}

/**
 * These bands make a grade legible while preserving the precise weighted
 * score. The four 10-point bands distinguish excellent, strong, adequate,
 * and weak posture; anything below 60 is materially incomplete.
 */
export const GRADE_BANDS: readonly {
  grade: AssessmentGrade;
  minimumScore: number;
}[] = [
  { grade: 'A', minimumScore: 90 },
  { grade: 'B', minimumScore: 80 },
  { grade: 'C', minimumScore: 70 },
  { grade: 'D', minimumScore: 60 },
  { grade: 'F', minimumScore: 0 },
];

const SEVERITY_WEIGHTS: Readonly<Record<Check['severity'], number>> = {
  critical: 10,
  warn: 5,
  info: 1,
};

/**
 * Scores findings from their persisted severity while retaining every
 * component of the derivation. Skipped checks have no available or earned
 * weight, so they can never improve a grade.
 */
export function scoreFindings(
  findings: readonly WeightedFinding[],
): AssessmentScore {
  const components = findings
    .map(toScoreComponent)
    .sort((left, right) => left.checkId.localeCompare(right.checkId));

  const availableWeight = components.reduce(
    (total, component) => total + (component.included ? component.weight : 0),
    0,
  );
  const earnedWeight = components.reduce(
    (total, component) => total + component.earnedWeight,
    0,
  );
  const score =
    availableWeight === 0
      ? null
      : roundScore((earnedWeight / availableWeight) * 100);

  return {
    score,
    grade: score === null ? null : gradeForScore(score),
    earnedWeight,
    availableWeight,
    components: Object.freeze(components),
  };
}

function toScoreComponent({
  finding,
  severity,
}: WeightedFinding): ScoreComponent {
  const included = finding.status !== 'skipped';
  const weight = SEVERITY_WEIGHTS[severity];
  const credit = included ? creditForStatus(finding.status) : 0;

  return {
    checkId: finding.checkId,
    status: finding.status,
    severity,
    weight,
    credit,
    earnedWeight: weight * credit,
    included,
  };
}

function creditForStatus(status: Finding['status']): number {
  switch (status) {
    case 'pass':
    case 'info':
      return 1;
    case 'warn':
      return 0.5;
    case 'fail':
    case 'error':
      return 0;
    case 'skipped':
      return 0;
  }
}

function roundScore(score: number): number {
  return Math.round(score * 100) / 100;
}

function gradeForScore(score: number): AssessmentGrade {
  const band = GRADE_BANDS.find(({ minimumScore }) => score >= minimumScore);
  if (band === undefined) {
    throw new Error('Assessment score has no grade band.');
  }
  return band.grade;
}
