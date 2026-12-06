import { isNil } from 'ramda';
import { z } from 'zod';

import { cleanupFixture } from '../../e2e/fixtures/fixtureCleanup';
import { createFixtureJournal } from '../../e2e/fixtures/fixtureManifest';
import { withLegacyContext } from '../../e2e/fixtures/legacyContext';
import { prepareLegacySeed } from '../../e2e/fixtures/legacySeed';
import { cleanupLegacySessions } from '../../e2e/fixtures/legacySessionCleanup';
import {
  localCommandEnvironment,
  runLocalCommand,
} from './environmentCommands';
import {
  readEnvironmentCredentials,
  writeEnvironmentCredentials,
} from './environmentCredentials';
import { probeEnvironment } from './environmentProbe';
import { APP_PORT, IsolatedAppError, withIsolatedApp } from './isolatedApp';
import { readArtifact } from './ledgerArtifacts';
import { parseLegacyProjectResults } from './legacyResults';
import { createLegacySelection } from './legacySelection';
import { playwrightSourceMapOptions } from './playwrightSourceMaps';
import { writeProgressStderr } from './progressStderr';
import {
  type VerificationStageHooks,
  verificationEnvironment,
} from './verificationContext';

import {
  lstat,
  mkdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

import type { FixtureJournal } from '../../e2e/fixtures/fixtureManifest';
import type {
  FixtureActor,
  FixtureCleanup,
} from '../../e2e/fixtures/fixtureSchema';
import type { LegacyProject } from '../../e2e/fixtures/legacySchema';
import type { LegacyExecutionResult } from './legacyExecutionSchema';
import type { LegacySelectionInput } from './legacySelection';

const runtimeSchema = z.object({ dockerHost: z.string() });

const selectDiagnosticSpec = z.object({
  file: z.string(),
  title: z.string(),
  tests: z.array(
    z.object({
      results: z.array(
        z.object({
          status: z.string(),
          errors: z.array(z.object({ message: z.string().optional() })),
        }),
      ),
    }),
  ),
});

const diagnoseSelectFailures = (suite: unknown, project: LegacyProject) => {
  const parsed = z
    .object({
      suites: z.array(z.unknown()).default([]),
      specs: z.array(selectDiagnosticSpec).default([]),
    })
    .safeParse(suite);
  if (!parsed.success) return;
  for (const { file, title, tests } of parsed.data.specs) {
    const path = file.replace(/^e2e\//, '');
    const target =
      path === 'scenarios/search.spec.ts' &&
      title === 'ソートを変更するとURLに反映される'
        ? 'scenario-sort'
        : path === 'auth/session-subpages.spec.ts' &&
            (title === 'ステータスフィルターに3つの選択肢がある' ||
              title === 'フィルター切り替えが動作する')
          ? 'application-filter'
          : undefined;
    if (isNil(target)) continue;
    for (const { results } of tests) {
      for (const { errors } of results.filter(
        ({ status }) => status === 'failed' || status === 'timedOut',
      )) {
        const detail = errors.map(({ message }) => message ?? '').join('\n');
        const markers = [
          'locator.click',
          'toBeVisible',
          'toContainText',
          'toHaveURL',
          'data-part="item"',
          'ステータスでフィルター',
          '並び替え',
          'intercepts pointer events',
          'not visible',
          'hidden',
          'detached',
          'strict mode violation',
          'element(s) not found',
        ].filter((marker) => detail.includes(marker));
        writeProgressStderr(
          `[select-diagnostic] ${JSON.stringify({ project, target, markers })}\n`,
        );
      }
    }
  }
  for (const child of parsed.data.suites)
    diagnoseSelectFailures(child, project);
};

type LegacyProgress = { project: LegacyProject; phase: string; runId?: string };

/** projectごとに空DB・actor・state・本番appを作り、全所有物の後始末まで待つ。 */
export const runLegacyProject = async (
  root: string,
  input: LegacySelectionInput & { project: LegacyProject },
  signal: AbortSignal,
  onProgress?: (value: LegacyProgress) => void,
  verification?: VerificationStageHooks,
) => {
  const selection = createLegacySelection(input);
  // 内側で記録済みの再throwだけを識別し、context自身の別の失敗は残す。
  const recordedOperationFailures = new Set<unknown>();
  const isRecordedOperationFailure = (error: unknown): boolean =>
    recordedOperationFailures.has(error) ||
    (error instanceof AggregateError &&
      error.errors.length > 0 &&
      error.errors.every((cause: unknown) =>
        isRecordedOperationFailure(cause),
      ));
  const state: {
    phase: string;
    runId?: string;
    results: LegacyExecutionResult[] | null;
    cleanup: FixtureCleanup | null;
    actor: FixtureActor | null;
    failurePhases: string[];
  } = {
    phase: 'environment',
    results: null,
    cleanup: null,
    actor: null,
    failurePhases: [],
  };
  const progress = (phase: string) => {
    state.phase = phase;
    try {
      onProgress?.({
        project: input.project,
        phase,
        ...(isNil(state.runId) ? {} : { runId: state.runId }),
      });
    } catch {
      // 表示失敗で所有stackの後始末を中断しない。
    }
  };
  try {
    await verification?.checkpoint('before-environment');
  } catch (error) {
    progress('input-check');
    throw error;
  }
  const environment = await probeEnvironment(
    root,
    isNil(verification)
      ? signal
      : AbortSignal.any([signal, verification.signal]),
    (value) => {
      if (!isNil(value.runId)) state.runId = value.runId;
      progress(value.phase);
    },
    async (manifest, environmentSignal) => {
      progress('credentials');
      const runtime = runtimeSchema.parse(
        JSON.parse(
          await readFile(join(manifest.workdir, 'runtime.json'), 'utf8'),
        ),
      );
      const raw = await runLocalCommand(
        'supabase',
        ['status', '-o', 'json', '--workdir', manifest.workdir],
        {
          cwd: root,
          env: localCommandEnvironment(process.env, runtime.dockerHost),
          signal: environmentSignal,
        },
      );
      const credentialsFile = writeEnvironmentCredentials(manifest, raw);
      const failures: unknown[] = [];
      try {
        const connection = readEnvironmentCredentials(root, credentialsFile);
        let journal: FixtureJournal | undefined;
        try {
          progress('seed');
          journal = await createFixtureJournal(connection, {
            project: input.project,
            workerIndex: 0,
            caseId: 'legacy-suite',
            retry: 0,
          });
          const seed = await prepareLegacySeed(connection, journal);
          state.actor = seed.actor.identity;
          await withLegacyContext(
            connection,
            journal,
            seed.actor,
            async (contextFile, context) => {
              const operationFailures: unknown[] = [];
              let browserFailed = false;
              let inputCheckFailed = false;
              let inputCheckError: unknown;
              const checkpoint = async (
                phase: 'before-tests' | 'after-tests',
              ) => {
                try {
                  await verification?.checkpoint(phase);
                } catch (error) {
                  inputCheckFailed = true;
                  inputCheckError = error;
                  state.failurePhases.push('input-check');
                  throw error;
                }
              };
              try {
                await withIsolatedApp(
                  connection,
                  environmentSignal,
                  async (app) => {
                    const parent = join(root, 'test-results', 'legacy');
                    await mkdir(parent, { recursive: true, mode: 0o700 });
                    if (
                      (await lstat(parent)).isSymbolicLink() ||
                      (await realpath(parent)) !== parent
                    )
                      throw new Error('legacy出力directoryが不正です。');
                    const directory = join(parent, manifest.runId);
                    await mkdir(directory, { mode: 0o700 });
                    const listFile = join(directory, 'tests.txt');
                    await writeFile(listFile, selection.testList, {
                      flag: 'wx',
                      mode: 0o600,
                    });
                    await checkpoint('before-tests');
                    progress('browser');
                    const cli = createRequire(
                      join(root, 'package.json'),
                    ).resolve('@playwright/test/cli');
                    const sourceMaps = await playwrightSourceMapOptions(cli);
                    try {
                      await runLocalCommand(
                        'node',
                        [
                          ...sourceMaps.args,
                          cli,
                          'test',
                          '--config',
                          'playwright.legacy-local.config.ts',
                          '--test-list',
                          listFile,
                        ],
                        {
                          cwd: root,
                          env: {
                            ...app.env,
                            ...sourceMaps.env,
                            ...(isNil(verification)
                              ? {}
                              : verificationEnvironment(verification.context)),
                            SCENARIO_E2E_CREDENTIALS: credentialsFile,
                            SCENARIO_E2E_LEGACY_CONTEXT: contextFile,
                            SCENARIO_E2E_LEGACY_PROJECT: input.project,
                          },
                          signal: app.signal,
                          onClose: (result) => {
                            app.recordBrowserClose(result);
                            verification?.onExit(result);
                          },
                          log: join(
                            manifest.workdir,
                            'legacy-browser.private.log',
                          ),
                        },
                      );
                    } catch {
                      browserFailed = true;
                      state.failurePhases.push('browser');
                    }
                    await checkpoint('after-tests');
                    progress('evidence');
                    const report = readArtifact(
                      root,
                      relative(root, join(directory, 'playwright.json')),
                    );
                    if (isNil(report))
                      throw new Error('legacy browser結果がありません。');
                    app.recordBrowserReport(report);
                    const parsedReport = JSON.parse(report);
                    if (browserFailed && process.env.GITHUB_ACTIONS === 'true')
                      diagnoseSelectFailures(parsedReport, input.project);
                    state.results = parseLegacyProjectResults({
                      ...input,
                      report: parsedReport,
                    });
                    if (browserFailed)
                      throw new Error('legacy browser commandが失敗しました。');
                  },
                  (value) => progress(value.phase),
                );
              } catch (error) {
                // ブラウザ失敗は記録済み。証跡の処理も失敗した場合は別段階として残す。
                if (inputCheckFailed) {
                  if (error instanceof IsolatedAppError) {
                    state.failurePhases.push(
                      ...error.failurePhases.filter(
                        (phase) => phase !== 'operation',
                      ),
                    );
                  } else if (error !== inputCheckError) {
                    state.failurePhases.push('app');
                  }
                }
                if (
                  !inputCheckFailed &&
                  (!browserFailed ||
                    (state.phase === 'evidence' && isNil(state.results)))
                )
                  state.failurePhases.push(state.phase);
                operationFailures.push(error);
              } finally {
                progress('ui-cleanup');
                try {
                  await cleanupLegacySessions(connection, context);
                } catch (error) {
                  state.failurePhases.push(state.phase);
                  operationFailures.push(error);
                }
              }
              if (operationFailures.length > 0) {
                const failure = new AggregateError(
                  operationFailures,
                  'legacy app実行またはUI行の後始末に失敗しました。',
                );
                recordedOperationFailures.add(failure);
                throw failure;
              }
            },
          );
        } catch (error) {
          if (!isRecordedOperationFailure(error))
            state.failurePhases.push(state.phase);
          failures.push(error);
        } finally {
          if (!isNil(journal)) {
            progress('fixture-cleanup');
            try {
              state.cleanup = await cleanupFixture(connection, journal);
              if (state.cleanup.status !== 'complete') {
                state.failurePhases.push(state.phase);
                failures.push(new Error('legacy seedの後始末が不完全です。'));
              }
            } catch (error) {
              state.failurePhases.push(state.phase);
              failures.push(error);
            }
          }
        }
      } catch (error) {
        state.failurePhases.push(state.phase);
        failures.push(error);
      } finally {
        try {
          await unlink(credentialsFile);
        } catch (error) {
          state.failurePhases.push('credentials-cleanup');
          failures.push(error);
        }
      }
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          'legacy projectの実行または後始末に失敗しました。',
        );
    },
    [APP_PORT],
  );
  // cleanup進捗で上書きせず、project固有の記録がない場合は環境側の失敗段階を引き継ぐ。
  if (state.failurePhases.length === 0 && !isNil(environment.failurePhase))
    state.failurePhases.push(environment.failurePhase);
  try {
    await verification?.checkpoint('after-cleanup');
  } catch {
    state.failurePhases.push('input-check');
  }
  const passed =
    state.failurePhases.length === 0 &&
    environment.passed &&
    !isNil(state.results) &&
    state.cleanup?.status === 'complete';
  return {
    project: input.project,
    status: passed ? ('passed' as const) : ('failed' as const),
    environment,
    ...state,
  };
};

export type { LegacyProgress };
