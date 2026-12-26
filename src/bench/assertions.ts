import { execFileSync } from "node:child_process";
import type { BenchAssertion } from "../core/types.js";

export interface CandidateOutputPayload {
  readonly text: string;
  readonly parsedJson?: unknown;
  readonly toolCalls?: string[];
  readonly outputTokens?: number;
}

function tryParseJson(text: string): { ok: boolean; value?: unknown } {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch {
    return { ok: false };
  }
}

function validateMiniSchema(value: unknown, schema: Record<string, unknown>, path = "$"): string[] {
  const errs: string[] = [];
  const expectedType = schema.type;
  if (expectedType === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [`${path}: expected object`];
    }
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !(req in obj)) {
          errs.push(`${path}: missing required key "${req}"`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const [k, sub] of Object.entries(schema.properties as Record<string, unknown>)) {
        if (k in obj && sub && typeof sub === "object") {
          errs.push(...validateMiniSchema(obj[k], sub as Record<string, unknown>, `${path}.${k}`));
        }
      }
    }
  } else if (expectedType === "array") {
    if (!Array.isArray(value)) return [`${path}: expected array`];
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, idx) => {
        errs.push(...validateMiniSchema(item, schema.items as Record<string, unknown>, `${path}[${idx}]`));
      });
    }
  } else if (expectedType === "string" && typeof value !== "string") {
    errs.push(`${path}: expected string`);
  } else if (expectedType === "number" && typeof value !== "number") {
    errs.push(`${path}: expected number`);
  } else if (expectedType === "boolean" && typeof value !== "boolean") {
    errs.push(`${path}: expected boolean`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errs.push(`${path}: value not in enum [${schema.enum.join(", ")}]`);
  }
  return errs;
}

export function evaluateAssertions(
  assertions: BenchAssertion[],
  payload: CandidateOutputPayload,
  cwd?: string,
): { passed: boolean; failedAssertions: string[] } {
  const failed: string[] = [];
  const jsonCheck =
    payload.parsedJson !== undefined
      ? { ok: true, value: payload.parsedJson }
      : tryParseJson(payload.text);
  const tools = new Set((payload.toolCalls ?? []).map((t) => t.trim()));

  for (const a of assertions) {
    switch (a.kind) {
      case "contains": {
        const needle = String(a.value ?? "");
        if (!payload.text.toLowerCase().includes(needle.toLowerCase())) {
          failed.push(`contains("${needle}") failed`);
        }
        break;
      }
      case "not_contains": {
        const needle = String(a.value ?? "");
        if (payload.text.toLowerCase().includes(needle.toLowerCase())) {
          failed.push(`not_contains("${needle}") failed`);
        }
        break;
      }
      case "exact": {
        const exp = String(a.value ?? "").trim();
        if (payload.text.trim() !== exp) {
          failed.push(`exact match failed (got "${payload.text.trim().slice(0, 60)}")`);
        }
        break;
      }
      case "regex": {
        const pat = String(a.value ?? "");
        if (!new RegExp(pat, "i").test(payload.text)) {
          failed.push(`regex(/${pat}/i) failed`);
        }
        break;
      }
      case "json_valid": {
        if (!jsonCheck.ok) failed.push("json_valid failed: output is not valid JSON");
        break;
      }
      case "json_schema": {
        if (!jsonCheck.ok) {
          failed.push("json_schema failed: output is not valid JSON");
        } else if (a.schema) {
          const schemaErrs = validateMiniSchema(jsonCheck.value, a.schema);
          if (schemaErrs.length > 0) failed.push(`json_schema: ${schemaErrs.join("; ")}`);
        }
        break;
      }
      case "tool_called": {
        const t = String(a.value ?? "");
        if (!tools.has(t)) failed.push(`tool_called("${t}") failed (called: ${[...tools].join(", ") || "none"})`);
        break;
      }
      case "tool_not_called": {
        const t = String(a.value ?? "");
        if (tools.has(t)) failed.push(`tool_not_called("${t}") failed`);
        break;
      }
      case "max_output_tokens": {
        const cap = Number(a.value ?? 0);
        if (cap > 0 && (payload.outputTokens ?? 0) > cap) {
          failed.push(`max_output_tokens(${cap}) exceeded: ${payload.outputTokens}`);
        }
        break;
      }
      case "custom_command": {
        if (!a.command) {
          failed.push("custom_command missing `command`");
          break;
        }
        try {
          execFileSync("sh", ["-c", a.command], {
            cwd,
            input: JSON.stringify(payload),
            timeout: 15_000,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } catch (err) {
          failed.push(`custom_command failed: ${err instanceof Error ? err.message.slice(0, 100) : "non-zero exit"}`);
        }
        break;
      }
    }
  }

  return { passed: failed.length === 0, failedAssertions: failed };
}
