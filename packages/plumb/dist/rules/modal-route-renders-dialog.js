import { defineRule } from "@oxlint/plugins";
import { configuredRoutesDir, displayPath, normalizePath, routeIdOf, routesDirFor, } from "../shared/route-modules.js";
import { firstOptionRecord } from "../shared/rule-options.js";
import { isString } from "../shared/structural.js";
/*
 * A modal route is a promise about its own render.
 *
 * The parent check (route-nested-requires-outlet) proves the child can mount. It cannot
 * tell a dialog from a page: a route named .modal.tsx under a correct Outlet can render
 * <main> and pass every other gate. AUT-415 did exactly that - ModalForm at the top, raw
 * fields below - so this rule judges one file's own render against the repo's configured
 * dialog vocabulary and nothing else.
 *
 * The vocabulary is an option because a dialog name is repo policy, and the rule is inert
 * until a repo declares one. Named imports are followed to their local aliases, and
 * createElement(dialog) is read beside JSX. A dialog rendered through a wrapper component,
 * a variable assigned from one, or an untracked default-import alias is invisible here and
 * therefore silent, never a finding.
 */
const MODAL_SUFFIX = ".modal";
/**
 * Whether a route id names a modal route.
 *
 * @param {string} id - The route id Remix assigns to the module.
 * @returns {boolean} True when the id ends in .modal.
 */
export function isModalRouteId(id) {
    return id.endsWith(MODAL_SUFFIX);
}
/**
 * The dotted name of a JSX element, or undefined for a namespaced name.
 *
 * @param {ESTree.JSXOpeningElement["name"]} name - The JSX element's name node.
 * @returns {string | undefined} The dotted name.
 */
function jsxName(name) {
    if (name.type === "JSXIdentifier")
        return name.name;
    if (name.type !== "JSXMemberExpression")
        return undefined;
    const object = jsxName(name.object);
    return object === undefined ? undefined : object + "." + name.property.name;
}
/**
 * The dotted name of an expression used as a value, or undefined when it has none.
 *
 * @param {ESTree.Expression} node - The expression to read.
 * @returns {string | undefined} The dotted name.
 */
function expressionName(node) {
    if (node.type === "Identifier")
        return node.name;
    if (node.type !== "MemberExpression" || node.computed)
        return undefined;
    if (node.property.type !== "Identifier")
        return undefined;
    const object = expressionName(node.object);
    return object === undefined ? undefined : object + "." + node.property.name;
}
/**
 * Whether a call is createElement(...) or a member call ending in it.
 *
 * @param {ESTree.CallExpression["callee"]} callee - The call's callee.
 * @returns {boolean} True when the callee names createElement.
 */
function isCreateElement(callee) {
    if (callee.type === "Identifier")
        return callee.name === "createElement";
    if (callee.type !== "MemberExpression" || callee.computed)
        return false;
    return callee.property.type === "Identifier" && callee.property.name === "createElement";
}
/**
 * The dialog names a repo configured, deduplicated and order-preserving.
 *
 * @param {OptionRecord} option - The rule's first options record.
 * @returns {ReadonlyArray<string>} The configured dialog names.
 */
function dialogOptions(option) {
    const raw = option.dialogs;
    if (!Array.isArray(raw))
        return [];
    return [...new Set(raw.filter(isString))];
}
/**
 * The names that count as a dialog: each configured name and its final member segment.
 *
 * The segment admits <Dialog> when a repo configured ModalForm.Dialog, which is a wider
 * match than the configured spelling and therefore quieter, never louder.
 *
 * @param {ReadonlyArray<string>} dialogs - The configured dialog names.
 * @returns {ReadonlySet<string>} The admitted names.
 */
function admittedNames(dialogs) {
    const names = new Set();
    for (const dialog of dialogs) {
        names.add(dialog);
        const last = dialog.slice(dialog.lastIndexOf(".") + 1);
        if (last !== "")
            names.add(last);
    }
    return names;
}
/**
 * The local binding and imported name of every named import, as alias pairs.
 *
 * @param {ESTree.ImportDeclaration} node - The import declaration.
 * @returns {ReadonlyArray<readonly [string, string]>} Local name and imported name pairs.
 */
function importAliases(node) {
    const pairs = [];
    for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier")
            continue;
        const imported = specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : String(specifier.imported.value);
        pairs.push([specifier.local.name, imported]);
    }
    return pairs;
}
/**
 * Whether a rendered name reaches a configured dialog directly or through an import alias.
 *
 * @param {string} name - The JSX or createElement name.
 * @param {ReadonlySet<string>} admitted - The configured dialog names.
 * @param {ReadonlyMap<string, string>} aliases - Local import aliases, local name to imported name.
 * @returns {boolean} True when the name is a configured dialog.
 */
function isDialogName(name, admitted, aliases) {
    if (admitted.has(name))
        return true;
    const imported = aliases.get(name);
    return imported !== undefined && admitted.has(imported);
}
/** A *.modal route module must render one of the repo's configured dialogs. */
export const modalRouteRendersDialogRule = defineRule({
    meta: {
        type: "problem",
        docs: {
            description: "Report a Remix flat route whose id ends in .modal when its own module renders none of the configured dialog components. The parent Outlet check is route-nested-requires-outlet; this rule judges only the modal file's render. Inert until dialogs is configured; a dialog reached through a wrapper component or an untracked alias is invisible and stays silent.",
        },
        messages: {
            noDialog: "modal route cannot render: {{file}} renders no configured dialog (expected one of {{dialogs}})",
        },
        schema: [
            {
                type: "object",
                properties: {
                    dialogs: { type: "array", items: { type: "string" } },
                    routes: { type: "string" },
                },
                additionalProperties: false,
            },
        ],
        defaultOptions: [{ dialogs: [] }],
    },
    createOnce(context) {
        let active = false;
        let filename = "";
        let dialogs = [];
        let admitted = new Set();
        let aliases = new Map();
        let rendersDialog = false;
        let program = null;
        return {
            before() {
                active = false;
                rendersDialog = false;
                program = null;
                aliases = new Map();
                const option = firstOptionRecord(context.options);
                const configuredDialogs = dialogOptions(option);
                if (configuredDialogs.length === 0)
                    return false;
                const rawFilename = normalizePath(context.filename);
                const configured = configuredRoutesDir(option);
                const routesDir = routesDirFor({ filename: rawFilename, configured });
                if (routesDir === undefined)
                    return false;
                const id = routeIdOf({ filename: rawFilename, routesDir });
                if (id === undefined || !isModalRouteId(id))
                    return false;
                filename = rawFilename;
                dialogs = configuredDialogs;
                admitted = admittedNames(configuredDialogs);
                active = true;
                return undefined;
            },
            Program(node) {
                program = node;
            },
            ImportDeclaration(node) {
                if (!active)
                    return;
                for (const [local, imported] of importAliases(node))
                    aliases.set(local, imported);
            },
            JSXOpeningElement(node) {
                if (!active || rendersDialog)
                    return;
                const name = jsxName(node.name);
                if (name !== undefined && isDialogName(name, admitted, aliases))
                    rendersDialog = true;
            },
            CallExpression(node) {
                if (!active || rendersDialog || !isCreateElement(node.callee))
                    return;
                const first = node.arguments[0];
                if (first === undefined || first.type === "SpreadElement")
                    return;
                const name = expressionName(first);
                if (name !== undefined && isDialogName(name, admitted, aliases))
                    rendersDialog = true;
            },
            "Program:exit"() {
                if (!active || rendersDialog || program === null)
                    return;
                context.report({
                    node: program,
                    messageId: "noDialog",
                    data: { file: displayPath(filename), dialogs: dialogs.join(", ") },
                });
            },
        };
    },
});
