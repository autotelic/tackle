import { RuleTester } from "oxlint/plugins-dev";

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { testableRule, wireRuleTester } from "../../testing/testable-rule.ts";
import { DEFAULT_TERMS, noSlopCopyRule, slopFindings } from "./no-slop-copy.ts";

wireRuleTester({ describe, it });

const PAGE = "src/page.tsx";

new RuleTester().run("no-slop-copy", testableRule(noSlopCopyRule) as never, {
	valid: [
		// Copy that says what the product does.
		{ code: `const a = "Connect your repository to start.";`, filename: PAGE },
		{ code: `const a = "Build the catalog from the source tree.";`, filename: PAGE },
		// A bare verb from the phrase list is not slop on its own.
		{ code: `const a = "Elevate the window.";`, filename: PAGE },
		{ code: `const a = "Transform the tree.";`, filename: PAGE },
		// Module specifiers and paths are not copy.
		{ code: `import { x } from "seamless-toolkit";`, filename: PAGE },
		{ code: `export { x } from "./intuitive";`, filename: PAGE },
		{ code: `const a = "https://example.com/seamless";`, filename: PAGE },
		{ code: `const a = "/next-generation/seamless";`, filename: PAGE },
		// Class lists and structural attributes are identifiers.
		{
			code: `const c = <div className="seamless intuitive" id="next-generation" />;`,
			filename: PAGE,
		},
		{ code: `const vars = { seamless: "x" };`, filename: PAGE },
		{ code: `const v = tokens.seamless;`, filename: PAGE },
		// Comments are not literals.
		{ code: `// seamless, intuitive, ready to unleash\nconst a = 1;`, filename: PAGE },
		// Tests may quote anything.
		{ code: `const a = "supercharge your workflow";`, filename: "src/page.test.tsx" },
		{ code: `const a = "supercharge your workflow";`, filename: "src/__tests__/page.ts" },
		// The allow escape clears the text.
		{
			code: `const a = "Unlock your data locally.";`,
			filename: PAGE,
			options: [{ allow: ["unlock your"] }],
		},
		// Custom terms replace the defaults.
		{
			code: `const a = "Unleash your workflow.";`,
			filename: PAGE,
			options: [{ terms: ["world-class"] }],
		},
	],
	invalid: [
		{
			code: `const a = "Supercharge your workflow.";`,
			filename: PAGE,
			errors: [{ messageId: "slop", data: { term: "supercharge your" } }],
		},
		{
			code: `const a = "A seamless way to build.";`,
			filename: PAGE,
			errors: [{ messageId: "slop", data: { term: "seamless" } }],
		},
		{
			code: `const a = "This is not just a dashboard.";`,
			filename: PAGE,
			errors: [{ messageId: "slop", data: { term: "not just a" } }],
		},
		// JSX text is copy.
		{
			code: `const el = <p>Ready to unleash your team</p>;`,
			filename: PAGE,
			errors: [
				{ messageId: "slop", data: { term: "ready to unleash" } },
				{ messageId: "slop", data: { term: "unleash your" } },
			],
		},
		// A user-facing attribute is copy.
		{
			code: `const el = <button title="Command center" />;`,
			filename: PAGE,
			errors: [{ messageId: "slop", data: { term: "command center" } }],
		},
		// Template literals are checked per quasi, around the interpolation.
		{
			code: "const a = `Cutting-edge ${name} for your team`;",
			filename: PAGE,
			errors: [{ messageId: "slop", data: { term: "cutting-edge" } }],
		},
		// Case is ignored; each configured term reports once, in order.
		{
			code: `const a = "SEAMLESS and INTUITIVE";`,
			filename: PAGE,
			errors: [
				{ messageId: "slop", data: { term: "seamless" } },
				{ messageId: "slop", data: { term: "intuitive" } },
			],
		},
		// An allow list that does not match does not clear the text.
		{
			code: `const a = "Unlock your data.";`,
			filename: PAGE,
			options: [{ allow: ["transform your"] }],
			errors: [{ messageId: "slop", data: { term: "unlock your" } }],
		},
		// A custom term reports when the defaults do not.
		{
			code: `const a = "A world-class experience.";`,
			filename: PAGE,
			options: [{ terms: ["world-class"] }],
			errors: [{ messageId: "slop", data: { term: "world-class" } }],
		},
	],
});

describe("slopFindings", () => {
	it("finds the default phrases case-insensitively", () => {
		expect(slopFindings("ELEVATE YOUR game")).toEqual([{ term: "elevate your", index: 0 }]);
	});

	it("reports every configured phrase present", () => {
		expect(slopFindings("seamless and intuitive").map((finding) => finding.term)).toEqual([
			"seamless",
			"intuitive",
		]);
	});

	it("clears the text on any allow match", () => {
		expect(slopFindings("seamless", DEFAULT_TERMS, ["seamless"])).toEqual([]);
	});

	it("finds nothing when the term list is empty", () => {
		fc.assert(
			fc.property(fc.string(), (text) => slopFindings(text, [], []).length === 0),
		);
	});

	it("always finds a configured term inside a containing string", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1 }),
				fc.string(),
				fc.string(),
				(term, before, after) => {
					// Case-folding can change length; compare on the folded text.
					const haystack = `${before}${term}${after}`.toLowerCase();
					if (!haystack.includes(term.toLowerCase())) return true;
					const findings = slopFindings(haystack, [term], []);
					return findings.length === 1 && findings[0]?.term === term;
				},
			),
		);
	});

	it("suppresses a configured term when allow contains it", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1 }), (term) => {
				return slopFindings(term, [term], [term]).length === 0;
			}),
		);
	});
});
