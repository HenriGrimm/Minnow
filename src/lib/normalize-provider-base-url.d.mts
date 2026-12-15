export declare function normalizeProviderBaseUrl(
  raw: string,
  requestPaths?: ReadonlyArray<string | null | undefined>,
): string;
export declare function requestPathsStartWithV1(
  requestPaths: ReadonlyArray<string | null | undefined>,
): boolean;
export declare function stripRedundantV1BaseUrl(
  baseUrl: string,
  requestPaths: ReadonlyArray<string | null | undefined>,
): string;
export declare function hasDoubledV1Segment(url: string): boolean;
