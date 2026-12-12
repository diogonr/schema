export type Target = "draft-07" | "draft-2019-09" | "draft-2020-12" | (string & {});
export type JSONSchema = Record<string, unknown>;
export type Issue = { readonly message: string; readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] };
export type Result<T> = { readonly value: T; readonly issues?: undefined } | { readonly issues: readonly Issue[] };
export interface ConverterOptions {
  readonly target: Target;
  readonly libraryOptions?: Record<string, unknown>;
}
export interface StandardJSONSchema {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema: {
      readonly input: (options: ConverterOptions) => JSONSchema;
      readonly output: (options: ConverterOptions) => JSONSchema;
    };
    readonly types?: { readonly input: unknown; readonly output: unknown };
  };
}
export interface StandardSchema extends StandardJSONSchema {
  readonly "~standard": StandardJSONSchema["~standard"] & {
    readonly validate: (value: unknown, options?: { readonly libraryOptions?: Record<string, unknown> }) => Result<unknown>;
  };
}
export type Selection = {
  editor?: "vscode" | "zed" | "chromium" | "brave" | "ghostty" | "topgrade" | "containers" | "goland" | "idea"
    | "systemd" | "quadlet" | "sysctl" | "openssh" | "tmux" | "git" | "readline" | "sanoid" | "kde" | "mimir" | "apple"
    | "macos" | "kitty" | "rabbitmq" | "neovim" | "firefox"
    | "nats" | "postgres" | "temporal" | "valkey" | "freedesktop"
    | "jetstream" | "litellm" | "clickhouse" | "grafana";
  /** Schema name within the app, such as "user", "keymap" or "policies". */
  scope?: string;
  /** "latest", or the version of an APP/VERSION tag. */
  version?: string;
  lean?: boolean;
};
export interface Validator {
  (value: unknown): boolean;
  errors?: readonly { instancePath?: string; keyword?: string; message?: string; params?: Record<string, unknown> }[] | null;
}
export interface Options {
  baseURL?: string | URL;
  read?: (url: URL) => JSONSchema | Promise<JSONSchema>;
  fold?: boolean;
  compile?: (schema: JSONSchema, target: Target) => Validator | Promise<Validator>;
}
export function editorSchemaURL(selection?: Selection, baseURL?: string | URL): URL;
export function bundleEditorSchema(url: string | URL, options?: Pick<Options, "read">): Promise<JSONSchema>;
export function foldAlternatives(schema: JSONSchema): JSONSchema;
export function fromJSONSchema(schema: JSONSchema, options?: Pick<Options, "fold">): StandardJSONSchema;
export function withValidation(schema: JSONSchema, options?: Pick<Options, "compile" | "fold">): Promise<StandardSchema>;
export function loadStandardJSONSchema(selection?: Selection, options?: Options): Promise<StandardJSONSchema>;
export function loadStandardSchema(selection?: Selection, options?: Options): Promise<StandardSchema>;
