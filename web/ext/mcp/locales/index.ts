import type { PackageAbout } from '#core/extension.js';
import * as en from './en.js';
import type { McpAbout, McpMessages } from './en.js';
import * as fr from './fr.js';

// MCP for agents' strings: one file per language in this folder (en.ts the reference), each listed here; a language
// without a file falls back to English. The launch-path strings are in launch.ts.
interface McpLocale {
  default: McpMessages;
  about: McpAbout;
}
const languages: Readonly<Record<string, McpLocale>> = { en, fr };

const byLang = <V>(f: (l: McpLocale) => V): Readonly<Record<string, V>> =>
  Object.fromEntries(Object.entries(languages).map(([code, l]) => [code, f(l)]));

/** Its strings by language code (the Mcp chunk). */
export const mcpCatalog = byLang((l) => l.default);
/** Its name and description, by language (Settings → Extensions). */
export const mcpAbout: PackageAbout = { name: byLang((l) => l.about.name), description: byLang((l) => l.about.description) };
export type { McpMessages };
