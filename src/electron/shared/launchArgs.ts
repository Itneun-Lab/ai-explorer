export interface LaunchArgs {
  cwd: string | null;
  tool: string | null;
  /** Raw argv for logging (optional). */
  raw?: readonly string[];
}
