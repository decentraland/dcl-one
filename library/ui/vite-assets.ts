import { resolve, sep } from 'node:path'

type OutputFile =
  | { type: 'chunk'; fileName: string; code: string }
  | {
      type: 'asset'
      fileName: string
      source: string | Uint8Array
      originalFileNames: readonly string[]
    }

/**
 * Vite emits assets while loading the shared entry, before it removes unused components.
 * Keep the media referenced by emitted chunks, stylesheets or pages.
 */
export function dropUnusedSharedAssets(source: string, keep: readonly string[] = []) {
  const shared = resolve(source) + sep
  const kept = keep.map((directory) => resolve(source, directory) + sep)
  let root = process.cwd()
  return {
    name: 'one-ui:drop-unused-shared-assets',
    apply: 'build' as const,
    enforce: 'post' as const,
    configResolved(config: { root: string }) {
      root = config.root
    },
    generateBundle(_options: unknown, bundle: Record<string, OutputFile>) {
      const outputs = Object.values(bundle)
      const text = (output: (typeof outputs)[number]): string =>
        output.type === 'chunk'
          ? output.code
          : typeof output.source === 'string'
            ? output.source
            : /\.(?:css|html|js|json|svg|webmanifest)$/.test(output.fileName)
              ? Buffer.from(output.source).toString()
              : ''
      const texts = outputs.map((output) => ({ name: output.fileName, text: text(output) }))
      for (const output of outputs) {
        // Stylesheets and scripts are the build's own output, not media a module imported.
        if (output.type !== 'asset' || /\.(?:css|js|html|json|map)$/.test(output.fileName)) continue
        const fromShared = output.originalFileNames.some((original) => {
          const file = resolve(root, original)
          return file.startsWith(shared) && !kept.some((directory) => file.startsWith(directory))
        })
        if (!fromShared) continue
        const base = output.fileName.slice(output.fileName.lastIndexOf('/') + 1)
        if (!texts.some((other) => other.name !== output.fileName && other.text.includes(base)))
          delete bundle[output.fileName]
      }
    }
  }
}
