/**
 * MCP 页：列表直接显示连没连上、有多少工具，失败当场给原因和重试；点一行进子页。
 */

import { useEffect, useState } from "react";
import { t } from "../../locale/index.js";
import { Icon } from "../../render/Icon.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { PageHead, Switch } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { McpForm } from "./McpForm.js";
import { ConnectButton, McpStatus, describeTarget, dotOf, toInput } from "./parts.js";

export function McpPanel(): JSX.Element {
  const { servers } = useClientState();
  const store = useStore();
  /** null = 列表；"" = 新增；其余是服务器 id。 */
  const [editing, setEditing] = useState<string | null>(null);
  const connecting = servers.some((server) => server.connecting);

  useEffect(() => { void store.refreshMcp(); }, [store]);
  // 连接在后台进行（首次启动可能要下载）：期间每秒取一次状态，都有结果就停。
  useEffect(() => {
    if (!connecting) return;
    const timer = setInterval(() => void store.refreshMcp(), 1000);
    return () => clearInterval(timer);
  }, [connecting, store]);

  const target = servers.find((server) => server.id === editing);
  if (editing === "" || target !== undefined) {
    return (
      <McpForm
        key={editing}
        server={target ?? null}
        onBack={() => setEditing(null)}
        onSaved={(server) => {
          setEditing(null);
          if (server.enabled) void store.connectMcp(server.id);
        }}
      />
    );
  }

  return (
    <div className={styles.panel}>
      <PageHead title={t("settings.mcp")} desc={t("settings.mcpDesc")}>
        <button type="button" className={styles.primary} onClick={() => setEditing("")}>{t("mcp.add")}</button>
      </PageHead>
      {servers.length === 0 ? <p className={styles.empty}>{t("mcp.emptyHint")}</p> : (
        <ul className={styles.list}>
          {servers.map((server) => (
            <li key={server.id} className={styles.row}>
              <span className={`${styles.dot} ${dotOf(server)}`} aria-hidden="true" />
              <button type="button" className={styles.open} onClick={() => setEditing(server.id)}>
                <span className={styles.titleLine}><span className={styles.name}>{server.label}</span></span>
                <span className={styles.meta}>{describeTarget(server)}</span>
                <McpStatus server={server} />
              </button>
              <div className={styles.actions}>
                <ConnectButton server={server} />
                <Switch
                  checked={server.enabled}
                  label={`${t("mcp.enabled")} ${server.label}`}
                  onChange={(enabled) => {
                    void store.saveMcp({ ...toInput(server), enabled }, false).then((saved) => {
                      if (saved && enabled) void store.connectMcp(server.id);
                    });
                  }}
                />
              </div>
              <span className={styles.chevron}><Icon name="forward" size={14} /></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
