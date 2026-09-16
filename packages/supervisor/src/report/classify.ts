/**
 * Major or minor for a changed file, judged by its path until the Decider classifies changes (D-44). Major covers what
 * can change behaviour, APIs, schema or dependencies; minor covers tests and docs.
 */

const DEPENDENCY_FILES: ReadonlySet<string> = new Set([
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"Cargo.toml",
	"Cargo.lock",
	"go.mod",
	"go.sum",
	"pyproject.toml",
	"poetry.lock",
	"uv.lock",
	"Pipfile",
	"Pipfile.lock",
	"Gemfile",
	"Gemfile.lock",
	"composer.json",
	"composer.lock",
]);

export function classifyChange(path: string): { major: boolean; reason: string } {
	const name = path.split("/").at(-1) ?? path;
	const lower = path.toLowerCase();
	if (DEPENDENCY_FILES.has(name) || /^requirements[\w.-]*\.txt$/u.test(name)) {
		return { major: true, reason: "dependencies" };
	}
	if (
		/(^|\/)migrations?\//u.test(lower) ||
		lower.endsWith(".sql") ||
		lower.endsWith(".prisma") ||
		/(^|\/)schema\.[a-z]+$/u.test(lower)
	) {
		return { major: true, reason: "schema or migration" };
	}
	if (lower.startsWith(".github/workflows/")) {
		return { major: true, reason: "CI workflow" };
	}
	if (lower === ".relay/blueprint.yaml") {
		return { major: true, reason: "how relay prepares and verifies the repository" };
	}
	if (
		/(^|\/)(tests?|__tests__|specs?)\//u.test(lower) ||
		/\.(test|spec)\.[a-z0-9]+$/u.test(lower) ||
		lower.endsWith("_test.go") ||
		/(^|\/)test_[^/]+\.py$/u.test(lower)
	) {
		return { major: false, reason: "tests" };
	}
	if (
		/\.(md|mdx|rst|adoc|txt)$/u.test(lower) ||
		/(^|\/)docs?\//u.test(lower) ||
		/^(license|changelog)/u.test(name.toLowerCase())
	) {
		return { major: false, reason: "docs" };
	}
	if (/\.(json|jsonc|ya?ml|toml|ini|cfg|conf)$/u.test(lower)) {
		return { major: true, reason: "configuration" };
	}
	return { major: true, reason: "source, so behaviour may change" };
}
