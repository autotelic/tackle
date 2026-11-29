/**
 * Whether the source names Outlet outside comments and strings.
 *
 * A parent that renders `<Outlet/>` names it here. An import, an alias, `useOutlet()` and
 * any other spelling that contains the word also name it, which keeps this check quiet
 * whenever a reader could be rendering the router outlet indirectly. The scan is a
 * substring on purpose: every near miss is silence, and only a parent whose code never
 * contains the word is reported.
 *
 * @param {string} source - The parent module's source text.
 * @returns {boolean} True when the word appears in code.
 */
export declare function mentionsOutlet(source: string): boolean;
/** A route module that nests under a parent with no Outlet cannot render. */
export declare const routeNestedRequiresOutletRule: import("@oxlint/plugins").Rule;
