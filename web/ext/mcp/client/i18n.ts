import { useMemo } from 'react';
import { useCatalog, useT as useCoreT, type Messages } from '../../../client/src/sdk';
import { mcpCatalog, type McpMessages } from '../locales/index';

// The core's strings and the package's own (under t.mcp), in the language the user chose.
export type T = Messages & { mcp: McpMessages };

export function useT(): T {
  const core = useCoreT();
  const mcp = useCatalog(mcpCatalog);
  return useMemo(() => ({ ...core, mcp }), [core, mcp]);
}
