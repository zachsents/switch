// Jot's web renderer as entry.ts takes it, out of the checkout build.ts is given.
declare module "jot/src/render/web" {
  export class WebRenderer {
    constructor(
      on: HTMLElement,
      hooks: {
        readonly emit: (event: unknown) => unknown
        readonly escapeError: (error: {
          readonly block: string
          readonly line?: number
          readonly nodeLine?: number
          readonly message: string
        }) => void
        readonly approve: () => Promise<boolean>
        readonly openUrl: (url: string) => void
      },
    )
    render(ir: unknown): void
  }
}
declare module "jot/src/render/web/components/dom" {
  export const h: (tag: string, name: string) => HTMLElement
}
declare module "jot/src/render/web/core/registry" {
  export const registerComponent: (
    type: string,
    part: {
      readonly build: (given: {
        readonly n: { readonly props: Readonly<Record<string, unknown>> }
      }) => { readonly el: HTMLElement }
    },
  ) => void
}
declare module "jot/src/render/web/escapes/workers/wasm.worker.ts" {}
