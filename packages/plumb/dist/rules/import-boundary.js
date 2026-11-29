import { defineRule } from "@oxlint/plugins";
import { firstOptionRecord } from "../shared/rule-options.js";
import { isString } from "../shared/structural.js";
/** Normalise a path so Windows separators, `./` and a trailing slash compare equally.
 *
 * @param {string} path - The path or prefix to normalise.
 * @returns {string} A slash-only path without a leading `./` or a trailing slash.
 */
export function normalizeBoundaryPath(path) {
    return path.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}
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
export function isAllowedFile(filename, allowed) {
    const file = normalizeBoundaryPath(filename);
    if (file.length === 0)
        return false;
    return allowed.some((entry) => {
        const prefix = normalizeBoundaryPath(entry);
        if (prefix.length === 0)
            return false;
        return (file === prefix ||
            file.startsWith(`${prefix}/`) ||
            file.endsWith(`/${prefix}`) ||
            file.includes(`/${prefix}/`));
    });
}
/** Whether an import source names a declared module, including its subpaths.
 *
 * @param {string} source - The import or export source specifier.
 * @param {ReadonlyArray<string>} modules - The declared module specifiers.
 * @returns {boolean} True when the source is the module or a path below it.
 */
export function matchesModule(source, modules) {
    const specifier = source.replaceAll("\\", "/");
    return modules.some((module) => {
        const declared = module.replaceAll("\\", "/");
        return declared.length > 0 && (specifier === declared || specifier.startsWith(`${declared}/`));
    });
}
/** The imported name of a specifier, so a literal `import { "x" as y }` is still `x`.
 *
 * @param {ESTree.ImportSpecifier | ESTree.ExportSpecifier} specifier - The binding specifier.
 * @returns {string} The imported or local name.
 */
function importedName(specifier) {
    const name = "imported" in specifier ? specifier.imported : specifier.local;
    if (name.type === "Identifier")
        return name.name;
    if (name.type === "Literal")
        return String(name.value);
    return "";
}
/** Decode the declared boundary, treating malformed entries as absent.
 *
 * @param {readonly unknown[] | undefined} options - The rule's raw options.
 * @returns {BoundaryOptions} The declared modules, allowed paths and bindings.
 */
function boundaryOptions(options) {
    const record = firstOptionRecord(options);
    const list = (key) => {
        const value = record[key];
        return Array.isArray(value) ? value.filter((entry) => isString(entry) && entry.length > 0) : [];
    };
    return {
        modules: list("modules"),
        allowed: list("allowed"),
        bindings: list("bindings"),
    };
}
/**
 * Keep a module's implementation private: a file outside the allowed paths must
 * reach it through the module that owns the boundary, not by importing the
 * module's internals or named bindings directly. Inert when no module or
 * binding is declared.
 */
export const importBoundaryRule = defineRule({
    meta: {
        type: "problem",
        docs: {
            description: "Disallow imports and re-exports that reach a declared module or binding from outside its allowed paths; import through the owning module instead.",
        },
        messages: {
            importBoundary: "{{name}} reaches {{module}} outside {{allowed}}; import it through the owning module.",
        },
        schema: [
            {
                type: "object",
                properties: {
                    modules: { type: "array", items: { type: "string" } },
                    allowed: { type: "array", items: { type: "string" } },
                    bindings: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
            },
        ],
        defaultOptions: [{}],
    },
    createOnce(context) {
        let modules = [];
        let allowed = [];
        let bindings = [];
        let inert = true;
        let file = "";
        const seen = new Set();
        function report(node, module, name) {
            const identity = `${file}\u0000${module}\u0000${name}`;
            if (seen.has(identity))
                return;
            seen.add(identity);
            context.report({
                node,
                messageId: "importBoundary",
                data: {
                    name,
                    module,
                    allowed: allowed.length > 0 ? allowed.join(", ") : "every declared path",
                },
            });
        }
        function checkImport(node) {
            if (inert)
                return;
            const source = node.source.value;
            const moduleMatches = matchesModule(source, modules);
            if (node.specifiers.length === 0) {
                if (moduleMatches)
                    report(node, source, "*");
                return;
            }
            for (const specifier of node.specifiers) {
                const name = specifier.type === "ImportSpecifier"
                    ? importedName(specifier)
                    : specifier.type === "ImportDefaultSpecifier"
                        ? "default"
                        : "*";
                if (moduleMatches || bindings.includes(name))
                    report(specifier, source, name);
            }
        }
        function checkExport(node) {
            if (inert)
                return;
            const source = node.source?.value;
            if (source === null || source === undefined)
                return;
            const moduleMatches = matchesModule(source, modules);
            const specifiers = node.type === "ExportNamedDeclaration" ? node.specifiers : [];
            if (specifiers.length === 0) {
                if (moduleMatches)
                    report(node, source, "*");
                return;
            }
            for (const specifier of specifiers) {
                const name = specifier.type === "ExportSpecifier"
                    ? importedName(specifier)
                    : specifier.type === "ExportDefaultSpecifier"
                        ? "default"
                        : "*";
                if (moduleMatches || bindings.includes(name))
                    report(specifier, source, name);
            }
        }
        return {
            before() {
                file = context.filename;
                const boundary = boundaryOptions(context.options);
                modules = boundary.modules;
                allowed = boundary.allowed;
                bindings = boundary.bindings;
                inert = modules.length === 0 && bindings.length === 0;
                seen.clear();
                if (inert)
                    return false;
                if (isAllowedFile(context.filename, allowed))
                    return false;
            },
            ImportDeclaration: checkImport,
            ExportAllDeclaration: checkExport,
            ExportNamedDeclaration: checkExport,
        };
    },
});
