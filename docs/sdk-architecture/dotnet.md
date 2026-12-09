# C# / .NET SDK Architecture

Target: .NET 8.0 | Serialization: Newtonsoft.Json | Test: xUnit + Moq

## Architecture Overview

The SDK follows a service-per-domain pattern. A static `WorkOS` entry point holds a singleton `WorkOSClient`. Each service (e.g., `OrganizationsService`) inherits from a shared `Service` base class that lazily resolves the client. All IO is async with `CancellationToken` support.

**Runtime files (hand-maintained, `@oagen-ignore-file`):**

- `WorkOS.cs` — static entry point
- `Client/WorkOSClient.cs` — HTTP execution, retry, error translation
- `Client/_interfaces/WorkOSOptions.cs` — client config
- `Client/_interfaces/WorkOSRequest.cs` — request DTO
- `Client/Utilities/RequestUtilities.cs` — JSON/query serialization
- `Services/Webhooks/WebhookService.cs` — webhook signature verification helper
- `Services/Webhooks/Entities/Webhook.cs` — webhook event envelope used by the helper
- `Services/Webhooks/Exceptions/WorkOSWebhookException.cs` — webhook verification exception
- `Services/_common/Service.cs` — base service class
- `Services/_common/_interfaces/BaseOptions.cs` — marker base for options
- `Services/_common/_interfaces/ListOptions.cs` — pagination base options
- `Services/_common/Entities/WorkOSList.cs` — pagination wrapper
- `Services/_common/Entities/ListMetadata.cs` — cursor metadata
- `Services/_common/Enums/PaginationOrder.cs` — asc/desc enum

**Generated files (emitter output):**

- `Services/{Mount}/Entities/*.cs` — model classes
- `Services/{Mount}/Enums/*.cs` — enum types
- `Services/{Mount}/{Mount}Service.cs` — service class with methods
- `Services/{Mount}/_interfaces/*Options.cs` — request option classes
- `test/WorkOSTests/Tests/*Test.cs` — generated service tests
- `test/WorkOSTests/testdata/*.json` — generated fixtures
- `test/WorkOSTests/xunit.runner.json` — generated xUnit runner config

## Naming Conventions

| IR Concept     | C# Convention                | Example                     |
| -------------- | ---------------------------- | --------------------------- |
| Model name     | PascalCase                   | `Organization`              |
| Enum name      | PascalCase                   | `ConnectionState`           |
| Field/property | PascalCase                   | `EmailVerified`             |
| Method         | PascalCase (no Async suffix) | `GetOrganization`           |
| File           | PascalCase.cs                | `Organization.cs`           |
| Service class  | `{Mount}Service`             | `OrganizationsService`      |
| Options class  | `{Action}{Entity}Options`    | `CreateOrganizationOptions` |
| Namespace      | `WorkOS`                     | —                           |

An acronym is a word (`SsoConnection`, `UsesPkce`), as the .NET capitalization
conventions ask for an acronym of three or more letters. C# has the `two-letter` style in
`ACRONYM_STYLE` (`src/shared/naming-utils.ts`). `OAuth`, `M2M` and `WorkOS` keep their
spelling.

Recognized two-letter initialisms (`IO`, `UI`, `IP`, `OS`) stay uppercase
(`IOStream`, `ReadIOStream`); a leading parameter word stays lowercase
(`ioStream`). Ordinary words and abbreviations keep their casing (`GetById`,
`IsOk`). The casing engine in `@workos/oagen` implements this rule; the shared naming
policy selects it for C#, Kotlin and Android.

## Type Mapping

| IR TypeRef                     | C# Type                 |
| ------------------------------ | ----------------------- |
| `primitive:string`             | `string`                |
| `primitive:string` (date-time) | `string`                |
| `primitive:string` (uuid)      | `string`                |
| `primitive:string` (binary)    | `byte[]`                |
| `primitive:integer`            | `int`                   |
| `primitive:integer` (int64)    | `long`                  |
| `primitive:number`             | `double`                |
| `primitive:boolean`            | `bool`                  |
| `primitive:unknown`            | `object`                |
| `model:Foo`                    | `Foo` (reference type)  |
| `enum:Foo`                     | `Foo` (value type)      |
| `array`                        | `List<T>`               |
| `map`                          | `Dictionary<string, T>` |
| `nullable` (value type)        | `T?`                    |
| `nullable` (reference type)    | `T`                     |
| `union` (single)               | that type               |
| `union` (multiple)             | `object`                |

## Model Pattern

```csharp
namespace WorkOS
{
    using Newtonsoft.Json;

    /// <summary>Represents an organization.</summary>
    public class Organization
    {
        [JsonProperty("id")]
        public string Id { get; set; }

        [JsonProperty("name")]
        public string Name { get; set; }

        [JsonProperty("allow_profiles_outside_organization")]
        public bool AllowProfilesOutsideOrganization { get; set; }

        [JsonProperty("created_at")]
        public string CreatedAt { get; set; }
    }
}
```

### Catch-all map

A component can give its `additionalProperties` keyword a schema. oagen then
gives the model a catch-all map as its last field. The map names no wire key:
its entries are the keys of the object that no named property claims.

The property keeps its name and type
(`Dictionary<string, T>? AdditionalProperties`), with `[JsonIgnore]` for the
two serializers. The extension data of Newtonsoft.Json and of
System.Text.Json holds raw tokens, never values of a declared type. So the
model gets two generated converters in `Client/Utilities/`
(`src/dotnet/catch-all.ts`):

- `<Model>AdditionalPropertiesConverter` reads the model for Newtonsoft.Json.
  `Populate` reads the named properties, and each other key is an entry, read
  to the type of the map values. Newtonsoft.Json writes the model without a
  converter: a private `[JsonExtensionData(ReadData = false)]` property gives
  it the entries.
- `<Model>AdditionalPropertiesStjConverter` reads and writes the model for
  System.Text.Json. It names each property by its wire key, because a
  converter on a class replaces the default contract of that class.

Rules for the two serializers:

- An entry never takes the wire key of a named property. That holds when the
  property has a value and when the serializer leaves it out (null, or a
  required enum at its default): the list of named keys does not depend on
  the values.
- A property claims its own key and no other. A key that differs from a named
  key by case is an entry. The Newtonsoft.Json converter thus looks a key up
  by its exact name, not with `GetClosestMatchProperty`.
- A property that the document itself names `additionalProperties`, with no
  keyword, is a normal property with that wire key.
- A model that a discriminator dispatches keeps the map as a named property,
  because a class takes one converter. The emitter prints a warning.

### Discriminated unions and discriminated models

The emitter has two treatments for a discriminator. The two use a converter
for Newtonsoft.Json in `Client/Utilities/`.

- **A union on a property** (`ApiKey.owner`). The property has the type
  `object` and its own
  `[Newtonsoft.Json.JsonConverter(typeof(<FirstVariant>DiscriminatorConverter))]`.
  The converter reads the discriminator and gives the class of the variant.
- **A discriminated model** (`EventSchema`). The base class has
  `[Newtonsoft.Json.JsonConverter(typeof(<Base>DiscriminatorConverter))]`, and
  each variant class extends the base class. The converter makes the class of
  the variant (`new <Variant>()`) and fills it with `serializer.Populate`.
  `CanWrite` is `false`, so the default serializer writes each property of the
  class of the variant.

Each of the two converters returns `null` for a JSON `null`, before it loads
the object. Newtonsoft.Json calls a converter for a `null` item of a list, for
a `null` value of a dictionary and for a `null` response body. For a `null`
property, it calls the converter only when the serializer does not ignore a
null value. The settings of the SDK ignore a null value, and the default
settings of Newtonsoft.Json do not.

The converter of a discriminated model names the class of the base and the
class of each variant. Thus the emitter always writes a class for each model
of such a family:

- The models of a family stay out of the model deduplication
  (`primeModelAliases`). A model with the same fields as a base or a variant
  keeps its own class, and a reference to it keeps its type.
- A variant that is a request body only still gets its class. Each other model
  that is a request body only has no class, because the options class of the
  operation has its fields.

**Lossy discriminated bases.** A schema can be
`allOf [base, { discriminator, oneOf }]` (`RadarDetectionEvidence`). Its IR
model has the fields of the base only. The emitter finds these bases with
`findLossyDiscriminatedBases` (`src/shared/discriminated-base.ts`) and gives
them the treatment of a discriminated model. It does not change a reference
into a union:

- A property, a list item, a dictionary value, a response and a page item
  keep the type of the base class (`Evidence`, `List<Evidence>`,
  `WorkOSList<Evidence>`). The converter of the class decodes each of them to
  the class of the variant.
- A discriminator value that the mapping does not have gives the base class.
  The keys that only a variant has are then lost.
- A base stays a plain class, with a warning, when one of its variants extends
  a different base or is a base itself. C# has single inheritance, and a class
  takes one converter.
- `Tests/<Base>VariantsTest.cs` reads the fixture of each variant through the
  base class, and makes sure that an unknown discriminator value gives the
  base class.
- An operation whose response is a map returns no value, as for each other map
  response. Thus a response that is a map of a base is not decoded.

## Enum Pattern

```csharp
namespace WorkOS
{
    using System.Runtime.Serialization;
    using Newtonsoft.Json;
    using Newtonsoft.Json.Converters;

    [JsonConverter(typeof(StringEnumConverter))]
    public enum OrganizationDomainState
    {
        [EnumMember(Value = "failed")]
        Failed,

        [EnumMember(Value = "pending")]
        Pending,

        [EnumMember(Value = "verified")]
        Verified,
    }
}
```

## Resource/Service Pattern

```csharp
namespace WorkOS
{
    using System.Net.Http;
    using System.Threading;
    using System.Threading.Tasks;

    public class OrganizationsService : Service
    {
        public OrganizationsService() { }
        public OrganizationsService(WorkOSClient client) : base(client) { }

        public async Task<Organization> GetOrganization(
            string id,
            CancellationToken cancellationToken = default)
        {
            var request = new WorkOSRequest
            {
                Method = HttpMethod.Get,
                Path = $"/organizations/{id}",
            };
            return await this.Client.MakeAPIRequest<Organization>(request, cancellationToken);
        }

        public async Task<WorkOSList<Organization>> ListOrganizations(
            ListOrganizationsOptions options = null,
            CancellationToken cancellationToken = default)
        {
            var request = new WorkOSRequest
            {
                Method = HttpMethod.Get,
                Path = "/organizations",
                Options = options,
            };
            return await this.Client.MakeAPIRequest<WorkOSList<Organization>>(request, cancellationToken);
        }

        public async Task<Organization> CreateOrganization(
            CreateOrganizationOptions options,
            CancellationToken cancellationToken = default)
        {
            var request = new WorkOSRequest
            {
                Method = HttpMethod.Post,
                Path = "/organizations",
                Options = options,
            };
            return await this.Client.MakeAPIRequest<Organization>(request, cancellationToken);
        }

        public async Task DeleteOrganization(
            string id,
            CancellationToken cancellationToken = default)
        {
            var request = new WorkOSRequest
            {
                Method = HttpMethod.Delete,
                Path = $"/organizations/{id}",
            };
            await this.Client.MakeRawAPIRequest(request, cancellationToken);
        }
    }
}
```

## Options Pattern

```csharp
namespace WorkOS
{
    using Newtonsoft.Json;

    public class CreateOrganizationOptions : BaseOptions
    {
        [JsonProperty("name")]
        public string Name { get; set; }

        [JsonProperty("domain_data")]
        public List<OrganizationDomainDataOptions> DomainData { get; set; }
    }

    public class ListOrganizationsOptions : ListOptions
    {
        [JsonProperty("domains")]
        public string[] Domains { get; set; }
    }
}
```

## Pagination Pattern

```csharp
// Returned by list methods — NOT an iterator
public class WorkOSList<T>
{
    [JsonProperty("data")]
    public List<T> Data { get; set; }

    [JsonProperty("list_metadata")]
    public ListMetadata ListMetadata { get; set; }
}
```

## Error Handling

The runtime translates HTTP status codes to SDK-native exceptions:

- `AuthenticationException` (401)
- `NotFoundException` (404)
- `UnprocessableEntityException` (422)
- `RateLimitExceededException` (429)
- `ServerException` (500+)

These are hand-maintained in the runtime. The emitter generates error-handling _tests_, not the error classes themselves.

## Hidden Parameter Injection

For operations with defaults/inferFromClient, the service method sets properties on the options before making the request:

```csharp
public async Task<AuthenticationResponse> AuthenticateWithPassword(
    AuthenticateWithPasswordOptions options,
    CancellationToken cancellationToken = default)
{
    options.GrantType = "password";
    options.ClientId = this.Client.RequireClientId();
    options.ClientSecret = this.Client.GetClientSecret();
    var request = new WorkOSRequest
    {
        Method = HttpMethod.Post,
        Path = "/user_management/authenticate",
        Options = options,
    };
    return await this.Client.MakeAPIRequest<AuthenticationResponse>(request, cancellationToken);
}
```

## Testing Pattern

xUnit + Moq with HttpMock utility:

```csharp
public class OrganizationsServiceTest
{
    private readonly HttpMock httpMock;
    private readonly OrganizationsService service;

    public OrganizationsServiceTest()
    {
        this.httpMock = new HttpMock();
        var client = new WorkOSClient(new WorkOSOptions
        {
            ApiKey = "sk_test",
            HttpClient = this.httpMock.HttpClient,
        });
        this.service = new OrganizationsService(client);
    }

    [Fact]
    public async Task TestGetOrganization()
    {
        var fixture = File.ReadAllText("testdata/organization.json");
        this.httpMock.MockResponse(HttpMethod.Get, "/organizations/org_01234", HttpStatusCode.OK, fixture);
        var result = await this.service.GetOrganization("org_01234");
        Assert.NotNull(result);
        Assert.Equal("org_01234", result.Id);
        this.httpMock.AssertRequestWasMade(HttpMethod.Get, "/organizations/org_01234");
    }
}
```

## Structural Guidelines

| Category           | Choice                      |
| ------------------ | --------------------------- |
| Target Framework   | .NET 8.0                    |
| HTTP Client        | System.Net.Http.HttpClient  |
| JSON Parsing       | Newtonsoft.Json 13.x        |
| Testing Framework  | xUnit 2.x                   |
| HTTP Mocking       | Moq 4.x (HttpClientHandler) |
| Linting/Formatting | StyleCop.Analyzers          |
| Package Manager    | NuGet                       |
| Build Tool         | dotnet CLI / MSBuild        |

## Directory Structure

```
src/WorkOS.net/
├── WorkOS.cs                          # @oagen-ignore-file
├── Client/                            # @oagen-ignore-file (all)
│   ├── WorkOSClient.cs
│   ├── _interfaces/
│   └── Utilities/
├── Services/
│   ├── _common/                       # @oagen-ignore-file (all)
│   ├── Webhooks/                      # Mixed hand-written + generated
│   │   ├── Entities/Webhook.cs        # @oagen-ignore-file
│   │   ├── Exceptions/WorkOSWebhookException.cs
│   │   ├── WebhookService.cs          # @oagen-ignore-file
│   │   └── WebhooksService.cs         # Generated
│   └── {ServiceName}/                 # Generated
│       ├── {ServiceName}Service.cs
│       ├── _interfaces/
│       │   └── {Action}{Entity}Options.cs
│       ├── Entities/
│       │   └── {Entity}.cs
│       └── Enums/
│           └── {EnumName}.cs
test/WorkOSTests/
├── Utilities/HttpMock.cs              # @oagen-ignore-file
├── Client/                            # @oagen-ignore-file
├── Services/Webhooks/WebhookTests.cs  # @oagen-ignore-file
├── Tests/{ServiceName}Test.cs         # Generated
└── xunit.runner.json                  # Generated
```
