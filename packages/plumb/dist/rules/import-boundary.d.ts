/** Normalise a path so Windows separators, `./` and a trailing slash compare equally.
 *
 * @param {string} path - The path or prefix to normalise.
 * @returns {string} A slash-only path without a leading `./` or a trailing slash.
 */
export declare function normalizeBoundaryPath(path: string): string;
/**
 * Whether the linted file sits inside one of the declared allowed paths.
 *
 * An allowed entry is an exact file or a directory prefix. A repository-relative
 * entry also matches an absolute filename that ends at the same boundary, since
 * `context.filename` is absolute in some hosts and relative in others.
 *
 * @param {string} filename - The file being linted.
 * @param {ReadonlyArray<string>} allowed - The declared exact files or directory prefixes.
 * @returns {boolean} True when the file is allowed to reach the boundary.
 */
export declare function isAllowedFile(filename: string, allowed: ReadonlyArray<string>): boolean;
/** Whether an import source names a declared module, including its subpaths.
 *
 * @param {string} source - The import or export source specifier.
 * @param {ReadonlyArray<string>} modules - The declared module specifiers.
 * @returns {boolean} True when the source is the module or a path below it.
 */
export declare function matchesModule(source: string, modules: ReadonlyArray<string>): boolean;
/**
 * Keep a module's implementation private: a file outside the allowed paths must
 * reach it through the module that owns the boundary, not by importing the
 * module's internals or named bindings directly. Inert when no module or
 * binding is declared.
 */
export declare const importBoundaryRule: import("@oxlint/plugins").Rule;
