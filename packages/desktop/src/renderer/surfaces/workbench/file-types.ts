/** 受控工作区只读文件读取返回结构（对应 `018` §6.1 `workspace.readFile`，512 KiB 上限）。 */
export interface WorkspaceFileReadResult {
  readonly path: string;
  readonly content: string;
  readonly byteLength: number;
  readonly truncated?: boolean;
  readonly binary?: boolean;
  readonly language?: string;
}

/** 文件检索可返回纯路径列表或附带服务端 5,000 条截断标记的结构。 */
export type WorkspaceFileSearchResult =
  | readonly string[]
  | { readonly files: readonly string[]; readonly truncated?: boolean };

/** 工作区文件检索回调：返回 `undefined` 表示回退到本地已缓存列表过滤。 */
export type WorkspaceFileSearchHandler = (
  query: string,
) => Promise<WorkspaceFileSearchResult | undefined> | WorkspaceFileSearchResult | undefined;
