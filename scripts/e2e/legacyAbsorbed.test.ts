import { describe, expect, it } from 'vitest';

import { legacyKey } from './legacy';
import { validateLegacyExecution } from './legacyExecution';
import { legacyExecutionSchema } from './legacyExecutionSchema';

const setup = () => {
  const origin = {
    profile: 'app',
    project: 'chromium',
    file: 'e2e/sample.spec.ts',
    titlePath: ['suite', 'anchor'],
    repeatEachIndex: 0,
    expectedStatus: 'passed' as const,
    annotations: [],
    serialGroup: null,
    fingerprint: 'a'.repeat(64),
    key: '',
  };
  origin.key = legacyKey(origin.profile, origin);
  const other = {
    ...origin,
    titlePath: ['suite', 'other'],
    fingerprint: 'b'.repeat(64),
  };
  other.key = legacyKey(other.profile, other);
  const replacement = {
    caseId: 'case',
    variant: 'default',
    binding: 'binding',
  };
  const legacy = {
    schemaVersion: 1,
    tests: [],
    setups: [],
    groups: [],
    registered: [{ ...origin, ...replacement, fingerprint: 'c'.repeat(64) }],
  };
  const baselineExecution = legacyExecutionSchema.parse({
    schemaVersion: 1,
    entries: [
      {
        key: origin.key,
        fingerprint: origin.fingerprint,
        disposition: 'local',
      },
      { key: other.key, fingerprint: other.fingerprint, disposition: 'local' },
    ],
  });
  const execution = legacyExecutionSchema.parse({
    schemaVersion: 1,
    entries: [
      {
        key: origin.key,
        fingerprint: origin.fingerprint,
        disposition: 'replacement',
        reason: '同じ画面の検査を統合',
        origin: { revision: 'd'.repeat(40), registration: origin },
        replacement,
        absorbed: [
          {
            origin: { revision: 'd'.repeat(40), registration: other },
            checks: ['件数表示を確認'],
          },
        ],
      },
    ],
  });
  const entry = execution.entries[0];
  if (entry?.disposition !== 'replacement' || !entry.absorbed)
    throw new Error('fixture不足');
  const absorbed = entry.absorbed[0];
  if (!absorbed) throw new Error('fixture不足');
  return {
    legacy,
    execution,
    baselineExecution,
    entry,
    absorbed,
    origin,
    other,
  };
};
const codes = (input: Parameters<typeof validateLegacyExecution>[0]) =>
  validateLegacyExecution(input).issues.map(({ code }) => code);

describe('legacy統合元', () => {
  it('旧localを保持して1件の実行結果へ統合し、次の同一baselineでも受理する', () => {
    const f = setup();
    const results = [
      {
        key: f.entry.key,
        fingerprint: 'c'.repeat(64),
        originFingerprint: f.entry.fingerprint,
        status: 'passed',
        expectedStatus: 'passed',
        annotations: [],
      },
    ];
    expect(codes({ ...f, results })).toEqual([]);
    expect(
      codes({ ...f, baselineExecution: structuredClone(f.execution), results }),
    ).toEqual([]);
    expect(codes({ ...f, results: [] })).toContain('RESULT_MISSING');
  });
  it('baseにない元、指紋変更、skipや旧元の再出現を拒否する', () => {
    const f = setup();
    f.baselineExecution.entries.pop();
    expect(codes(f)).toContain('ABSORBED_BASELINE_MISMATCH');
    const g = setup();
    g.absorbed.origin.registration.fingerprint = 'f'.repeat(64);
    expect(codes(g)).toContain('ABSORBED_BASELINE_MISMATCH');
    const h = setup();
    h.absorbed.origin.registration.annotations.push({ type: 'skip' });
    expect(codes(h)).toContain('ABSORBED_ORIGIN_MISMATCH');
    const j = setup();
    const prior = j.baselineExecution.entries[1];
    if (!prior) throw new Error('fixture不足');
    j.execution.entries.push(prior);
    expect(codes(j)).toContain('DUPLICATE_ABSORBED');
  });
  it('重複、自己統合、異なるprojectやserialを拒否する', () => {
    const f = setup();
    f.entry.absorbed?.push(structuredClone(f.absorbed));
    expect(codes(f)).toContain('DUPLICATE_ABSORBED');
    const g = setup();
    g.absorbed.origin.registration = structuredClone(g.origin);
    expect(codes(g)).toContain('DUPLICATE_ABSORBED');
    const h = setup();
    h.absorbed.origin.registration.project = 'mobile-chrome';
    expect(codes(h)).toContain('ABSORBED_ORIGIN_MISMATCH');
    const j = setup();
    j.absorbed.origin.registration.serialGroup = 'serial';
    expect(codes(j)).toContain('ABSORBED_ORIGIN_MISMATCH');
  });
  it.each([
    'skip',
    'fixme',
    'fail',
    'only',
    'todo',
  ])('統合先の%s注釈を拒否する', (type) => {
    const f = setup();
    const target = f.legacy.registered[0];
    if (!target) throw new Error('fixture不足');
    Reflect.set(target, 'annotations', [{ type }]);
    expect(codes(f)).toContain('ABSORBED_TARGET_CONTROL');
  });
  it('固定後の統合元と保持検査を変更できない', () => {
    const f = setup();
    const baselineExecution = structuredClone(f.execution);
    f.absorbed.checks[0] = '別の検査';
    expect(codes({ ...f, baselineExecution })).toContain(
      'REPLACEMENT_BASELINE_CHANGED',
    );
  });
  it('空の統合元または保持検査を拒否する', () => {
    const f = setup();
    f.entry.absorbed = [];
    expect(() => validateLegacyExecution(f)).toThrow();
    const g = setup();
    g.absorbed.checks = [];
    expect(() => validateLegacyExecution(g)).toThrow();
  });
});
