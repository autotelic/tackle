import type { OptionRecord } from "./rule-options.ts";
/** Route module extensions, from @remix-run/dev's `routeModuleExts`. */
export declare const ROUTE_MODULE_EXTENSIONS: ReadonlyArray<string>;
/**
 * Normalize a path to the forward-slash form used by route ids.
 *
 * @param {string} path - A filesystem path.
 * @returns {string} The path with forward slashes.
 */
export declare function normalizePath(path: string): string;
/**
 * The routes directory a file's path implies, or the configured one when it is set.
 *
 * Monorepos keep the Remix app below the repository root, so the path itself is the only
 * reliable default. A repository with another layout sets the `routes` option instead.
 *
 * @param {{ readonly filename: string; readonly configured: string | undefined }} payload - The linted file and the configured routes directory.
 * @returns {string | undefined} The routes directory, or `undefined` when neither source names one.
 */
export declare function routesDirFor(payload: {
    readonly filename: string;
    readonly configured: string | undefined;
}): string | undefined;
/**
 * The `routes` option, resolved against the process working directory.
 *
 * @param {OptionRecord} option - The rule's first options record.
 * @returns {string | undefined} The configured routes directory, or `undefined`.
 */
export declare function configuredRoutesDir(option: OptionRecord): string | undefined;
/**
 * The route id Remix assigns to a file under the routes directory, or `undefined` when the
 * file is not a route module.
 *
 * @param {{ readonly filename: string; readonly routesDir: string }} payload - The linted file and its routes directory.
 * @returns {string | undefined} The route id, or `undefined` when the file is colocated or not a module.
 */
export declare function routeIdOf(payload: {
    readonly filename: string;
    readonly routesDir: string;
}): string | undefined;
/**
 * The route-id prefixes that can name a parent, longest first.
 *
 * Remix assigns a parent from the longest other route id that prefixes this one on a `.`
 * or `/` boundary. Removing the last segment each step is that lookup without the trie.
 *
 * @param {string} id - The child's route id.
 * @returns {ReadonlyArray<string>} Proper prefixes, longest first.
 */
export declare function parentPrefixes(id: string): ReadonlyArray<string>;
/**
 * A readable path for a finding, relative to the process working directory when possible.
 *
 * @param {string} file - The module's path.
 * @returns {string} The path shown in a message.
 */
export declare function displayPath(file: string): string;
