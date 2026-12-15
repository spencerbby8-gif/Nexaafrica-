// Minimal ambient declaration for `he` (v1.2.0 ships no TypeScript types and
// there is no @types/he package). Only the surface used by the ingestion
// normaliser is declared; the implementation is the real npm package.
declare module 'he' {
  export function decode(html: string): string;
  const he: { decode(html: string): string };
  export default he;
}
