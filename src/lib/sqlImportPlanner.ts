import type { DbEngine } from "../types";
import { engineSupportsTransactions } from "./dbEngines.ts";

export interface SqlImportPlan {
  /** Whether the application should wrap `bodyStatements` in dbTxBegin / dbTxCommit / dbTxRollback */
  useAppTransaction: boolean;
  /** Non-null when the script cannot be safely executed under atomic single-transaction mode */
  blockedReason: string | null;
  /** Statements that must run BEFORE dbTxBegin (e.g. SQLite `PRAGMA foreign_keys = OFF`) */
  preTxStatements: string[];
  /** Executable statements inside the import loop (only a single whole-file BEGIN/COMMIT wrapper is absorbed) */
  bodyStatements: string[];
  /** Statements that must ALWAYS run in `finally` AFTER commit or rollback (e.g. `PRAGMA foreign_keys = ON`) */
  postTxStatements: string[];
  /** Number of whole-file outer BEGIN/COMMIT wrapper statements absorbed by the app transaction */
  strippedTxStatements: number;
  /** Whether the script contains DDL statements (relevant for MySQL implicit-commit warning) */
  containsDdl: boolean;
}

export function stripLeadingSqlCommentsTs(sql: string): string {
  let s = sql.replace(/^\uFEFF/, "");
  let changed = true;
  while (changed) {
    changed = false;
    s = s.trimStart();
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl >= 0 ? s.slice(nl + 1) : "";
      changed = true;
      continue;
    }
    if (s.startsWith("#")) {
      const nl = s.indexOf("\n");
      s = nl >= 0 ? s.slice(nl + 1) : "";
      changed = true;
      continue;
    }
    if (s.startsWith("/*") && !s.startsWith("/*!")) {
      const end = s.indexOf("*/", 2);
      s = end >= 0 ? s.slice(end + 2) : "";
      changed = true;
    }
  }
  return s.trim();
}

function isOuterBeginStatement(body: string): boolean {
  return /^(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE|TRANSACTION|WORK))?|START\s+TRANSACTION(?:\s+WITH\s+CONSISTENT\s+SNAPSHOT)?)\s*;?$/i.test(
    body
  );
}

function isOuterCommitStatement(body: string): boolean {
  return /^(?:COMMIT|END)(?:\s+(?:TRANSACTION|WORK))?\s*;?$/i.test(body);
}

function isStandaloneRollbackStatement(body: string): boolean {
  // Match `ROLLBACK`, `ROLLBACK TRANSACTION`, `ROLLBACK WORK`, `ROLLBACK AND CHAIN` —
  // exclude savepoint rollbacks (`ROLLBACK [TRANSACTION] TO [SAVEPOINT] name`).
  return /^ROLLBACK\b(?!(?:\s+TRANSACTION)?\s+TO\b)/i.test(body);
}

function isForeignKeyTogglePrelude(body: string, engine: DbEngine): boolean {
  if (engine === "sqlite") {
    return parseSqliteForeignKeysPragma(body) !== null;
  }
  if (engine === "mysql" || engine === "mariadb") {
    return /^SET\s+(?:SESSION\s+)?FOREIGN_KEY_CHECKS\s*=\s*(?:0|1|OFF|ON)\s*;?$/i.test(body);
  }
  return false;
}

function parseSqliteForeignKeysPragma(body: string): "off" | "on" | null {
  const m = body.match(/^PRAGMA\s+foreign_keys\s*=\s*(OFF|ON|0|1|FALSE|TRUE)\s*;?$/i);
  if (!m || !m[1]) return null;
  const v = m[1].toUpperCase();
  return v === "OFF" || v === "0" || v === "FALSE" ? "off" : "on";
}

type StmtKind = "begin" | "commit" | "rollback" | "fk_toggle" | "normal";

/**
 * Plan execution of a SQL script import so transaction boundaries are never silently broken:
 * - Under default atomic mode (`supportsTx && !continueOnError`), ONLY absorb a provably
 *   single whole-file `BEGIN ... COMMIT` wrapper (ignoring leading/trailing FK toggles).
 * - If a script contains standalone `ROLLBACK`, multiple transactions, or mid-script
 *   `BEGIN`/`COMMIT`, reject upfront (`blockedReason`) BEFORE executing any statement so
 *   partial writes and dangling transactions can never happen.
 * - Under `continueOnError` or non-transactional engines (e.g. ClickHouse), `useAppTransaction`
 *   is `false` and statements execute verbatim.
 */
export function planSqlScriptImport(
  statements: string[],
  engine: DbEngine,
  continueOnError: boolean
): SqlImportPlan {
  const supportsTx = engineSupportsTransactions(engine);
  const useAppTransaction = supportsTx && !continueOnError;

  const classified: { raw: string; body: string; kind: StmtKind }[] = [];
  let containsDdl = false;

  for (const rawStmt of statements) {
    const body = stripLeadingSqlCommentsTs(rawStmt);
    if (!body) continue;
    if (/^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(body)) {
      containsDdl = true;
    }
    let kind: StmtKind = "normal";
    if (isOuterBeginStatement(body)) {
      kind = "begin";
    } else if (isOuterCommitStatement(body)) {
      kind = "commit";
    } else if (isStandaloneRollbackStatement(body)) {
      kind = "rollback";
    } else if (isForeignKeyTogglePrelude(body, engine)) {
      kind = "fk_toggle";
    }
    classified.push({ raw: rawStmt, body, kind });
  }

  if (!useAppTransaction) {
    return {
      useAppTransaction: false,
      blockedReason: null,
      preTxStatements: [],
      bodyStatements: classified.map((c) => c.raw),
      postTxStatements: [],
      strippedTxStatements: 0,
      containsDdl,
    };
  }

  // Analyze transaction-control statements in atomic mode
  const beginIndices: number[] = [];
  const commitIndices: number[] = [];
  const rollbackIndices: number[] = [];
  const coreIndices: number[] = [];

  classified.forEach((item, idx) => {
    if (item.kind !== "fk_toggle") {
      coreIndices.push(idx);
    }
    if (item.kind === "begin") beginIndices.push(idx);
    else if (item.kind === "commit") commitIndices.push(idx);
    else if (item.kind === "rollback") rollbackIndices.push(idx);
  });

  if (rollbackIndices.length > 0) {
    return {
      useAppTransaction: false,
      blockedReason:
        "脚本包含显式 ROLLBACK 语句，无法在单事务原子导入模式下安全合并执行（避免提前结束外层事务并导致后续语句部分写入）。请移除脚本内的独立事务控制，或在 SQL 编辑器中手动执行。",
      preTxStatements: [],
      bodyStatements: [],
      postTxStatements: [],
      strippedTxStatements: 0,
      containsDdl,
    };
  }

  const hasTxControl = beginIndices.length > 0 || commitIndices.length > 0;
  let absorbIndices = new Set<number>();

  if (hasTxControl) {
    const isSingleWholeFileWrapper =
      beginIndices.length === 1 &&
      commitIndices.length === 1 &&
      coreIndices.length >= 2 &&
      beginIndices[0] === coreIndices[0] &&
      commitIndices[0] === coreIndices[coreIndices.length - 1];

    if (!isSingleWholeFileWrapper) {
      return {
        useAppTransaction: false,
        blockedReason:
          "脚本包含多段显式事务或非整文件包裹的 BEGIN/COMMIT 语句，无法在单事务原子导入模式下安全改写。请移除内部事务控制语句，或在 SQL 编辑器中执行。",
        preTxStatements: [],
        bodyStatements: [],
        postTxStatements: [],
        strippedTxStatements: 0,
        containsDdl,
      };
    }

    absorbIndices = new Set([beginIndices[0]!, commitIndices[0]!]);
  }

  const preTxStatements: string[] = [];
  const bodyStatements: string[] = [];
  const postTxStatements: string[] = [];
  let disabledSqliteFk = false;
  let sawPostSqliteFkRestore = false;

  classified.forEach((item, idx) => {
    if (absorbIndices.has(idx)) {
      return;
    }
    if (engine === "sqlite" && item.kind === "fk_toggle") {
      const fkMode = parseSqliteForeignKeysPragma(item.body);
      if (fkMode === "off") {
        if (!disabledSqliteFk) {
          preTxStatements.push("PRAGMA foreign_keys = OFF");
          disabledSqliteFk = true;
        }
        return;
      }
      if (fkMode === "on") {
        if (disabledSqliteFk) {
          sawPostSqliteFkRestore = true;
          if (!postTxStatements.includes("PRAGMA foreign_keys = ON")) {
            postTxStatements.push("PRAGMA foreign_keys = ON");
          }
        } else {
          preTxStatements.push("PRAGMA foreign_keys = ON");
        }
        return;
      }
    }
    bodyStatements.push(item.raw);
  });

  if (disabledSqliteFk && !sawPostSqliteFkRestore) {
    postTxStatements.push("PRAGMA foreign_keys = ON");
  }

  return {
    useAppTransaction: true,
    blockedReason: null,
    preTxStatements,
    bodyStatements,
    postTxStatements,
    strippedTxStatements: absorbIndices.size,
    containsDdl,
  };
}
