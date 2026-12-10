// The `figma` module of the Code Connect template files (`*.figma.ts`). @figma/code-connect is not a dependency:
// this file declares the members figma/src/contract/mapping-file.ts reads (the selected instance and the `tsx`,
// `code` and `html` tags), with the signatures of @figma/code-connect 2.0.2. A mapping that needs another member
// declares it here, and the reader must read it.
declare module 'figma' {
  interface TemplateStringResult {
    sections: unknown[]
    language: string
    type: 'SECTIONS'
  }

  type TemplateLiteral = (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => TemplateStringResult

  interface TextHandle {
    readonly type: 'TEXT'
    readonly textContent: string
  }
  interface ErrorHandle {
    readonly type: 'ERROR'
  }
  interface InstanceHandle {
    readonly type: 'INSTANCE'
    getString(propName: string): string
    getBoolean<O extends Record<string, unknown>>(propName: string, options: O): O[keyof O]
    getEnum<O extends Record<string, unknown>>(propName: string, options: O): O[keyof O] | undefined
    findText(layerName: string): TextHandle | ErrorHandle
  }
  interface Figma {
    /** The currently selected component instance. */
    readonly selectedInstance: InstanceHandle
    /** Template literal tag for custom or plain-text code. */
    code: TemplateLiteral
    /** Template literal tag for JSX/TSX code. */
    tsx: TemplateLiteral
    /** Template literal tag for HTML code. */
    html: TemplateLiteral
  }

  const figma: Figma
  export = figma
}
