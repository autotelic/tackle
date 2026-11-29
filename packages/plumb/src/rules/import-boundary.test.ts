import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import fc from "fast-check";

import { testableRule, wireRuleTester } from "../testing/testable-rule.ts";
import {
	importBoundaryRule,
	isAllowedFile,
	matchesModule,
	normalizeBoundaryPath,
} from "./import-boundary.ts";

wireRuleTester({ describe, it });

const tester = new RuleTester();

tester.run(
	"import-boundary",
	// SAFETY: bridging across the two Rule declarations (plugins vs plugins-dev)
	// is the adapter's documented purpose.
	testableRule(importBoundaryRule) as never,
	{
		valid: [
			{
				code: `import { db } from "@acme/db"\nexport const rows = db()`,
				filename: "/repo/src/app/page.ts",
				options: [{ modules: ["@acme/db"], allowed: ["src/app"] }],
			},
			{
				code: `import { fetchUser } from "@acme/users"`,
				filename: "/repo/src/page.ts",
				options: [{ modules: ["@acme/db"], allowed: ["src/app"], bindings: ["rawQuery"] }],
			},
			{
				code: `import { db } from "@acme/db"`,
				filename: "/repo/src/page.ts",
			},
		],
		invalid: [
			{
				code: `import { db } from "@acme/db"`,
				filename: "/repo/src/page.ts",
				options: [{ modules: ["@acme/db"], allowed: ["src/app"] }],
				errors: [{ messageId: "importBoundary" }],
			},
			{
				code: `import { rawQuery } from "@acme/users"`,
				filename: "/repo/src/page.ts",
				options: [{ allowed: ["src/app"], bindings: ["rawQuery"] }],
				errors: [{ messageId: "importBoundary" }],
			},
			{
				code: `export { db } from "@acme/db"`,
				filename: "/repo/src/page.ts",
				options: [{ modules: ["@acme/db"], allowed: ["src/app"] }],
				errors: [{ messageId: "importBoundary" }],
			},
		],
	},
);

it("normalises a path before it compares", () => {
	fc.assert(
		fc.property(
			fc.array(fc.stringMatching(/^[a-z][a-z0-9-]*$/u), { minLength: 1, maxLength: 4 }),
			(segments) => {
				const path = segments.join("/");
				return (
					normalizeBoundaryPath(`./${path}/`) === path &&
					normalizeBoundaryPath(segments.join("\\")) === path
				);
			},
		),
	);
});

it("an allowed directory covers its files and nothing beside it", () => {
	fc.assert(
		fc.property(
			fc.array(fc.stringMatching(/^[a-z][a-z0-9-]*$/u), { minLength: 1, maxLength: 3 }),
			fc.stringMatching(/^[a-z][a-z0-9-]*$/u),
			(segments, file) => {
				const prefix = segments.join("/");
				const inside = [...segments, file].join("/");
				return (
					isAllowedFile(inside, [prefix]) &&
					isAllowedFile(`/repo/${inside}`, [prefix]) &&
					isAllowedFile(inside.replaceAll("/", "\\"), [`./${prefix}/`]) &&
					!isAllowedFile(`${prefix}-other/${file}`, [prefix])
				);
			},
		),
	);
});

it("a module covers its own specifier and its subpaths but not a sibling", () => {
	fc.assert(
		fc.property(fc.stringMatching(/^@[a-z]+\/[a-z]+$/u), (module) => {
			return (
				matchesModule(module, [module]) &&
				matchesModule(`${module}/internal`, [module]) &&
				!matchesModule(`${module}-other`, [module])
			);
		}),
	);
});
