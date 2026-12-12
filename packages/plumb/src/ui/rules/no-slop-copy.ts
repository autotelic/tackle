import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { firstOptionRecord } from "../../shared/rule-options.ts";

/*
 * Performative marketing copy in user-facing strings.
 *
 * The heuristic is lexical on purpose: a short list of high-signal phrases, not
 * bare verbs. "elevate your" is slop; "elevate" alone is a verb a product may
 * legitimately use. Bare adjectives are included only where they have no other
 * job in a UI ("seamless", "intuitive"), and the multi-word forms are anchored
 * on the possessive ("supercharge your") so ordinary prose does not trip them.
 *
 * Scanned: JSX text, and string/template literals that reach the user. Plumb
 * cannot see the render boundary, so a plain string literal counts as copy
 * unless it is structurally something else — an import/export specifier, a
 * class list, a URL, a property key, or a test file. Comments are never
 * literals, so they are skipped for free.
 *
 * The escape is `allow`: case-insensitive substring matches, so a product that
 * genuinely needs a phrase can list it. `terms` replaces the defaults entirely
 * for a rulebook that wants a different dialect.
 */

/** The default dialect: phrases that only appear when a sentence is selling. */
export const DEFAULT_TERMS: readonly string[] = [
	"elevate your",
	"supercharge your",
	"unleash your",
	"streamline your",
	"empower your",
	"unlock your",
	"transform your",
	"seamless",
	"intuitive",
	"cutting-edge",
	"next-generation",
	"command center",
	"not just a",
	"experience the power",
	"ready to unleash",
];

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

/** Attributes whose values are never copy: identifiers, selectors and URLs. */
const SKIP_ATTRIBUTES: ReadonlySet<string> = new Set([
	"class",
	"className",
	"id",
	"href",
	"src",
	"srcSet",
	"to",
	"action",
	"formAction",
	"role",
	"name",
	"type",
	"key",
	"style",
	"data-testid",
]);

/** A needle that matched, with the phrase as it was configured. */
export interface SlopFinding {
	readonly term: string;
	readonly index: number;
}

/**
 * The slop phrases in one user-facing string, in configured order.
 *
 * @param {string} text - The candidate copy.
 * @param {readonly string[]} terms - Phrases to look for, case-insensitive.
 * @param {readonly string[]} allow - Escapes; a substring match clears the text.
 * @returns {readonly SlopFinding[]} One finding per configured term present.
 */
export function slopFindings(
	text: string,
	terms: readonly string[] = DEFAULT_TERMS,
	allow: readonly string[] = [],
): readonly SlopFinding[] {
	const lower = text.toLowerCase();
	const escapes = allow.map((escape) => escape.toLowerCase());
	if (escapes.some((escape) => lower.includes(escape))) return [];
	const findings: SlopFinding[] = [];
	for (const term of terms) {
		const needle = term.toLowerCase();
		if (needle === "") continue;
		const index = lower.indexOf(needle);
		if (index !== -1) findings.push({ term, index });
	}
	return findings;
}

/**
 * Mark the literals inside a value that is structurally not copy.
 *
 * @param {object} node - A JSX attribute's value node.
 * @param {WeakSet<object>} skip - The per-file skip set.
 */
function skipValue(node: ESTree.Node, skip: WeakSet<object>): void {
	skip.add(node);
	if (node.type === "JSXExpressionContainer") {
		skipValue(node.expression, skip);
	} else if (node.type === "TemplateLiteral") {
		for (const quasi of node.quasis) skip.add(quasi);
	}
}

export const noSlopCopyRule = defineRule({
	meta: {
		type: "suggestion",
		docs: {
			description:
				"User-facing copy says what the product does; performative marketing phrases are reported.",
		},
		messages: {
			slop: "`{{term}}` is performative marketing copy; say what the product actually does.",
		},
		schema: [
			{
				type: "object",
				properties: {
					terms: { type: "array", items: { type: "string" } },
					allow: { type: "array", items: { type: "string" } },
				},
				additionalProperties: false,
			},
		],
	},
	create(context) {
		if (TEST_FILE.test(context.filename.replaceAll("\\", "/"))) return {};

		const option = firstOptionRecord(context.options);
		const terms = Array.isArray(option.terms)
			? option.terms.filter((term): term is string => typeof term === "string")
			: DEFAULT_TERMS;
		const allow = Array.isArray(option.allow)
			? option.allow.filter((term): term is string => typeof term === "string")
			: [];

		/* Module specifiers, class lists and property keys arrive as literals too; the
		 * parent visitors run before the child literal and mark what is not copy. */
		const skip = new WeakSet<object>();

		/**
		 * Report every configured phrase in one piece of copy.
		 *
		 * @param {string} text - The candidate copy.
		 * @param {ESTree.Node} node - The node to attach reports to.
		 */
		function check(text: string, node: ESTree.Node): void {
			for (const finding of slopFindings(text, terms, allow)) {
				context.report({ node, messageId: "slop", data: { term: finding.term } });
			}
		}

		return {
			ImportDeclaration(node) {
				skip.add(node.source);
			},
			ExportNamedDeclaration(node) {
				if (node.source !== null) skip.add(node.source);
			},
			ExportAllDeclaration(node) {
				skip.add(node.source);
			},
			ImportExpression(node) {
				skip.add(node.source);
			},
			Property(node) {
				if (!node.computed && node.key.type === "Literal") skip.add(node.key);
			},
			MemberExpression(node) {
				if (!node.computed && node.property.type === "Literal") skip.add(node.property);
			},
			JSXAttribute(node) {
				if (node.value === null) return;
				if (node.name.type === "JSXIdentifier" && SKIP_ATTRIBUTES.has(node.name.name)) {
					skipValue(node.value, skip);
				}
			},
			JSXText(node) {
				check(node.value, node);
			},
			Literal(node) {
				if (typeof node.value !== "string") return;
				if (skip.has(node)) return;
				if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|\.\.?\/)/iu.test(node.value)) return;
				check(node.value, node);
			},
			TemplateLiteral(node) {
				if (skip.has(node)) return;
				for (const quasi of node.quasis) {
					if (skip.has(quasi)) continue;
					check(quasi.value.cooked ?? quasi.value.raw, quasi);
				}
			},
		};
	},
});
