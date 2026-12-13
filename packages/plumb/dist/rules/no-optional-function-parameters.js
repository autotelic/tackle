import { defineRule } from "@oxlint/plugins";
import { TEST_FILE } from "../shared/prose-sites.js";
/**
 * Optional parameters hide undefined from the signature; require the union spelled out.
 *
 * Optionality is a grammar-level flag present on every concrete ParamPattern
 * shape, read after unwrapping TypeScript parameter-property wrappers.
 */
export const noOptionalFunctionParametersRule = defineRule({
    meta: {
        type: "problem",
        docs: {
            description: "Disallow optional function parameters (`param?:`); require a required parameter spelled `T | undefined` so callers see the possibility in the type without tripping no-duplicate-type-constituents.",
        },
        messages: {
            optionalParameter: "Optional parameters hide `undefined` from callers. Spell the parameter as a REQUIRED `T | undefined` (no `?`): `a?: T | undefined` is the duplicate constituent no-duplicate-type-constituents rejects, and `a?: T` hides the union.",
        },
    },
    createOnce(context) {
        const check = (node) => {
            if (node.type !== "FunctionDeclaration" &&
                node.type !== "FunctionExpression" &&
                node.type !== "ArrowFunctionExpression")
                return;
            for (const parameter of node.params) {
                let pattern = parameter;
                if (pattern.type === "TSParameterProperty")
                    pattern = pattern.parameter;
                if (pattern.optional !== true)
                    continue;
                context.report({ node: parameter, messageId: "optionalParameter" });
            }
        };
        return {
            before() {
                if (TEST_FILE.test(context.filename.replaceAll("\\", "/")))
                    return false;
            },
            FunctionDeclaration: check,
            FunctionExpression: check,
            ArrowFunctionExpression: check,
        };
    },
});
