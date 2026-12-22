export type ObservationType =
  | 'span'
  | 'tool'
  | 'agent'
  | 'generation'
  | 'event'
  | 'chain'
  | 'retriever'
  | 'evaluator'
  | 'embedding'
  | 'guardrail';

export type ObservationLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  [key: string]: number | undefined;
}

export interface Cost {
  total?: number;
  [key: string]: number | undefined;
}

export type Metadata = Record<string, unknown>;

/** One thing said about the situation a guard check is made in. */
export type GuardContextValue = string | number | boolean | (string | number | boolean)[];

/**
 * What the caller knows about the situation a guard check is made in, by name. A rule's
 * condition reads it as `context.<name>`: `context.conversation==channel`. At most 20
 * names of 1 to 64 letters, digits, `_`, `-` or `.`, starting with a letter; at most 20
 * values under a name; a string of at most 256 characters. Anything else is left out
 * with a warning.
 */
export type GuardContext = Record<string, GuardContextValue>;
