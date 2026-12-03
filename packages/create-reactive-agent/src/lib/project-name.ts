/** npm's limit on a package name's length. */
const MAX_NAME_LENGTH = 214;

/** Lowercase letters, digits, `-`, `_` and `.`; starts with a letter or digit. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Check a project name before anything is written. The name becomes both the
 * directory and the `name` in the generated package.json, so it follows the
 * npm package-name rules (unscoped): lowercase, no spaces, no path
 * separators. `.` (scaffold into the current directory) is not supported: the
 * generated package would be named `.`.
 *
 * @param name - The project name the user typed.
 * @returns An error message that states the rule and gives an example, or
 *   `undefined` when the name is valid.
 */
export function validateProjectName(name: string): string | undefined {
  const valid =
    NAME_PATTERN.test(name) && name.length <= MAX_NAME_LENGTH && name !== "node_modules";
  if (valid) return undefined;
  return (
    `Invalid project name: "${name}". Use lowercase letters, digits, "-", "_" and "."; ` +
    `start with a letter or digit; no spaces or path separators ` +
    `(the name becomes the directory and the npm package name). Example: my-agent`
  );
}
