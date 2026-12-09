# PHP SDK Architecture

## Overview

A PHP 8.2+ SDK using readonly classes, backed enums, Guzzle for HTTP, and PHPUnit for testing. PSR-4 autoloading with Composer.

## Naming Conventions

| IR Name               | PHP Convention | Example           |
| --------------------- | -------------- | ----------------- |
| `UserProfile` (class) | PascalCase     | `UserProfile`     |
| `UserProfile` (file)  | PascalCase.php | `UserProfile.php` |
| `listUsers` (method)  | camelCase      | `listUsers`       |
| `user_id` (field)     | camelCase      | `userId`          |
| `ACTIVE` (enum case)  | PascalCase     | `Active`          |

## Type Mapping

| IR TypeRef           | PHP Type Hint        | PHPDoc Type          |
| -------------------- | -------------------- | -------------------- |
| `string`             | `string`             | `string`             |
| `string` (date)      | `string`             | `string`             |
| `string` (date-time) | `\DateTimeImmutable` | `\DateTimeImmutable` |
| `string` (uuid)      | `string`             | `string`             |
| `string` (binary)    | `string`             | `string`             |
| `integer`            | `int`                | `int`                |
| `number`             | `float`              | `float`              |
| `boolean`            | `bool`               | `bool`               |
| `unknown`            | `mixed`              | `mixed`              |
| `array<T>`           | `array`              | `array<T>`           |
| `model Foo`          | `Foo`                | `Foo`                |
| `enum Foo`           | `Foo`                | `Foo`                |
| `nullable<T>`        | `?T`                 | `T\|null`            |
| `union<A,B>`         | `A\|B`               | `A\|B`               |
| `map<string,V>`      | `array`              | `array<string, V>`   |
| `literal "foo"`      | `string`             | `string`             |

## Model Pattern

Readonly classes with constructor promotion, `fromArray()` factory, and `toArray()` serialization:

```php
<?php

namespace WorkOS\Models;

readonly class Organization implements \JsonSerializable
{
    public function __construct(
        public string $id,
        public string $name,
        public ?string $slug = null,
        public ?\DateTimeImmutable $createdAt = null,
    ) {}

    public static function fromArray(array $data): static
    {
        return new static(
            id: $data['id'],
            name: $data['name'],
            slug: $data['slug'] ?? null,
            createdAt: isset($data['created_at'])
                ? new \DateTimeImmutable($data['created_at'])
                : null,
        );
    }

    public function toArray(): array
    {
        return array_filter([
            'id' => $this->id,
            'name' => $this->name,
            'slug' => $this->slug,
            'created_at' => $this->createdAt?->format(\DateTimeInterface::RFC3339_EXTENDED),
        ], fn ($v) => $v !== null);
    }

    public function jsonSerialize(): array|\stdClass
    {
        $data = $this->toArray();
        // json_encode writes a list (`[]` or sequential int keys) as a JSON array; the API expects an object.
        return array_is_list($data) ? (object) $data : $data;
    }
}
```

### Catch-all map

A component can give its `additionalProperties` keyword a schema. oagen then
gives the model a catch-all map as its last field. The map names no wire key:
its entries are the keys of the object that no named field claims.

The class keeps the property (`?array $additionalProperties`, with
`@var array<string, T>|null`). `fromArray()` fills it with each key that no
named field claims, and reads each value as the type of the map values.
`toArray()` writes the entries at the top level, after the named fields. A
value crosses the wire the same way in the two directions.

- An entry never takes the wire key of a named field. `fromArray()` and
  `toArray()` take the keys of the `NAMED_KEYS` constant out of the entries
  with `array_diff_key`. That holds when the named field is set and when
  `array_filter` leaves a null one out: the constant does not depend on the
  values.
- A property that the document itself names `additionalProperties`, with no
  keyword, is a normal property with that wire key.

### Discriminated unions

A property whose type is a union with a discriminator (`ApiKey.owner`) has the
union of the variant classes as its type (`A|B`). `fromArray()` reads the
discriminator and calls `fromArray()` of the class that the mapping gives:

```php
owner: match ($data['owner']['type'] ?? null) { 'a' => A::fromArray($data['owner']), 'b' => B::fromArray($data['owner']), default => throw new \UnexpectedValueException(...) },
```

- A union that can be null has the type `A|B|null`. PHP does not accept `?A|B`.
- A value that can be null does not go to the `match`. A property has
  `isset(...) ? match (...) : null`. An item of an array and a value of a map
  have `$item !== null ? match (...) : null`.
- A method whose response is a union that can be null has `null` in its return
  type. It returns `null` for a null response before the `match` reads the
  response (`$response !== null ? match (...) : null`). An item that can be
  null in an array response has the guard of an item of an array property.
  `HttpClient::request` gives `null` for a response with no body. It throws
  `ApiException` for a body that is the JSON text `null`.
- A discriminator value that the mapping does not have throws
  `\UnexpectedValueException`.

**Lossy discriminated bases.** A schema can be
`allOf [base, { discriminator, oneOf }]` (`RadarDetectionEvidence`). Its IR
model has the fields of the base only. The emitter changes each reference to
such a schema into the discriminated union of its variants
(`src/shared/discriminated-base.ts`):

- The property has the type of each variant class and of the base class
  (`A|B|Base`).
- The `default` arm of the `match` does not throw. It decodes to the class of
  the base (`default => Base::fromArray(...)`), which has the fields that each
  variant has. The API can add a variant at any time.
- The class of the base stays in the SDK.
- A method whose response is the base decodes it with the same `match`. A
  method whose response is an array of the base decodes each item with
  `array_map`. The service imports each class that its `match` names.
- Two references do not decode to the variant. A page of the base has the raw
  items, because `requestPage` decodes the items of a page with one class name
  (`modelClass`). A method whose response is a map returns the raw array, as
  for each other map response.

## Enum Pattern

PHP 8.1+ backed enums:

```php
<?php

namespace WorkOS\Enums;

enum OrganizationStatus: string
{
    case Active = 'active';
    case Inactive = 'inactive';

    public static function tryFromValue(string $value): self|string
    {
        return self::tryFrom($value) ?? $value;
    }
}
```

## Resource Pattern

Resource classes with typed methods, injected HTTP client:

```php
<?php

namespace WorkOS\Resources;

use WorkOS\HttpClient;
use WorkOS\Models\Organization;
use WorkOS\PaginatedResponse;
use WorkOS\RequestOptions;

class Organizations
{
    public function __construct(
        private readonly HttpClient $client,
    ) {}

    public function get(string $id, ?RequestOptions $options = null): Organization
    {
        $response = $this->client->request(
            method: 'GET',
            path: "organizations/{$id}",
            options: $options,
        );
        return Organization::fromArray($response);
    }

    public function list(
        ?int $limit = null,
        ?string $after = null,
        ?RequestOptions $options = null,
    ): PaginatedResponse
    {
        $response = $this->client->request(
            method: 'GET',
            path: 'organizations',
            query: array_filter([
                'limit' => $limit,
                'after' => $after,
            ], fn ($v) => $v !== null),
            options: $options,
        );
        return PaginatedResponse::fromArray($response, Organization::class);
    }
}
```

## Client Architecture

Main client with resource accessors:

```php
<?php

namespace WorkOS;

class WorkOS
{
    private HttpClient $httpClient;
    private ?Resources\Organizations $organizations = null;

    public function __construct(
        string $apiKey = null,
        string $baseUrl = 'https://api.workos.com',
        int $timeout = 60,
        int $maxRetries = 3,
    ) {
        $apiKey ??= getenv('WORKOS_API_KEY') ?: '';
        $this->httpClient = new HttpClient($apiKey, $baseUrl, $timeout, $maxRetries);
    }

    public function organizations(): Resources\Organizations
    {
        return $this->organizations ??= new Resources\Organizations($this->httpClient);
    }
}
```

## Error Handling

Exception hierarchy extending a base `ApiException`:

```php
<?php

namespace WorkOS\Exceptions;

class ApiException extends \Exception { /* status_code, request_id, etc. */ }
class AuthenticationException extends ApiException {}
class BadRequestException extends ApiException {}
class NotFoundException extends ApiException {}
class UnprocessableEntityException extends ApiException {}
class RateLimitExceededException extends ApiException {}
class ServerException extends ApiException {}
class ConfigurationException extends \Exception {}
class ConnectionException extends \Exception {}
class TimeoutException extends \Exception {}
```

## Pagination

Generic paginated response with auto-iteration:

```php
<?php

namespace WorkOS;

class PaginatedResponse implements \IteratorAggregate
{
    public function __construct(
        public readonly array $data,
        public readonly array $listMetadata,
        private readonly ?\Closure $fetchPage = null,
    ) {}

    public function hasMore(): bool { return ($this->listMetadata['after'] ?? null) !== null; }

    public function getIterator(): \Generator
    {
        $page = $this;
        while (true) {
            yield from $page->data;
            if (!$page->hasMore() || $page->fetchPage === null) break;
            $page = ($page->fetchPage)(['after' => $page->listMetadata['after']]);
        }
    }
}
```

## Retry Logic

Exponential backoff with jitter. Retryable statuses: 429, 500, 502, 503, 504. Respects `Retry-After` header.

## Testing

PHPUnit with Guzzle `MockHandler`:

```php
<?php

namespace Tests\Resources;

use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Psr7\Response;
use PHPUnit\Framework\TestCase;
use WorkOS\WorkOS;

class OrganizationsTest extends TestCase
{
    public function testGet(): void
    {
        $fixture = json_decode(file_get_contents(__DIR__ . '/../Fixtures/organization.json'), true);
        $mock = new MockHandler([new Response(200, [], json_encode($fixture))]);
        $client = new WorkOS(apiKey: 'test', handler: HandlerStack::create($mock));

        $result = $client->organizations()->get('org_01234');
        $this->assertInstanceOf(\WorkOS\Models\Organization::class, $result);
    }
}
```

## Structural Guidelines

| Category           | Choice                     |
| ------------------ | -------------------------- |
| PHP Version        | 8.2+                       |
| HTTP Client        | Guzzle 7                   |
| Testing            | PHPUnit 11                 |
| HTTP Mocking       | Guzzle MockHandler         |
| Documentation      | PHPDoc                     |
| Type Signatures    | Native type hints + PHPDoc |
| Linting/Formatting | PHP CS Fixer               |
| JSON Parsing       | Native json_decode/encode  |
| Package Manager    | Composer                   |
| Build Tool         | N/A (interpreted)          |

## Directory Structure

```
src/
├── {Namespace}.php              # Main client class
├── HttpClient.php               # HTTP client with retry logic
├── PaginatedResponse.php        # Cursor pagination
├── RequestOptions.php           # Per-request options
├── Enums/
│   └── {EnumName}.php
├── Models/
│   └── {ModelName}.php
├── Resources/
│   └── {ServiceName}.php
└── Exceptions/
    ├── ApiException.php
    ├── AuthenticationException.php
    └── ...
tests/
├── Fixtures/
│   └── {model_name}.json
├── Resources/
│   └── {ServiceName}Test.php
├── Models/
│   └── {ModelName}Test.php
└── ClientTest.php
composer.json
phpunit.xml
```
