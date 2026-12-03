/**
 * Minimal ambient declarations for the Node built-ins used by the
 * report-generating test only. The application itself stays DOM-only; this
 * file lives under tests/ and is not part of the production bundle.
 */
declare module 'node:fs' {
  export function writeFileSync(path: string, data: string, encoding: string): void;
}
declare module 'node:path' {
  export function join(...parts: string[]): string;
}
declare const process: { cwd(): string };
