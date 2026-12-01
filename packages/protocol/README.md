# `@kenwise/protocol`

Single source of truth for the KenWise Engine ↔ Client (Electron, iOS, Android) and Engine ↔ Paired Execution Node protocol.

## Zero-Drift Workflow

Edit [schema/protocol.schema.json](./schema/protocol.schema.json), then run:

```bash
npm run protocol:generate   # updates generated/ts, generated/swift, generated/kotlin
npm run protocol:check      # CI drift check (fails if generated files are stale)
```

Every schema change regenerates strongly typed models for TypeScript, Swift (`Codable`), and Kotlin (`@Serializable`) so protocol mismatches fail at compile time across all clients without a shared cross-platform runtime.
