# Go SDK Architecture

Scenario B (fresh) -- no backwards-compatibility constraints.
Reference: stripe/stripe-go for idiomatic Go patterns.

## Architecture Overview

Single flat `workos` package. All types, services, and the client live in one package,
accessed as `workos.Organization`, `workos.NewClient(...)`, etc.

- **Client**: Instance-scoped via `NewClient(apiKey, ...Option)`
- **Services**: Unexported structs with exported methods, accessed as fields on Client
- **Models**: Exported structs with `json:"snake_case"` tags
- **Enums**: Typed `string` constants (no iota)
- **Params**: `*Params` structs with embedded `RequestOptions` for per-request overrides
- **Errors**: SDK-native error types implementing `error` interface
- **Pagination**: Iterator with `Next()` / `Current()` / `Err()`

## Naming Conventions

| IR Name                    | Go Name               | Context                                  |
| -------------------------- | --------------------- | ---------------------------------------- |
| `Organization` (model)     | `Organization`        | Struct type                              |
| `organization` (file)      | `organization.go`     | File name                                |
| `listUsers` (method)       | `ListUsers`           | Exported method                          |
| `user_id` (field)          | `UserID`              | Struct field (PascalCase, acronym-aware) |
| `Status` (enum)            | `Status`              | Type declaration                         |
| `active` (enum value)      | `StatusActive`        | Const: `{TypeName}{PascalValue}`         |
| `Organizations` (service)  | `organizationService` | Unexported struct                        |
| `organizations` (accessor) | `Organizations()`     | Client method returning service          |

### Acronym handling

Go convention preserves full-caps for common acronyms: `ID`, `URL`, `SSO`, `API`, `HTTP`,
`JWT`, `MFA`, `CORS`, `SAML`, `SCIM`, `RBAC`, `OAuth`, `OIDC`, `UUID`, `JSON`, `HTML`.

The acronyms have two sources:

- The acronyms of the WorkOS API (`SSO`, `JWT`, `SAML`, `SCIM`, `MFA`, `CORS`, `RBAC`,
  `OIDC`, `PKCE`, `IP`, `OAuth`) come from `casingFor('go')` in `src/shared/naming-utils.ts`.
  All SDKs use this list of acronyms. Each language has its own acronym style in
  `ACRONYM_STYLE`, and Go has the `capitals` style.
- The initialisms of the Go language (`ID`, `URL`, `URI`, `API`, `HTTP`, `UUID`, `JSON`,
  `HTML`, `JWKS`, `TOTP`) come from `GO_INITIALISMS` in `src/go/naming.ts`.
  Only Go uses this source.

## Type Mapping

| IR TypeRef                   | Go Type                           |
| ---------------------------- | --------------------------------- |
| `primitive:string`           | `string`                          |
| `primitive:string:date`      | `string`                          |
| `primitive:string:date-time` | `string`                          |
| `primitive:string:uuid`      | `string`                          |
| `primitive:string:binary`    | `[]byte`                          |
| `primitive:integer`          | `int`                             |
| `primitive:number`           | `float64`                         |
| `primitive:boolean`          | `bool`                            |
| `primitive:unknown`          | `interface{}`                     |
| `array`                      | `[]T`                             |
| `model`                      | `*ModelName` (pointer for nested) |
| `enum`                       | `EnumType`                        |
| `nullable`                   | `*T` (pointer)                    |
| `union` (discriminated)      | `*NameUnion` (see below)          |
| `union` (untagged)           | `interface{}`                     |
| `map`                        | `map[string]T`                    |
| `literal:string`             | `string`                          |
| `literal:null`               | `interface{}`                     |

## Model Pattern

```go
// Organization represents an organization.
type Organization struct {
    ID          string            `json:"id"`
    Name        string            `json:"name"`
    Domains     []string          `json:"domains"`
    Metadata    map[string]string `json:"metadata,omitzero"`
    CreatedAt   string            `json:"created_at"`
    UpdatedAt   string            `json:"updated_at"`
}
```

- Required fields: value types (no pointer)
- Optional fields: pointer types with `omitempty`
- Optional slices and maps: no pointer, with `omitzero` (see below)
- Nested models: always pointers
- JSON tags: snake_case matching the API wire format

### Optional slices and maps

An optional slice or map has three states, and the API can give each one a
different meaning. For `allowed_auth_methods`, an absent field takes the
defaults and an empty list allows no method.

| Go value                 | JSON               |
| ------------------------ | ------------------ |
| `nil` (field not set)    | key left out       |
| `[]T{}` or `map[K]V{}`   | `[]` or `{}`       |
| a slice or map of values | the encoded values |

`omitempty` cannot express this: it drops the empty value together with the nil
value. The emitter writes `omitzero` on every optional slice or map
(`optionalJsonTag` in `src/go/strings.ts`). `omitzero` drops only the zero
value, and the zero value of a slice or a map is nil. Every other optional
field is a pointer, where the two options agree, and keeps `omitempty`.

`encoding/json` reads `omitzero` from Go 1.24. An older release ignores the
option and encodes a nil slice as `null`, so the `go.mod` of the SDK must say
`go 1.24` or later. The emitter reads the `go` directive of the `go.mod` in
the output directory and refuses to generate below that version
(`assertGoVersionReadsOmitzero` in `src/go/go-version.ts`).

A required slice or map has no option, as before. The caller can already send
an empty one as `[]` or `{}`; a nil one encodes as `null`.

Query parameters keep `url:"name,omitempty"`. `go-querystring` skips an empty
slice with or without the option, and a query string of repeated keys cannot
express an empty list.

### Catch-all map

A component can give its `additionalProperties` keyword a schema. oagen then
gives the model a catch-all map as its last field. The map names no wire key:
its entries are the keys of the object that no named field claims.

The struct keeps the field (`AdditionalProperties map[string]T`) with the tag
`json:"-"`, and gets two methods in `models.go` (`renderCatchAllMethods` in
`src/go/models.ts`):

- `UnmarshalJSON` puts each key that no named field claims into the map, and
  decodes each value to the type of the map values.
- `MarshalJSON` writes the named fields and the entries at the top level.

The named fields go through the default encoding of a local type with the
same fields and no methods (`type named T`), so a method never calls itself.

- An entry never takes the wire key of a named field. That holds when the
  field is set and when `omitempty` or `omitzero` leaves it out: the list of
  named keys does not depend on the values.
- A named field claims its own key and no other. `encoding/json` matches the
  key of a struct field without regard to case, so `UnmarshalJSON` first moves
  the keys of the named fields into an object of their own. A key that
  differs from a named key by case is an entry.
- A property that the document itself names `additionalProperties`, with no
  keyword, is a normal field with that wire key.
- A scoped run keeps the methods of a struct that it does not write again:
  `parseFlatGoBlocks` reads the methods after a struct as part of its block.

## Discriminated Union Pattern

Go has no sum types, so a discriminated `oneOf` on a model field becomes a
sealed wrapper in `unions.go`: the discriminator plus one nil-able pointer per
variant. Each arm decodes into its own struct, so a payload never lands in the
wrong variant and no variant loses a field the others don't have.

```go
// APIKeyOwnerUnion is a discriminated union: exactly one variant pointer is set,
// and Type says which. Use the As* accessors to read a variant safely.
type APIKeyOwnerUnion struct {
    Type         APIKeyOwnerUnionType `json:"type"`
    Organization *APIKeyOwner         `json:"-"`
    User         *UserAPIKeyOwner     `json:"-"`

    raw json.RawMessage
}

type APIKeyOwnerUnionType string

const (
    APIKeyOwnerUnionTypeOrganization APIKeyOwnerUnionType = "organization"
    APIKeyOwnerUnionTypeUser         APIKeyOwnerUnionType = "user"
)

if user, ok := key.Owner.AsUser(); ok {
    fmt.Println(user.OrganizationID)
}
```

- Named `{FirstVariant}Union`; the discriminator type is `{Wrapper}{Field}`. The
  wrapper of a lossy discriminated base (see below) is named `{Base}Union`
- `As*` accessors have pointer receivers and return `nil, false` on a nil union, so
  `key.Owner.AsUser()` is safe when the API omits `owner`
- `UnmarshalJSON` switches on the discriminator. `MarshalJSON` encodes the variant
  that is set, and reads the discriminator only when more than one is set, so
  `APIKeyOwnerUnion{User: &owner}` encodes the user
- Unexported `raw` holds the payload of an unrecognized discriminator value only, so
  a variant this SDK version predates round-trips instead of being dropped
- Single-variant unions get a wrapper too, so adding a variant later is additive
- A union the spec states more than once (the owner of an API key, and the owner in
  each API key event) is one Go type: the first is the struct, and each repeat is
  `type APIKeyCreatedDataOwnerUnion = APIKeyOwnerUnion`
- `unions_test.go` has one test per wrapper: each discriminator value decodes into
  its own variant, an unrecognized value keeps its payload, and a nil union is safe
- **Scoped runs.** A `--services` run rewrites only the models the selection
  reaches. A union takes its wrapper in the first run that rewrites every model
  with a field of that union; until then it stays merged into its first variant, so
  a model the run does not rewrite never loses the fields of the later variants. A
  wrapper that is on disk stays, with its prior text when no selected service
  reaches it
- **Model fields, and each reference to a lossy discriminated base.** Per-operation
  error unions are discriminated as well, but the parser names every leading variant
  after the status code (dozens of unrelated unions all want `Error400`), so those
  keep collapsing to their first variant. A union response that the IR has keeps the
  type of its first variant

### Lossy discriminated bases

A schema can be `allOf [base, { discriminator, oneOf }]`
(`RadarDetectionEvidence`). Its IR model has the fields of the base only, so a
struct of that model drops each field that only a variant has. The emitter
changes each reference to such a schema into the discriminated union of its
variants (`src/shared/discriminated-base.ts`), and that union gets a wrapper.

- The wrapper has the name of the base: `RadarDetectionEvidenceUnion`
- A field, a list item and a map value of a model have the type of the wrapper
- An operation that returns the base returns the wrapper: `(*{Base}Union, error)`
  for one value, `([]{Base}Union, error)` for an array, and `*Iterator[{Base}Union]`
  for a page
- An operation whose response is a map returns only `error`, as for each other map
  response. Thus a response that is a map of a base is not decoded
- `models.go` declares no struct for a base that no type names after this change. A
  base that a request body, a parameter or an error still names keeps its struct
- A base keeps its struct as the type of each reference, with a warning, when the
  emitter cannot give its wrapper a name that is free

## Enum Pattern

```go
// OrganizationStatus represents the status of an organization.
type OrganizationStatus string

const (
    OrganizationStatusActive   OrganizationStatus = "active"
    OrganizationStatusInactive OrganizationStatus = "inactive"
)
```

## Resource/Service Pattern

```go
type organizationService struct {
    client *Client
}

// ListOrganizations lists all organizations.
func (s *organizationService) ListOrganizations(
    ctx context.Context,
    params *ListOrganizationsParams,
    opts ...RequestOption,
) *Iterator[Organization] {
    // ...
}

// GetOrganization retrieves an organization by ID.
func (s *organizationService) GetOrganization(
    ctx context.Context,
    id string,
    opts ...RequestOption,
) (*Organization, error) {
    // ...
}

// CreateOrganization creates a new organization.
func (s *organizationService) CreateOrganization(
    ctx context.Context,
    params *CreateOrganizationParams,
    opts ...RequestOption,
) (*Organization, error) {
    // ...
}

// DeleteOrganization deletes an organization by ID.
func (s *organizationService) DeleteOrganization(
    ctx context.Context,
    id string,
    opts ...RequestOption,
) error {
    // ...
}
```

### Parameter Structs

```go
type CreateOrganizationParams struct {
    Name     string            `json:"name"`
    Domains  []string          `json:"domains,omitzero"`
    Metadata map[string]string `json:"metadata,omitzero"`
}

type ListOrganizationsParams struct {
    After  *string `url:"after,omitempty"`
    Before *string `url:"before,omitempty"`
    Limit  *int    `url:"limit,omitempty"`
}
```

### Path parameters

Path parameters (IDs etc.) are positional function arguments, not part of params structs.

## Client Pattern

```go
// Client is the WorkOS API client.
type Client struct {
    apiKey     string
    baseURL    string
    httpClient *http.Client
    maxRetries int
    // Service accessors
    organizations *organizationService
    users         *userService
    // ...
}

// NewClient creates a new WorkOS client.
func NewClient(apiKey string, opts ...ClientOption) *Client {
    c := &Client{
        apiKey:     apiKey,
        baseURL:    "https://api.workos.com",
        httpClient: &http.Client{Timeout: 60 * time.Second},
        maxRetries: 3,
    }
    for _, opt := range opts {
        opt(c)
    }
    c.organizations = &organizationService{client: c}
    c.users = &userService{client: c}
    return c
}

// Organizations returns the organizations service.
func (c *Client) Organizations() *organizationService {
    return c.organizations
}
```

### Functional Options

```go
type ClientOption func(*Client)

func WithBaseURL(url string) ClientOption {
    return func(c *Client) { c.baseURL = url }
}

func WithHTTPClient(client *http.Client) ClientOption {
    return func(c *Client) { c.httpClient = client }
}

func WithMaxRetries(n int) ClientOption {
    return func(c *Client) { c.maxRetries = n }
}
```

### Per-Request Options

```go
type RequestOption func(*requestConfig)

type requestConfig struct {
    extraHeaders   http.Header
    timeout        time.Duration
    maxRetries     *int
    baseURL        string
    idempotencyKey string
}

func WithExtraHeaders(h http.Header) RequestOption {
    return func(r *requestConfig) { r.extraHeaders = h }
}

func WithTimeout(d time.Duration) RequestOption {
    return func(r *requestConfig) { r.timeout = d }
}

func WithIdempotencyKey(key string) RequestOption {
    return func(r *requestConfig) { r.idempotencyKey = key }
}
```

## Pagination Pattern

```go
// Iterator provides auto-pagination over list endpoints.
type Iterator[T any] struct {
    cur     *T
    items   []T
    err     error
    params  listParams
    fetcher func(context.Context, listParams) (*listResponse[T], error)
    ctx     context.Context
    done    bool
}

// Next advances the iterator. Returns false when done or on error.
func (it *Iterator[T]) Next() bool { ... }

// Current returns the current item.
func (it *Iterator[T]) Current() *T { return it.cur }

// Err returns any error from the last page fetch.
func (it *Iterator[T]) Err() error { return it.err }
```

## Error Handling

```go
type APIError struct {
    StatusCode int    `json:"-"`
    RequestID  string `json:"-"`
    Code       string `json:"code"`
    Message    string `json:"message"`
}

func (e *APIError) Error() string {
    return fmt.Sprintf("workos: %d %s: %s", e.StatusCode, e.Code, e.Message)
}

// Sentinel types for errors.Is() / type assertions
type AuthenticationError struct{ *APIError }
type NotFoundError struct{ *APIError }
type RateLimitExceededError struct{ *APIError }
type UnprocessableEntityError struct{ *APIError }
type ServerError struct{ *APIError }
```

## Retry Logic

- Exponential backoff with jitter: `min(base * 2^attempt + jitter, maxDelay)`
- Retryable statuses: 429, 500, 502, 503, 504
- Respect `Retry-After` header
- Auto-generate UUID idempotency key for POST requests, reused across retries
- Default max retries: 3

## Test Pattern

```go
func TestOrganizations_GetOrganization(t *testing.T) {
    server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        require.Equal(t, http.MethodGet, r.Method)
        require.Equal(t, "/organizations/org_123", r.URL.Path)
        w.Header().Set("Content-Type", "application/json")
        w.WriteHeader(http.StatusOK)
        fixture, _ := os.ReadFile("testdata/organization.json")
        w.Write(fixture)
    }))
    defer server.Close()

    client := workos.NewClient("sk_test", workos.WithBaseURL(server.URL))
    org, err := client.Organizations().GetOrganization(context.Background(), "org_123")
    require.NoError(t, err)
    require.Equal(t, "org_123", org.ID)
}
```

## Structural Guidelines

| Category           | Choice                                            |
| ------------------ | ------------------------------------------------- |
| Testing Framework  | `testing` + `github.com/stretchr/testify/require` |
| HTTP Mocking       | `net/http/httptest`                               |
| Documentation      | GoDoc comments                                    |
| Type Signatures    | Native Go types (inline)                          |
| Linting/Formatting | `gofmt` / `go vet`                                |
| HTTP Client        | `net/http` (stdlib)                               |
| JSON Parsing       | `encoding/json` (stdlib)                          |
| Package Manager    | Go modules (`go.mod`)                             |
| Build Tool         | `go build` / `go test`                            |

## Directory Structure (generated SDK)

```
workos-go/
+-- go.mod
+-- go.sum
+-- workos.go              // Package doc, NewClient, ClientOption, RequestOption
+-- client.go              // Client struct, HTTP request execution, retry logic
+-- errors.go              // Error types
+-- pagination.go          // Iterator[T]
+-- unions.go              // Sealed wrappers for discriminated unions
+-- unions_test.go         // One test per wrapper
+-- {service}.go           // Models, enums, params, service client for each service
+-- {service}_test.go      // Tests for each service
+-- testdata/
|   +-- {model}.json       // JSON fixtures
```
