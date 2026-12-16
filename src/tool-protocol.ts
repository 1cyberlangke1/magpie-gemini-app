/** Caller-owned PROMPT tool protocol, not native function calling.
 * A call requests caller execution; it is never evidence of execution.
 * Tool-call blocks outside quoted/ordinary code request execution, including examples.
 * Inline code references are text; legacy prose-prefixed opening blocks are supported.
 */
export { plainObject, ProtocolError, protocolError, errorParam, errorCode, TOOL_JSON_REASONS } from './tool-protocol-errors.ts';
export type { JsonValue } from './prompt-tool-schema.ts';
export { parseBoundedJson } from './tool-protocol-json.ts';
export { compileToolPolicy, isCompiledToolPolicy, getCompiledSerializedTools, validateToolCall, validateToolCompletion, buildToolInstruction } from './tool-protocol-policy.ts';
export type { ToolRegistry, ToolChoice, ToolPolicy } from './tool-protocol-policy.ts';
export { formatCallerToolResult, flattenMessages } from './tool-protocol-messages.ts';
export type { FlattenMessage } from './tool-protocol-messages.ts';
export { matchGroundingSpanMarker, createToolCallSplitter, stripGroundingSpanMarkers } from './tool-protocol-splitter.ts';
export type { SpanMarkerMatch, SplitterToolCall, SplitterEvent, ToolCallSplitter, CreateToolCallSplitterOptions } from './tool-protocol-splitter.ts';
