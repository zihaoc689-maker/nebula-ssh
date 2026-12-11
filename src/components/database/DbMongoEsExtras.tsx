import React, { useEffect, useState } from "react";
import { Activity, Layers, Loader2, Play, Plus, RefreshCw } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbQueryResult, MongoIndexInfo } from "../../types";

interface DbMongoToolkitProps {
  runtimeId: string;
  namespace: string;
  collection: string;
  onResult: (res: DbQueryResult) => void;
}

export const DbMongoToolkit: React.FC<DbMongoToolkitProps> = ({
  runtimeId,
  namespace,
  collection,
  onResult,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const [mode, setMode] = useState<"agg" | "indexes">("agg");
  const [pipeline, setPipeline] = useState(
    '[\n  { "$match": {} },\n  { "$limit": 50 }\n]'
  );
  const [running, setRunning] = useState(false);
  const [indexes, setIndexes] = useState<MongoIndexInfo[]>([]);
  const [newIdxKeys, setNewIdxKeys] = useState('{ "createdAt": -1 }');
  const [newIdxUnique, setNewIdxUnique] = useState(false);

  const loadIndexes = async () => {
    try {
      const list = await api.dbMongoListIndexes(runtimeId, namespace, collection);
      setIndexes(list);
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  useEffect(() => {
    if (mode === "indexes") {
      void loadIndexes();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, namespace, collection]);

  return (
    <div className="space-y-2 border-b border-border bg-sidebar/70 p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setMode("agg")}
            className={`rounded-sm px-2 py-0.5 text-[11px] font-medium ${
              mode === "agg" ? "bg-accent/15 text-accent" : "text-text-secondary hover:bg-hover"
            }`}
          >
            Aggregation Pipeline
          </button>
          <button
            type="button"
            onClick={() => setMode("indexes")}
            className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
              mode === "indexes" ? "bg-accent/15 text-accent" : "text-text-secondary hover:bg-hover"
            }`}
          >
            <Layers className="h-3 w-3" />
            <span>{t("db.indexes")}</span>
          </button>
        </div>

        {mode === "agg" && (
          <div className="flex items-center gap-1">
            {(["$match", "$group", "$sort", "$project", "$limit"] as const).map((stage) => (
              <button
                key={stage}
                type="button"
                onClick={() => {
                  try {
                    const arr = JSON.parse(pipeline);
                    if (Array.isArray(arr)) {
                      const snippet =
                        stage === "$limit"
                          ? { $limit: 50 }
                          : stage === "$sort"
                            ? { $sort: { _id: -1 } }
                            : stage === "$group"
                              ? { $group: { _id: "$field", count: { $sum: 1 } } }
                              : { [stage]: {} };
                      arr.push(snippet);
                      setPipeline(JSON.stringify(arr, null, 2));
                    }
                  } catch {
                    // ignore invalid draft JSON
                  }
                }}
                className="rounded-sm border border-border bg-app px-1.5 py-0.5 font-mono text-[10px] text-text-secondary hover:border-accent hover:text-accent"
              >
                +{stage}
              </button>
            ))}
          </div>
        )}
      </div>

      {mode === "agg" ? (
        <div className="space-y-1.5">
          <textarea
            rows={4}
            value={pipeline}
            onChange={(e) => setPipeline(e.target.value)}
            spellCheck={false}
            className="w-full resize-y select-text rounded-sm border border-border bg-app p-2 font-mono text-[11px] text-text-primary focus:border-accent focus:outline-none"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={running}
              onClick={async () => {
                setRunning(true);
                try {
                  const res = await api.dbMongoAggregate(runtimeId, namespace, collection, pipeline);
                  onResult(res);
                } catch (err) {
                  pushToast("error", String(err));
                } finally {
                  setRunning(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-sm bg-accent px-3 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {running ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
              <span>{t("db.runQuery")}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const name = await api.dbMongoCreateIndex(
                  runtimeId,
                  namespace,
                  collection,
                  newIdxKeys,
                  newIdxUnique
                );
                pushToast("success", `Index created: ${name}`);
                await loadIndexes();
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              type="text"
              value={newIdxKeys}
              onChange={(e) => setNewIdxKeys(e.target.value)}
              placeholder='{ "field": 1 }'
              className="min-w-[160px] flex-1 rounded-sm border border-border bg-app px-2 py-1 font-mono text-[11px] text-text-primary"
            />
            <label className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
              <input
                type="checkbox"
                checked={newIdxUnique}
                onChange={(e) => setNewIdxUnique(e.target.checked)}
                className="accent-accent"
              />
              <span>UNIQUE</span>
            </label>
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
            >
              <Plus className="h-3 w-3" />
              <span>{t("db.addIndex")}</span>
            </button>
          </form>
          <div className="space-y-1">
            {indexes.map((ix) => (
              <div
                key={ix.name}
                className="flex items-center justify-between rounded-sm border border-border bg-app px-2.5 py-1 font-mono text-[11px]"
              >
                <span className="font-semibold text-text-primary">{ix.name}</span>
                <span className="text-accent">{ix.keysJson}</span>
                {ix.unique && (
                  <span className="rounded-sm bg-warning/20 px-1 text-[9.5px] text-warning">
                    UNIQUE
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

interface DbEsInspectorBarProps {
  runtimeId: string;
  selectedIndex: string | null;
  onResult: (res: DbQueryResult) => void;
}

export const DbEsInspectorBar: React.FC<DbEsInspectorBarProps> = ({
  runtimeId,
  selectedIndex,
  onResult,
}) => {
  const pushToast = useAppStore((s) => s.pushToast);
  const [health, setHealth] = useState<{
    status?: string;
    number_of_nodes?: number;
    active_shards?: number;
    cluster_name?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadHealth = async () => {
    try {
      const res = await api.dbEsRequest(runtimeId, "GET", "/_cluster/health");
      if (res.rawJson && typeof res.rawJson === "object") {
        setHealth(res.rawJson as typeof health);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadHealth();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeId]);

  const runEsPath = async (path: string) => {
    setBusy(true);
    try {
      const res = await api.dbEsRequest(runtimeId, "GET", path);
      onResult(res);
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setBusy(false);
    }
  };

  const statusColor =
    health?.status === "green"
      ? "var(--success)"
      : health?.status === "yellow"
        ? "var(--warning)"
        : "var(--error)";

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar/70 px-3 py-1.5 text-[11px]">
      <div className="flex items-center gap-2">
        <Activity className="h-3.5 w-3.5 text-accent" />
        {health ? (
          <div className="flex items-center gap-2 font-mono">
            <span
              className="rounded-sm px-1.5 py-0.5 text-[10px] font-bold uppercase text-white"
              style={{ backgroundColor: statusColor }}
            >
              {health.status ?? "unknown"}
            </span>
            <span className="text-text-primary">{health.cluster_name}</span>
            <span className="text-text-muted">
              Nodes: {health.number_of_nodes ?? "-"} · Shards: {health.active_shards ?? "-"}
            </span>
          </div>
        ) : (
          <span className="text-text-muted">Elasticsearch</span>
        )}
        <button
          type="button"
          onClick={() => void loadHealth()}
          className="rounded-sm p-0.5 text-text-muted hover:text-text-primary"
        >
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      <div className="flex items-center gap-1">
        {selectedIndex && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runEsPath(`/${selectedIndex}/_mapping`)}
              className="rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
            >
              Mapping
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runEsPath(`/${selectedIndex}/_settings`)}
              className="rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
            >
              Settings
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runEsPath(`/${selectedIndex}/_alias`)}
              className="rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
            >
              Aliases
            </button>
          </>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void runEsPath("/_cat/indices?format=json")}
          className="rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
        >
          Indices
        </button>
      </div>
    </div>
  );
};
