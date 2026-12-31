/**
 * The type gate for a project with type-level tests: compiles it with the
 * native `tsc` and holds every `*.types.ts` file to its `// rejects:`
 * markers. The first code line after a marker must fail to compile, and no
 * other line of the project may.
 *
 *   node test/typecheck.ts tsconfig.json
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";

const project = process.argv[2] ?? "tsconfig.json";
const TSC = path.join(process.cwd(), "node_modules", ".bin", "tsc");

const tsc = (...args: ReadonlyArray<string>) =>
  spawnSync(TSC, ["-p", project, "--pretty", "false", ...args], { encoding: "utf8" });

interface Diagnostic {
  readonly at: string;
  readonly text: string;
}

const location = (file: string, line: number) => `${path.resolve(file)}:${line}`;

const ERROR = /^(.+?)\((\d+),\d+\): error (TS\d+: .*)$/;

// Each error with the lines that continue its message.
const diagnostics = (output: string): ReadonlyArray<Diagnostic> =>
  Array.reduce(output.split("\n"), Array.empty<Diagnostic>(), (found, line) =>
    Option.match(Option.fromNullOr(ERROR.exec(line)), {
      onSome: ([, file = "", at = "0", text = ""]) =>
        Array.append(found, { at: location(file, Number(at)), text: `${file}(${at}): ${text}` }),
      onNone: () =>
        Option.match(Array.last(found), {
          onSome: (last) =>
            line.startsWith(" ")
              ? Array.append(Array.dropRight(found, 1), { ...last, text: `${last.text}\n${line}` })
              : found,
          onNone: () => found,
        }),
    }),
  );

const MARKER = /^\s*\/\/ rejects\b/;
const isCode = (line: string) => line.trim() !== "" && !line.trim().startsWith("//");

// The line each marker of `file` names: the first code line after it.
const targets = (file: string): ReadonlyArray<string> => {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  return Array.getSomes(
    Array.map(lines, (line, index) =>
      MARKER.test(line)
        ? Option.map(Array.findFirstIndex(Array.drop(lines, index + 1), isCode), (offset) =>
            location(file, index + offset + 2),
          )
        : Option.none(),
    ),
  );
};

const listed = tsc("--listFilesOnly");
const files = Array.filter(
  listed.stdout.split("\n"),
  (file) => file.endsWith(".types.ts") && !file.includes("node_modules"),
);
const expected = HashSet.fromIterable(Array.flatMap(files, targets));

const run = tsc("--noEmit");
const errors = diagnostics(`${run.stdout}${run.stderr}`);
const failed = HashSet.fromIterable(Array.map(errors, (error) => error.at));

const unexpected = Array.filter(errors, (error) => !HashSet.has(expected, error.at));
const accepted = Array.filter(Array.fromIterable(expected), (at) => !HashSet.has(failed, at));

const report = (line: string) => process.stderr.write(`${line}\n`);

Array.forEach(unexpected, (error) => report(error.text));
Array.forEach(accepted, (at) => report(`${at}: a \`// rejects\` line compiled`));

if (run.status !== 0 && Array.isReadonlyArrayEmpty(errors)) {
  report(`${run.stdout}${run.stderr}`);
  process.exitCode = 1;
} else if (Array.isReadonlyArrayNonEmpty(unexpected) || Array.isReadonlyArrayNonEmpty(accepted)) {
  process.exitCode = 1;
} else {
  process.stdout.write(
    `${project}: ${HashSet.size(expected)} rejections across ${files.length} type-level tests\n`,
  );
}
