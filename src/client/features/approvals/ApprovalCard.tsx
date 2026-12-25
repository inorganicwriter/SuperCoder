/**
 * 审批卡片。遵循架构设计规范：写操作必须由人点头，拒绝与失败分开记录。
 * 每种决定一行，按 1–4 直接选，不用先设下拉再点按钮。
 */

import { BUILTIN_TOOLS } from "../../../shared/domain/builtin-tools.js";
import { t } from "../../locale/index.js";
import { useStore } from "../../render/SessionProvider.js";
import { toolLabel } from "../conversation/tool-label.js";
import { ChoiceCard, type Choice } from "./ChoiceCard.js";
import styles from "./cards.module.css";

export interface ApprovalCardProps {
  readonly callId: string;
  readonly toolName: string;
  /** 要批准的具体内容：命令、派给谁做什么，或完整参数。 */
  readonly detail: string;
  readonly primary: boolean;
}

/** "不再询问"对什么生效，与宿主的 approval-subject.ts 一致。 */
function rememberHint(toolName: string): string {
  if (toolName === "run_workspace_verification") return t("approval.scopeCommand");
  if (toolName === "dispatch_task") return t("approval.scopeDispatch");
  if (toolName === "manage_context_capsule") return t("approval.scopeCapsule");
  return t("approval.scopeArgs");
}

/** 只读工具在"每次都问"的策略下不看免问记录，给它"不再询问"的选项是骗人的。 */
function canRemember(toolName: string): boolean {
  const spec = (BUILTIN_TOOLS as Readonly<Record<string, { readonly mutating: boolean } | undefined>>)[toolName];
  return spec?.mutating ?? true;
}

function titleOf(toolName: string): string {
  if (toolName === "run_workspace_verification") return t("approval.titleCommand");
  if (toolName === "dispatch_task") return t("approval.titleDispatch");
  return t("approval.title").replace("{tool}", () => toolLabel(toolName));
}

export function ApprovalCard({ callId, toolName, detail, primary }: ApprovalCardProps): JSX.Element {
  const store = useStore();
  const allow = (remember: "none" | "turn" | "workspace") => () => store.respondApproval(callId, "allow", remember);
  const decisions: ReadonlyArray<Omit<Choice, "key">> = [
    { label: t("approval.allowOnce"), pick: allow("none") },
    ...(canRemember(toolName)
      ? [
          { label: t("approval.allowTurn"), hint: rememberHint(toolName), pick: allow("turn") },
          { label: t("approval.allowWorkspace"), hint: rememberHint(toolName), pick: allow("workspace") },
        ]
      : []),
    { label: t("action.deny"), pick: () => store.respondApproval(callId, "deny", "none") },
  ];

  return (
    <ChoiceCard
      id={`sc-approval-${callId}`}
      title={titleOf(toolName)}
      primary={primary}
      footer={t("approval.keys")}
      choices={decisions.map((decision, index) => ({ ...decision, key: String(index + 1) }))}
    >
      {detail.trim() === "" || detail.trim() === "{}" ? null : <pre className={styles.detail}>{detail}</pre>}
    </ChoiceCard>
  );
}
