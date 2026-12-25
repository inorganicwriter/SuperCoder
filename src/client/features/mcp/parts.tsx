/** MCP 列表与子页共用：连接状态、连接按钮、配置的一行描述。 */

import type { McpServer, McpServerInput } from "../../../shared/domain/mcp.js";
import { t } from "../../locale/index.js";
import { useStore } from "../../render/SessionProvider.js";
import styles from "../settings/rows.module.css";
import { joinCommand } from "../settings/text.js";

export const describeTarget = (server: McpServerInput): string =>
  server.transport === "http" ? server.target : joinCommand([server.target, ...server.args]);

/** 去掉回包里的运行时字段，得到能原样写回去的配置。 */
export function toInput({ connected: _c, lastError: _e, connecting: _i, tools: _t, ...input }: McpServer): McpServerInput {
  return input;
}

export function ConnectButton({ server }: { readonly server: McpServer }): JSX.Element | null {
  const store = useStore();
  if (!server.enabled || server.connecting || server.connected === true) return null;
  return (
    <button type="button" className={styles.textButton} onClick={() => void store.connectMcp(server.id)}>
      {server.connected === false ? t("action.retry") : t("mcp.connect")}
    </button>
  );
}

export const dotOf = (server: McpServer): string => {
  if (!server.enabled) return "";
  if (server.connecting) return styles.dotBusy ?? "";
  if (server.connected === true) return styles.dotOk ?? "";
  return server.connected === false ? (styles.dotBad ?? "") : "";
};

export function McpStatus({ server }: { readonly server: McpServer }): JSX.Element {
  if (!server.enabled) return <span className={styles.hint}>{t("mcp.disabled")}</span>;
  if (server.connecting) return <span className={styles.hint} role="status">{t("mcp.connecting")}</span>;
  if (server.connected === true) {
    const count = server.tools?.length;
    return (
      <span className={`${styles.status} ${styles.ok}`} role="status">
        {t("mcp.connected")}{count === undefined ? "" : ` · ${t("mcp.toolCount").replace("{n}", String(count))}`}
      </span>
    );
  }
  if (server.connected === false) {
    return <span className={`${styles.status} ${styles.bad}`} role="status">{t("mcp.failed")}{server.lastError === null ? "" : ` · ${server.lastError}`}</span>;
  }
  return <span className={styles.hint}>{t("mcp.disconnected")}</span>;
}
