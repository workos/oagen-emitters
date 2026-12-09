import type { Field, Model, TypeRef } from '@workos/oagen';
import { catchAllField } from '../shared/model-utils.js';
import { csLiteral, domainFieldName } from './naming.js';

/**
 * The catch-all `additionalProperties` map of a model (oagen pushes it last)
 * is no wire key: it holds every entry that no named field claims. The two
 * JSON serializers of the .NET SDK cannot express that with attributes alone.
 * The extension data of Newtonsoft.Json and of System.Text.Json holds raw
 * tokens, never values of a declared type. So a model with a catch-all map
 * gets two generated converters, and this module renders them:
 *
 * - `<Model>AdditionalPropertiesConverter` reads the model for Newtonsoft.Json.
 *   Newtonsoft.Json writes the model without a converter: the model has a
 *   private extension data property that yields the entries
 *   (`renderExtensionDataProperty`).
 * - `<Model>AdditionalPropertiesStjConverter` reads and writes the model for
 *   System.Text.Json.
 *
 * In each direction, and for each serializer, an entry never takes the key
 * of a named property.
 */

/** One named property of a model that has a catch-all map. */
export interface NamedProperty {
  /** The key of the property on the wire. */
  wireName: string;
  /** The C# name of the property. */
  csName: string;
  /** The C# type of the property as the model declares it. */
  csType: string;
  /** Whether the setter is public. A serializer does not set a property that has no public setter. */
  settable: boolean;
  /** Whether the property is left out when it holds the default value of its type (a required enum). */
  ignoreDefault: boolean;
  /** Whether the property is marked obsolete. */
  deprecated: boolean;
}

/** What the converters of one model need to know about it. */
export interface CatchAllModel {
  /** The namespace of the SDK. */
  namespace: string;
  /** The C# name of the model class. */
  className: string;
  /** The C# name of the property that holds the map. */
  propertyName: string;
  /** The C# type of the values of the map. */
  valueType: string;
  /**
   * The Newtonsoft.Json converter that reads one value, when the values are a
   * discriminated union (a named property of that type has the same converter
   * as an attribute). Undefined for all other value types.
   */
  valueConverter?: string;
  /** The named properties of the model, in declaration order. */
  named: NamedProperty[];
}

/** The name of the Newtonsoft.Json converter of a model with a catch-all map. */
export function newtonsoftConverterName(csClassName: string): string {
  return `${csClassName}AdditionalPropertiesConverter`;
}

/** The name of the System.Text.Json converter of a model with a catch-all map. */
export function stjConverterName(csClassName: string): string {
  return `${csClassName}AdditionalPropertiesStjConverter`;
}

/**
 * Names of the models that a discriminator dispatches: each model that has a
 * discriminator, and each model that its mapping names. Such a model is read
 * through the converter of its discriminator, so it gets no catch-all
 * converters (see `dotnetCatchAllField`).
 */
export function discriminatedModelNames(models: readonly Model[]): Set<string> {
  const names = new Set<string>();
  for (const model of models) {
    if (!model.discriminator) continue;
    names.add(model.name);
    for (const variant of Object.values(model.discriminator.mapping)) names.add(variant);
  }
  return names;
}

/**
 * The catch-all map field of a model as its C# class treats it, or undefined:
 * for a model with none, for one whose named field takes the C# name of the
 * map first (the class keeps one property per name), and for a model that a
 * discriminator dispatches. The class of such a model carries, or inherits,
 * the converter of the discriminator, and a class has one converter. Its map
 * stays a named property, as before.
 */
export function dotnetCatchAllField(model: Model, discriminated: ReadonlySet<string>): Field | undefined {
  const catchAll = catchAllField(model);
  if (!catchAll || discriminated.has(model.name)) return undefined;
  const csName = domainFieldName(catchAll);
  return model.fields.some((f) => f !== catchAll && domainFieldName(f) === csName) ? undefined : catchAll;
}

/** The type of the values of a catch-all map field. */
export function catchAllValueType(catchAll: Field): TypeRef {
  return (catchAll.type as { valueType: TypeRef }).valueType;
}

/** `case "a":` lines for the wire keys of the named properties, at `indent`. */
function namedKeyCases(named: NamedProperty[], indent: string): string[] {
  return named.map((p) => `${indent}case ${csLiteral(p.wireName)}:`);
}

/**
 * The private property that hands the entries of the map to Newtonsoft.Json.
 * `[JsonExtensionData]` writes each entry at the top level of the object,
 * after the named properties, with the serializer in use. `ReadData = false`:
 * the converter reads the entries, because extension data cannot hold values
 * of a declared type. `[JsonIgnore]` keeps the form and query encoder of the
 * SDK, which walks each property that has no such attribute, off this one.
 *
 * An entry with the wire key of a named property is left out, whether that
 * property has a value or the serializer leaves it out (null, or a required
 * enum at its default). The object thus never has a key twice, and never a
 * key that reads back into another member.
 */
export function renderExtensionDataProperty(model: CatchAllModel, name: string): string[] {
  const l: string[] = [];
  l.push('        /// <summary>');
  l.push(
    `        /// The entries of <see cref="${model.propertyName}"/> for Newtonsoft.Json, which writes them at the`,
  );
  l.push('        /// top level of the object. An entry never takes the key of a named property.');
  l.push('        /// </summary>');
  l.push('        [JsonIgnore]');
  l.push('        [JsonExtensionData(ReadData = false)]');
  l.push(`        private IDictionary<string, object?>? ${name}`);
  l.push('        {');
  l.push('            get');
  l.push('            {');
  l.push(`                if (this.${model.propertyName} == null)`);
  l.push('                {');
  l.push('                    return null;');
  l.push('                }');
  l.push('');
  l.push('                var entries = new Dictionary<string, object?>();');
  l.push(`                foreach (var entry in this.${model.propertyName})`);
  l.push('                {');
  if (model.named.length === 0) {
    l.push('                    entries[entry.Key] = entry.Value;');
  } else {
    l.push('                    switch (entry.Key)');
    l.push('                    {');
    l.push(...namedKeyCases(model.named, '                        '));
    l.push('                            break;');
    l.push('                        default:');
    l.push('                            entries[entry.Key] = entry.Value;');
    l.push('                            break;');
    l.push('                    }');
  }
  l.push('                }');
  l.push('');
  l.push('                return entries;');
  l.push('            }');
  l.push('        }');
  return l;
}

/**
 * The Newtonsoft.Json converter of a model with a catch-all map. It reads
 * only (`CanWrite` is false; see `renderExtensionDataProperty` for the other
 * direction). A key that is the name of a property in the contract of the
 * serializer stays for `Populate`, which reads with the object contract, so
 * the converter does not run again. Each other key is an entry of the map,
 * and its value is read with the serializer in use. The object is loaded
 * with its date-shaped strings left as text, so each property reads the text
 * the payload has.
 *
 * A property claims its own key and no other. Newtonsoft.Json also gives a
 * property a key that differs from its name by case (`GetClosestMatchProperty`).
 * The converter looks the key up by its exact name, so such a key is an
 * entry, as it is on the wire and as the property that writes the entries
 * treats it.
 */
export function renderNewtonsoftConverter(model: CatchAllModel): string {
  const { className, propertyName, valueType } = model;
  const converterName = newtonsoftConverterName(className);
  const readValue = model.valueConverter
    ? `property.Value.Type == JTokenType.Null ? null! : new ${model.valueConverter}().ReadJson(property.Value.CreateReader(), typeof(object), null, serializer)!`
    : `property.Value.ToObject<${valueType}>(serializer)!`;

  const l: string[] = [];
  l.push(`namespace ${model.namespace}`);
  l.push('{');
  l.push('    using System;');
  l.push('    using System.Collections.Generic;');
  l.push('    using Newtonsoft.Json;');
  l.push('    using Newtonsoft.Json.Linq;');
  l.push('    using Newtonsoft.Json.Serialization;');
  l.push('');
  l.push('    /// <summary>');
  l.push(`    /// JSON converter that reads <see cref="${className}"/>: the named properties as the`);
  l.push('    /// serializer reads them, and every other key of the object into');
  l.push(`    /// <see cref="${className}.${propertyName}"/>.`);
  l.push('    /// </summary>');
  l.push(`    public class ${converterName} : Newtonsoft.Json.JsonConverter`);
  l.push('    {');
  l.push('        public override bool CanWrite => false;');
  l.push('');
  l.push(
    `        public override bool CanConvert(Type objectType) => typeof(${className}).IsAssignableFrom(objectType);`,
  );
  l.push('');
  l.push(
    '        public override object? ReadJson(Newtonsoft.Json.JsonReader reader, Type objectType, object? existingValue, Newtonsoft.Json.JsonSerializer serializer)',
  );
  l.push('        {');
  l.push('            if (reader.TokenType == JsonToken.Null)');
  l.push('            {');
  l.push('                return null;');
  l.push('            }');
  l.push('');
  // The tokens of a JObject are read ahead of the properties that take them.
  // A date-shaped string that is read as a date comes back from the token as
  // another text for a string property, and with the local offset for a
  // date-time property. So the object is loaded with the dates left as text.
  l.push('            var dateParseHandling = reader.DateParseHandling;');
  l.push('            reader.DateParseHandling = DateParseHandling.None;');
  l.push('            JObject jObject;');
  l.push('            try');
  l.push('            {');
  l.push('                jObject = JObject.Load(reader);');
  l.push('            }');
  l.push('            finally');
  l.push('            {');
  l.push('                reader.DateParseHandling = dateParseHandling;');
  l.push('            }');
  l.push('');
  l.push(`            var target = (${className})(existingValue ?? Activator.CreateInstance(objectType)!);`);
  l.push(
    '            var contract = (JsonObjectContract)serializer.ContractResolver.ResolveContract(target.GetType());',
  );
  l.push(`            var entries = new Dictionary<string, ${valueType}>();`);
  l.push('            foreach (var property in new List<JProperty>(jObject.Properties()))');
  l.push('            {');
  l.push('                var named = contract.Properties.GetProperty(property.Name, StringComparison.Ordinal);');
  l.push('                if (named != null && !named.Ignored)');
  l.push('                {');
  l.push('                    continue;');
  l.push('                }');
  l.push('');
  l.push(`                entries[property.Name] = ${readValue};`);
  l.push('                property.Remove();');
  l.push('            }');
  l.push('');
  l.push('            serializer.Populate(jObject.CreateReader(), target);');
  l.push(`            target.${propertyName} = entries;`);
  l.push('            return target;');
  l.push('        }');
  l.push('');
  l.push(
    '        public override void WriteJson(Newtonsoft.Json.JsonWriter writer, object? value, Newtonsoft.Json.JsonSerializer serializer)',
  );
  l.push('        {');
  l.push('            throw new NotImplementedException("Serialization is handled by the default serializer.");');
  l.push('        }');
  l.push('    }');
  l.push('}');
  return l.join('\n');
}

/**
 * The System.Text.Json converter of a model with a catch-all map. A converter
 * on a class replaces the default reading and writing of that class, and
 * System.Text.Json has no call that fills an object with the default
 * contract. So the converter names each property itself, by its wire key:
 *
 * - `Read` sets each named property from its key, with the options in use.
 *   A property with no public setter keeps its value, as System.Text.Json
 *   leaves it. Each other key is an entry of the map.
 * - `Write` writes each named property, then the entries. A property is left
 *   out by the rules System.Text.Json has for it: the `DefaultIgnoreCondition`
 *   of the options, or `WhenWritingDefault` for a required enum.
 */
export function renderStjConverter(model: CatchAllModel): string {
  const { className, propertyName, valueType, named } = model;
  const converterName = stjConverterName(className);

  const l: string[] = [];
  l.push(`namespace ${model.namespace}`);
  l.push('{');
  l.push('    using System;');
  l.push('    using System.Collections.Generic;');
  l.push('    using System.Text.Json;');
  l.push('    using System.Text.Json.Serialization;');
  l.push('');
  // The converter reads and writes each property, a deprecated one too.
  if (named.some((p) => p.deprecated)) {
    l.push('#pragma warning disable CS0618');
  }
  l.push('    /// <summary>');
  l.push(`    /// System.Text.Json converter for <see cref="${className}"/>: reads every key of the object`);
  l.push(`    /// that no named property claims into <see cref="${className}.${propertyName}"/>, and`);
  l.push('    /// writes those entries at the top level of the object.');
  l.push('    /// </summary>');
  l.push(`    public class ${converterName} : JsonConverter<${className}>`);
  l.push('    {');
  l.push(
    `        public override ${className}? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)`,
  );
  l.push('        {');
  l.push('            if (reader.TokenType != JsonTokenType.StartObject)');
  l.push('            {');
  l.push('                throw new JsonException();');
  l.push('            }');
  l.push('');
  l.push(`            var result = new ${className}();`);
  l.push(`            var entries = new Dictionary<string, ${valueType}>();`);
  l.push('            while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)');
  l.push('            {');
  l.push('                var name = reader.GetString()!;');
  l.push('                reader.Read();');
  if (named.length === 0) {
    l.push(`                entries[name] = JsonSerializer.Deserialize<${valueType}>(ref reader, options)!;`);
  } else {
    l.push('                switch (name)');
    l.push('                {');
    for (const p of named) {
      l.push(`                    case ${csLiteral(p.wireName)}:`);
      l.push(
        p.settable
          ? `                        result.${p.csName} = JsonSerializer.Deserialize<${p.csType}>(ref reader, options)!;`
          : '                        reader.Skip();',
      );
      l.push('                        break;');
    }
    l.push('                    default:');
    l.push(`                        entries[name] = JsonSerializer.Deserialize<${valueType}>(ref reader, options)!;`);
    l.push('                        break;');
    l.push('                }');
  }
  l.push('            }');
  l.push('');
  l.push(`            result.${propertyName} = entries;`);
  l.push('            return result;');
  l.push('        }');
  l.push('');
  l.push(
    `        public override void Write(Utf8JsonWriter writer, ${className} value, JsonSerializerOptions options)`,
  );
  l.push('        {');
  l.push('            writer.WriteStartObject();');
  for (const p of named) {
    const ignoreDefault = p.ignoreDefault ? ', ignoreDefault: true' : '';
    l.push(`            WriteProperty(writer, ${csLiteral(p.wireName)}, value.${p.csName}, options${ignoreDefault});`);
  }
  l.push(`            if (value.${propertyName} != null)`);
  l.push('            {');
  l.push(`                foreach (var entry in value.${propertyName})`);
  l.push('                {');
  if (named.length === 0) {
    l.push('                    writer.WritePropertyName(entry.Key);');
    l.push('                    JsonSerializer.Serialize(writer, entry.Value, options);');
  } else {
    l.push('                    switch (entry.Key)');
    l.push('                    {');
    l.push(...namedKeyCases(named, '                        '));
    l.push('                            break;');
    l.push('                        default:');
    l.push('                            writer.WritePropertyName(entry.Key);');
    l.push('                            JsonSerializer.Serialize(writer, entry.Value, options);');
    l.push('                            break;');
    l.push('                    }');
  }
  l.push('                }');
  l.push('            }');
  l.push('');
  l.push('            writer.WriteEndObject();');
  l.push('        }');
  if (named.length > 0) {
    l.push('');
    l.push(
      '        private static void WriteProperty<T>(Utf8JsonWriter writer, string name, T value, JsonSerializerOptions options, bool ignoreDefault = false)',
    );
    l.push('        {');
    l.push(
      '            var condition = ignoreDefault ? JsonIgnoreCondition.WhenWritingDefault : options.DefaultIgnoreCondition;',
    );
    l.push(
      '            if (condition == JsonIgnoreCondition.WhenWritingDefault && EqualityComparer<T>.Default.Equals(value, default!))',
    );
    l.push('            {');
    l.push('                return;');
    l.push('            }');
    l.push('');
    l.push('            if (condition == JsonIgnoreCondition.WhenWritingNull && value is null)');
    l.push('            {');
    l.push('                return;');
    l.push('            }');
    l.push('');
    l.push('            writer.WritePropertyName(name);');
    l.push('            JsonSerializer.Serialize(writer, value, options);');
    l.push('        }');
  }
  l.push('    }');
  if (named.some((p) => p.deprecated)) {
    l.push('#pragma warning restore CS0618');
  }
  l.push('}');
  return l.join('\n');
}
