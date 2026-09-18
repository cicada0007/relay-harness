// Fails when a console.log is left in the source.
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const source = join(__dirname, "..", "src");
const offenders = readdirSync(source).filter((name) => readFileSync(join(source, name), "utf8").includes("console.log"));
if (offenders.length > 0) {
  process.stderr.write(`console.log left in ${offenders.join(", ")}\n`);
  process.exit(1);
}
