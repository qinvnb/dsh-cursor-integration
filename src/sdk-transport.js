import { createRequire } from 'node:module';
import { ProviderError } from './provider.js';

const require = createRequire(import.meta.url);
function detectSdkVersion() {
  try {
    const pkg = require('@cursor/sdk/package.json');
    if (typeof pkg?.version === 'string' && pkg.version) return pkg.version;
  } catch {}
  return '1.5.3';
}
export const CURSOR_SDK_VERSION = detectSdkVersion();

let sdkOwner;

// Both routes use the same SDK module, so set its local-agent default once per plugin load.
export function createCursorSdkLoader(optionsOrProtocol, importSdk = () => import('@cursor/sdk')) {
  const options = typeof optionsOrProtocol === 'object' && optionsOrProtocol !== null
    ? optionsOrProtocol
    : { agentHttpProtocol: optionsOrProtocol };
  const agentHttpProtocol = options.agentHttpProtocol;
  const diagnosticLogs = typeof options.diagnosticLogs === 'boolean' ? options.diagnosticLogs : undefined;
  let pending, sdk, closed = false;
  const disposed = () => new ProviderError('DISPOSED', 'Cursor SDK loader closed');
  const loader = {
    async load() {
      if (closed) throw disposed();
      return pending ??= importSdk().then(loaded => {
        if (closed) throw disposed();
        loaded.Cursor.configure({
          local: {
            useHttp1ForAgent: agentHttpProtocol === 'http1',
            ...(diagnosticLogs !== undefined ? { diagnosticLogs } : {}),
          },
        });
        sdk = loaded;
        sdkOwner = loader;
        return sdk;
      });
    },
    close() {
      closed = true;
      if (sdkOwner !== loader) return;
      sdkOwner = undefined;
      sdk.Cursor.configure({
        local: {
          useHttp1ForAgent: null,
          ...(diagnosticLogs !== undefined ? { diagnosticLogs: null } : {}),
        },
      });
    },
  };
  return loader;
}
