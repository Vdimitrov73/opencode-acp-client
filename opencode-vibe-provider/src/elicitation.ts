/**
 * ACP form elicitation -> OpenCode form mapping (Phase 2, R14), adapted
 * from PVLPM/opencode-vibe-agent `src/acp/elicitation.ts` (MIT License;
 * see NOTICE in this package).
 *
 * Vibe's `ask_user_question` arrives as one string property per question
 * (single choice: `oneOf`; multi: array items `anyOf`; all required).
 * OpenCode's form dock renders the same primitives, so the mapping is
 * direct: all-string/multiselect schemas become `kind: "question"`, any
 * other primitive shape `kind: "mcp-elicitation"`. The one structural
 * refusal is a string property declaring `format: "password"` - nothing
 * is inferred from labels, and URL elicitation is refused outright.
 * Nothing here executes a tool or reads a workspace file.
 */

export interface FormField {
  readonly key: string;
  readonly type: "string" | "number" | "integer" | "boolean" | "multiselect";
  readonly title?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly format?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly default?: string | number | boolean | readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly custom?: boolean;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface FormRequest {
  readonly title: string;
  readonly metadata: { readonly kind: string; readonly message?: string };
  readonly fields: readonly FormField[];
}

export type MappedElicitation =
  | { readonly kind: "form"; readonly form: FormRequest }
  | { readonly kind: "refuse"; readonly reason: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);

interface Options {
  readonly oneOf?: unknown;
  readonly enum?: unknown;
}

function optionsOf(source: Options): { value: string; label: string }[] | undefined {
  if (Array.isArray(source.oneOf)) {
    const out: { value: string; label: string }[] = [];
    for (const entry of source.oneOf) {
      const item = record(entry);
      if (typeof item?.["const"] === "string") {
        out.push({
          value: item["const"],
          label: typeof item["title"] === "string" ? item["title"] : item["const"],
        });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  if (Array.isArray(source.enum)) {
    const out = source.enum
      .filter((value): value is string => typeof value === "string")
      .map((value) => ({ value, label: value }));
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function declaresPassword(property: Record<string, unknown>): boolean {
  return property["type"] === "string" && property["format"] === "password";
}

function mapField(
  key: string,
  property: Record<string, unknown>,
  required: boolean,
): FormField | undefined {
  const header = textOf(property["title"]);
  const question = textOf(property["description"]);
  const title = header ?? question ?? key;
  const description = header === undefined ? undefined : question;
  const base: Record<string, unknown> = {
    key,
    ...({ title }),
    ...(description === undefined ? {} : { description }),
    ...(required ? { required: true } : {}),
  };
  switch (property["type"]) {
    case "string": {
      const options = optionsOf(property);
      const formatRaw = property["format"];
      const format =
        typeof formatRaw === "string" && STRING_FORMATS.has(formatRaw) ? formatRaw : undefined;
      const constraints: Record<string, unknown> = {
        ...(format === undefined ? {} : { format }),
        ...(numOf(property["minLength"]) === undefined ? {} : { minLength: property["minLength"] }),
        ...(numOf(property["maxLength"]) === undefined ? {} : { maxLength: property["maxLength"] }),
        ...(textOf(property["pattern"]) === undefined ? {} : { pattern: property["pattern"] }),
      };
      if (options !== undefined) {
        return { ...base, ...constraints, type: "string", options, custom: true } as unknown as FormField;
      }
      const def = property["default"];
      return {
        ...base,
        ...constraints,
        type: "string",
        custom: true,
        ...(typeof def === "string" ? { default: def } : {}),
      } as unknown as FormField;
    }
    case "array": {
      const items = record(property["items"]) ?? {};
      const options = optionsOf({
        oneOf: items["anyOf"],
        enum: items["enum"],
      });
      if (options === undefined) return undefined;
      const minItems = numOf(property["minItems"]);
      const maxItems = numOf(property["maxItems"]);
      const def = property["default"];
      return {
        ...base,
        type: "multiselect",
        options,
        custom: true,
        ...(required
          ? { minItems: Math.max(1, minItems ?? 0) }
          : minItems === undefined
            ? {}
            : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
        ...(Array.isArray(def) && def.every((v) => typeof v === "string")
          ? { default: def }
          : {}),
      } as unknown as FormField;
    }
    case "number":
    case "integer": {
      const def = property["default"];
      return {
        ...base,
        type: property["type"],
        ...(numOf(property["minimum"]) === undefined ? {} : { minimum: property["minimum"] }),
        ...(numOf(property["maximum"]) === undefined ? {} : { maximum: property["maximum"] }),
        ...(typeof def === "number" ? { default: def } : {}),
      } as unknown as FormField;
    }
    case "boolean": {
      const def = property["default"];
      return {
        ...base,
        type: "boolean",
        ...(typeof def === "boolean" ? { default: def } : {}),
      } as unknown as FormField;
    }
    default:
      return undefined;
  }
}

export function mapElicitation(request: unknown): MappedElicitation {
  const req = record(request) ?? {};
  if (req["mode"] !== "form") {
    return { kind: "refuse", reason: `the ${String(req["mode"])} elicitation mode is not supported` };
  }
  const schema = record(req["requestedSchema"]);
  if (schema === undefined) {
    return { kind: "refuse", reason: "the form elicitation carries no schema" };
  }
  if (schema["type"] !== undefined && schema["type"] !== "object") {
    return { kind: "refuse", reason: "the elicitation schema is not an object" };
  }
  const properties = record(schema["properties"]);
  if (properties === undefined || Object.keys(properties).length === 0) {
    return { kind: "refuse", reason: "the elicitation schema has no properties" };
  }
  const requiredList = Array.isArray(schema["required"]) ? schema["required"] : [];
  const required = new Set(requiredList.filter((v): v is string => typeof v === "string"));
  const fields: FormField[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    const property = record(raw);
    if (property === undefined) {
      return { kind: "refuse", reason: `the property ${JSON.stringify(key)} has no form field` };
    }
    if (declaresPassword(property)) {
      return {
        kind: "refuse",
        reason: `the property ${JSON.stringify(key)} declares a password format`,
      };
    }
    const field = mapField(key, property, required.has(key));
    if (field === undefined) {
      return { kind: "refuse", reason: `the property ${JSON.stringify(key)} has no form field` };
    }
    fields.push(field);
  }
  const question = fields.every((f) => f.type === "string" || f.type === "multiselect");
  const footer = textOf(schema["description"]);
  const message = textOf(req["message"]);
  return {
    kind: "form",
    form: {
      title: message ?? "Vibe needs your input",
      metadata: {
        kind: question ? "question" : "mcp-elicitation",
        ...(footer === undefined ? {} : { message: footer }),
      },
      fields: question
        ? fields
        : fields.map((field) =>
            field.type === "string" || field.type === "multiselect"
              ? { ...field, custom: false }
              : field,
          ),
    },
  };
}

export type FormAnswerValue = string | number | boolean | readonly string[];

/**
 * The stored answer as ACP content, or undefined when a required field is
 * absent (an empty selection on a minItems>=1 multiselect counts absent).
 */
export function answerOf(
  fields: readonly FormField[],
  answer: Record<string, unknown>,
): Record<string, FormAnswerValue> | undefined {
  const content: Record<string, FormAnswerValue> = {};
  for (const field of fields) {
    const value = answer[field.key];
    const emptySelection =
      field.type === "multiselect" &&
      Array.isArray(value) &&
      value.length === 0 &&
      (field.minItems ?? 0) >= 1;
    if (value === undefined || emptySelection) {
      if (field.required === true) return undefined;
      continue;
    }
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      (Array.isArray(value) && value.every((v) => typeof v === "string"))
    ) {
      content[field.key] = value as FormAnswerValue;
    } else if (field.required === true) {
      return undefined;
    }
  }
  return content;
}
