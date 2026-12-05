import { isNil } from 'ramda';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { serializeBaseline } from './baseline';
import { captureInputs } from './fingerprint';
import { surfaceLedgerFixture } from './fixtures/surfaceLedger';
import { serializeInventory } from './inventory';
import { readArtifact, writeArtifact } from './ledgerArtifacts';
import { runLedgerCheck } from './ledgerCheck';
import { refreshLedger } from './ledgerRefresh';
import {
  ARTIFACTS,
  baselineDigest,
  checkStaticState,
  collectStaticState,
  consumeReusableStaticInventory,
} from './staticGate';

import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { StaticState } from './staticGate';

// 旧coreゲートを独立検査。UI移行の実境界はsurfaceGate.test.tsとledgerSurfaceRefresh.test.tsで検査する。
vi.mock('./surfaceGate', async (original) => ({
  ...(await original<typeof import('./surfaceGate')>()),
  checkSurfaceState: async () => surfaceLedgerFixture().receipt,
}));

// Windowsの高負荷時も、複数のguard付きcollectorと後始末の完了を待つ。
const STATIC_GATE_TIMEOUT_MS = 90_000;
const LEGACY_EXECUTION_ARTIFACT = 'e2e/ledger/legacy-execution.json';
const roots: string[] = [];
let seedRoot: string | undefined;
let seed: Awaited<ReturnType<typeof seedFixture>>;
let seedInitialization: Promise<void> | undefined;
const git = (root: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'pipe',
  }).trim();
const write = async (root: string, file: string, text: string) => {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text);
};
const json = async (root: string, file: string, value: unknown) =>
  write(root, file, `${JSON.stringify(value, null, 2)}\n`);
const commit = (root: string) => {
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  );
  return git(root, 'rev-parse', 'HEAD');
};
const createFixtureRoot = async () => {
  await mkdir(resolve('test-results'), { recursive: true });
  return mkdtemp(resolve('test-results/static-gate-'));
};

const seedFixture = async (root: string) => {
  await write(root, '.gitignore', 'test-results/\n');
  await json(root, 'package.json', { type: 'module' });
  await json(root, 'scripts/e2e/db-test-files.json', {
    schemaVersion: 1,
    files: [],
    verifiedFiles: [],
    mockedFiles: [],
  });
  await json(root, 'tsconfig.json', {
    compilerOptions: {
      noLib: true,
      types: [],
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'Bundler',
    },
    include: ['src/**/*'],
  });
  await write(
    root,
    'src/app/page.tsx',
    'export default function Page() { return null; }',
  );
  await write(
    root,
    'playwright.config.ts',
    `export default { testDir: './specs', projects: [{ name: 'auth-setup', testMatch: /auth.setup.ts/ }, { name: '', testMatch: /main.spec.ts/, dependencies: ['auth-setup'] }] };`,
  );
  await write(
    root,
    'specs/auth.setup.ts',
    `import { test } from '@playwright/test'; test('auth', () => { throw new Error('setup must not execute'); });`,
  );
  await write(
    root,
    'specs/main.spec.ts',
    `import { test } from '@playwright/test';\ntest('first', () => { throw new Error('must not execute'); });\ntest('second', () => {});`,
  );
  await write(
    root,
    '.storybook/playwright.config.ts',
    `export default { testDir: './tests' };`,
  );
  await write(
    root,
    '.storybook/tests/main.spec.ts',
    `import { test } from '@playwright/test';\ntest('story', () => {});`,
  );
  await write(
    root,
    'playwright.isolated.config.ts',
    `export default { testDir: './isolated-specs', projects: [{ name: 'chromium' }] };`,
  );
  await write(
    root,
    'isolated-specs/main.spec.ts',
    `import { test } from '@playwright/test'; test('isolated', () => { throw new Error('must not execute'); });`,
  );
  for (const file of [
    'profiles',
    'fixtures',
    'execution-groups',
    'exceptions',
    'contracts/home',
    'scenarios/home',
  ])
    await json(root, `e2e/ledger/${file}.json`, []);
  git(root, 'init', '--quiet', '--template=');
  const before = commit(root);
  // このfixtureの旧core成果物を作る。廃止済みv1 writerやUI初期化は実行しない。
  save(root, await collectStaticState(root));
  await json(root, ARTIFACTS.migrations, { schemaVersion: 1, entries: [] });
  const base = commit(root);
  const state = await collectStaticState(root);
  return { root, before, base, state };
};

const createFixture = async () => {
  const root = await createFixtureRoot();
  roots.push(root);
  // Git履歴と保存物はバイト単位で複製し、列挙時の一時ログは引き継がない。
  await cp(seed.root, root, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (source) => source !== join(seed.root, 'test-results'),
  });
  const { before, base } = seed;
  // 収集済みの値は相対位置と台帳データだけを持つ。ケースの変更は独立させる。
  const state = structuredClone(seed.state);
  const check = (
    current: StaticState = state,
    revision = base,
    approval?: string,
  ) =>
    checkStaticState({
      root,
      state: current,
      revisions: { base: revision, head: base },
      ...(approval ? { bootstrapApproval: approval } : {}),
    });
  return { root, before, base, state, check };
};
const save = (root: string, state: StaticState) => {
  writeArtifact(root, ARTIFACTS.inventory, serializeInventory(state.inventory));
  writeArtifact(
    root,
    ARTIFACTS.legacy,
    `${JSON.stringify(state.legacy, null, 2)}\n`,
  );
  writeArtifact(root, ARTIFACTS.baseline, serializeBaseline(state.baseline));
};

const removeFixture = async (root: string) => {
  const parent = resolve('test-results');
  if (dirname(root) !== parent) throw new Error('fixture削除先が不正です');
  // 従来のforce削除と同じく、既に回収されたrootは処理済みとする。
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (isNil(directory)) return;
  const physicalRoot = realpathSync.native(root);
  if (
    !directory.isDirectory() ||
    physicalRoot !== join(realpathSync.native(parent), basename(root))
  )
    throw new Error('fixture削除先が不正です');
  await rm(physicalRoot, { recursive: true, force: true });
};

const initializeSeed = async () => {
  seedRoot = await createFixtureRoot();
  seed = await seedFixture(seedRoot);
};

beforeAll(() => {
  seedInitialization = initializeSeed();
  return seedInitialization;
}, STATIC_GATE_TIMEOUT_MS);

afterAll(async () => {
  // Vitestのhook timeoutで初期化は止まらない。書込みと収集が終了するまで削除しない。
  // 初期化の失敗はbeforeAllが報告する。こちらは回収の失敗を報告する。
  await seedInitialization?.catch(() => undefined);
  if (!isNil(seedRoot)) await removeFixture(seedRoot);
}, STATIC_GATE_TIMEOUT_MS);

afterEach(async () => {
  vi.restoreAllMocks();
  const results = await Promise.allSettled(roots.splice(0).map(removeFixture));
  const errors = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (errors.length > 0) throw new AggregateError(errors, 'fixture削除に失敗');
});

describe('M1静的品質ゲートの接続', { timeout: STATIC_GATE_TIMEOUT_MS }, () => {
  it('opt-in inventoryを独立cloneで一度だけ共有し、偽stateを拒否する', async () => {
    const { root } = await createFixture();
    const state = await collectStaticState(root, undefined, {
      shouldPrepareReuse: true,
    });
    const inputs = await captureInputs(root);
    const expected = structuredClone(state.inventory);
    expect(
      consumeReusableStaticInventory(structuredClone(state), root, inputs),
    ).toBeUndefined();
    state.inventory.nodes.length = 0;
    expect(consumeReusableStaticInventory(state, root, inputs)).toEqual(
      expected,
    );
    expect(consumeReusableStaticInventory(state, root, inputs)).toBeUndefined();
  });

  it('rootと入力digestの不一致、およびGit入口変更を共有しない', async () => {
    const { root } = await createFixture();
    const inputs = await captureInputs(root);
    const wrongRoot = await collectStaticState(root, undefined, {
      shouldPrepareReuse: true,
    });
    expect(
      consumeReusableStaticInventory(wrongRoot, join(root, 'other'), inputs),
    ).toBeUndefined();
    const wrongDigest = await collectStaticState(root, undefined, {
      shouldPrepareReuse: true,
    });
    expect(
      consumeReusableStaticInventory(wrongDigest, root, {
        ...inputs,
        digest: '0'.repeat(64),
      }),
    ).toBeUndefined();
    const changedGitEntry = await collectStaticState(root, undefined, {
      shouldPrepareReuse: true,
    });
    git(root, 'rm', '--cached', '--', 'src/app/page.tsx');
    await write(root, '.git/info/exclude', 'src/app/page.tsx\n');
    const sameInputs = await captureInputs(root);
    expect(sameInputs.digest).toBe(inputs.digest);
    expect(
      consumeReusableStaticInventory(changedGitEntry, root, sameInputs),
    ).toBeUndefined();
  });

  it('integrationのclaimを同じ台帳へ接続し、claim削除を拒否する', async () => {
    const { root } = await createFixture();
    const target = 'page:src/app/page.tsx';
    const execution = {
      profile: 'integration',
      project: 'integration',
      runtime: 'vitest-node',
      variant: 'anonymous',
      actorBindings: [{ role: 'operator', actor: 'anonymous' }],
    };
    await json(root, 'e2e/ledger/profiles.json', [
      {
        id: 'integration',
        layer: 'integration',
        executions: [{ project: 'integration', runtime: 'vitest-node' }],
      },
    ]);
    await json(root, 'e2e/ledger/fixtures.json', [
      { id: 'public', actors: ['anonymous'] },
    ]);
    await json(root, 'e2e/ledger/contracts/home.json', [
      {
        target,
        classification: 'read',
        requirements: [
          {
            aspect: 'render',
            layers: ['integration'],
            expectation: '実DBの読取を確認',
            basis: ['src/app/page.tsx'],
            executions: [execution],
          },
        ],
        notApplicable: [],
      },
    ]);
    await json(root, 'e2e/ledger/scenarios/home.json', [
      {
        scenarioId: 'home',
        title: '読取',
        cases: [
          {
            caseId: 'integration-read',
            title: '読取',
            status: 'implemented',
            layer: 'integration',
            fixture: 'public',
            roles: ['operator'],
            checks: [{ target, aspect: 'render', layer: 'integration' }],
            executions: [execution],
            testBindings: ['main'],
          },
        ],
      },
    ]);
    await json(root, 'scripts/e2e/db-test-files.json', {
      schemaVersion: 1,
      files: [],
      mockedFiles: [],
      verifiedFiles: [
        { path: 'src/main.integration.test.ts', reason: '登録照合' },
      ],
    });
    await write(
      root,
      'src/main.integration.test.ts',
      "import {test} from 'vitest'; test('read', {meta:{ledger:{caseId:'integration-read',variant:'anonymous',binding:'main'}}}, ()=>{throw Error('must not execute')});",
    );
    const state = await collectStaticState(root);
    expect(state.registrations).toBe(1);
    expect(state.baseline.items).toEqual([]);
    expect(state.legacy.registered).toEqual([]);
    await write(
      root,
      'src/main.integration.test.ts',
      "import {test} from 'vitest'; test('read',()=>{});",
    );
    await expect(collectStaticState(root)).rejects.toThrow();
  });

  it('isolatedのimplemented登録を検査しタグ欠落で未実装扱いへ戻せない', async () => {
    const { root } = await createFixture();
    const target = 'page:src/app/page.tsx';
    const execution = {
      profile: 'isolated',
      project: 'chromium',
      runtime: 'next-production',
      variant: 'anonymous',
      actorBindings: [{ role: 'operator', actor: 'anonymous' }],
    };
    await json(root, 'e2e/ledger/profiles.json', [
      {
        id: 'isolated',
        layer: 'browser',
        executions: [{ project: 'chromium', runtime: 'next-production' }],
      },
    ]);
    await json(root, 'e2e/ledger/fixtures.json', [
      {
        id: 'public',
        actors: ['anonymous'],
      },
    ]);
    await json(root, 'e2e/ledger/contracts/home.json', [
      {
        target,
        classification: 'read',
        requirements: [
          {
            aspect: 'render',
            layers: ['browser'],
            expectation: '公開ページを表示する',
            basis: ['src/app/page.tsx'],
            executions: [execution],
          },
        ],
        notApplicable: [],
      },
    ]);
    await json(root, 'e2e/ledger/scenarios/home.json', [
      {
        scenarioId: 'home',
        title: '公開ページ',
        cases: [
          {
            caseId: 'isolated-render',
            title: '公開表示',
            status: 'implemented',
            layer: 'browser',
            fixture: 'public',
            roles: ['operator'],
            checks: [{ target, aspect: 'render', layer: 'browser' }],
            executions: [execution],
            testBindings: ['main'],
          },
        ],
      },
    ]);
    await write(
      root,
      'isolated-specs/main.spec.ts',
      "import { test } from '@playwright/test'; test('isolated', { tag: ['@case:isolated-render', '@variant:anonymous', '@binding:main'] }, () => { throw new Error('must not execute'); });",
    );
    const state = await collectStaticState(root);
    expect(state.registrations).toBe(1);
    expect(state.baseline.items).toHaveLength(0);
    expect(state.legacy.registered).toEqual([
      expect.objectContaining({
        profile: 'isolated',
        caseId: 'isolated-render',
      }),
    ]);
    await write(
      root,
      'isolated-specs/main.spec.ts',
      "import { test } from '@playwright/test'; test('isolated', () => {});",
    );
    await expect(collectStaticState(root)).rejects.toThrow(
      '静的台帳の整合エラー',
    );
  });

  it('実登録からbootstrapした台帳をreadonlyで検査し二度目のbootstrapは拒否する', async () => {
    const { root, base, state, check } = await createFixture();
    const before = Object.values(ARTIFACTS).map((file) =>
      readArtifact(root, file),
    );
    expect(state.legacy.tests).toHaveLength(4);
    expect(
      state.legacy.tests.some((entry) => entry.profile === 'isolated'),
    ).toBe(true);
    expect(state.baseline.items).toHaveLength(1);
    expect((await check()).issues).toEqual([]);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runLedgerCheck(['--base', base], root, {
        ...process.env,
        CI: '',
      }),
    ).toBe(true);
    const report = JSON.parse(
      readArtifact(root, 'test-results/quality/static-gate.json') ?? '{}',
    );
    expect(report).toMatchObject({
      base,
      head: base,
      baselineDigest: baselineDigest(state.baseline),
      registrations: state.registrations,
    });
    expect(
      Object.values(ARTIFACTS).map((file) => readArtifact(root, file)),
    ).toEqual(before);
    await expect(refreshLedger(root, 'bootstrap')).rejects.toThrow('上書き');
    await expect(
      runLedgerCheck(['--base', 'f'.repeat(40)], root, {
        ...process.env,
        CI: '',
      }),
    ).rejects.toThrow();
    const failedReport = JSON.parse(
      readArtifact(root, 'test-results/quality/static-gate.json') ?? '{}',
    );
    expect(failedReport).toMatchObject({
      stage: 'M1-static',
      status: 'failed',
    });
    expect(failedReport).not.toHaveProperty('issues');
  });

  it('PR内再baselineと保存inventory更新だけでは新Action不足を通せない', async () => {
    const { root, check } = await createFixture();
    await write(
      root,
      'src/app/actions.ts',
      `'use server'; export async function save() { return true; }`,
    );
    const state = await collectStaticState(root);
    expect(
      (await check(state)).issues.some(
        (issue) => issue.code === 'STALE_ARTIFACT',
      ),
    ).toBe(true);
    await expect(refreshLedger(root, 'update')).rejects.toThrow('不足を増やす');
    save(root, state);
    const result = await check(state);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.some((issue) => issue.subject.includes('save'))).toBe(
      true,
    );
  });

  it.each([
    'missing',
    'removed',
  ] as const)('baseにあるabsorbedの現行%sを拒否する', async (change) => {
    const { root, base, state } = await createFixture();
    const old = state.legacy.tests.filter((entry) => entry.profile === 'app');
    const [anchor, origin] = old;
    if (isNil(anchor) || isNil(origin)) throw new Error('legacy fixture不足');
    const replacement = {
      key: anchor.key,
      fingerprint: anchor.fingerprint,
      disposition: 'replacement' as const,
      reason: 'fixture',
      origin: { revision: base, registration: anchor },
      replacement: { caseId: 'fixture', variant: 'default', binding: 'main' },
      absorbed: [
        {
          origin: { revision: base, registration: origin },
          checks: ['fixture'],
        },
      ],
    };
    const execution = {
      schemaVersion: 1 as const,
      entries: [
        replacement,
        ...old.slice(2).map(({ key, fingerprint }) => ({
          key,
          fingerprint,
          disposition: 'local' as const,
        })),
      ],
    };
    await json(root, LEGACY_EXECUTION_ARTIFACT, execution);
    const comparisonBase = commit(root);
    if (change === 'missing') await rm(join(root, LEGACY_EXECUTION_ARTIFACT));
    else {
      const { absorbed: _removed, ...withoutAbsorbed } = replacement;
      await json(root, LEGACY_EXECUTION_ARTIFACT, {
        ...execution,
        entries: [withoutAbsorbed, ...execution.entries.slice(1)],
      });
    }
    const current = structuredClone(state);
    current.legacy.tests = current.legacy.tests.filter(
      ({ key }) => key !== anchor.key && key !== origin.key,
    );
    current.legacy.registered.push({ ...anchor, ...replacement.replacement });
    await expect(
      checkStaticState({
        root,
        state: current,
        revisions: { base: comparisonBase, head: comparisonBase },
      }),
    ).rejects.toThrow(
      change === 'missing'
        ? '現在legacy実行台帳がありません'
        : 'legacy実行台帳が一致しません',
    );
  });
  it('旧testを消して目録を再生成してもbaseの登録から削除を検出する', async () => {
    const { root, check } = await createFixture();
    await write(
      root,
      'specs/main.spec.ts',
      `import { test } from '@playwright/test';\ntest('first', () => { throw new Error('must not execute'); });`,
    );
    const state = await collectStaticState(root);
    save(root, state);
    expect(
      (await check(state)).issues.some(
        (issue) => issue.code === 'REMOVED_LEGACY',
      ),
    ).toBe(true);
  });

  it('保存物が古いだけの変更とbase不在を区別して失敗する', async () => {
    const { root, state, check } = await createFixture();
    await write(
      root,
      'src/app/page.tsx',
      '// 行移動\nexport default function Page() { return null; }',
    );
    const current = await collectStaticState(root);
    expect((await check(current)).issues.map((issue) => issue.code)).toContain(
      'STALE_ARTIFACT',
    );
    await expect(check(state, 'f'.repeat(40))).rejects.toThrow();
  });

  it('初回schema未導入でも承認なし・別head・別digestは通さない', async () => {
    const { root, before, base, state, check } = await createFixture();
    await expect(check(state, before)).rejects.toThrow('外部承認');
    const approval = {
      base: before,
      head: base,
      digest: baselineDigest(state.baseline),
    };
    expect(
      (await check(state, before, JSON.stringify(approval))).isBootstrap,
    ).toBe(true);
    const eventPath = join(root, 'test-results/event.json');
    await json(root, 'test-results/event.json', {
      number: 1,
      pull_request: {
        base: {
          sha: before,
          ref: 'main',
          repo: { full_name: 'owner/repository' },
        },
        head: { sha: base },
      },
    });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runLedgerCheck([], root, {
        ...process.env,
        CI: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: base,
        GITHUB_REF: 'refs/pull/1/merge',
        GITHUB_REPOSITORY: 'owner/repository',
        E2E_LEDGER_BOOTSTRAP_APPROVAL: JSON.stringify(approval),
      }),
    ).toBe(true);
    await expect(
      check(state, before, JSON.stringify({ ...approval, head: before })),
    ).rejects.toThrow('一致');
    await expect(
      check(
        state,
        before,
        JSON.stringify({ ...approval, digest: '0'.repeat(64) }),
      ),
    ).rejects.toThrow('一致');
  });

  it('移行理由の別baseへの追加や既存履歴の削除を拒否する', async () => {
    const { root, before, check } = await createFixture();
    await json(root, ARTIFACTS.migrations, {
      schemaVersion: 1,
      entries: [{ base: before, policy: [], legacy: [] }],
    });
    expect((await check()).issues.map((issue) => issue.code)).toContain(
      'UNRELATED_MIGRATION',
    );
    const revision = commit(root);
    await json(root, ARTIFACTS.migrations, { schemaVersion: 1, entries: [] });
    expect(
      (await check(undefined, revision)).issues.map((issue) => issue.code),
    ).toContain('REMOVED_MIGRATION_HISTORY');
  });

  it('初期成果物とGit履歴を複製し、ケース間で変更を共有しない', async () => {
    const first = await createFixture();
    const second = await createFixture();
    expect(
      git(second.root, 'rev-parse', 'HEAD', 'HEAD^').split(/\r?\n/),
    ).toEqual([seed.base, seed.before]);
    for (const file of Object.values(ARTIFACTS)) {
      expect(await readFile(join(second.root, file))).toEqual(
        await readFile(join(seed.root, file)),
      );
    }

    const file = 'src/app/page.tsx';
    await write(first.root, file, '// 片方のコピーだけ変更');
    expect(commit(first.root)).not.toBe(second.base);
    first.state.legacy.tests.length = 0;
    expect(git(second.root, 'rev-parse', 'HEAD')).toBe(second.base);
    expect(await readFile(join(second.root, file))).toEqual(
      await readFile(join(seed.root, file)),
    );
    expect(second.state.legacy.tests).toHaveLength(4);
    expect(seed.state.legacy.tests).toHaveLength(4);
  });
});
