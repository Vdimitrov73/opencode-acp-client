/**
 * Minimal ambient types for marked-terminal v7, which ships JavaScript only.
 *
 * Only the surface this renderer uses is declared: the renderer instance and
 * the `code` hook that we override to route fenced blocks through emphasize
 * instead of marked-terminal's bundled cli-highlight.
 */
declare module "marked-terminal" {
  export interface TerminalRendererOptions {
    readonly reflowText?: boolean;
    readonly width?: number;
    readonly tab?: number | string;
    readonly emoji?: boolean;
    readonly unescape?: boolean;
    readonly showSectionPrefix?: boolean;
    readonly tableOptions?: Record<string, unknown>;
  }

  export default class TerminalRenderer {
    constructor(
      options?: TerminalRendererOptions,
      highlightOptions?: Record<string, unknown>,
    );

    code(
      codeOrToken: string | { readonly text: string; readonly lang?: string },
      lang?: string,
    ): string;
  }
}
