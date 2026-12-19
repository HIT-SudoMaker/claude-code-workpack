import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { knownTitle } from './management-catalog.js';
import { errorCode, isObject, succeeded } from './machine.js';
import { json } from './model.js';
import type { Context, Domain, Prepared, Selection } from './model.js';
import { freezeNpmScope, npmVersion, samePath } from './program-channels.js';
import { NPM_ENABLE_SCRIPTS, isExactVersion, resolveNpmView, compareVersions } from './npm-registry.js';
import { npmProgram } from './program-operations.js';
import { sequence } from './work.js';
import { confirmation, transition } from './transition.js';
import { frozenJsonWork, jsonFingerprint } from './frozen-json.js';
const PACKAGE = '@cometix/ccline';
const ASSET = fileURLToPath(new URL('../assets/ccline/config.toml', import.meta.url));
/** 管理 CCometixLine 及状态栏配置 */
export function createCcline(ctx: Context): Domain {
  const directory = path.join(ctx.home, '.claude', 'ccline');
  const binary = path.join(directory, ctx.platform === 'win32' ? 'ccline.exe' : 'ccline');
  const config = path.join(directory, 'config.toml');
  const connected = (value: unknown) =>
    isObject(value) &&
    value.type === 'command' &&
    typeof value.command === 'string' &&
    ['ccline', 'ccline.exe', binary].includes(value.command);
  const readState = async () => {
    const settings = await json(ctx.machine, ctx.settingsFile);
    const version = await npmVersion(ctx, PACKAGE);
    return { statusLine: settings.statusLine, version };
  };
  return {
    async inspect() {
      try {
        const state = await readState();
        const kind = await ctx.machine.readEntryKind(binary);
        if (kind !== undefined && kind !== 'file') throw new Error('not-regular-file');
        const hasBinary = kind === 'file';
        return {
          items: [
            {
              id: 'ccline',
              title: knownTitle('ccline'),
              kind: 'ccline',
              location: config,
              canInstall: state.version !== null || !hasBinary,
              canUninstall: state.version !== null,
              facts: [
                {
                  code: hasBinary ? 'program-exists' : state.version !== null ? 'program-missing' : 'not-installed',
                },
                ...(state.version ? [{ code: 'program-version', detail: state.version }] : []),
                { code: connected(state.statusLine) ? 'connected' : 'not-connected' },
                ...(hasBinary && state.version === null ? [{ code: 'external-program-preserved' }] : []),
              ],
            },
          ],
          problems: [],
        };
      } catch (error) {
        return {
          items: [
            {
              id: 'ccline',
              title: knownTitle('ccline'),
              kind: 'ccline',
              location: config,
              canInstall: true,
              facts: [],
              problem: errorCode(error),
            },
          ],
          problems: [],
        };
      }
    },
    async prepare(selection: Selection): Promise<Prepared> {
      if (selection.id !== 'ccline') throw new Error('unknown-selection');
      if (!samePath(ctx, ctx.cclineRoot, directory)) throw new Error('external-program-preserved');
      const before = { ...(await readState()), stamp: await ctx.machine.fingerprint(binary) };
      const isUninstall = selection.action === 'uninstall';
      if (before.stamp !== null && before.version === null) throw new Error('channel-not-supported');
      if (isUninstall && before.version === null) throw new Error('program-not-installed');
      const scope = await freezeNpmScope(ctx);
      const release = isUninstall
        ? null
        : await resolveNpmView(ctx.machine, PACKAGE + '@latest', 'version', value =>
            isExactVersion(value) ? value : null,
          );
      if (!isUninstall && !release) throw new Error('source-unavailable');
      if (release && !release.value.startsWith('2.')) throw new Error('unsupported-ccline-release');
      if (release && before.version && compareVersions(before.version, release.value) > 0)
        throw new Error('newer-version-preserved');
      const program = npmProgram(
        ctx,
        {
          name: PACKAGE,
          binary,
          version: release?.value ?? null,
          beforeVersion: before.version,
          beforeStamp: before.stamp,
          scope,
          registry: release?.registry ?? null,
          args: NPM_ENABLE_SCRIPTS,
        },
        [
          {
            code: isUninstall
              ? 'program-uninstall'
              : before.version
                ? 'ccline-program-update'
                : 'ccline-program-prepare',
            detail: PACKAGE,
          },
          { code: 'keep-user-data' },
        ],
      );
      const original = before.statusLine;
      if (!isUninstall && original !== undefined && !connected(original)) throw new Error('local-edits-preserved');
      const target = isUninstall ? undefined : { type: 'command', command: 'ccline', padding: 0 };
      const changes = [{ code: isUninstall ? 'ccline-detach' : 'ccline-connect', detail: ctx.settingsFile }];
      const connection =
        isUninstall && !connected(original)
          ? confirmation(changes, () => Promise.resolve([{ state: 'kept', code: 'no-connection' }]))
          : frozenJsonWork(ctx, {
              file: ctx.settingsFile,
              fields: [{ path: ['statusLine'], before: jsonFingerprint(original), value: target }],
              changes,
              effect: { code: isUninstall ? 'disconnected' : 'connected' },
            });
      if (isUninstall) return { ...sequence([connection, program]), action: 'uninstall' };
      const existing = await ctx.machine.read(config);
      const text = existing ?? (await ctx.machine.read(ASSET));
      if (text === null) throw new Error('asset-missing');
      const appearance = transition({
        changes: [{ code: existing === null ? 'appearance-copy' : 'appearance-kept' }],
        observe: () => ctx.machine.read(config),
        satisfied: current => current === text,
        intact: current => current === existing,
        done: current => current === text,
        codes: { drift: 'target-changed', unconfirmed: 'operation-unconfirmed', reverted: 'target-changed' },
        effects: { done: { code: 'appearance-copied' }, kept: { code: 'appearance-kept' } },
        write: async () => {
          if (!(await ctx.effects.initialize(config, text))) return { kind: 'not-sent', failure: 'appearance-changed' };
        },
      });
      const ready = confirmation([], async () => {
        const version = await ctx.machine.execute(binary, ['--version']);
        const [programName, programVersion] = version.stdout.trim().split(/\s+/);
        if (
          !succeeded(version) ||
          (programName !== 'ccline' && programName !== 'ccometixline') ||
          programVersion !== release?.value
        )
          throw new Error('binary-version-mismatch');
        return [{ state: 'done', code: 'program-ready' }];
      });
      return { ...sequence([program, ready, appearance, connection]), action: before.version ? 'update' : 'install' };
    },
  };
}
