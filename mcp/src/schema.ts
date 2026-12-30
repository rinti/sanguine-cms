import type { JsonSchema } from "./catalog.js";

export type ValidationResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly path: string; readonly message: string };

function escapePointer(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function joinPointer(base: string, segment: string): string {
  return `${base}/${escapePointer(segment)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateNode(
  value: unknown,
  schema: JsonSchema,
  path: string,
): { readonly ok: true } | { readonly ok: false; readonly path: string; readonly message: string } {
  if (typeof schema.type !== "string") {
    return value === null ? { ok: true } : validateNode(value, { ...schema, type: "string" }, path);
  }
  switch (schema.type) {
    case "array": {
      if (!Array.isArray(value) || !schema.items) {
        return { ok: false, path, message: "Expected a JSON array" };
      }
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) {
        return { ok: false, path, message: "Array length outside allowed range" };
      }
      for (const [index, item] of value.entries()) {
        const result = validateNode(item, schema.items, joinPointer(path, String(index)));
        if (!result.ok) return result;
      }
      if (schema.uniqueItems && new Set(value).size !== value.length) {
        return { ok: false, path, message: "Duplicate array items" };
      }
      return { ok: true };
    }

    case "object": {
      if (!isPlainObject(value)) {
        return { ok: false, path, message: "Expected a JSON object" };
      }
      const props = schema.properties ?? {};
      const required = schema.required ?? [];

      for (const reqKey of required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          return {
            ok: false,
            path: joinPointer(path, reqKey),
            message: `Missing required property '${reqKey}'`,
          };
        }
      }

      if (schema.oneOf && schema.oneOf.length > 0) {
        let matched = 0;
        for (const branch of schema.oneOf) {
          const okBranch = branch.required.every(
            (reqKey) => Object.prototype.hasOwnProperty.call(value, reqKey) && value[reqKey] !== undefined,
          );
          if (okBranch) {
            matched += 1;
          }
        }
        if (matched !== 1) {
          const choices = schema.oneOf.map((b) => b.required.join("+")).join(" or ");
          return {
            ok: false,
            path,
            message: `Provide exactly one of: ${choices}`,
          };
        }
      }

      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          if (schema.additionalProperties === false) {
            return {
              ok: false,
              path: joinPointer(path, key),
              message: `Unexpected property '${key}'`,
            };
          }
          continue;
        }
        const propSchema = props[key];
        if (propSchema !== undefined) {
          const check = validateNode(value[key], propSchema, joinPointer(path, key));
          if (!check.ok) {
            return check;
          }
        }
      }
      return { ok: true };
    }

    case "string": {
      if (typeof value !== "string") {
        return { ok: false, path, message: "Expected a string" };
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        return {
          ok: false,
          path,
          message: `String must have length >= ${schema.minLength}`,
        };
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        return {
          ok: false,
          path,
          message: `String must have length <= ${schema.maxLength}`,
        };
      }
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        return {
          ok: false,
          path,
          message: `Value must be one of: ${schema.enum.join(", ")}`,
        };
      }
      return { ok: true };
    }

    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return { ok: false, path, message: "Expected a safe integer" };
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return {
          ok: false,
          path,
          message: `Integer must be >= ${schema.minimum}`,
        };
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return {
          ok: false,
          path,
          message: `Integer must be <= ${schema.maximum}`,
        };
      }
      return { ok: true };
    }

    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, path, message: "Expected a finite number" };
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return {
          ok: false,
          path,
          message: `Number must be >= ${schema.minimum}`,
        };
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return {
          ok: false,
          path,
          message: `Number must be <= ${schema.maximum}`,
        };
      }
      return { ok: true };
    }

    case "boolean": {
      if (typeof value !== "boolean") {
        return { ok: false, path, message: "Expected a boolean" };
      }
      return { ok: true };
    }
  }
}

export function validateToolArguments(
  args: unknown,
  schema: JsonSchema,
): ValidationResult {
  if (!isPlainObject(args)) {
    return { ok: false, path: "", message: "Tool arguments must be a JSON object" };
  }
  const result = validateNode(args, schema, "");
  if (!result.ok) {
    return result;
  }
  return { ok: true, value: args };
}
