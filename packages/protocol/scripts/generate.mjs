#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = join(root, "schema", "protocol.schema.json");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
const checkOnly = process.argv.includes("--check");

const HEADER = `// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json (v${schema.version}). DO NOT EDIT.`;

function parseType(raw) {
  const optional = raw.endsWith("?");
  return { base: optional ? raw.slice(0, -1) : raw, optional };
}

function toCamel(value) {
  return value.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function toScreamingSnake(value) {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

function emitTypeScript() {
  const mapType = (raw) => {
    const { base } = parseType(raw);
    if (base === "string") return "string";
    if (base === "int" || base === "number") return "number";
    if (base === "boolean") return "boolean";
    return base;
  };
  const lines = [HEADER, ""];
  for (const [name, values] of Object.entries(schema.enums)) {
    lines.push(`export type ${name} = ${values.map((v) => JSON.stringify(v)).join(" | ")};`);
  }
  lines.push("");
  for (const [name, def] of Object.entries(schema.models)) {
    lines.push(`export interface ${name} {`);
    for (const [field, raw] of Object.entries(def.fields)) {
      const { optional } = parseType(raw);
      lines.push(`  ${field}${optional ? "?" : ""}: ${mapType(raw)};`);
    }
    lines.push("}", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function emitSwift() {
  const mapType = (raw) => {
    const { base, optional } = parseType(raw);
    const mapped = base === "string" ? "String"
      : base === "int" ? "Int"
      : base === "number" ? "Double"
      : base === "boolean" ? "Bool"
      : base;
    return optional ? `${mapped}?` : mapped;
  };
  const lines = [HEADER, "import Foundation", ""];
  for (const [name, values] of Object.entries(schema.enums)) {
    lines.push(`public enum ${name}: String, Codable, Sendable, Equatable {`);
    for (const v of values) lines.push(`    case ${toCamel(v)} = ${JSON.stringify(v)}`);
    lines.push("}", "");
  }
  for (const [name, def] of Object.entries(schema.models)) {
    lines.push(`public struct ${name}: Codable, Sendable, Equatable {`);
    for (const [field, raw] of Object.entries(def.fields)) {
      lines.push(`    public let ${field}: ${mapType(raw)}`);
    }
    lines.push("}", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function emitKotlin() {
  const mapType = (raw) => {
    const { base, optional } = parseType(raw);
    const mapped = base === "string" ? "String"
      : base === "int" ? "Int"
      : base === "number" ? "Double"
      : base === "boolean" ? "Boolean"
      : base;
    return optional ? `${mapped}? = null` : mapped;
  };
  const lines = [
    HEADER,
    "package dev.kenwise.protocol",
    "",
    "import kotlinx.serialization.SerialName",
    "import kotlinx.serialization.Serializable",
    "",
  ];
  for (const [name, values] of Object.entries(schema.enums)) {
    lines.push("@Serializable", `enum class ${name} {`);
    values.forEach((v, idx) => {
      const sep = idx === values.length - 1 ? "" : ",";
      lines.push(`    @SerialName(${JSON.stringify(v)}) ${toScreamingSnake(v)}${sep}`);
    });
    lines.push("}", "");
  }
  for (const [name, def] of Object.entries(schema.models)) {
    lines.push("@Serializable", `data class ${name}(`);
    const entries = Object.entries(def.fields);
    entries.forEach(([field, raw], idx) => {
      const sep = idx === entries.length - 1 ? "" : ",";
      lines.push(`    val ${field}: ${mapType(raw)}${sep}`);
    });
    lines.push(")", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const targets = [
  { path: join(root, "generated", "ts", "protocol.d.ts"), content: emitTypeScript() },
  { path: join(root, "generated", "swift", "KenWiseProtocol.swift"), content: emitSwift() },
  { path: join(root, "generated", "kotlin", "KenWiseProtocol.kt"), content: emitKotlin() },
];

let drifted = false;
for (const target of targets) {
  if (checkOnly) {
    const actual = existsSync(target.path) ? readFileSync(target.path, "utf8") : null;
    if (actual !== target.content) {
      console.error(`Protocol drift detected: ${target.path}`);
      drifted = true;
    }
  } else {
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, target.content, "utf8");
  }
}

if (checkOnly) {
  if (drifted) {
    console.error("Run `npm run protocol:generate` to update generated protocol models.");
    process.exit(1);
  }
  console.log("Protocol models are up to date (TS, Swift, Kotlin).");
} else {
  console.log(`Generated ${targets.length} protocol files (TS, Swift, Kotlin).`);
}
