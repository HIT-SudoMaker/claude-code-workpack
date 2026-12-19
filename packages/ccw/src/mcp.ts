import { frozenJsonWork, jsonFingerprint } from './frozen-json.js';
import { json, object, restOf } from './model.js';
import type { Context, Domain } from './model.js';

/** 发现并移除用户级 MCP 注册项 */
export function createMcpDomain(ctx: Context): Domain {
  const readRegistrations = async () => object((await json(ctx.machine, ctx.stateFile)).mcpServers);
  return {
    async inspect(scope) {
      if (scope === 'install') return { items: [], problems: [] };
      const items = Object.keys(await readRegistrations()).map(name => ({
        id: 'mcp:' + name,
        title: name,
        kind: 'mcp' as const,
        location: ctx.stateFile,
        canUninstall: true,
        facts: [{ code: 'mcp-registered' }],
      }));
      return { items, problems: [] };
    },
    async prepare(selection) {
      if (selection.action !== 'detach') throw new Error('action-unavailable');
      const name = restOf(selection.id);
      const servers = await readRegistrations();
      if (name === undefined || !Object.hasOwn(servers, name)) throw new Error('no-connection');
      return frozenJsonWork(ctx, {
        file: ctx.stateFile,
        fields: [{ path: ['mcpServers', name], before: jsonFingerprint(servers[name]), value: undefined }],
        changes: [{ code: 'mcp-remove-registration', detail: name }],
        effect: { code: 'mcp-registration-removed', detail: name },
      });
    },
  };
}
