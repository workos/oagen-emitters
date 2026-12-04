# Cross-Language SDK Runtime Contract

Use this file as the default quality bar for every emitter and generated SDK, regardless of language.

The goal is to prevent a generated SDK from being "surface-complete but behavior-incomplete".

## 1. Client State and Configuration

- The main client must be instance-scoped. Credentials, base URL, retry configuration, and service wiring must live on the client instance.
- Do not use mutable global, static, or module-level auth/config state unless it is an explicit backward-compatibility shim.
- If compatibility shims exist, they must not become the source of truth for new generated methods.
- Operations that need `client_id`, `client_secret`, API key, or similar client config must read them from the client instance or validated request context.
- Per-request options must be supported consistently across the runtime and generated methods. At minimum, support:
  - extra headers
  - timeout override
  - retry override
  - base URL override
  - idempotency key override

## 2. HTTP Runtime Behavior

- Each language should have a hand-maintained base runtime file or module marked with `@oagen-ignore-file` or the language-equivalent ignore marker.
- The runtime must implement:
  - request execution
  - retry policy
  - error translation
  - pagination helpers
  - connection cleanup / async context support where applicable
- Retry policy must:
  - use exponential backoff with jitter
  - retry retryable transport failures and 429/5xx responses
  - honor `Retry-After` when present
- If retries are enabled for `POST` requests and no explicit idempotency key is provided, the runtime should generate one automatically unless the language/runtime has a documented reason not to.

## 3. Error Mapping

- The runtime must translate transport and API failures into SDK-native error classes, not leak raw HTTP-library exceptions as the primary public contract.
- Error classes should preserve, where possible:
  - status code
  - request ID
  - message
  - API error code
  - parameter name
  - raw response body / parsed response
- Generated docs and tests must match the actual error mapping implemented by the runtime.

## 4. Pagination

- List endpoints must return a typed page or collection wrapper, not a raw map or array.
- The wrapper must carry pagination metadata and a fetch-next-page callback or equivalent continuation mechanism.
- Auto-pagination must actually fetch subsequent pages, not merely expose cursor metadata.
- If the language or baseline SDK supports reverse pagination, preserve it.

## 5. Models and Serialization

- Generated models must be strongly typed and deserialize nested models recursively.
- Missing required fields should fail loudly unless the spec or baseline contract explicitly requires a fallback.
- Unknown enum values should be preserved when that is the existing SDK contract or the language ecosystem norm.
- Request serialization must preserve typed values and avoid silently dropping structured fields.

## 6. Generated Test Minimums

The generated SDK test suite must include more than existence checks.

For every language, require:

- Per-service success tests that assert:
  - response type
  - at least one meaningful field value
  - request method
  - request path
  - request body or query encoding when relevant
- Error-path tests for:
  - 401
  - 404
  - 429
  - 500
  - 400 and 422 for write operations where applicable
- Pagination tests for:
  - empty page
  - multi-page auto-pagination
- Model round-trip or serialization tests
- Query encoding tests for optional parameters, enums, arrays, and special characters where relevant

Anti-patterns:

- Do not rely on tests that only assert object existence.
- Do not treat "returns the right class" as sufficient pagination coverage.
- Do not claim per-request options support unless there is a test proving the runtime honors it.

## 7. Public-Client Generation

`oagen generate --public-client` writes the surface a client without an API key may call: the operations the spec marks `x-public-client: true`, with the request fields named in `publicClientOmitFields` (`client_secret`) removed from the bodies and from every `inferFromClient`. The engine narrows the spec and the resolved operations before the emitter runs, and sets `EmitterContext.publicClient`.

For that to hold, every emitter must:

- Read credentials only through `inferFromClient`. No generated method may reach the API key or write `client_secret` by any other path; with `client_id` alone inferred, the method sends `client_id` alone.
- Emit only the operations, wrappers and models it is handed. The narrowed `resolvedOperations` and the pruned model list are the surface; nothing on disk, and no hard-coded operation, may be wired in beside them.
- Keep credential assertions in generated tests to what the hand-maintained runtime sets. A test that asserts the API key value must still pass when the runtime holds an empty key.

The hand-maintained runtime stays the consumer's: a public SDK still needs a configuration without a key and a transport that sends no `Authorization` header when there is none.

## 8. Review Expectations

When reviewing a generated SDK, explicitly verify:

- client state is instance-scoped
- runtime options are actually honored, not just typed
- typed errors are actually thrown
- auto-pagination is wired and tested
- generated tests exercise behavior, not just shape

If any of these fail, treat it as an emitter/runtime defect even if lint, typecheck, and the current test suite pass.
