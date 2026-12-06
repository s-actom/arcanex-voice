// `import.meta.glob` exists in Turbopack for the panel and Vite for tests. TypeScript knows neither.
interface ImportMeta {
  glob<T>(patterns: string | string[]): Record<string, () => Promise<T>>;
}
