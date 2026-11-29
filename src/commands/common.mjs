export class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function optionValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export function printJson(value, pretty = false) {
  process.stdout.write(
    `${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`
  );
}
