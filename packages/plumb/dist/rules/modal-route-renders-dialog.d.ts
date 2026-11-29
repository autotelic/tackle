/**
 * Whether a route id names a modal route.
 *
 * @param {string} id - The route id Remix assigns to the module.
 * @returns {boolean} True when the id ends in .modal.
 */
export declare function isModalRouteId(id: string): boolean;
/** A *.modal route module must render one of the repo's configured dialogs. */
export declare const modalRouteRendersDialogRule: import("@oxlint/plugins").Rule;
